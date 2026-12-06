/**
 * Pure rules of the social-publishing screens (Issue #1634, ADR-0157): which
 * control a publication or a job may show, and the exact request body each
 * control sends. No database, no network; unit-tested without rendering.
 *
 * The controls only MIRROR what the endpoints decide (the endpoint stays the
 * authority and answers a closed `409`/`403` code the screen maps to one
 * sentence); showing a control that the server would refuse is a convenience
 * lost, never a hole. Hiding one that it would accept is the failure these
 * rules are pinned against.
 */

export type PublicationFacts = {
  state: string;
  createdBy: string | null;
};

export type JobFacts = { status: string };

/** A publication that is waiting for a person. */
export function awaitsApproval(publication: PublicationFacts): boolean {
  return publication.state === "pending_approval";
}

/**
 * Maker and checker: the creator of a publication may not approve it
 * (`403 SELF_APPROVAL_FORBIDDEN`). An article event has no human creator
 * (`createdBy` null), so anyone holding the permission may.
 */
export function isOwnPublication(
  publication: PublicationFacts,
  me: string
): boolean {
  return publication.createdBy !== null && publication.createdBy === me;
}

/** Cancel is open until a publication is cancelled or refused; a published job is never touched by it. */
export function canCancelPublication(publication: PublicationFacts): boolean {
  return (
    publication.state === "pending_approval" || publication.state === "ready"
  );
}

/**
 * The schedule can change only while no job has left the queue
 * (`409 ALREADY_DISPATCHED`): every job is `queued` or `cancelled`.
 */
export function canSchedulePublication(
  publication: PublicationFacts,
  jobs: readonly JobFacts[]
): boolean {
  return (
    canCancelPublication(publication) &&
    jobs.every((job) => job.status === "queued" || job.status === "cancelled")
  );
}

/** A retry moves one `failed` or `needs_reconciliation` job of an approved publication. */
export function canRetryJob(
  publication: PublicationFacts,
  job: JobFacts
): boolean {
  return (
    publication.state === "ready" &&
    (job.status === "failed" || job.status === "needs_reconciliation")
  );
}

/** A job whose outcome is unknown is retried only on the operator's explicit statement. */
export function retryNeedsConfirmation(job: JobFacts): boolean {
  return job.status === "needs_reconciliation";
}

export function retryBody(confirmUnknownOutcome: boolean): {
  confirmPossiblyPublished?: true;
} {
  return confirmUnknownOutcome ? { confirmPossiblyPublished: true } : {};
}

export function cancelBody(reason: string): { reason?: string } {
  const trimmed = reason.trim();

  return trimmed === "" ? {} : { reason: trimmed };
}

export function scheduleBody(notBefore: string | null): {
  notBefore: string | null;
} {
  return { notBefore };
}

export type CreateValues = {
  title: string;
  caption: string;
  linkUrl: string;
  mediaObjectId: string;
  accountIds: readonly string[];
  /** An ISO instant with an offset, or `null` for "as soon as approved". */
  notBefore: string | null;
};

/** The create request. An empty link or media field is left OUT, never sent as an empty string. */
export function createBody(values: CreateValues): Record<string, unknown> {
  const body: Record<string, unknown> = {
    title: values.title.trim(),
    caption: values.caption.trim(),
    accountIds: [...values.accountIds]
  };
  const link = values.linkUrl.trim();
  const media = values.mediaObjectId.trim();

  if (link !== "") body.linkUrl = link;
  if (media !== "") body.mediaObjectId = media;
  if (values.notBefore !== null) body.notBefore = values.notBefore;

  return body;
}

export function ruleBody(
  trigger: string,
  accountId: string
): { trigger: string; accountId: string } {
  return { trigger, accountId };
}

export function ruleEnabledBody(currentlyEnabled: boolean): {
  enabled: boolean;
} {
  return { enabled: !currentlyEnabled };
}

/** One switch flips one field; the other is left out so it can never be overwritten by a stale page. */
export function settingBody(
  field: "autoPublishEnabled" | "approvalRequired",
  currentlyOn: boolean
): Record<string, boolean> {
  return { [field]: !currentlyOn };
}

/** How many accounts the create answer REFUSED, from the per-account outcomes it returned. */
export function refusedCount(accounts: unknown): number {
  if (!Array.isArray(accounts)) return 0;

  return accounts.filter(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { outcome?: unknown }).outcome === "refused"
  ).length;
}

/** The `?refused=` notice value: a small non-negative integer, anything else is "none". */
export function parseRefusedNotice(raw: string | null): number {
  if (raw === null || !/^\d{1,2}$/.test(raw)) return 0;

  return Number(raw);
}
