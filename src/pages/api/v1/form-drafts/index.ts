import type { APIRoute } from "astro";

import { fail, ok } from "../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../lib/database/client";
import { withTenant } from "../../../../lib/database/tenant-context";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../modules/identity-access/application/access-guard";
import { hashSessionToken } from "../../../../lib/auth/session-token";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../modules/logging/application/audit-log";
import { decodeKeysetCursor } from "../../../../modules/_shared/keyset-pagination";
import { parseSearchTerm } from "../../../../modules/_shared/keyset-search";
import {
  createFormDraft,
  listFormDraftsPage
} from "../../../../modules/form-drafts/application/form-draft-directory";
import { validateCreateFormDraftInput } from "../../../../modules/form-drafts/domain/form-draft-validation";

const READ_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "read" as const
};

const CREATE_GUARD = {
  moduleKey: "form_drafts",
  activityCode: "draft",
  action: "create" as const
};

const VALID_STATUSES = new Set(["draft", "submitted", "abandoned", "expired"]);

/**
 * `GET /api/v1/form-drafts` (ported from awcms Issue #484) — list the caller's own tenant's
 * non-deleted drafts, optionally filtered by `moduleKey`/`wizardKey`/
 * `status` query params (e.g. a page resuming its own wizard queries
 * `?moduleKey=admin_examples&wizardKey=wizard_fixture&status=draft`).
 */
export const GET: APIRoute = async ({ request, cookies, url }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const statusParam = url.searchParams.get("status");

  if (statusParam && !VALID_STATUSES.has(statusParam)) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "status must be one of draft, submitted, abandoned, expired."
    );
  }

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      READ_GUARD
    );

    if (!auth.allowed) {
      return auth.denied;
    }

    // Issue #1727 — `q`, `limit` and `cursor` are validated AFTER the
    // authorization decision, so a caller who may not read drafts learns nothing
    // about this endpoint's query shape. A malformed cursor is a 400, never a
    // silent restart from the first page.
    const search = parseSearchTerm(url.searchParams.get("q"));
    if (!search.ok) {
      return fail(
        400,
        "VALIDATION_ERROR",
        search.reason === "too_long"
          ? "q must be at most 100 characters."
          : "q contains characters that are not allowed."
      );
    }

    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? undefined : Number(limitParam);
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 100)
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "limit must be an integer from 1 to 100."
      );
    }

    const cursorParam = url.searchParams.get("cursor");
    const cursor =
      cursorParam === null ? null : decodeKeysetCursor(cursorParam);
    if (cursorParam !== null && cursor === null) {
      return fail(400, "VALIDATION_ERROR", "cursor is not a valid cursor.");
    }

    const page = await listFormDraftsPage(tx, tenantId, {
      moduleKey: url.searchParams.get("moduleKey") ?? undefined,
      wizardKey: url.searchParams.get("wizardKey") ?? undefined,
      status:
        (statusParam as
          "draft" | "submitted" | "abandoned" | "expired" | null) ?? undefined,
      q: search.term,
      limit,
      cursor: cursor === null ? null : { direction: "after", cursor }
    });

    return ok({ drafts: page.drafts, nextCursor: page.nextCursor });
  });
};

/**
 * `POST /api/v1/form-drafts` — create a new draft. Not treated as high-risk
 * (no `Idempotency-Key` required): worst case for a network retry is one
 * extra low-value scratch row the caller can delete, not a domain-level
 * side effect — unlike `submit`, which really does need one (see
 * `[id]/submit.ts`).
 */
export const POST: APIRoute = async ({ request, cookies }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  const validation = validateCreateFormDraftInput(bodyRead.value);

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      CREATE_GUARD
    );

    if (!auth.allowed) {
      return auth.denied;
    }

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Form draft input is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const draft = await createFormDraft(
      tx,
      tenantId,
      auth.context.tenantUserId,
      input
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "form_drafts",
      action: "create",
      resourceType: "form_draft",
      resourceId: draft.id,
      severity: "info",
      message: `Form draft created for ${input.moduleKey}/${input.wizardKey}.`,
      attributes: {
        moduleKey: input.moduleKey,
        wizardKey: input.wizardKey,
        resourceType: input.resourceType
      }
    });

    return ok(draft);
  });
};
