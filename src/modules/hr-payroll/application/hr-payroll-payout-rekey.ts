/**
 * Moves the stored accounts of one tenant to the first key of both rings (Issue
 * #959, ADR-0137 section 2). An old key may leave a ring only when no row and no
 * retained backup needs it; `security:readiness` counts the rows of every tenant.
 *
 * It is behind a route and not a job: the switch that keeps payroll off (Issue
 * #1449) sits in the authorization chokepoint, which a job does not pass, and only
 * `awcms_app` may hold a privilege on a payroll table. So a person of each tenant
 * starts it. Calling it again is harmless.
 *
 * The number is decrypted, compared with the row's own hash and encrypted again; it
 * stays in memory. What leaves is counts.
 */
import type { IdentifierRings } from "../../../lib/security/identifier-protection";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  planAccountRekey,
  type StoredAccount
} from "../domain/hr-payroll-payout-account";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import type { PayoutScheme } from "../domain/hr-payroll-validation";
import { setPayrollActor, type PayrollActor } from "./hr-payroll-actor";

/** Rows per call, so one call stays short. */
export const PAYOUT_REKEY_BATCH = 200;

export type PayoutRekeyResult = {
  rekeyed: number;
  /** Left as they are: the row does not decrypt, or its hash is of another number. */
  unreadable: number;
  /** Left as they are: another live row of the employment already has this account. */
  duplicate: number;
  /** Rows of the tenant that still need an old key after this call. */
  remaining: number;
  /** Send it as `after` for the next batch; `null` when this pass is over. */
  next: string | null;
};

export async function rekeyPayoutAccounts(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  rings: IdentifierRings,
  after: string | null
): Promise<PayoutRekeyResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const encryptionKeyId = rings.encryption.keys[0]!.id;
  const hashKeyId = rings.hash.keys[0]!.id;
  // SKIP LOCKED: a row somebody is changing now is left for the next call, so this
  // never waits while it holds other rows.
  const rows = (await tx`
    SELECT id, employment_id, status, payout_scheme, account_ciphertext,
           account_hash, hash_key_id
    FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId}
      AND (split_part(account_ciphertext, ':', 2) <> ${encryptionKeyId}
           OR hash_key_id <> ${hashKeyId})
      AND (${after}::uuid IS NULL OR id > ${after}::uuid)
    ORDER BY id
    LIMIT ${PAYOUT_REKEY_BATCH}
    FOR UPDATE SKIP LOCKED
  `) as (StoredAccount & {
    id: string;
    employment_id: string;
    status: string;
    payout_scheme: PayoutScheme;
  })[];
  const counts = { rekeyed: 0, unreadable: 0, duplicate: 0 };

  for (const row of rows) {
    const plan = planAccountRekey(row, tenantId, rings);

    if (plan.outcome !== "rekey") {
      if (plan.outcome === "unreadable") counts.unreadable += 1;
      continue;
    }

    // The unique index would stop the whole batch, so it is asked first.
    const written = (await tx`
      UPDATE awcms_hr_payout_accounts AS a
      SET account_ciphertext = ${plan.stored.account_ciphertext},
          account_hash = ${plan.stored.account_hash},
          hash_key_id = ${plan.stored.hash_key_id}
      WHERE a.tenant_id = ${tenantId} AND a.id = ${row.id}
        AND (a.status = 'retired' OR NOT EXISTS (
          SELECT 1 FROM awcms_hr_payout_accounts o
          WHERE o.tenant_id = a.tenant_id AND o.employment_id = a.employment_id
            AND o.id <> a.id AND o.status <> 'retired'
            AND o.account_hash = ${plan.stored.account_hash}
        ))
      RETURNING a.id
    `) as unknown[];

    counts[written.length > 0 ? "rekeyed" : "duplicate"] += 1;
  }

  const left = (await tx`
    SELECT count(*)::int AS rows FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId}
      AND (split_part(account_ciphertext, ':', 2) <> ${encryptionKeyId}
           OR hash_key_id <> ${hashKeyId})
  `) as { rows: number }[];
  const result: PayoutRekeyResult = {
    ...counts,
    remaining: left[0]!.rows,
    next: rows.length === PAYOUT_REKEY_BATCH ? rows[rows.length - 1]!.id : null
  };

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.payout_account.rekeyed",
    resourceType: "payout_account",
    severity: "warning",
    message: "Stored payout accounts were moved to the active key.",
    attributes: { ...counts, remaining: result.remaining },
    correlationId: actor.correlationId
  });

  return result;
}
