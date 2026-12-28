import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { fetchDraftVersion } from "../../../../modules/theming/application/theme-config-directory";
import { createPreviewSession } from "../../../../modules/theming/application/theme-preview-directory";
import {
  buildPreviewUrlToken,
  generatePreviewToken,
  hashPreviewToken,
  resolvePreviewTtlMinutes
} from "../../../../modules/theming/domain/preview-token";
import {
  THEMING_MODULE_KEY,
  THEMING_PREVIEW_ACTIVITY_CODE
} from "../../../../modules/theming/domain/theme-permissions";

/**
 * `POST /api/v1/theming/preview` (Issue #269, ADR-0029 §6) — mint a short-lived,
 * authorized, NON-INDEXABLE preview session for this tenant's current DRAFT theme
 * config. Returns the preview URL (`/theming/preview/{token}`) and its expiry; the
 * raw token is returned ONCE (only its hash is stored). ABAC-gated
 * (`theming.preview.create`), tenant-scoped, audited. Not idempotency-keyed —
 * each preview session is intentionally a distinct, disposable token.
 */
const PREVIEW_GUARD = {
  moduleKey: THEMING_MODULE_KEY,
  activityCode: THEMING_PREVIEW_ACTIVITY_CODE,
  action: "create" as const
};

type PreviewPrepared = { requestedTtl: unknown };

export const POST = defineTenantRoute<PreviewPrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: PREVIEW_GUARD,
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }
    const rawBody = bodyRead.value as { ttlMinutes?: unknown } | null;

    return { requestedTtl: rawBody?.ttlMinutes };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals, now }) => {
    const { requestedTtl } = prepared;

    if (
      requestedTtl !== undefined &&
      (typeof requestedTtl !== "number" ||
        !Number.isInteger(requestedTtl) ||
        requestedTtl < 1)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "ttlMinutes must be a positive integer."
      );
    }

    const ttlMinutes = resolvePreviewTtlMinutes(requestedTtl);
    const correlationId = locals.correlationId;

    const draft = await fetchDraftVersion(tx, tenantId);
    if (!draft) {
      return fail(
        400,
        "NO_DRAFT",
        "No draft theme config to preview — save a draft first."
      );
    }

    const rawToken = generatePreviewToken();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
    const session = await createPreviewSession(
      tx,
      tenantId,
      auth.context.tenantUserId,
      draft.id,
      hashPreviewToken(rawToken),
      expiresAt
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: THEMING_MODULE_KEY,
      action: "theming.preview.create",
      resourceType: "theming_preview_session",
      resourceId: session.id,
      severity: "info",
      message: "Theme preview session created.",
      attributes: {
        themeKey: draft.themeKey,
        expiresAt: expiresAt.toISOString()
      },
      correlationId
    });

    const urlToken = buildPreviewUrlToken(tenantId, rawToken);
    return ok({
      previewUrl: `/theming/preview/${urlToken}`,
      expiresAt: expiresAt.toISOString()
    });
  }
});
