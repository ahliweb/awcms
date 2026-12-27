import {
  fail,
  jsonResponse,
  ok
} from "../../../../modules/_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../modules/_shared/idempotency";
import {
  defineTenantRoute,
  type TenantRouteHandlerContext
} from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  listMetaTemplateIdentities,
  removeMetaTemplateIdentity,
  setMetaTemplateIdentity
} from "../../../../modules/whatsapp-delivery/application/whatsapp-meta-template-identities";
import {
  validateMetaTemplateIdentity,
  validateMetaTemplateIdentityTarget
} from "../../../../modules/whatsapp-delivery/domain/whatsapp-validation";
import { loadSenderAccess } from "../../../../modules/whatsapp-delivery/infrastructure/channel-account-access-loader";

const READ_GUARD = {
  moduleKey: "whatsapp_delivery",
  activityCode: "meta_templates",
  action: "read"
} as const;
const CONFIGURE_GUARD = {
  moduleKey: "whatsapp_delivery",
  activityCode: "meta_templates",
  action: "configure"
} as const;

/**
 * `GET /api/v1/whatsapp/meta-template-identities` (Issue #2254): the name each
 * template has at Meta, per WABA, where it differs from the one its module
 * declares. Each row says what is recorded for that name and whether it can be
 * sent. Only WABA accounts the caller may see; default-deny when the channel
 * module cannot be loaded.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async (context) => {
    const access = await loadSenderAccess();

    if (!access) return fail(403, "ACCESS_DENIED", "Access denied.");

    const rows = await listMetaTemplateIdentities(context.tx, context.tenantId);
    const seen = new Map<string, boolean>();
    const items = [];

    for (const item of rows.items) {
      let visible = seen.get(item.containerAccountId);

      if (visible === undefined) {
        visible = await access.canUseWabaState(
          context,
          READ_GUARD,
          item.containerAccountId,
          "viewer"
        );
        seen.set(item.containerAccountId, visible);
      }

      if (visible) items.push(item);
    }

    return ok({ items, itemsTruncated: rows.truncated });
  }
});

type Prepared = { payload: unknown; idempotencyKey: string };

function idempotencyKeyOf(request: Request): string | Response {
  const key = request.headers.get("idempotency-key");

  return key && key.length <= 255
    ? key
    : fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required (at most 255 characters)."
      );
}

const containerRefused = () =>
  fail(
    422,
    "CONTAINER_NOT_FOUND",
    "containerAccountId must be a live WABA account of this tenant that you operate."
  );

/**
 * What both writes share: the caller must operate the WABA, a repeated key
 * answers as the first time, and a change is audited.
 */
async function change(
  context: TenantRouteHandlerContext<Prepared>,
  scope: string,
  target: { containerAccountId: string; templateKey: string },
  run: (actor: string) => Promise<
    | Response
    | {
        data: unknown;
        audit: {
          action: string;
          message: string;
          attributes: Record<string, unknown>;
        } | null;
      }
  >
): Promise<Response> {
  const { tx, tenantId, auth, prepared, locals } = context;
  const access = await loadSenderAccess();

  if (!access) return fail(403, "ACCESS_DENIED", "Access denied.");

  if (
    !(await access.canUseWabaState(
      context,
      CONFIGURE_GUARD,
      target.containerAccountId,
      "operator"
    ))
  ) {
    return containerRefused();
  }

  const actor = auth.context.tenantUserId;
  const requestHash = computeRequestHash({ actor, request: target });
  const existing = await findIdempotencyRecord(
    tx,
    tenantId,
    scope,
    prepared.idempotencyKey,
    userIdempotencyActor(actor)
  );

  if (existing) {
    return existing.requestHash === requestHash
      ? jsonResponse(existing.responseBody, { status: existing.responseStatus })
      : fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
  }

  const result = await run(actor);

  if (result instanceof Response) return result;

  if (result.audit) {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor,
      moduleKey: "whatsapp_delivery",
      resourceType: "whatsapp_meta_template_identity",
      resourceId: target.templateKey,
      severity: "warning",
      ...result.audit,
      correlationId: locals.correlationId
    });
  }

  const body = { success: true as const, data: result.data, meta: {} };

  await saveIdempotencyRecord(
    tx,
    tenantId,
    scope,
    prepared.idempotencyKey,
    userIdempotencyActor(actor),
    requestHash,
    200,
    body
  );

  return jsonResponse(body, { status: 200 });
}

/**
 * `PUT /api/v1/whatsapp/meta-template-identities` (Issue #2254): the name and
 * language ONE template has at Meta on ONE WABA. HIGH-RISK (it chooses the text
 * people get): `meta_templates.configure`, the `operator` assignment on the WABA
 * account, `Idempotency-Key`, audited at `warning`. It approves nothing: until
 * the name is recorded as approved, nothing goes out with that template.
 */
export const PUT = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = idempotencyKeyOf(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const read = await readJsonBody(request);

    if (read.tooLarge) return bodyTooLargeResponse(read.limitBytes);

    if (read.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    return { payload: read.value, idempotencyKey };
  },
  authorize: CONFIGURE_GUARD,
  handler: async (context) => {
    const validation = validateMetaTemplateIdentity(context.prepared.payload);

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Meta template identity is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    return change(
      context,
      "whatsapp_meta_template_identity_set",
      input,
      async (actor) => {
        const result = await setMetaTemplateIdentity(
          context.tx,
          context.tenantId,
          actor,
          input
        );

        switch (result.outcome) {
          case "container_not_found":
            return containerRefused();
          case "template_unknown":
            return fail(
              422,
              "TEMPLATE_UNKNOWN",
              "templateKey is not a registered WhatsApp template."
            );
          case "template_not_supported":
            return fail(
              422,
              "TEMPLATE_NOT_SUPPORTED",
              "This template cannot be a Meta template: it carries a file or multi-line text, or it is a code template without exactly one secret variable."
            );
          case "set":
            return {
              data: result.identity,
              audit: {
                action: "whatsapp_meta_template_identity.set",
                message: "The Meta name of a WhatsApp template was set.",
                attributes: {
                  containerAccountId: input.containerAccountId,
                  templateKey: input.templateKey,
                  templateName: input.name,
                  language: input.language,
                  previousName: result.previous?.name ?? null,
                  previousLanguage: result.previous?.language ?? null
                }
              }
            };
        }
      }
    );
  }
});

/**
 * `DELETE /api/v1/whatsapp/meta-template-identities?containerAccountId=&templateKey=`
 * (Issue #2254): back to the name the module declares. Same rules as `PUT`. A
 * template without a row answers `removed: false`.
 */
export const DELETE = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ request, url }) => {
    const idempotencyKey = idempotencyKeyOf(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const query = [...url.searchParams];
    const payload = Object.fromEntries(query);

    return Object.keys(payload).length === query.length
      ? { payload, idempotencyKey }
      : fail(
          400,
          "VALIDATION_ERROR",
          "Each query parameter may be given once."
        );
  },
  authorize: CONFIGURE_GUARD,
  handler: async (context) => {
    const validation = validateMetaTemplateIdentityTarget(
      context.prepared.payload
    );

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "The query is invalid.",
        {},
        validation.errors
      );
    }

    const target = validation.value;

    return change(
      context,
      "whatsapp_meta_template_identity_remove",
      target,
      async () => {
        const result = await removeMetaTemplateIdentity(
          context.tx,
          context.tenantId,
          target
        );

        if (result.outcome === "container_not_found") return containerRefused();

        return {
          data: { ...target, removed: result.previous !== null },
          audit: result.previous && {
            action: "whatsapp_meta_template_identity.remove",
            message: "The Meta name of a WhatsApp template was removed.",
            attributes: {
              ...target,
              previousName: result.previous.name,
              previousLanguage: result.previous.language
            }
          }
        };
      }
    );
  }
});
