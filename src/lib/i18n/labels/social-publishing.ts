/**
 * Translated labels for the closed vocabularies of the social-publishing
 * screens (Issue #1634, ADR-0157): the publication's approval state, its
 * derived aggregate status, a per-account job's status, the trigger, the
 * content variant and the refusal reasons.
 *
 * Shared by four screens, so one helper (`docs/awcms/14_ui_ux_design_system.md`
 * "No raw enums"). Each value is a database token, not English prose, so `t()`
 * cannot translate it in place; the raw token stays in a `data-*` attribute for
 * tests and CSS. An unrecognised value falls back to the raw string, never a
 * crash or a blank cell.
 */
import type { Translator } from "../catalog";

type T = Translator["t"];

export type PublishingTone =
  "success" | "warning" | "danger" | "info" | "neutral";

export function publicationStateLabel(t: T, state: string): string {
  switch (state) {
    case "pending_approval":
      return t("Waiting for approval");
    case "ready":
      return t("Approved");
    case "cancelled":
      return t("Cancelled");
    case "refused":
      return t("Refused");
    default:
      return state;
  }
}

const AGGREGATE_TONE: Record<string, PublishingTone> = {
  refused: "danger",
  needs_reconciliation: "warning",
  pending_approval: "info",
  queued: "info",
  in_progress: "info",
  partially_published: "warning",
  published: "success",
  failed: "danger",
  cancelled: "neutral"
};

export function aggregateStatusLabel(t: T, status: string): string {
  switch (status) {
    case "refused":
      return t("Refused");
    case "needs_reconciliation":
      return t("Needs a check");
    case "pending_approval":
      return t("Waiting for approval");
    case "queued":
      return t("Queued");
    case "in_progress":
      return t("Publishing");
    case "partially_published":
      return t("Partly published");
    case "published":
      return t("Published");
    case "failed":
      return t("Failed");
    case "cancelled":
      return t("Cancelled");
    default:
      return status;
  }
}

export function aggregateStatusTone(status: string): PublishingTone {
  return AGGREGATE_TONE[status] ?? "neutral";
}

const JOB_TONE: Record<string, PublishingTone> = {
  queued: "info",
  publishing: "info",
  retry_wait: "warning",
  published: "success",
  failed: "danger",
  cancelled: "neutral",
  needs_reconciliation: "warning"
};

export function jobStatusLabel(t: T, status: string): string {
  switch (status) {
    case "queued":
      return t("Queued");
    case "publishing":
      return t("Publishing");
    case "retry_wait":
      return t("Waiting to retry");
    case "published":
      return t("Published");
    case "failed":
      return t("Failed");
    case "cancelled":
      return t("Cancelled");
    case "needs_reconciliation":
      return t("Outcome unknown");
    default:
      return status;
  }
}

export function jobStatusTone(status: string): PublishingTone {
  return JOB_TONE[status] ?? "neutral";
}

export function triggerLabel(t: T, trigger: string): string {
  switch (trigger) {
    case "post_published":
      return t("An article is published");
    case "scheduled_published":
      return t("A scheduled article goes live");
    case "manual_editor_action":
      return t("An editor chooses to share it");
    default:
      return trigger;
  }
}

export function sourceKindLabel(t: T, kind: string): string {
  switch (kind) {
    case "article":
      return t("An article");
    case "manual":
      return t("Written by hand");
    default:
      return kind;
  }
}

export function variantLabel(t: T, variant: string): string {
  switch (variant) {
    case "text":
      return t("Text");
    case "image":
      return t("Image");
    case "video":
      return t("Video");
    case "short":
      return t("Short video");
    case "story":
      return t("Story");
    default:
      return variant;
  }
}
