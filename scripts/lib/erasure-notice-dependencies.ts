/**
 * What the two scripts that send erasure notices share (Issue #2405): the switch, the
 * check of the hash ring, and the `email` adapter behind the port.
 */
import type {
  ErasureNoticeCounts,
  ErasureNoticeDependencies
} from "../../src/modules/data-lifecycle/application/erasure-notices";
import { resolveDataLifecycleConfig } from "../../src/modules/data-lifecycle/domain/data-lifecycle-config";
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
  if (!resolveDataLifecycleConfig().erasureNoticesEnabled) {
    console.warn(
      `${jobName}: ERASURE_NOTICES_ENABLED=false, so people are not told about the erasure of their data.`
    );

    return { mail: null };
  }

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

/** `queued:3,no_address:1`, or `0`. */
export function formatNoticeCounts(counts: ErasureNoticeCounts): string {
  return (
    Object.entries(counts)
      .map(([outcome, count]) => `${outcome}:${count}`)
      .join(",") || "0"
  );
}
