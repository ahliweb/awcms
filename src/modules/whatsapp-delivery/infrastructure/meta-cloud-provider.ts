/**
 * Meta WhatsApp Cloud API adapter (Issue #963) — `WHATSAPP_PROVIDER=meta`.
 *
 * Business-initiated messages outside the 24-hour window must be pre-approved
 * TEMPLATE messages, so this adapter sends `type: "template"` only. A message
 * whose registration carries no `providerTemplate` fails TERMINALLY
 * (`template_not_approved`) — it never falls back to free text for
 * `transactional` or `marketing` (ADR-0133 section 10, Q4).
 *
 * Only the adapter feeds the circuit breaker. A per-message rejection
 * (undeliverable number, template mismatch) is recorded as a message outcome,
 * not as provider ill-health.
 */
import { getProviderCircuitBreaker } from "../../../lib/database/circuit-breaker";
import { recordProviderHttpStatusClass } from "../../../lib/observability/provider-http-class";
import {
  WHATSAPP_CIRCUIT_BREAKER_KEY,
  whatsappMediaBreakerKey
} from "../domain/whatsapp-config";
import {
  RECIPIENT_NOT_SUPPORTED,
  type WhatsappHealthResult,
  type WhatsappProvider,
  type WhatsappSendRequest,
  type WhatsappSendResult,
  type WhatsappUploadResult
} from "../domain/whatsapp-provider-contract";
import { META_AUTHENTICATION_CODE_MAX_LENGTH } from "../domain/whatsapp-templates";
import {
  defaultWhatsappHttpClient,
  defaultWhatsappMediaHttpClient,
  httpFailureOutcome,
  scrubProviderText,
  transportOutcome,
  type WhatsappHttpClient,
  type WhatsappMediaHttpClient
} from "./whatsapp-http-client";

export type MetaCloudProviderOptions = {
  accessToken: string;
  phoneNumberId: string;
  apiVersion: string;
  timeoutMs: number;
  /**
   * The breaker this adapter feeds. Omitted: the deployment sender's
   * ({@link WHATSAPP_CIRCUIT_BREAKER_KEY}), byte for byte as before. A tenant-
   * owned sender passes its own key (Issue #1141) so one failing number cannot
   * trip another sender's breaker.
   */
  breakerKey?: string;
  http?: WhatsappHttpClient;
  mediaHttp?: WhatsappMediaHttpClient;
  now?: () => Date;
};

/** A file may take this long to reach Meta. Part of the row's lease in the dispatcher. */
export const META_MEDIA_UPLOAD_TIMEOUT_MS = 60_000;

/**
 * Undeliverable / not a WhatsApp user / number reassigned. Not 131009: that is
 * "one or more parameter values are invalid", a mistake in OUR request, and a
 * ban for it would lock the person out of their codes (Issue #2254).
 */
const RECIPIENT_INVALID_CODES = new Set([131026, 131021]);
/** This message cannot go to a business-scoped user id (Issue #2347). Says nothing about the person: no ban. */
const RECIPIENT_NOT_SUPPORTED_CODE = 131062;
/** Throughput and pair rate limits: transient. */
export const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  4, 80007, 130429, 131056
]);
/** Token expired/invalid, permission or account problems: configuration, not retryable per message. */
export const AUTH_CODES: ReadonlySet<number> = new Set([0, 190, 10, 200]);

/**
 * What a template request carries besides its name. A one-time code goes in
 * twice, in the text and in the button that copies it, and nothing else does:
 * the wording is Meta's (Issue #2254, "Copy code" page read on 27 December 2026).
 */
function templateComponents(request: WhatsappSendRequest) {
  const code = request.authenticationCode;

  if (code !== undefined) {
    const parameters = [{ type: "text", text: code }];

    return {
      components: [
        { type: "body", parameters },
        { type: "button", sub_type: "url", index: "0", parameters }
      ]
    };
  }

  return request.parameters.length > 0
    ? {
        components: [
          {
            type: "body",
            parameters: request.parameters.map((text) => ({
              type: "text",
              text
            }))
          }
        ]
      }
    : {};
}

function readError(text: string): { code?: number; message: string } {
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown };
    };
    const error = parsed.error;

    return {
      ...(typeof error?.code === "number" ? { code: error.code } : {}),
      message:
        typeof error?.message === "string"
          ? scrubProviderText(error.message)
          : ""
    };
  } catch {
    return { message: "" };
  }
}

/** Meta's id goes into a URL and into the next request, so only its known form is used. */
function readMediaId(text: string): string | null {
  try {
    const { id } = JSON.parse(text) as { id?: unknown };

    return typeof id === "string" && /^\d{1,40}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function createMetaCloudWhatsappProvider(
  options: MetaCloudProviderOptions
): WhatsappProvider {
  const http = options.http ?? defaultWhatsappHttpClient;
  const now = options.now ?? (() => new Date());
  const breakerKey = options.breakerKey ?? WHATSAPP_CIRCUIT_BREAKER_KEY;
  const breaker = getProviderCircuitBreaker(breakerKey);
  const mediaHttp = options.mediaHttp ?? defaultWhatsappMediaHttpClient;
  const mediaBreakerKey = whatsappMediaBreakerKey(breakerKey);
  const mediaBreaker = getProviderCircuitBreaker(mediaBreakerKey);
  const graph = `https://graph.facebook.com/${options.apiVersion}`;
  const url = `${graph}/${options.phoneNumberId}/messages`;
  const authorization = { Authorization: `Bearer ${options.accessToken}` };

  return {
    async send(request: WhatsappSendRequest): Promise<WhatsappSendResult> {
      const permit = breaker.tryAcquire(now());

      if (!permit) {
        return {
          ok: false,
          error: "WhatsApp circuit breaker is open; no attempt was made.",
          retryable: true,
          failureCode: "circuit_open",
          skipped: true
        };
      }

      // Every path below that gives the breaker no verdict (a bad message, a
      // credential problem, a throw) hands the half-open probe back here; a
      // recorded verdict has already moved the state, which makes this a no-op.
      try {
        // A free-text service message only when the dispatcher verified the
        // 24-hour window (Issue #1143); otherwise templates only, as before.
        // Never for a one-time code (Issue #2254).
        const sessionText =
          !request.providerTemplate &&
          request.serviceWindowOpen === true &&
          request.authenticationCode === undefined;

        if (!request.providerTemplate && !sessionText) {
          return {
            ok: false,
            error: `Template "${request.templateKey}" has no approved provider template.`,
            retryable: false,
            failureCode: "template_not_approved"
          };
        }

        const codeLength = request.authenticationCode?.length;

        if (
          codeLength === 0 ||
          (codeLength ?? 0) > META_AUTHENTICATION_CODE_MAX_LENGTH
        ) {
          return {
            ok: false,
            error: `A one-time code through Meta has 1 to ${META_AUTHENTICATION_CODE_MAX_LENGTH} characters.`,
            retryable: false,
            failureCode: "authentication_code_invalid",
            outcome: "not_sent"
          };
        }

        // One of the two, never both: Meta would send to the number then.
        const to =
          request.recipientKind === "user_id"
            ? { recipient: request.to }
            : { to: request.to.replace(/^\+/, "") };
        const payload = request.providerTemplate
          ? {
              messaging_product: "whatsapp",
              ...to,
              type: "template",
              template: {
                name: request.providerTemplate.name,
                language: { code: request.providerTemplate.language },
                ...templateComponents(request)
              }
            }
          : request.media
            ? {
                messaging_product: "whatsapp",
                ...to,
                type: request.media.kind,
                [request.media.kind]: {
                  id: request.media.id,
                  ...(request.media.kind === "document"
                    ? { filename: request.media.fileName }
                    : {}),
                  ...(request.body ? { caption: request.body } : {})
                }
              }
            : {
                messaging_product: "whatsapp",
                ...to,
                type: "text",
                text: { preview_url: false, body: request.body }
              };
        // Meta returns this value in every status webhook of the message
        // (Issue #2324), so a row whose answer was lost can still be settled.
        const requestBody = request.messageId
          ? { ...payload, biz_opaque_callback_data: request.messageId }
          : payload;
        const attemptedAt = now();
        const response = await http(url, {
          method: "POST",
          headers: {
            ...authorization,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(requestBody),
          timeoutMs: options.timeoutMs,
          // No redirect is followed: the token stays with this host, and a
          // failure on a second host could not prove that the first one did
          // not take the message (Issue #2324).
          maxRedirects: 0
        });

        if (!response.ok) {
          breaker.recordFailure(attemptedAt);

          return {
            ok: false,
            error: scrubProviderText(response.reason),
            retryable: true,
            failureCode: "network_error",
            outcome: transportOutcome(response.reason)
          };
        }

        recordProviderHttpStatusClass(breakerKey, response.status);

        if (response.status >= 200 && response.status < 300) {
          breaker.recordSuccess(attemptedAt);

          try {
            const parsed = JSON.parse(response.body) as {
              messages?: { id?: unknown }[];
            };
            const id = parsed.messages?.[0]?.id;

            return {
              ok: true,
              ...(typeof id === "string"
                ? { providerMessageId: id.slice(0, 200) }
                : {})
            };
          } catch {
            return { ok: true };
          }
        }

        const { code, message } = readError(response.body);

        if (
          response.status >= 500 ||
          response.status === 429 ||
          (code !== undefined && RATE_LIMIT_CODES.has(code))
        ) {
          breaker.recordFailure(attemptedAt);

          return {
            ok: false,
            error: message || `Meta answered HTTP ${response.status}.`,
            retryable: true,
            failureCode:
              response.status >= 500 ? "provider_error" : "rate_limited",
            // A 5xx proves nothing: Meta may have the message. A rate limit is
            // a refusal before any work, whichever status carries its code.
            outcome:
              response.status >= 500
                ? httpFailureOutcome(response.status)
                : httpFailureOutcome(429)
          };
        }

        if (code === RECIPIENT_NOT_SUPPORTED_CODE) {
          return {
            ...RECIPIENT_NOT_SUPPORTED,
            error: message || "Meta cannot send this message to a user id."
          };
        }

        if (code !== undefined && RECIPIENT_INVALID_CODES.has(code)) {
          return {
            ok: false,
            error: message || "Recipient cannot receive WhatsApp.",
            retryable: false,
            failureCode: "recipient_invalid",
            recipientInvalid: true
          };
        }

        if (
          response.status === 401 ||
          response.status === 403 ||
          (code !== undefined && AUTH_CODES.has(code))
        ) {
          return {
            ok: false,
            error: "Meta rejected the configured credentials.",
            retryable: false,
            failureCode: "unauthorized",
            outcome: httpFailureOutcome(401)
          };
        }

        return {
          ok: false,
          error:
            message || `Meta rejected the message (HTTP ${response.status}).`,
          retryable: false,
          failureCode: "rejected",
          outcome: httpFailureOutcome(response.status)
        };
      } finally {
        permit.release();
      }
    },

    async uploadMedia({ bytes, mimeType }): Promise<WhatsappUploadResult> {
      const permit = mediaBreaker.tryAcquire(now());

      if (!permit) {
        return {
          ok: false,
          retryable: true,
          failureCode: "circuit_open",
          skipped: true
        };
      }

      try {
        const form = new FormData();

        form.set("messaging_product", "whatsapp");
        form.set("type", mimeType);
        // A neutral name: the real one says something about a person, and Meta
        // gets it with the message only.
        form.set(
          "file",
          new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }),
          "file"
        );

        const encoded = new Response(form);
        const attemptedAt = now();
        const response = await mediaHttp(
          `${graph}/${options.phoneNumberId}/media`,
          {
            method: "POST",
            headers: {
              ...authorization,
              "Content-Type": encoded.headers.get("content-type")!
            },
            body: new Uint8Array(await encoded.arrayBuffer()),
            timeoutMs: META_MEDIA_UPLOAD_TIMEOUT_MS
          }
        );

        if (!response.ok) {
          mediaBreaker.recordFailure(attemptedAt);

          return { ok: false, retryable: true, failureCode: "network_error" };
        }

        recordProviderHttpStatusClass(mediaBreakerKey, response.status);

        if (response.status >= 200 && response.status < 300) {
          mediaBreaker.recordSuccess(attemptedAt);

          const mediaId = readMediaId(response.body);

          return mediaId
            ? { ok: true, mediaId }
            : { ok: false, retryable: true, failureCode: "provider_error" };
        }

        const { code } = readError(response.body);

        if (
          response.status >= 500 ||
          response.status === 429 ||
          (code !== undefined && RATE_LIMIT_CODES.has(code))
        ) {
          mediaBreaker.recordFailure(attemptedAt);

          return {
            ok: false,
            retryable: true,
            failureCode:
              response.status >= 500 ? "provider_error" : "rate_limited"
          };
        }

        if (
          response.status === 401 ||
          response.status === 403 ||
          (code !== undefined && AUTH_CODES.has(code))
        ) {
          return { ok: false, retryable: true, failureCode: "unauthorized" };
        }

        return {
          ok: false,
          retryable: false,
          failureCode: "attachment_rejected"
        };
      } finally {
        permit.release();
      }
    },

    async deleteMedia(mediaId: string): Promise<void> {
      try {
        await mediaHttp(`${graph}/${mediaId}`, {
          method: "DELETE",
          headers: authorization,
          timeoutMs: options.timeoutMs
        });
      } catch {
        // Best effort: Meta deletes an unused file itself after 30 days.
      }
    },

    async healthCheck(): Promise<WhatsappHealthResult> {
      return breaker.wouldAllowAttempt(now())
        ? { ok: true }
        : { ok: false, error: "Circuit breaker is open." };
    }
  };
}
