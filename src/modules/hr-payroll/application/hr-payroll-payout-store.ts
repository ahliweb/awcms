/**
 * Payout accounts (Issue #959, ADR-0137; `docs/awcms/hr-payroll.md` section 7.1).
 *
 * Who may do what is also a trigger of `sql/1391`; the checks here answer with the
 * right status code. The account number is in clear only inside
 * `addPayoutAccount`, which hands SQL the ciphertext, the keyed hash and the mask.
 *
 * Every writer locks the employment first and the account second, so two writers
 * of one employment queue and do not wait for each other in a circle.
 */
import type { IdentifierRings } from "../../../lib/security/identifier-protection";
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  accountHashCandidates,
  matchesStoredAccount,
  protectAccountNumber,
  type StoredAccount
} from "../domain/hr-payroll-payout-account";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import {
  PAYOUT_SCHEMES,
  type PayoutAccountInput,
  type PayoutApprovalInput,
  type PayoutScheme
} from "../domain/hr-payroll-validation";
import { setPayrollActor, type PayrollActor } from "./hr-payroll-actor";
import {
  lockRevealsForApproval,
  PAYOUT_APPROVE_MISMATCH,
  PAYOUT_REVEALED
} from "./hr-payroll-payout-reveal-limit";

export const PAYOUT_ACCOUNT_PAGE_SIZE = 50;

export const PAYOUT_ACCOUNT_STATUSES = [
  "proposed",
  "approved",
  "retired"
] as const;
export type PayoutAccountStatus = (typeof PAYOUT_ACCOUNT_STATUSES)[number];

/** An account as every answer but the reveal shows it. */
export type MaskedPayoutAccount = {
  id: string;
  employmentId: string;
  payoutScheme: PayoutScheme;
  bankCode: string;
  holderName: string;
  accountMask: string;
  status: PayoutAccountStatus;
  proposedAt: string;
  proposedBy: string;
  approvedAt: string | null;
  approvedBy: string | null;
  retiredAt: string | null;
  retiredBy: string | null;
  retiredReasonCode: string | null;
};

type Row = {
  id: string;
  employment_id: string;
  payout_scheme: PayoutScheme;
  bank_code: string;
  holder_name: string;
  account_mask: string;
  status: PayoutAccountStatus;
  proposed_at: Date;
  proposed_by: string;
  approved_at: Date | null;
  approved_by: string | null;
  retired_at: Date | null;
  retired_by: string | null;
  retired_reason_code: string | null;
};

/** Never the ciphertext or the hash. */
const MASKED_COLUMNS = `a.id, a.employment_id, a.payout_scheme, a.bank_code,
  a.holder_name, a.account_mask, a.status, a.proposed_at, a.proposed_by,
  a.approved_at, a.approved_by, a.retired_at, a.retired_by,
  a.retired_reason_code`;

function toMasked(row: Row): MaskedPayoutAccount {
  return {
    id: row.id,
    employmentId: row.employment_id,
    payoutScheme: row.payout_scheme,
    bankCode: row.bank_code,
    holderName: row.holder_name,
    accountMask: row.account_mask,
    status: row.status,
    proposedAt: row.proposed_at.toISOString(),
    proposedBy: row.proposed_by,
    approvedAt: row.approved_at?.toISOString() ?? null,
    approvedBy: row.approved_by,
    retiredAt: row.retired_at?.toISOString() ?? null,
    retiredBy: row.retired_by,
    retiredReasonCode: row.retired_reason_code
  };
}

/** Newest first, keyset paginated, masked. */
export async function listPayoutAccounts(
  tx: Bun.SQL,
  tenantId: string,
  filters: { employmentId?: string; status?: PayoutAccountStatus },
  cursor?: KeysetCursor
): Promise<{
  payoutAccounts: MaskedPayoutAccount[];
  nextCursor: string | null;
}> {
  const employmentId = filters.employmentId ?? null;
  const status = filters.status ?? null;
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(MASKED_COLUMNS)},
           ${tx.unsafe(utcMicrosecondTextSql("a.proposed_at"))} AS cursor_at
    FROM awcms_hr_payout_accounts a
    WHERE a.tenant_id = ${tenantId}
      AND (${employmentId}::uuid IS NULL OR a.employment_id = ${employmentId}::uuid)
      AND (${status}::text IS NULL OR a.status = ${status}::text)
      AND (${cursorAt}::timestamptz IS NULL
           OR (a.proposed_at, a.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY a.proposed_at DESC, a.id DESC
    LIMIT ${PAYOUT_ACCOUNT_PAGE_SIZE}
  `) as (Row & { cursor_at: string })[];
  const last = rows[rows.length - 1];

  return {
    payoutAccounts: rows.map(toMasked),
    nextCursor:
      rows.length === PAYOUT_ACCOUNT_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

export type SealedPayoutAccount = StoredAccount & {
  id: string;
  employment_id: string;
  payout_scheme: PayoutScheme;
  bank_code: string;
};

/** One row as it is stored, for the reveal. Its caller audits what it opens. */
export async function getSealedPayoutAccount(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<SealedPayoutAccount | null> {
  const rows = (await tx`
    SELECT id, employment_id, payout_scheme, bank_code, account_ciphertext,
           account_hash, hash_key_id
    FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as SealedPayoutAccount[];

  return rows[0] ?? null;
}

export type PayoutAccountRefusal =
  | { outcome: "not_found" }
  | { outcome: "employment_not_found" }
  | { outcome: "employment_deleted" }
  | { outcome: "own_account" }
  | { outcome: "own_proposal" }
  /** The approver, under any login, has opened this number. */
  | { outcome: "revealed_by_approver" }
  /** The proposer or the approver is paid to this number as well. */
  | { outcome: "not_independent" }
  /** The number typed at the approval is not the one of the proposal. */
  | { outcome: "number_mismatch" }
  /** The hash of the row is under a key that is gone, so nothing can be compared. */
  | { outcome: "unreadable" }
  /** Another employee has or had the account and the approver has not said they saw it. */
  | { outcome: "shared_account" }
  | { outcome: "invalid_state"; status: PayoutAccountStatus };

/** `warning`, because each of these can redirect or stop somebody's pay. */
async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  event: "added" | "approved" | "retired",
  accountId: string,
  /** Ids, codes and flags. Never the number, its hash, its mask or a name. */
  attributes: Record<string, unknown>
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.payout_account.${event}`,
    resourceType: "payout_account",
    resourceId: accountId,
    severity: "warning",
    message: `Payout account ${event}.`,
    attributes,
    correlationId: actor.correlationId
  });
}

async function lockEmployment(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string,
  actorTenantUserId: string
): Promise<{ deleted: boolean; own: boolean } | null> {
  const rows = (await tx`
    SELECT e.deleted_at IS NOT NULL AS deleted,
           awcms_hr_payroll_is_payee(e.tenant_id, ${actorTenantUserId}::uuid, e.id) AS own
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId} AND e.id = ${employmentId}
    FOR NO KEY UPDATE
  `) as { deleted: boolean; own: boolean }[];

  return rows[0] ?? null;
}

async function retireLive(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string,
  status: "proposed" | "approved"
): Promise<string | null> {
  const rows = (await tx`
    UPDATE awcms_hr_payout_accounts
    SET status = 'retired', retired_reason_code = 'replaced'
    WHERE tenant_id = ${tenantId} AND employment_id = ${employmentId}
      AND status = ${status}
    RETURNING id
  `) as { id: string }[];

  return rows[0]?.id ?? null;
}

/**
 * Adds an account as a proposal. `ok` says that the request was taken and nothing
 * else. An account the employment already has makes no second row, an account of
 * somebody else is accepted, and the answer is the same as for a new one
 * (ADR-0137 section 3). The audit row can. An open proposal for another account is
 * retired rather than refused, because a refusal would tell them apart too. That
 * includes adding the account in force: whoever sends it wants it to stay.
 */
export async function addPayoutAccount(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  input: PayoutAccountInput,
  rings: IdentifierRings
): Promise<{ outcome: "ok" } | PayoutAccountRefusal> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const employment = await lockEmployment(
    tx,
    tenantId,
    input.employmentId,
    actor.actorTenantUserId
  );

  if (!employment) return { outcome: "employment_not_found" };
  if (employment.own) return { outcome: "own_account" };
  if (employment.deleted) return { outcome: "employment_deleted" };

  const candidates = accountHashCandidates(
    input.accountNumber,
    { tenantId, scheme: input.payoutScheme },
    rings
  );
  const same = (await tx`
    SELECT id, employment_id, status,
           status = 'approved' OR (bank_code = ${input.bankCode}
             AND holder_name = ${input.holderName}) AS settled
    FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId} AND status <> 'retired'
      AND account_hash = ANY(${tx.array(candidates, "text")})
  `) as {
    id: string;
    employment_id: string;
    status: PayoutAccountStatus;
    settled: boolean;
  }[];
  const own = same.filter((row) => row.employment_id === input.employmentId);
  // A proposal with a mistyped bank or holder is replaced below. An account in
  // force is not: its hash is unique for the employment, so it is retired first.
  const inForce = own.find((row) => row.status === "approved");
  const existing = inForce ?? own.find((row) => row.settled);
  const attributes = {
    employmentId: input.employmentId,
    alreadyOnEmployment: own.length > 0,
    // The same account on two employments is a known sign of payroll fraud. It is
    // recorded and does not block: couples share an account too.
    onAnotherEmployment: same.some(
      (row) => row.employment_id !== input.employmentId
    )
  };

  // Only the open proposal itself, sent again, stays open.
  const replaced =
    existing && !inForce
      ? null
      : await retireLive(tx, tenantId, input.employmentId, "proposed");

  if (replaced) {
    await audit(tx, tenantId, actor, "retired", replaced, {
      employmentId: input.employmentId,
      reasonCode: "replaced",
      wasInForce: false
    });
  }

  if (existing) {
    await audit(tx, tenantId, actor, "added", existing.id, attributes);

    return { outcome: "ok" };
  }

  const id = crypto.randomUUID();
  const stored = protectAccountNumber(
    input.accountNumber,
    { tenantId, rowId: id, scheme: input.payoutScheme },
    rings
  );

  await tx`
    INSERT INTO awcms_hr_payout_accounts
      (id, tenant_id, employment_id, payout_scheme, bank_code, holder_name,
       account_ciphertext, account_hash, hash_key_id, account_mask)
    VALUES (${id}, ${tenantId}, ${input.employmentId}, ${input.payoutScheme},
            ${input.bankCode}, ${input.holderName}, ${stored.account_ciphertext},
            ${stored.account_hash}, ${stored.hash_key_id}, ${stored.account_mask})
  `;
  await audit(tx, tenantId, actor, "added", id, attributes);

  return { outcome: "ok" };
}

type LockedAccount = {
  employmentId: string;
  status: PayoutAccountStatus;
  own: boolean;
  deleted: boolean;
  proposedIt: boolean;
  /** What the number typed at an approval is compared with. */
  sealed: {
    payout_scheme: PayoutScheme;
    account_hash: string;
    hash_key_id: string;
  };
  /** The person who added it is the one it pays: the employment was linked later. */
  proposerIsPaid: boolean;
  proposedBy: string;
};

async function lockAccount(
  tx: Bun.SQL,
  tenantId: string,
  id: string,
  actorTenantUserId: string
): Promise<LockedAccount | null> {
  // The employment of a row never changes, so it can be read before the lock.
  const found = (await tx`
    SELECT employment_id FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as { employment_id: string }[];

  if (!found[0]) return null;

  const employmentId = found[0].employment_id;
  const employment = await lockEmployment(
    tx,
    tenantId,
    employmentId,
    actorTenantUserId
  );
  const rows = (await tx`
    SELECT status, payout_scheme, account_hash, hash_key_id, proposed_by,
           awcms_hr_payroll_same_person(tenant_id, ${actorTenantUserId}::uuid, proposed_by) AS proposed_it,
           awcms_hr_payroll_is_payee(tenant_id, proposed_by, employment_id) AS proposer_is_paid
    FROM awcms_hr_payout_accounts
    WHERE tenant_id = ${tenantId} AND id = ${id}
    FOR UPDATE
  `) as (LockedAccount["sealed"] & {
    status: PayoutAccountStatus;
    proposed_it: boolean;
    proposer_is_paid: boolean;
    proposed_by: string;
  })[];

  return {
    sealed: rows[0]!,
    employmentId,
    status: rows[0]!.status,
    own: employment!.own,
    deleted: employment!.deleted,
    proposedIt: rows[0]!.proposed_it,
    proposerIsPaid: rows[0]!.proposer_is_paid,
    proposedBy: rows[0]!.proposed_by
  };
}

export type PayoutAccountDecision =
  { outcome: "ok"; account: MaskedPayoutAccount } | PayoutAccountRefusal;

/**
 * Whether another PERSON has, or had in force, an account with this number: a
 * retired row counts when it was approved, a withdrawn proposal does not. A second
 * employment of the same profile is not another employee. Only a boolean leaves
 * this query.
 */
async function anotherEmployeeHasIt(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string,
  candidates: string[]
): Promise<boolean> {
  const rows = (await tx`
    SELECT EXISTS (
      SELECT 1
      FROM awcms_hr_payout_accounts a
      JOIN awcms_hr_employments e
        ON e.tenant_id = a.tenant_id AND e.id = a.employment_id
      WHERE a.tenant_id = ${tenantId}
        AND (a.status <> 'retired' OR a.approved_at IS NOT NULL)
        AND a.account_hash = ANY(${tx.array(candidates, "text")})
        AND e.profile_id <> (
          SELECT profile_id FROM awcms_hr_employments
          WHERE tenant_id = ${tenantId} AND id = ${employmentId}
        )
    ) AS shared
  `) as { shared: boolean }[];

  return rows[0]!.shared;
}

const APPROVE_SHARED_UNCONFIRMED =
  "hr_payroll.payout_account.approve_shared_unconfirmed";
const APPROVE_AFTER_REVEAL = "hr_payroll.payout_account.approve_after_reveal";
const APPROVE_NOT_INDEPENDENT =
  "hr_payroll.payout_account.approve_not_independent";

/** A refused approval. Returned by the caller, not thrown, so the row stays. */
async function auditRefusedApproval(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  accountId: string,
  action: string,
  message: string,
  /** Ids and flags. Never a number. */
  attributes: Record<string, unknown>
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action,
    resourceType: "payout_account",
    resourceId: accountId,
    severity: "warning",
    message,
    attributes,
    correlationId: actor.correlationId
  });
}

/** Whether the approver, under any login, has revealed this row. */
async function approverRevealedRow(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  id: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND resource_type = 'payout_account'
        AND resource_id = ${id} AND action = ${PAYOUT_REVEALED}
        AND awcms_hr_payroll_same_person(
              tenant_id, ${actorTenantUserId}::uuid, actor_tenant_user_id)
    ) AS revealed_this_row
  `) as { revealed_this_row: boolean }[];

  return rows[0]!.revealed_this_row;
}

/**
 * The same for every row that has the number, retired ones too: adding it again
 * makes a new row. Asked only after the typed number matched, because it says that
 * two rows carry one number.
 */
async function approverRevealedNumber(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  candidates: string[]
): Promise<boolean> {
  const rows = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_audit_events ev
      WHERE ev.tenant_id = ${tenantId} AND ev.resource_type = 'payout_account'
        AND ev.action = ${PAYOUT_REVEALED}
        AND ev.resource_id IN (
          SELECT a.id::text FROM awcms_hr_payout_accounts a
          WHERE a.tenant_id = ${tenantId}
            AND a.account_hash = ANY(${tx.array(candidates, "text")})
        )
        AND awcms_hr_payroll_same_person(
              ev.tenant_id, ${actorTenantUserId}::uuid, ev.actor_tenant_user_id)
    ) AS revealed_this_number
  `) as { revealed_this_number: boolean }[];

  return rows[0]!.revealed_this_number;
}

/**
 * Whether the proposer or the approver is, or was, paid to this number through an
 * account of a DIFFERENT employee (live, or retired after it was in force). An employment is theirs when it pays them
 * (`awcms_hr_payroll_is_payee`) or when its linked login, now or last, is the same
 * person as theirs, so another login of theirs counts. Only booleans leave.
 */
async function decidersWithTheAccount(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string,
  candidates: string[],
  proposedBy: string,
  approverId: string
): Promise<{ proposer: boolean; approver: boolean }> {
  const rows = (await tx`
    SELECT
      COALESCE(bool_or(
        awcms_hr_payroll_is_payee(e.tenant_id, ${proposedBy}::uuid, e.id)
        OR awcms_hr_payroll_same_person(e.tenant_id, ${proposedBy}::uuid, e.tenant_user_id)
        OR awcms_hr_payroll_same_person(e.tenant_id, ${proposedBy}::uuid, e.last_tenant_user_id)
      ), false) AS proposer_has_it,
      COALESCE(bool_or(
        awcms_hr_payroll_is_payee(e.tenant_id, ${approverId}::uuid, e.id)
        OR awcms_hr_payroll_same_person(e.tenant_id, ${approverId}::uuid, e.tenant_user_id)
        OR awcms_hr_payroll_same_person(e.tenant_id, ${approverId}::uuid, e.last_tenant_user_id)
      ), false) AS approver_has_it
    FROM awcms_hr_payout_accounts a
    JOIN awcms_hr_employments e
      ON e.tenant_id = a.tenant_id AND e.id = a.employment_id
    WHERE a.tenant_id = ${tenantId}
        AND (a.status <> 'retired' OR a.approved_at IS NOT NULL)
      AND a.account_hash = ANY(${tx.array(candidates, "text")})
      AND e.profile_id <> (
        SELECT profile_id FROM awcms_hr_employments
        WHERE tenant_id = ${tenantId} AND id = ${employmentId}
      )
  `) as { proposer_has_it: boolean; approver_has_it: boolean }[];

  return {
    proposer: rows[0]!.proposer_has_it,
    approver: rows[0]!.approver_has_it
  };
}

/** Whether this login got the shared account warning for this row before. */
async function approverWasWarned(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  id: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND resource_type = 'payout_account'
        AND resource_id = ${id} AND action = ${APPROVE_SHARED_UNCONFIRMED}
        AND actor_tenant_user_id = ${actorTenantUserId}
    ) AS warned
  `) as { warned: boolean }[];

  return rows[0]!.warned;
}

/**
 * Puts a proposal in force and retires the account it replaces, together. The
 * approver types the number again; its caller has counted the wrong ones already
 * (`refuseApprovalOverLimit`). A refusal is returned, so its audit row stays.
 *
 * Refused for whoever has revealed the number, and when the proposer or the
 * approver is paid to it too (owner decisions, 1 January 2027). The second, and
 * the first for another row with the number, are asked after the typed number
 * matched: before that they would say what the number is or who else has it.
 */
export async function approvePayoutAccount(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  /** For the audit row: how the approver was checked. */
  stepUp: string,
  confirmation: PayoutApprovalInput,
  rings: IdentifierRings
): Promise<PayoutAccountDecision> {
  await setPayrollActor(tx, actor.actorTenantUserId);
  // Before any read: a reveal running now has committed, or waits for this one.
  await lockRevealsForApproval(tx, tenantId);

  const current = await lockAccount(tx, tenantId, id, actor.actorTenantUserId);

  if (!current) return { outcome: "not_found" };
  if (current.own) return { outcome: "own_account" };
  if (current.status !== "proposed") {
    return { outcome: "invalid_state", status: current.status };
  }
  if (current.proposedIt) return { outcome: "own_proposal" };
  if (current.proposerIsPaid) return { outcome: "own_account" };
  if (current.deleted) return { outcome: "employment_deleted" };

  const refuseRevealed = async (): Promise<PayoutAccountDecision> => {
    await auditRefusedApproval(
      tx,
      tenantId,
      actor,
      id,
      APPROVE_AFTER_REVEAL,
      "Approval refused: the approver has revealed the number.",
      { employmentId: current.employmentId }
    );

    return { outcome: "revealed_by_approver" };
  };

  if (await approverRevealedRow(tx, tenantId, actor.actorTenantUserId, id)) {
    return refuseRevealed();
  }

  // The number is compared last, so only somebody who may approve gets to guess.
  const matches = matchesStoredAccount(
    current.sealed,
    confirmation.accountNumber,
    tenantId,
    rings
  );

  if (!matches) {
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor.actorTenantUserId,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action:
        matches === null
          ? "hr_payroll.payout_account.approve_failed"
          : PAYOUT_APPROVE_MISMATCH,
      resourceType: "payout_account",
      resourceId: id,
      severity: "warning",
      message:
        matches === null
          ? "A stored payout account number could not be compared."
          : "The number typed at an approval did not match.",
      attributes: { employmentId: current.employmentId },
      correlationId: actor.correlationId
    });

    return { outcome: matches === null ? "unreadable" : "number_mismatch" };
  }

  const candidates = accountHashCandidates(
    confirmation.accountNumber,
    { tenantId, scheme: current.sealed.payout_scheme },
    rings
  );

  // A reveal shows the digits whatever the scheme of the row, so both are asked.
  if (
    await approverRevealedNumber(
      tx,
      tenantId,
      actor.actorTenantUserId,
      PAYOUT_SCHEMES.flatMap((scheme) =>
        accountHashCandidates(
          confirmation.accountNumber,
          { tenantId, scheme },
          rings
        )
      )
    )
  ) {
    return refuseRevealed();
  }

  const deciders = await decidersWithTheAccount(
    tx,
    tenantId,
    current.employmentId,
    candidates,
    current.proposedBy,
    actor.actorTenantUserId
  );

  // Before the shared account warning: an acknowledgement does not lift this.
  if (deciders.proposer || deciders.approver) {
    await auditRefusedApproval(
      tx,
      tenantId,
      actor,
      id,
      APPROVE_NOT_INDEPENDENT,
      "Approval refused: the proposer or the approver is paid to this account.",
      {
        employmentId: current.employmentId,
        proposerHasIt: deciders.proposer,
        approverHasIt: deciders.approver
      }
    );

    return { outcome: "not_independent" };
  }

  const onAnotherEmployee = await anotherEmployeeHasIt(
    tx,
    tenantId,
    current.employmentId,
    candidates
  );

  if (onAnotherEmployee && !confirmation.acknowledgeSharedAccount) {
    // Returned, not thrown, so this row stays: who was shown the warning.
    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: actor.actorTenantUserId,
      moduleKey: HR_PAYROLL_MODULE_KEY,
      action: APPROVE_SHARED_UNCONFIRMED,
      resourceType: "payout_account",
      resourceId: id,
      severity: "warning",
      message: "An approval waits: another employee has or had the account.",
      attributes: { employmentId: current.employmentId },
      correlationId: actor.correlationId
    });

    return { outcome: "shared_account" };
  }

  const warned = await approverWasWarned(
    tx,
    tenantId,
    actor.actorTenantUserId,
    id
  );
  const replaced = await retireLive(
    tx,
    tenantId,
    current.employmentId,
    "approved"
  );

  if (replaced) {
    await audit(tx, tenantId, actor, "retired", replaced, {
      employmentId: current.employmentId,
      reasonCode: "replaced",
      wasInForce: true
    });
  }

  const rows = (await tx`
    UPDATE awcms_hr_payout_accounts AS a SET status = 'approved'
    WHERE a.tenant_id = ${tenantId} AND a.id = ${id}
    RETURNING ${tx.unsafe(MASKED_COLUMNS)}
  `) as Row[];

  await audit(tx, tenantId, actor, "approved", id, {
    employmentId: current.employmentId,
    replacedAccountId: replaced,
    stepUp,
    onAnotherEmployee,
    sharedWarningGiven: warned
  });

  return { outcome: "ok", account: toMasked(rows[0]!) };
}

/**
 * Retires an account in force or withdraws a proposal, for good. One person can do
 * it: it sends no money anywhere, but it leaves the employment without an account.
 */
export async function retirePayoutAccount(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  id: string,
  reasonCode: string
): Promise<PayoutAccountDecision> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const current = await lockAccount(tx, tenantId, id, actor.actorTenantUserId);

  if (!current) return { outcome: "not_found" };
  if (current.own) return { outcome: "own_account" };
  if (current.status === "retired") {
    return { outcome: "invalid_state", status: current.status };
  }

  const rows = (await tx`
    UPDATE awcms_hr_payout_accounts AS a
    SET status = 'retired', retired_reason_code = ${reasonCode}
    WHERE a.tenant_id = ${tenantId} AND a.id = ${id}
    RETURNING ${tx.unsafe(MASKED_COLUMNS)}
  `) as Row[];

  await audit(tx, tenantId, actor, "retired", id, {
    employmentId: current.employmentId,
    reasonCode,
    wasInForce: current.status === "approved"
  });

  return { outcome: "ok", account: toMasked(rows[0]!) };
}
