/**
 * The notice before and after the automatic erasure of a profile that no account
 * owns (Issue #2405, ADR-0188).
 *
 * Who is told, when, and with which text is decided by `sql/1190`; that an erasure
 * waits for it is enforced by `sql/1191`. This file walks the list and carries the one
 * thing the database does not have: the keyed hash of the address.
 */
import type { ErasureNoticeMailPort } from "../../_shared/ports/erasure-notice-mail-port";
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import { recordAuditEvent } from "../../logging/application/audit-log";

export type ErasureNoticePhase = "before" | "after";

export type ErasureNoticeOutcome =
  | "queued"
  | "no_address"
  | "suppressed"
  | "email_off"
  | "tenant_inactive"
  /** The profile is an organization, so there is nobody to tell. */
  | "not_a_person";

/** `already_queued`: the mail of an earlier call stands, and this one queued none. */
export type RecordedErasureNotice = ErasureNoticeOutcome | "already_queued";

export type ErasureNoticeDependencies = { mail: ErasureNoticeMailPort };

export type ErasureNoticeCandidate = {
  profileId: string;
  identifierId: string | null;
  address: string | null;
  /** The notice before was queued, and in the `after` list its 72 hours are over. */
  told: boolean;
  person: boolean;
};

export async function listProfileErasureNoticeCandidates(
  tx: Bun.SQL,
  tenantId: string,
  phase: ErasureNoticePhase,
  limit: number
): Promise<ErasureNoticeCandidate[]> {
  // Before the list is read: a legal hold that starts now waits for this transaction,
  // so nobody is told about an erasure that the hold then stops.
  await lockTenantRetentionShared(tx, tenantId);

  const rows = (await tx`
    SELECT profile_id, identifier_id, address, told, person
    FROM awcms_profile_erasure_notice_candidates(${tenantId}, ${phase}, ${limit})
  `) as {
    profile_id: string;
    identifier_id: string | null;
    address: string | null;
    told: boolean;
    person: boolean;
  }[];

  return rows.map((row) => ({
    profileId: row.profile_id,
    identifierId: row.identifier_id,
    address: row.address,
    told: row.told,
    person: row.person
  }));
}

/** What the port says about an address, with the hash the queue stores. */
export async function checkNoticeAddress(
  tx: Bun.SQL,
  tenantId: string,
  address: string | null,
  { mail }: ErasureNoticeDependencies
): Promise<{ outcome: ErasureNoticeOutcome; addressHash: string | null }> {
  if (address === null) return { outcome: "no_address", addressHash: null };

  const answer = await mail.checkAddress(tx, tenantId, address);

  return {
    outcome: answer.outcome,
    addressHash: answer.outcome === "queued" ? answer.addressHash : null
  };
}

/** What was stored, or `null` when the database wrote nothing (not due any more, or changed meanwhile). */
export async function recordProfileErasureNotice(
  tx: Bun.SQL,
  tenantId: string,
  phase: ErasureNoticePhase,
  candidate: ErasureNoticeCandidate,
  dependencies: ErasureNoticeDependencies
): Promise<RecordedErasureNotice | null> {
  const { outcome, addressHash } = candidate.person
    ? await checkNoticeAddress(tx, tenantId, candidate.address, dependencies)
    : { outcome: "not_a_person" as const, addressHash: null };

  const rows = (await tx`
    SELECT awcms_record_profile_erasure_notice(
      ${tenantId}, ${candidate.profileId}, ${phase}, ${outcome},
      ${candidate.identifierId}, ${addressHash}
    ) AS outcome
  `) as { outcome: RecordedErasureNotice | null }[];

  return rows[0]?.outcome ?? null;
}

/** The words of the audit events: a profile without an account, or an account. */
export type ErasureNoticeSubject = "profile" | "account";

export type ErasureNoticeMailCleanup = {
  /** Still waiting to be sent, and no longer to be sent. */
  cancelled: number;
  /** Lost their address and variables. */
  cleared: number;
};

/** One audit row for the notice mails of erased people: counts, never an address. */
export async function auditNoticeMailCleanup(
  tx: Bun.SQL,
  tenantId: string,
  subject: ErasureNoticeSubject,
  { cancelled, cleared }: ErasureNoticeMailCleanup
): Promise<void> {
  if (cancelled + cleared === 0) return;

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "data_lifecycle",
    action: "erasure_notice_mail.cleared",
    resourceType: "email_message",
    severity: "info",
    message: `Notice mails of erased ${subject}s: ${cancelled} cancelled before they were sent, ${cleared} without their address now.`,
    attributes: { cancelled, cleared }
  });
}

/**
 * Cleans up the notice mails of people who are erased: cancels a notice before that still
 * waits and any notice that still waits 7 days after the erasure, then overwrites address
 * and variables of every mail with its final state. Both jobs call it, the sweep in the
 * transaction that erases. A mail in the hands of a dispatcher is left for the next run.
 * A legal hold on the mail keeps the text: {@link listProfileErasureNoticeCandidates} took
 * its lock in this transaction.
 */
export async function clearErasureNoticeMail(
  tx: Bun.SQL,
  tenantId: string,
  limit: number
): Promise<ErasureNoticeMailCleanup> {
  const rows = (await tx`
    SELECT cancelled, cleared
    FROM awcms_clear_erasure_notice_mail(${tenantId}, ${limit})
  `) as ErasureNoticeMailCleanup[];
  const { cancelled, cleared } = rows[0]!;

  await auditNoticeMailCleanup(tx, tenantId, "profile", { cancelled, cleared });

  return { cancelled, cleared };
}

/** How many people got a notice and how many could not be told, by reason. Counts only. */
export type ErasureNoticeCounts = Partial<
  Record<RecordedErasureNotice, number>
>;

export function addNoticeCount(
  counts: ErasureNoticeCounts,
  outcome: RecordedErasureNotice
): void {
  counts[outcome] = (counts[outcome] ?? 0) + 1;
}

export function mergeNoticeCounts(
  into: ErasureNoticeCounts,
  from: ErasureNoticeCounts
): void {
  for (const [outcome, count] of Object.entries(from)) {
    const key = outcome as RecordedErasureNotice;
    into[key] = (into[key] ?? 0) + count;
  }
}

/** One audit row for what a pass recorded: counts, never a name or an address. */
export async function auditNoticeCounts(
  tx: Bun.SQL,
  tenantId: string,
  before: ErasureNoticeCounts,
  after: ErasureNoticeCounts,
  subject: ErasureNoticeSubject = "profile"
): Promise<void> {
  const total = totalNoticeCount(before) + totalNoticeCount(after);

  if (total === 0) return;

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "data_lifecycle",
    action: `${subject}_erasure_notice.recorded`,
    resourceType: subject === "account" ? "tenant_user" : "profile",
    severity: "info",
    message: `${total} notice(s) about the automatic erasure of ${subject === "account" ? "an account" : "a profile"} were recorded.`,
    attributes: { before, after }
  });
}

export function totalNoticeCount(counts: ErasureNoticeCounts): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}
