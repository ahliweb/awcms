/**
 * `bun run whatsapp:media:fetch`: fetches the files modules asked for
 * (`whatsapp-media-requests.ts`) and hands each one over (Issue #2359, ADR-0133
 * addendum of 27 December 2026).
 *
 * One file at a time, claimed with a lease. A request never ends without its
 * module being told, unless it is cancelled: the module is gone, the tenant
 * switched it or WhatsApp off, or the person was erased. A module learns of that
 * only from `getInboundMediaStatus`. So the end is written AFTER the module
 * took the answer, a failure too: an ended row cannot be opened again, and a job
 * that stops in between tells the module twice rather than never.
 *
 * A waiting row holds no reason. Why it waits is in the log
 * (`whatsapp.media.held`, `whatsapp.media.retried`).
 *
 * `attempts` is also the fence. A claim raises it, and only the job whose number
 * still stands may write. Giving an attempt back (`held`) is safe: the next
 * claim gets the same number, and the job that had it is done with the row.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import type {
  ChannelAccountPort,
  ChannelSenderCredentialPort
} from "../../_shared/ports/channel-account-port";
import type {
  WhatsappMediaFailureReason,
  WhatsappMediaResult
} from "../../_shared/whatsapp-media-contract";
import {
  isWhatsappEnabled,
  isWhatsappMediaFetchEnabled,
  whatsappMediaBreakerKey,
  whatsappSenderBreakerKey
} from "../domain/whatsapp-config";
import { WHATSAPP_MODULE_KEY } from "../domain/whatsapp-events";
import { detectWhatsappMediaType } from "../domain/whatsapp-media-type";
import { classifySenderUnavailable } from "../domain/whatsapp-sender";
import {
  META_MEDIA_FETCH_MAX_MS,
  fetchMetaMedia
} from "../infrastructure/meta-media-client";
import type { WhatsappDownloadClient } from "../infrastructure/whatsapp-http-client";
import {
  isMetaPhoneNumberId,
  resolveWhatsappMetaApiVersion
} from "../infrastructure/whatsapp-sender-providers";
import { callExtension, isModuleSwitchedOff } from "./whatsapp-extension-call";
import {
  declaredWhatsappMediaReceivers,
  type DeclaredWhatsappMediaReceiver
} from "./whatsapp-media-receivers";

/**
 * How long a request waits after each of its five attempts, in minutes: about 15
 * hours, so that half a day without Meta loses no file. After the fifth, the
 * next run tells the module `not_fetched`.
 */
const WHATSAPP_MEDIA_RETRY_MINUTES = [2, 20, 180, 720, 2] as const;
/** No new file is started after this; one that has begun is finished. */
export const WHATSAPP_MEDIA_RUN_BUDGET_MS = 60_000;
const RECEIVE_TIMEOUT_MS = 60_000;
/** Longer than a fetch, and longer than a hand-over; renewed between the two. */
const LEASE_SECONDS =
  (META_MEDIA_FETCH_MAX_MS + RECEIVE_TIMEOUT_MS) / 1000 + 60;
/** Somebody has to act first: connect the number again, or repair the key ring. */
const HOLD_MINUTES = 15;
const NEXT_RUN_MINUTES = 2;

export type FetchWhatsappMediaOptions = {
  env?: NodeJS.ProcessEnv;
  senders: ChannelAccountPort;
  credentials: Pick<ChannelSenderCredentialPort, "resolveWhatsappCredential">;
  /** Omitted: what the modules declare. */
  receivers?: readonly DeclaredWhatsappMediaReceiver[];
  http?: WhatsappDownloadClient;
  runBudgetMs?: number;
  receiveTimeoutMs?: number;
  /** A tenant that threw is left out of the rest of the run. Omitted: the error is thrown. */
  onTenantError?: (tenantId: string, error: unknown) => Promise<void>;
};

export type FetchWhatsappMediaResult = {
  claimed: number;
  delivered: number;
  failed: number;
  retried: number;
  /** Waits for somebody to act; the attempt does not count. */
  held: number;
  cancelled: number;
  /** Erased, or taken over by another job, before the module had recorded it or the end was written. */
  lost: number;
};

type Outcome = Exclude<keyof FetchWhatsappMediaResult, "claimed">;

type ClaimedRequest = {
  id: string;
  receiver_key: string;
  reference: string;
  account_id: string;
  media_id: string;
  expected_sha256: string;
  max_bytes: number;
  attempts: number;
  expired: boolean;
};

/** For the module: do not keep this file. Its name is all a module needs to know it by. */
class WhatsappMediaWithdrawnError extends Error {
  override name = "WhatsappMediaWithdrawnError";
}

type Fetched =
  | WhatsappMediaResult
  | { kind: "retry"; cause: string }
  | { kind: "hold"; cause: string };

const failed = (reason: WhatsappMediaFailureReason): WhatsappMediaResult => ({
  kind: "failed",
  reason
});

export async function fetchWhatsappMedia(
  sql: Bun.SQL,
  tenantIds: readonly string[],
  options: FetchWhatsappMediaOptions
): Promise<FetchWhatsappMediaResult> {
  const env = options.env ?? process.env;
  const totals: FetchWhatsappMediaResult = {
    claimed: 0,
    delivered: 0,
    failed: 0,
    retried: 0,
    held: 0,
    cancelled: 0,
    lost: 0
  };

  if (!isWhatsappEnabled(env) || !isWhatsappMediaFetchEnabled(env)) {
    return totals;
  }

  const fetchOne = createFetcher(sql, env, options);
  const began = performance.now();
  const budget = options.runBudgetMs ?? WHATSAPP_MEDIA_RUN_BUDGET_MS;
  // Another tenant starts each run, so a busy one cannot always be first. The
  // list comes from `awcms_tenants`, as in the sibling jobs: under FORCE RLS no
  // query can look for work across tenants.
  const start = Math.floor(Math.random() * tenantIds.length);
  let waiting = [...tenantIds.slice(start), ...tenantIds.slice(0, start)];

  while (waiting.length > 0) {
    const busy: string[] = [];

    for (const tenantId of waiting) {
      if (performance.now() - began >= budget) return totals;

      try {
        const outcome = await fetchOne(tenantId);

        if (outcome === null) continue;

        totals.claimed += 1;
        totals[outcome] += 1;
        busy.push(tenantId);
      } catch (error) {
        // tx-swallow-ok: a pooled client, not a transaction; reported by the
        // caller. The lease brings the request back.
        if (!options.onTenantError) throw error;

        await options.onTenantError(tenantId, error);
      }
    }

    waiting = busy;
  }

  return totals;
}

function createFetcher(
  sql: Bun.SQL,
  env: NodeJS.ProcessEnv,
  options: FetchWhatsappMediaOptions
) {
  const receivers = options.receivers ?? declaredWhatsappMediaReceivers();
  const inTenant = <T>(
    tenantId: string,
    fn: (tx: Bun.TransactionSQL) => Promise<T>
  ) => withTenantOrThrow(sql, tenantId, fn, { workClass: "background_sync" });

  const claim = (tenantId: string) =>
    inTenant(tenantId, async (tx) => {
      const [request] = (await tx`
        UPDATE awcms_whatsapp_media_requests
        SET status = 'fetching', attempts = attempts + 1, updated_at = now(),
            next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS})
        WHERE tenant_id = ${tenantId} AND id = (
          SELECT id FROM awcms_whatsapp_media_requests
          WHERE tenant_id = ${tenantId} AND status IN ('waiting', 'fetching')
            AND next_attempt_at <= now()
          ORDER BY next_attempt_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, receiver_key, reference, account_id, media_id,
                  expected_sha256, max_bytes, attempts,
                  expires_at <= now() AS expired
      `) as ClaimedRequest[];

      return request ?? null;
    });

  /** `false` when the row was erased or taken over in the meantime. */
  const renewLease = (tenantId: string, request: ClaimedRequest) =>
    inTenant(tenantId, async (tx) => {
      const rows = (await tx`
        UPDATE awcms_whatsapp_media_requests
        SET next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS}),
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${request.id}
          AND status = 'fetching' AND attempts = ${request.attempts}
        RETURNING id
      `) as unknown[];

      return rows.length === 1;
    });

  /**
   * Whether the request is still this job's, held until the module's transaction
   * ends. An erasure waits for that one transaction and then finds what the
   * module recorded; one that came first stops the module here. SHARE, so that
   * two transactions of the module do not wait for each other.
   */
  const holdForModule = async (
    tx: Bun.SQL,
    tenantId: string,
    request: ClaimedRequest
  ) => {
    const rows = (await tx`
      SELECT 1 FROM awcms_whatsapp_media_requests
      WHERE tenant_id = ${tenantId} AND id = ${request.id}
        AND status = 'fetching' AND attempts = ${request.attempts}
      FOR SHARE
    `) as unknown[];

    return rows.length === 1;
  };

  /** `false` when the row was erased or taken over in the meantime. */
  const end = (
    tenantId: string,
    request: ClaimedRequest,
    status: "delivered" | "failed" | "cancelled",
    reason: string | null
  ) =>
    inTenant(tenantId, async (tx) => {
      const rows = (await tx`
        UPDATE awcms_whatsapp_media_requests
        SET status = ${status}, reason = ${reason}, next_attempt_at = NULL,
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${request.id}
          AND status = 'fetching' AND attempts = ${request.attempts}
        RETURNING id
      `) as unknown[];

      return rows.length === 1;
    });

  /**
   * Puts the request back, and lets the others of the same number or module wait
   * for the next run at least: they would meet the same trouble. None waits past
   * the end of its seven days, so that the module hears of it then.
   */
  const putBack = (
    tenantId: string,
    request: ClaimedRequest,
    wait: {
      minutes: number;
      countAttempt: boolean;
      othersOf: "number" | "receiver";
      othersMinutes: number;
    }
  ) =>
    inTenant(tenantId, async (tx) => {
      await tx`
        UPDATE awcms_whatsapp_media_requests
        SET status = 'waiting', updated_at = now(),
            attempts = attempts - ${wait.countAttempt ? 0 : 1},
            next_attempt_at = now() + LEAST(
              make_interval(mins => ${wait.minutes}),
              GREATEST(expires_at - now(), make_interval(mins => ${NEXT_RUN_MINUTES})))
        WHERE tenant_id = ${tenantId} AND id = ${request.id}
          AND status = 'fetching' AND attempts = ${request.attempts}
      `;
      await tx`
        UPDATE awcms_whatsapp_media_requests
        SET updated_at = now(),
            next_attempt_at = now() + LEAST(
              make_interval(mins => ${wait.othersMinutes}),
              GREATEST(expires_at - now(), make_interval(mins => ${NEXT_RUN_MINUTES})))
        WHERE tenant_id = ${tenantId} AND status = 'waiting'
          AND next_attempt_at < now() + make_interval(mins => ${wait.othersMinutes})
          AND CASE WHEN ${wait.othersOf === "number"}::boolean
            THEN account_id = ${request.account_id}
            ELSE receiver_key = ${request.receiver_key} END
      `;
    });

  const retry = (
    tenantId: string,
    request: ClaimedRequest,
    othersOf: "number" | "receiver"
  ) =>
    putBack(tenantId, request, {
      minutes: WHATSAPP_MEDIA_RETRY_MINUTES[request.attempts - 1]!,
      countAttempt: true,
      othersOf,
      othersMinutes: NEXT_RUN_MINUTES
    });

  /** Not when the tenant switched off the module, or WhatsApp: a module that only consumes the capability stays on without it. */
  async function isWanted(
    tenantId: string,
    moduleKey: string
  ): Promise<boolean | "unknown"> {
    try {
      return !(await isModuleSwitchedOff(
        sql,
        tenantId,
        moduleKey,
        WHATSAPP_MODULE_KEY
      ));
    } catch {
      // tx-swallow-ok: a pooled client, not a transaction; the read's own one has
      // ended. The file waits, and that is logged with its cause.
      return "unknown";
    }
  }

  /** The number's own id at Meta and its token, or why there is none. */
  async function openAccount(tenantId: string, accountId: string) {
    try {
      return await inTenant(tenantId, async (tx) => {
        const verdict = await options.senders.resolveWhatsappSender(tx, {
          tenantId,
          accountId,
          // The narrowest right the port knows: talk to who wrote first.
          capability: "reply"
        });

        if (!verdict.usable) return verdict;
        if (
          verdict.sender.provider !== "whatsapp_cloud" ||
          !isMetaPhoneNumberId(verdict.sender.externalId)
        ) {
          return { usable: false, reason: "NOT_A_WHATSAPP_SENDER" } as const;
        }

        const credential = await options.credentials.resolveWhatsappCredential(
          tx,
          { tenantId, accountId }
        );

        return credential.ok
          ? ({
              usable: true,
              phoneNumberId: verdict.sender.externalId,
              accessToken: credential.credential
            } as const)
          : ({ usable: false, reason: credential.reason } as const);
      });
    } catch {
      // tx-swallow-ok: the transaction ended with the error, of which nothing is
      // logged: it comes from the code that decrypts.
      return { usable: false, reason: "SECRET_STORE_UNAVAILABLE" } as const;
    }
  }

  async function fetchFile(
    tenantId: string,
    request: ClaimedRequest
  ): Promise<Fetched> {
    if (request.expired) return failed("expired");
    // Every attempt failed, or the job died in each of them.
    if (request.attempts > WHATSAPP_MEDIA_RETRY_MINUTES.length) {
      return failed("not_fetched");
    }

    const account = await openAccount(tenantId, request.account_id);

    if (!account.usable) {
      return classifySenderUnavailable(account.reason) === "terminal"
        ? failed("account_unavailable")
        : { kind: "hold", cause: account.reason };
    }

    const apiVersion = resolveWhatsappMetaApiVersion(env);

    if (!apiVersion) return { kind: "hold", cause: "PROVIDER_CONFIG_INVALID" };

    const answer = await fetchMetaMedia({
      mediaId: request.media_id,
      phoneNumberId: account.phoneNumberId,
      accessToken: account.accessToken,
      apiVersion,
      maxBytes: request.max_bytes,
      metricKey: whatsappMediaBreakerKey(
        whatsappSenderBreakerKey(request.account_id)
      ),
      ...(options.http && { http: options.http })
    });

    switch (answer.kind) {
      case "failed":
        return answer;
      case "token_rejected":
        return { kind: "hold", cause: "CREDENTIAL_REJECTED" };
      case "unavailable":
        return { kind: "retry", cause: "PROVIDER_UNAVAILABLE" };
    }

    const sha256 = new Bun.CryptoHasher("sha256")
      .update(answer.bytes)
      .digest("hex");

    if (sha256 !== request.expected_sha256) return failed("hash_mismatch");

    const mimeType = detectWhatsappMediaType(answer.bytes);

    return mimeType
      ? { kind: "file", bytes: answer.bytes, mimeType, sha256 }
      : failed("type_not_supported");
  }

  /** One request from claim to end. `null`: nothing is due for this tenant. */
  return async function fetchOne(tenantId: string): Promise<Outcome | null> {
    const request = await claim(tenantId);

    if (!request) return null;

    const report = (
      level: "warning" | "error",
      event: string,
      detail: Record<string, unknown>
    ) =>
      log(level, `whatsapp.media.${event}`, {
        tenantId,
        moduleKey: "whatsapp_delivery",
        requestId: request.id,
        accountId: request.account_id,
        receiver: request.receiver_key,
        attempt: request.attempts,
        ...detail
      });
    const declared = receivers.find(
      ({ receiver }) => receiver.key === request.receiver_key
    );

    const wanted = declared
      ? await isWanted(tenantId, declared.moduleKey)
      : false;

    if (!declared || wanted === false) {
      await end(tenantId, request, "cancelled", "receiver_unavailable");

      return "cancelled";
    }

    const result: Fetched =
      wanted === "unknown"
        ? { kind: "hold", cause: "MODULE_SWITCH_UNREADABLE" }
        : await fetchFile(tenantId, request);

    if (result.kind === "hold") {
      report("warning", "held", { cause: result.cause });
      await putBack(tenantId, request, {
        minutes: HOLD_MINUTES,
        countAttempt: false,
        othersOf: "number",
        othersMinutes: HOLD_MINUTES
      });

      return "held";
    }

    if (result.kind === "retry") {
      report("warning", "retried", { cause: result.cause });
      await retry(tenantId, request, "number");

      return "retried";
    }

    if (result.kind === "failed" && result.reason === "refused") {
      report("error", "address_refused", {});
    }

    if (!(await renewLease(tenantId, request))) return "lost";

    let withdrawn = false;
    const handedOver = await callExtension(
      sql,
      {
        tenantId,
        key: request.receiver_key,
        timeoutMs: options.receiveTimeoutMs ?? RECEIVE_TIMEOUT_MS,
        beforeWork: async (tx) => {
          if (await holdForModule(tx, tenantId, request)) return;

          withdrawn = true;
          throw new WhatsappMediaWithdrawnError();
        }
      },
      (given) =>
        declared.receiver.receive({
          tenantId,
          requestId: request.id,
          reference: request.reference,
          result,
          ...given
        })
    );

    if (withdrawn) return "lost";

    if (!handedOver.ok) {
      report("error", "receiver_failed", { errorName: handedOver.errorName });

      if (request.attempts <= WHATSAPP_MEDIA_RETRY_MINUTES.length) {
        await retry(tenantId, request, "receiver");

        return "retried";
      }
    }

    const [status, reason] =
      result.kind === "failed"
        ? (["failed", result.reason] as const)
        : (["delivered", null] as const);

    return (await end(tenantId, request, status, reason)) ? status : "lost";
  };
}
