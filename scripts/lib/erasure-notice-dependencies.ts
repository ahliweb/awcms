/**
 * What the two scripts that send erasure notices share (Issue #2405): the check of the
 * hash ring, the `email` adapter behind the port, and the warning about e-mail that is
 * switched off.
 */
import {
  totalNoticeCount,
  type ErasureNoticeCounts,
  type ErasureNoticeDependencies
} from "../../src/modules/data-lifecycle/application/erasure-notices";
import { createErasureNoticeMailAdapter } from "../../src/modules/email/application/erasure-notice-mail-adapter";
import { emailRecipientRingPreflightRefusal } from "../../src/modules/email/domain/email-recipient-ring-env";

/**
 * `null`: the job must not run. With e-mail on and no usable ring nobody can be told,
 * and an erasure must not count that as "cannot be told". The refusal is printed and
 * the exit code is set.
 */
export function erasureNoticeDependencies(
  jobName: string
): ErasureNoticeDependencies | null {
  const refusal = emailRecipientRingPreflightRefusal(jobName);

  if (refusal !== null) {
    console.error(refusal);
    process.exitCode = 1;

    return null;
  }

  return {
    mail: createErasureNoticeMailAdapter(
      process.env.EMAIL_ENABLED?.trim() === "true"
    )
  };
}

/**
 * The warning for a run in which no person was told and at least one of them only because
 * e-mail is off; `null` when that is not so.
 */
export function emailOffWarning(
  jobName: string,
  counts: readonly ErasureNoticeCounts[]
): string | null {
  const sum = (outcome: keyof ErasureNoticeCounts) =>
    counts.reduce((total, entry) => total + (entry[outcome] ?? 0), 0);
  const people =
    counts.reduce((total, entry) => total + totalNoticeCount(entry), 0) -
    sum("not_a_person");

  return people > 0 && sum("email_off") === people
    ? `${jobName}: WARNING: EMAIL_ENABLED is not "true", so none of the people of this run was told about the erasure of their data. It goes on without a notice.`
    : null;
}

/** `queued:3,no_address:1`, or `0`. */
export function formatNoticeCounts(counts: ErasureNoticeCounts): string {
  return (
    Object.entries(counts)
      .map(([outcome, count]) => `${outcome}:${count}`)
      .join(",") || "0"
  );
}
