/**
 * Legal hold service (ported from awcms-micro Issue #745, ADR-0037). Thin
 * persistence + audit wrapper around `domain/legal-hold.ts`'s pure rules —
 * every write here is audited `critical` ("audit" is an explicit legal-hold
 * requirement, and both create/release are high-risk actions).
 *
 * Not-found / invalid-state convention: a write against a hold that doesn't
 * exist (or, for release, isn't `active`) returns a discriminated-union failure
 * rather than throwing — the caller (API route) maps that to the appropriate
 * HTTP status. Column lists are spelled out per-query (not composed via
 * `tx.unsafe()` inside a tagged template — that method is for building a whole
 * raw SQL STRING, it does not compose as an interpolated fragment inside
 * `` tx`...` ``), the same convention every other repository file in this repo
 * follows.
 */
import {
  lockTenantRetentionExclusive,
  lockTenantRetentionShared
} from "../../../lib/database/tenant-retention-lock";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  validateCreateLegalHoldInput,
  validateReleaseLegalHoldInput,
  type CreateLegalHoldInput,
  type LegalHoldRecord,
  type LegalHoldValidationError,
  type ReleaseLegalHoldInput
} from "../domain/legal-hold";
import { DATA_LIFECYCLE_MODULE_KEY } from "../domain/data-lifecycle-permissions";
import {
  collectAllLifecycleDescriptorKeys,
  collectHoldableLifecycleDescriptorKeys
} from "../domain/infrastructure-lifecycle-registry";
import { listModules } from "../../index";

export type LegalHoldRow = {
  id: string;
  tenantId: string;
  descriptorKey: string | null;
  scopeDescription: string;
  reason: string;
  authorityReference: string;
  authorityMetadata: Record<string, unknown>;
  status: "active" | "released";
  startsAt: Date;
  endsAt: Date | null;
  requestedBy: string;
  approvedBy: string | null;
  approvedAt: Date | null;
  releasedBy: string | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type LegalHoldDbRow = {
  id: string;
  tenant_id: string;
  descriptor_key: string | null;
  scope_description: string;
  reason: string;
  authority_reference: string;
  authority_metadata: Record<string, unknown>;
  status: "active" | "released";
  starts_at: Date;
  ends_at: Date | null;
  requested_by: string;
  approved_by: string | null;
  approved_at: Date | null;
  released_by: string | null;
  released_at: Date | null;
  release_reason: string | null;
  created_at: Date;
  updated_at: Date;
};

function toRow(row: LegalHoldDbRow): LegalHoldRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    descriptorKey: row.descriptor_key,
    scopeDescription: row.scope_description,
    reason: row.reason,
    authorityReference: row.authority_reference,
    authorityMetadata: row.authority_metadata,
    status: row.status,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    requestedBy: row.requested_by,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    releasedBy: row.released_by,
    releasedAt: row.released_at,
    releaseReason: row.release_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Thrown by `createLegalHold` when it could not take the tenant's EXCLUSIVE
 * retention lock in time (SQLSTATE 57014 `statement_timeout`, or 55P03 /
 * 40P01): a retention sweep batch of the tenant is still running, or one is
 * queued behind it. The hold was NOT created, and the transaction rolls back,
 * so a retry with the same `Idempotency-Key` is safe. The route answers
 * `503 LEGAL_HOLD_RETENTION_BUSY` + `Retry-After` for it.
 */
export class LegalHoldLockTimeoutError extends Error {
  readonly code = "LEGAL_HOLD_RETENTION_BUSY";

  constructor() {
    super(
      "A retention sweep of this tenant is in progress; the legal hold was not created."
    );
    this.name = "LegalHoldLockTimeoutError";
  }
}

/** `Retry-After` (seconds) for `LegalHoldLockTimeoutError`: a sweep batch is bounded to seconds. */
export const LEGAL_HOLD_RETENTION_BUSY_RETRY_AFTER_SECONDS = 5;

const LOCK_WAIT_SQLSTATES = new Set(["57014", "55P03", "40P01"]);

/** True for the Postgres errors a lock wait can end in. Exported for the unit test. */
export function isLockWaitFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    LOCK_WAIT_SQLSTATES.has(String((error as { errno?: unknown }).errno))
  );
}

export type CreateLegalHoldResult =
  | { ok: true; hold: LegalHoldRow }
  | { ok: false; errors: LegalHoldValidationError[] };

export async function createLegalHold(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  input: CreateLegalHoldInput,
  correlationId?: string
): Promise<CreateLegalHoldResult> {
  // A non-null `descriptorKey` must name a currently-registered lifecycle
  // descriptor — otherwise the hold is "active" yet guards nothing (the purge
  // paths match on the exact key), so an operator typo would silently leave the
  // data purgeable. Validated against the live code-declared registry.
  // BOTH registries (ADR-0076). An infrastructure descriptor declaring
  // `legalHold.applicable: true` that no hold could name would be a claim with
  // no way to exercise it.
  // A global table that takes no hold is refused too: a hold is per tenant, so
  // one that named it would protect nothing either (Issue #1397).
  const modules = listModules();
  const validDescriptorKeys = collectAllLifecycleDescriptorKeys(modules);
  const holdable = new Set(collectHoldableLifecycleDescriptorKeys(modules));
  const errors = validateCreateLegalHoldInput(
    input,
    validDescriptorKeys,
    validDescriptorKeys.filter((key) => !holdable.has(key))
  );
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Issue #1938: wait for every in-flight retention sweep batch of this tenant
  // (they hold the SHARED form from their hold check through their DELETE or
  // UPDATE) and block new ones until this transaction commits. After that every
  // new batch reads this hold; a batch that was already running finished
  // before the hold existed. Taken before the INSERT and held to COMMIT (the
  // advisory lock is transaction-scoped), so the hold row and the lock release
  // together. See `src/lib/database/tenant-retention-lock.ts`.
  try {
    await lockTenantRetentionExclusive(tx, tenantId);
  } catch (error) {
    // The wait ended in a timeout or a deadlock: report it as a retryable
    // refusal instead of an anonymous 500. Anything else is a real failure.
    if (isLockWaitFailure(error)) {
      throw new LegalHoldLockTimeoutError();
    }

    throw error;
  }

  const rows = (await tx`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference,
       authority_metadata, status, ends_at, requested_by, approved_by, approved_at)
    VALUES (
      ${tenantId}, ${input.descriptorKey}, ${input.scopeDescription}, ${input.reason},
      ${input.authorityReference}, '{}'::jsonb, 'active', ${input.endsAt},
      ${actorTenantUserId}, ${actorTenantUserId}, now()
    )
    RETURNING id, tenant_id, descriptor_key, scope_description, reason, authority_reference,
      authority_metadata, status, starts_at, ends_at, requested_by, approved_by,
      approved_at, released_by, released_at, release_reason, created_at, updated_at
  `) as LegalHoldDbRow[];

  const hold = toRow(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: DATA_LIFECYCLE_MODULE_KEY,
    action: "create",
    resourceType: "legal_hold",
    resourceId: hold.id,
    severity: "critical",
    message: `Legal hold created${hold.descriptorKey ? ` for descriptor "${hold.descriptorKey}"` : " (tenant-wide)"}.`,
    attributes: {
      descriptorKey: hold.descriptorKey,
      authorityReference: hold.authorityReference
    },
    correlationId
  });

  return { ok: true, hold };
}

export type ReleaseLegalHoldResult =
  | { ok: true; hold: LegalHoldRow }
  | { ok: false; reason: "not_found" | "already_released" }
  | { ok: false; reason: "validation"; errors: LegalHoldValidationError[] };

export async function releaseLegalHold(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  holdId: string,
  input: ReleaseLegalHoldInput,
  correlationId?: string
): Promise<ReleaseLegalHoldResult> {
  const errors = validateReleaseLegalHoldInput(input);
  if (errors.length > 0) {
    return { ok: false, reason: "validation", errors };
  }

  const existingRows = (await tx`
    SELECT id, status
    FROM awcms_data_lifecycle_legal_holds
    WHERE tenant_id = ${tenantId} AND id = ${holdId}
  `) as { id: string; status: "active" | "released" }[];

  const existing = existingRows[0];
  if (!existing) {
    return { ok: false, reason: "not_found" };
  }
  if (existing.status !== "active") {
    return { ok: false, reason: "already_released" };
  }

  const rows = (await tx`
    UPDATE awcms_data_lifecycle_legal_holds
    SET status = 'released', released_by = ${actorTenantUserId}, released_at = now(),
        release_reason = ${input.releaseReason}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${holdId} AND status = 'active'
    RETURNING id, tenant_id, descriptor_key, scope_description, reason, authority_reference,
      authority_metadata, status, starts_at, ends_at, requested_by, approved_by,
      approved_at, released_by, released_at, release_reason, created_at, updated_at
  `) as LegalHoldDbRow[];

  if (!rows[0]) {
    // Lost a race against a concurrent release between the SELECT and UPDATE
    // above — report the same outcome a sequential caller would have seen,
    // rather than a confusing empty success.
    return { ok: false, reason: "already_released" };
  }

  const hold = toRow(rows[0]);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: DATA_LIFECYCLE_MODULE_KEY,
    action: "release",
    resourceType: "legal_hold",
    resourceId: hold.id,
    severity: "critical",
    message: `Legal hold released${hold.descriptorKey ? ` for descriptor "${hold.descriptorKey}"` : " (tenant-wide)"}.`,
    attributes: {
      descriptorKey: hold.descriptorKey,
      releaseReason: hold.releaseReason
    },
    correlationId
  });

  return { ok: true, hold };
}

export type ListLegalHoldsFilter = {
  status?: "active" | "released";
  descriptorKey?: string;
};

/** `LIMIT 200`, newest first — bounded-list convention, no cursor pagination for what is expected to be a low-volume compliance record. */
export async function listLegalHolds(
  tx: Bun.SQL,
  tenantId: string,
  filter: ListLegalHoldsFilter = {}
): Promise<LegalHoldRow[]> {
  const rows = (await tx`
    SELECT id, tenant_id, descriptor_key, scope_description, reason, authority_reference,
      authority_metadata, status, starts_at, ends_at, requested_by, approved_by,
      approved_at, released_by, released_at, release_reason, created_at, updated_at
    FROM awcms_data_lifecycle_legal_holds
    WHERE tenant_id = ${tenantId}
      AND (${filter.status ?? null}::text IS NULL OR status = ${filter.status ?? null})
      AND (
        ${filter.descriptorKey ?? null}::text IS NULL
        OR descriptor_key = ${filter.descriptorKey ?? null}
        OR descriptor_key IS NULL
      )
    ORDER BY created_at DESC
    LIMIT 200
  `) as LegalHoldDbRow[];

  return rows.map(toRow);
}

/** Fetches every currently-`active` hold for the tenant, in the shape `domain/legal-hold.ts`'s `evaluateLegalHoldForDescriptor` expects — used by the dry-run planner and the archive/purge job, both of which must check EVERY registered descriptor against the SAME hold set within one run. */
export async function fetchActiveLegalHoldsForPlanning(
  tx: Bun.SQL,
  tenantId: string
): Promise<LegalHoldRecord[]> {
  const rows = (await tx`
    SELECT id, tenant_id, descriptor_key, status
    FROM awcms_data_lifecycle_legal_holds
    WHERE tenant_id = ${tenantId} AND status = 'active'
  `) as {
    id: string;
    tenant_id: string;
    descriptor_key: string | null;
    status: "active" | "released";
  }[];

  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    descriptorKey: row.descriptor_key,
    status: row.status
  }));
}

/**
 * The retention-sweep form of `fetchActiveLegalHoldsForPlanning` (Issue #1938):
 * takes the tenant's SHARED retention lock FIRST, then reads the active holds,
 * so the answer stays true until the calling transaction ends. Every sweep that
 * deletes or anonymizes on the strength of this answer must run its mutating
 * statement in the SAME transaction, after this call: the lock is released at
 * COMMIT/ROLLBACK, and a hold created after that is simply seen by the next
 * batch. `createLegalHold` takes the EXCLUSIVE form, so it cannot commit
 * between this read and that mutation.
 *
 * The lock is a separate statement ahead of the read on purpose: under READ
 * COMMITTED the read then takes a fresh snapshot after the lock was granted,
 * so a hold committed while this call waited is visible.
 *
 * `fetchActiveLegalHoldsForPlanning` stays lock-free for read-only planning
 * (the dry-run API and the delegated-descriptor snapshot), which decides
 * nothing irreversible.
 */
export async function fetchActiveLegalHoldsForSweep(
  tx: Bun.SQL,
  tenantId: string
): Promise<LegalHoldRecord[]> {
  await lockTenantRetentionShared(tx, tenantId);

  return fetchActiveLegalHoldsForPlanning(tx, tenantId);
}
