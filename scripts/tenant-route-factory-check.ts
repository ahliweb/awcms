#!/usr/bin/env bun
/**
 * `bun run api:tenant-route:check` — Issue #255.
 *
 * Every NEW route under `src/pages/api` must open its tenant transaction
 * through `defineTenantRoute` (`src/modules/_shared/tenant-route.ts`), not by
 * calling `withTenant` directly.
 *
 * ## Why a gate
 *
 * Because the hand-copied opening was already wrong in four places and nothing
 * noticed. `/api/v1/reports/*` reimplemented the guard chain and called
 * `evaluateAccess` with three arguments of five, skipping the module-enabled
 * check and dynamic ABAC entirely — a tenant that disabled `reporting` was
 * still served, and a `deny` policy authored through the supported surface was
 * silently inert. Copy-paste was the only enforcement there was; it worked 184
 * times and failed 4, indistinguishably from a diff.
 *
 * The same duplication is why **176 of the 204 route files** that call
 * `withTenant` directly pass no work class at all: they share login's pool
 * budget by omission, not by decision. `defineTenantRoute` makes `workClass` a
 * compile error to omit; this gate is what keeps the count of hand-rolled
 * openings going DOWN while the migration proceeds module by module.
 *
 * ## The allowlist is a debt ledger, not an off switch
 *
 * Migration is deliberately incremental (one module per PR, no behaviour
 * change), so routes predating the factory are listed verbatim. Two rules make
 * the list one-directional:
 *
 * 1. A route under `src/pages/api` that calls `withTenant` directly and is NOT
 *    listed fails — that is a NEW hand-rolled opening, and new routes have no
 *    excuse.
 * 2. A listed route that no longer calls `withTenant` directly (migrated, or
 *    deleted) ALSO fails, with an instruction to delete the line. The list can
 *    only shrink; it can never quietly absorb a regression.
 *
 * Regex over comment-stripped lines rather than an AST, matching the idiom of
 * the other pure gates in `scripts/` — auditable in review, no new dependency.
 * The pattern deliberately matches `withTenant<T>(` as well as `withTenant(`:
 * `_shared/tenant-route.ts` itself writes the generic form, and a pattern that
 * missed it would let a copy of the factory's own body through.
 *
 * ## Why `src/pages/admin` is scanned too (Issue #424)
 *
 * All 32 admin screens open their own `withTenantOrThrow` and decide access
 * with `ssr.permissions.has()` alone — PROJECT_STATE §4 **R3**. They are
 * invisible to `access:chokepoint:check` (its root is `src/pages/api/v1`) and
 * they WERE invisible here, because this root stopped at `src/pages/api`.
 *
 * That is the whole change: this gate already matched `withTenantOrThrow(`. It
 * was simply never pointed at the directory where 32 of them live.
 *
 * The ledger cannot be migrated away yet — `defineAdminScreen` does not exist
 * (it is Gelombang 1 of #423). Seeding the 32 here is therefore a **ratchet,
 * not a migration**: from this commit a NEW admin screen cannot add to R3's
 * debt, months before the debt itself is paid down. A gate that only stops the
 * bleeding still stops the bleeding.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";

import { ROUTE_RATE_LIMIT_LEDGER } from "./lib/route-rate-limit-ledger";

/**
 * Each root carries its own extension set and its own remediation sentence,
 * because the answer differs: an API route must use `defineTenantRoute`, while
 * an admin screen has no factory to use yet.
 */
type ScanRoot = {
  root: string;
  extensions: readonly string[];
  /** Printed when an UNLISTED file under this root opens its own transaction. */
  remediation: string;
};

export const SCAN_ROOTS: readonly ScanRoot[] = [
  {
    root: "src/pages/api",
    extensions: [".ts"],
    remediation:
      "Rute baru WAJIB memakai defineTenantRoute (src/modules/_shared/tenant-route.ts), " +
      "yang membawa gerbang tenant/token, rantai guard penuh, dan work class yang WAJIB " +
      "ditulis. Jangan tambahkan berkas ini ke NOT_YET_MIGRATED."
  },
  {
    root: "src/pages/admin",
    extensions: [".astro"],
    remediation:
      "Layar admin baru TIDAK BOLEH membuka transaksi tenant sendiri: ia memutuskan akses " +
      "dengan ssr.permissions.has() saja, melewati evaluateAccess, resolveModuleEnabled, dan " +
      "recordDecisionLog (PROJECT_STATE §4 R3). Pakai loadAdminScreen dari " +
      "src/lib/auth/admin-screen.ts — ia membuka SATU transaksi dan menjalankan " +
      "authorizeInTransaction serta load() di dalamnya. JANGAN menambah baris di NOT_YET_MIGRATED."
  }
];

/** Matches `withTenant(`, `withTenant<T>(` AND `withTenantOrThrow(` — a route
 * that opens its own tenant transaction bypasses the factory under either
 * name, so neither may slip past this gate. */
const WITH_TENANT_CALL_PATTERN =
  /\bwithTenant(?:OrThrow)?\s*(?:<[^()]*>)?\s*\(/;

/**
 * Files that still open their own transaction. API routes measured at
 * `b9931594`; the 32 admin screens added by Issue #424 at the head of
 * Gelombang 0, shrinking as issue #450 migrates them to `loadAdminScreen`.
 *
 * The screen half is counted a SECOND time, from a different angle, by
 * `ADMIN_SCREEN_CHOKEPOINT_MIGRATION` in `access-chokepoint-check.ts`: this
 * gate asks "who opens their own transaction", that one asks "who decides a
 * permission outside the chokepoint". A migration PR must shrink BOTH, and
 * neither list may grow.
 *
 * ONLY REMOVE LINES FROM THIS LIST. Never add one: a new entry means a new
 * route skipped `defineTenantRoute`, or a new admin screen added to R3's debt
 * — which is what this gate exists to prevent.
 */
const NOT_YET_MIGRATED: readonly string[] = [
  // --- Layar admin (R3): KOSONG. Ke-32 layar sudah lewat `loadAdminScreen`
  //     (issue #450, Gelombang 1 dari #423), jadi tidak ada satu pun yang
  //     membuka transaksinya sendiri. Jangan menambahkan baris `src/pages/admin`
  //     di sini — pakai `loadAdminScreen`.

  // --- Rute API.
  "src/pages/api/v1/abac/policies/[id].ts",
  "src/pages/api/v1/abac/policies/index.ts",
  "src/pages/api/v1/access/assignments.ts",
  "src/pages/api/v1/access/evaluate.ts",
  "src/pages/api/v1/access/modules.ts",
  "src/pages/api/v1/access/policies/[id].ts",
  "src/pages/api/v1/access/policies/[id]/disable.ts",
  "src/pages/api/v1/access/policies/[id]/enable.ts",
  "src/pages/api/v1/access/policies/index.ts",
  "src/pages/api/v1/access/policies/simulate.ts",
  "src/pages/api/v1/analytics/devices.ts",
  "src/pages/api/v1/analytics/events.ts",
  "src/pages/api/v1/analytics/locations.ts",
  "src/pages/api/v1/analytics/pages.ts",
  "src/pages/api/v1/analytics/realtime.ts",
  "src/pages/api/v1/analytics/retention/purge.ts",
  "src/pages/api/v1/analytics/security.ts",
  "src/pages/api/v1/analytics/sessions.ts",
  "src/pages/api/v1/analytics/settings.ts",
  "src/pages/api/v1/analytics/summary.ts",
  "src/pages/api/v1/auth/login.ts",
  "src/pages/api/v1/auth/logout.ts",
  "src/pages/api/v1/auth/me.ts",
  "src/pages/api/v1/auth/mfa/admin/reset.ts",
  "src/pages/api/v1/auth/mfa/policy.ts",
  "src/pages/api/v1/auth/mfa/recovery-codes/regenerate.ts",
  "src/pages/api/v1/auth/mfa/status.ts",
  "src/pages/api/v1/auth/mfa/step-up.ts",
  "src/pages/api/v1/auth/mfa/totp/disable.ts",
  "src/pages/api/v1/auth/mfa/totp/enroll/start.ts",
  "src/pages/api/v1/auth/mfa/totp/enroll/verify.ts",
  "src/pages/api/v1/auth/mfa/totp/verify.ts",
  "src/pages/api/v1/auth/sso-policy.ts",
  "src/pages/api/v1/auth/sso-providers/[id].ts",
  "src/pages/api/v1/auth/sso-providers/index.ts",
  "src/pages/api/v1/auth/sso/[providerKey]/callback.ts",
  "src/pages/api/v1/auth/sso/[providerKey]/link.ts",
  "src/pages/api/v1/auth/sso/[providerKey]/start.ts",
  "src/pages/api/v1/auth/sso/[providerKey]/unlink.ts",
  "src/pages/api/v1/blog/ads/[id].ts",
  "src/pages/api/v1/blog/ads/index.ts",
  "src/pages/api/v1/blog/internal-tag-links/settings.ts",
  "src/pages/api/v1/blog/menus/[id].ts",
  "src/pages/api/v1/blog/menus/index.ts",
  "src/pages/api/v1/blog/pages/[id].ts",
  "src/pages/api/v1/blog/pages/[id]/quality-checklist.ts",
  "src/pages/api/v1/blog/pages/index.ts",
  "src/pages/api/v1/blog/posts/[id].ts",
  "src/pages/api/v1/blog/posts/[id]/archive.ts",
  "src/pages/api/v1/blog/posts/[id]/internal-links/preview.ts",
  "src/pages/api/v1/blog/posts/[id]/publish.ts",
  "src/pages/api/v1/blog/posts/[id]/purge.ts",
  "src/pages/api/v1/blog/posts/[id]/quality-checklist.ts",
  "src/pages/api/v1/blog/posts/[id]/restore.ts",
  "src/pages/api/v1/blog/posts/[id]/revisions/[revisionId].ts",
  "src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore.ts",
  "src/pages/api/v1/blog/posts/[id]/revisions/index.ts",
  "src/pages/api/v1/blog/posts/[id]/schedule.ts",
  "src/pages/api/v1/blog/posts/[id]/submit-review.ts",
  "src/pages/api/v1/blog/posts/index.ts",
  "src/pages/api/v1/blog/search/index.ts",
  "src/pages/api/v1/blog/settings/index.ts",
  "src/pages/api/v1/blog/templates/[id].ts",
  "src/pages/api/v1/blog/templates/index.ts",
  "src/pages/api/v1/blog/terms/[id].ts",
  "src/pages/api/v1/blog/terms/index.ts",
  "src/pages/api/v1/blog/theme/index.ts",
  "src/pages/api/v1/blog/widgets/[id].ts",
  "src/pages/api/v1/blog/widgets/index.ts",
  "src/pages/api/v1/comments/admin/[id]/archive.ts",
  "src/pages/api/v1/comments/admin/[id]/moderate.ts",
  "src/pages/api/v1/comments/admin/[id]/restore.ts",
  "src/pages/api/v1/comments/admin/bulk-moderate.ts",
  "src/pages/api/v1/comments/admin/queue.ts",
  "src/pages/api/v1/comments/admin/settings.ts",
  "src/pages/api/v1/data-lifecycle/dry-run.ts",
  "src/pages/api/v1/data-lifecycle/legal-holds.ts",
  "src/pages/api/v1/data-lifecycle/legal-holds/[id]/release.ts",
  "src/pages/api/v1/data-lifecycle/registry.ts",
  "src/pages/api/v1/data-lifecycle/runs.ts",
  "src/pages/api/v1/domain-events/consumers/[name]/pause.ts",
  "src/pages/api/v1/domain-events/consumers/[name]/resume.ts",
  "src/pages/api/v1/domain-events/consumers/index.ts",
  "src/pages/api/v1/domain-events/deliveries/[id].ts",
  "src/pages/api/v1/domain-events/deliveries/[id]/replay.ts",
  "src/pages/api/v1/domain-events/deliveries/index.ts",
  "src/pages/api/v1/domain-events/events/[id].ts",
  "src/pages/api/v1/domain-events/events/index.ts",
  "src/pages/api/v1/email/announcements/index.ts",
  "src/pages/api/v1/email/announcements/preview.ts",
  "src/pages/api/v1/email/messages/[id]/cancel.ts",
  "src/pages/api/v1/email/messages/index.ts",
  "src/pages/api/v1/email/suppressions/[id].ts",
  "src/pages/api/v1/email/suppressions/index.ts",
  "src/pages/api/v1/email/templates/[id].ts",
  "src/pages/api/v1/email/templates/[id]/preview.ts",
  "src/pages/api/v1/email/templates/[id]/restore.ts",
  "src/pages/api/v1/email/templates/index.ts",
  "src/pages/api/v1/form-drafts/[id].ts",
  "src/pages/api/v1/form-drafts/[id]/submit.ts",
  "src/pages/api/v1/form-drafts/index.ts",
  "src/pages/api/v1/identity/business-scope/assignments/[id]/revoke.ts",
  "src/pages/api/v1/identity/business-scope/assignments/index.ts",
  "src/pages/api/v1/identity/business-scope/conflicts/index.ts",
  "src/pages/api/v1/identity/business-scope/exceptions/[id]/approve.ts",
  "src/pages/api/v1/identity/business-scope/exceptions/[id]/reject.ts",
  "src/pages/api/v1/identity/business-scope/exceptions/[id]/revoke.ts",
  "src/pages/api/v1/identity/business-scope/exceptions/index.ts",
  "src/pages/api/v1/logs/audit.ts",
  "src/pages/api/v1/media/enforcement.ts",
  "src/pages/api/v1/media/news-images/upload-sessions/[id]/cancel.ts",
  "src/pages/api/v1/media/news-images/upload-sessions/index.ts",
  "src/pages/api/v1/modules/[moduleKey].ts",
  "src/pages/api/v1/modules/[moduleKey]/health.ts",
  "src/pages/api/v1/modules/[moduleKey]/health/check.ts",
  "src/pages/api/v1/modules/[moduleKey]/jobs.ts",
  "src/pages/api/v1/modules/[moduleKey]/permissions.ts",
  "src/pages/api/v1/modules/index.ts",
  "src/pages/api/v1/modules/sync.ts",
  "src/pages/api/v1/news-portal/ad-placements/[id].ts",
  "src/pages/api/v1/news-portal/ad-placements/index.ts",
  "src/pages/api/v1/news-portal/homepage-sections/[id].ts",
  "src/pages/api/v1/news-portal/homepage-sections/index.ts",
  "src/pages/api/v1/offices/[id].ts",
  "src/pages/api/v1/offices/[id]/restore.ts",
  "src/pages/api/v1/offices/index.ts",
  "src/pages/api/v1/profiles/[id].ts",
  "src/pages/api/v1/profiles/[id]/identifiers.ts",
  "src/pages/api/v1/profiles/[id]/links.ts",
  "src/pages/api/v1/profiles/index.ts",
  "src/pages/api/v1/profiles/resolve.ts",
  "src/pages/api/v1/reports/email-health.ts",
  "src/pages/api/v1/reports/exports/[id]/disable.ts",
  "src/pages/api/v1/reports/exports/index.ts",
  "src/pages/api/v1/reports/exports/runs.ts",
  "src/pages/api/v1/reports/exports/runs/[id]/download.ts",
  "src/pages/api/v1/reports/exports/trigger.ts",
  "src/pages/api/v1/reports/projections/[key]/index.ts",
  "src/pages/api/v1/reports/projections/[key]/rebuild/cancel.ts",
  "src/pages/api/v1/reports/projections/[key]/rebuild/index.ts",
  "src/pages/api/v1/reports/projections/[key]/reconcile.ts",
  "src/pages/api/v1/reports/projections/index.ts",
  "src/pages/api/v1/roles/[id].ts",
  "src/pages/api/v1/roles/[id]/permissions.ts",
  "src/pages/api/v1/roles/[id]/restore.ts",
  "src/pages/api/v1/roles/index.ts",
  "src/pages/api/v1/seo/config.ts",
  "src/pages/api/v1/seo/not-found/[id].ts",
  "src/pages/api/v1/seo/not-found/index.ts",
  "src/pages/api/v1/seo/redirects/[id].ts",
  "src/pages/api/v1/seo/redirects/[id]/lifecycle.ts",
  "src/pages/api/v1/seo/redirects/capture-url-change.ts",
  "src/pages/api/v1/seo/redirects/import.ts",
  "src/pages/api/v1/seo/redirects/index.ts",
  "src/pages/api/v1/seo/redirects/settings.ts",
  "src/pages/api/v1/seo/redirects/validate.ts",
  "src/pages/api/v1/settings/index.ts",
  "src/pages/api/v1/site-search/index/failures.ts",
  "src/pages/api/v1/site-search/index/rebuild.ts",
  "src/pages/api/v1/site-search/index/reconcile.ts",
  "src/pages/api/v1/site-search/index/status.ts",
  "src/pages/api/v1/site-search/settings.ts",
  "src/pages/api/v1/sync/conflicts/[id]/resolve.ts",
  "src/pages/api/v1/sync/conflicts/index.ts",
  "src/pages/api/v1/sync/nodes/[id].ts",
  "src/pages/api/v1/sync/nodes/index.ts",
  "src/pages/api/v1/sync/object-queue/[id]/retry.ts",
  "src/pages/api/v1/sync/object-queue/index.ts",
  "src/pages/api/v1/sync/objects/index.ts",
  "src/pages/api/v1/sync/objects/status.ts",
  "src/pages/api/v1/sync/pull.ts",
  "src/pages/api/v1/sync/push.ts",
  "src/pages/api/v1/sync/status.ts",
  "src/pages/api/v1/tenant/domains/[id].ts",
  "src/pages/api/v1/tenant/domains/[id]/set-primary.ts",
  "src/pages/api/v1/tenant/domains/[id]/verify.ts",
  "src/pages/api/v1/tenant/domains/index.ts",
  "src/pages/api/v1/tenant/modules/[moduleKey]/disable.ts",
  "src/pages/api/v1/tenant/modules/[moduleKey]/enable.ts",
  "src/pages/api/v1/tenant/modules/[moduleKey]/settings.ts",
  "src/pages/api/v1/tenant/modules/index.ts",
  "src/pages/api/v1/theming/draft.ts",
  "src/pages/api/v1/theming/index.ts",
  "src/pages/api/v1/theming/preview.ts",
  "src/pages/api/v1/theming/publish.ts",
  "src/pages/api/v1/theming/retire.ts",
  "src/pages/api/v1/theming/rollback.ts",
  "src/pages/api/v1/theming/validate.ts",
  "src/pages/api/v1/users/[id].ts",
  "src/pages/api/v1/users/index.ts",
  "src/pages/api/v1/workflows/definitions/[id].ts",
  "src/pages/api/v1/workflows/definitions/[id]/new-version.ts",
  "src/pages/api/v1/workflows/definitions/[id]/publish.ts",
  "src/pages/api/v1/workflows/definitions/[id]/retire.ts",
  "src/pages/api/v1/workflows/definitions/[id]/validate.ts",
  "src/pages/api/v1/workflows/definitions/index.ts",
  "src/pages/api/v1/workflows/delegations/[id]/revoke.ts",
  "src/pages/api/v1/workflows/delegations/index.ts",
  "src/pages/api/v1/workflows/instances/[id].ts",
  "src/pages/api/v1/workflows/instances/[id]/cancel.ts",
  "src/pages/api/v1/workflows/tasks/[id]/decisions.ts",
  "src/pages/api/v1/workflows/tasks/[id]/force-decision.ts",
  "src/pages/api/v1/workflows/tasks/[id]/reassign.ts",
  "src/pages/api/v1/workflows/tasks/index.ts"
];

async function* walk(
  directory: string,
  extensions: readonly string[]
): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      yield* walk(full, extensions);
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      yield full;
    }
  }
}

/** Comment lines are skipped so a docblock MENTIONING a call is not a call. */
function matchesOutsideComments(content: string, pattern: RegExp): boolean {
  return content.split("\n").some((line) => {
    const trimmed = line.trim();

    if (
      trimmed.startsWith("*") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*")
    ) {
      return false;
    }

    return pattern.test(line);
  });
}

function callsWithTenantDirectly(content: string): boolean {
  return matchesOutsideComments(content, WITH_TENANT_CALL_PATTERN);
}

/**
 * The ADR-0073 refusal, named once so a file that re-implements it is visible.
 *
 * `push/subscriptions/index.ts` used to carry this call by hand, on `POST`
 * only. Its `DELETE` sibling did not, and neither did the other eleven routes
 * in the self-service class — so a suspended tenant could still write its
 * profile, rewrite its credential, and mint new sessions. The check now belongs
 * to `defineSelfServiceTenantRoute` and
 * `defineClientCredentialTenantRoute`; a route that decides it again is a route
 * that can decide it differently, which is how the asymmetry appeared the first
 * time.
 */
const SUSPENSION_CALL_PATTERN = /\bisTenantServiceStopped\s*\(/;

export type TenantRouteMigrationResult = {
  /** Calls `withTenant` directly and is NOT on the allowlist — a newly hand-rolled opening. */
  unlisted: string[];
  /** Allowlist entries that no longer call `withTenant` directly — the list must only shrink. */
  stale: string[];
  /** Decides ADR-0073 suspension itself instead of letting its factory do it. */
  handRolledSuspension: string[];
};

/** Pure over already-read contents, so both failure directions are unit-testable without a synthetic file tree. */
export function evaluateTenantRouteMigration(
  files: readonly { path: string; content: string }[],
  allowlist: readonly string[]
): TenantRouteMigrationResult {
  const allowed = new Set(allowlist);
  const unlisted: string[] = [];
  const handRolledSuspension: string[] = [];
  const stillDirect = new Set<string>();

  for (const file of files) {
    // Comment-skipping for the same reason `callsWithTenantDirectly` does it: a
    // docblock EXPLAINING that the factory owns this refusal must not read as a
    // route deciding it.
    if (matchesOutsideComments(file.content, SUSPENSION_CALL_PATTERN)) {
      handRolledSuspension.push(file.path);
    }

    if (!callsWithTenantDirectly(file.content)) {
      continue;
    }

    if (allowed.has(file.path)) {
      stillDirect.add(file.path);
      continue;
    }

    unlisted.push(file.path);
  }

  return {
    unlisted,
    stale: allowlist.filter((entry) => !stillDirect.has(entry)),
    handRolledSuspension
  };
}

/**
 * ADR-0193 section 7 (migration step 2): the reason rules and the opt-out
 * ledger for `rateLimit` declarations in route files.
 *
 * A route may say `rateLimit: { optOut: "<reason>" }`, or override a class
 * budget with `rateLimit: { max, reason }`. Both must carry a written reason of
 * at least `MIN_RATE_LIMIT_REASON_LENGTH` characters that is not a deferral
 * word ("TODO", "temporary", "legacy", ...), and both must appear in the
 * committed ledger (`scripts/lib/route-rate-limit-ledger.ts`) with the same
 * text. The ledger is one-directional like the `withTenant` allowlist: an
 * unlisted declaration fails, and an entry whose route no longer declares it
 * (or declares a different reason) fails too.
 */
export const MIN_RATE_LIMIT_REASON_LENGTH = 40;

/** Words that mark a deferral or a non-answer, not a reason. */
const RATE_LIMIT_REASON_PLACEHOLDER =
  /\b(todo|tbd|fixme|xxx|temporary|temporarily|legacy|later|for now|placeholder|n\/a)\b/i;

const STRING_LITERAL =
  String.raw`(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|` +
  "`(?:[^`\\\\$]|\\\\.)*`" +
  ")";
const STRING_CHAIN = new RegExp(
  String.raw`^\s*(${STRING_LITERAL}(?:\s*\+\s*${STRING_LITERAL})*)`
);

export type RateLimitDeclaration = {
  file: string;
  /** `<file>#<exported handler name>`, the ledger key. */
  key: string;
  kind: "optOut" | "override";
  /** The decoded reason, or `undefined` when absent or not a plain string literal. */
  reason: string | undefined;
};

function stripCommentLines(content: string): string {
  return content
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();

      return trimmed.startsWith("*") ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*")
        ? ""
        : line;
    })
    .join("\n");
}

/** Body of the brace group opening at `open`, skipping string literals. */
function balancedBody(text: string, open: number): string | undefined {
  let depth = 0;

  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]!;

    if (ch === '"' || ch === "'" || ch === "`") {
      i += 1;

      while (i < text.length && text[i] !== ch) {
        if (text[i] === "\\") i += 1;
        i += 1;
      }

      continue;
    }

    if (ch === "{") depth += 1;

    if (ch === "}") {
      depth -= 1;

      if (depth === 0) return text.slice(open + 1, i);
    }
  }

  return undefined;
}

function decodeStringChain(chain: string): string | undefined {
  const parts = chain.match(new RegExp(STRING_LITERAL, "g"));

  if (!parts) return undefined;

  return parts
    .map((part) =>
      part.startsWith('"')
        ? (JSON.parse(part) as string)
        : part.slice(1, -1).replace(/\\(.)/g, "$1")
    )
    .join("");
}

/** The reason text for property `name` in `body`; `undefined` when absent or not a plain string literal. */
function propertyReason(body: string, name: string): string | undefined {
  const match = new RegExp(String.raw`\b${name}\s*:`).exec(body);

  if (!match) return undefined;

  const chain = STRING_CHAIN.exec(body.slice(match.index + match[0].length));

  return chain?.[1] ? decodeStringChain(chain[1]) : undefined;
}

/** Every `rateLimit: { optOut | max }` declaration in one route file. */
export function extractRateLimitDeclarations(
  file: string,
  content: string
): RateLimitDeclaration[] {
  const text = stripCommentLines(content);
  const found: RateLimitDeclaration[] = [];

  for (const match of text.matchAll(/\brateLimit\s*:\s*\{/g)) {
    const body = balancedBody(text, match.index + match[0].length - 1);

    if (body === undefined) continue;

    const isOptOut = /\boptOut\s*:/.test(body);
    const isOverride = /\bmax\s*:/.test(body);

    if (!isOptOut && !isOverride) continue;

    const exports = [
      ...text.slice(0, match.index).matchAll(/export const (\w+)/g)
    ];
    const handler = exports.at(-1)?.[1] ?? "?";

    found.push({
      file,
      key: `${file}#${handler}`,
      kind: isOptOut ? "optOut" : "override",
      reason: propertyReason(body, isOptOut ? "optOut" : "reason")
    });
  }

  return found;
}

/** Why `reason` is not an acceptable reason, or `undefined` when it is. */
export function rateLimitReasonProblem(
  reason: string | undefined
): string | undefined {
  if (reason === undefined || reason.trim() === "") {
    return "tidak ada alasan berupa string literal (hilang, kosong, atau bukan literal)";
  }

  if (reason.trim().length < MIN_RATE_LIMIT_REASON_LENGTH) {
    return `alasan kurang dari ${MIN_RATE_LIMIT_REASON_LENGTH} karakter`;
  }

  const placeholder = RATE_LIMIT_REASON_PLACEHOLDER.exec(reason);

  if (placeholder) {
    return `alasan memuat kata penundaan/placeholder "${placeholder[1]}"; penundaan masuk tabel migrasi ADR-0193 dengan nomor issue`;
  }

  return undefined;
}

export type RateLimitLedgerResult = {
  /** Declarations whose reason is missing, too short, or a placeholder. */
  badReason: { key: string; problem: string }[];
  /** Declarations that are not in the ledger. */
  unlisted: string[];
  /** Ledger entries with no matching declaration, a different kind, or a different reason. */
  stale: string[];
};

/** Pure over already-read contents, so every failure direction is unit-testable. */
export function evaluateRateLimitLedger(
  files: readonly { path: string; content: string }[],
  ledger: Readonly<Record<string, { kind: string; reason: string }>>
): RateLimitLedgerResult {
  const declarations = files.flatMap((file) =>
    extractRateLimitDeclarations(file.path, file.content)
  );
  const byKey = new Map(declarations.map((entry) => [entry.key, entry]));
  const badReason: RateLimitLedgerResult["badReason"] = [];
  const unlisted: string[] = [];

  for (const declaration of declarations) {
    const problem = rateLimitReasonProblem(declaration.reason);

    if (problem) badReason.push({ key: declaration.key, problem });

    if (!(declaration.key in ledger)) unlisted.push(declaration.key);
  }

  const stale = Object.entries(ledger)
    .filter(([key, entry]) => {
      const declaration = byKey.get(key);

      return (
        !declaration ||
        declaration.kind !== entry.kind ||
        declaration.reason !== entry.reason
      );
    })
    .map(([key]) => key);

  return { badReason, unlisted, stale };
}

/** Remediation sentence for the root that owns `file`, matched by longest prefix. */
export function remediationFor(file: string): string {
  const owner = SCAN_ROOTS.filter((scan) =>
    file.startsWith(`${scan.root}/`)
  ).sort((a, b) => b.root.length - a.root.length)[0];

  return owner?.remediation ?? SCAN_ROOTS[0]!.remediation;
}

async function main(): Promise<void> {
  const files: { path: string; content: string }[] = [];

  // Each root is counted SEPARATELY. A combined total would let one healthy
  // root mask a second that walked nothing — which is the exact "cheerful,
  // meaningless OK" this guard was written for, one directory later.
  for (const scan of SCAN_ROOTS) {
    let scanned = 0;

    for await (const file of walk(scan.root, scan.extensions)) {
      files.push({
        path: file.split(path.sep).join("/"),
        content: await Bun.file(file).text()
      });
      scanned += 1;
    }

    // Roots are repo-relative, so a run from the wrong working directory would
    // walk nothing and report success. This repo has already shipped gates that
    // passed while scanning zero files.
    if (scanned === 0) {
      console.error(
        `api:tenant-route:check GAGAL — scanned 0 files under ${scan.root} ` +
          `(${scan.extensions.join(", ")}). Run this from the repository root.`
      );
      process.exit(1);
    }
  }

  const { unlisted, stale, handRolledSuspension } =
    evaluateTenantRouteMigration(files, NOT_YET_MIGRATED);
  const rateLimit = evaluateRateLimitLedger(files, ROUTE_RATE_LIMIT_LEDGER);
  const rateLimitFailures =
    rateLimit.badReason.length +
    rateLimit.unlisted.length +
    rateLimit.stale.length;

  if (
    unlisted.length === 0 &&
    stale.length === 0 &&
    handRolledSuspension.length === 0 &&
    rateLimitFailures === 0
  ) {
    console.log(
      `api:tenant-route:check OK — ${files.length} berkas di ` +
        `${SCAN_ROOTS.map((scan) => scan.root).join(" + ")}: memakai defineTenantRoute, ` +
        `atau salah satu dari ${NOT_YET_MIGRATED.length} berkas yang masih antre migrasi ` +
        "(rute API: Issue #255; layar admin: R3 / Issue #424); " +
        "0 berkas memutuskan penangguhan ADR-0073 sendiri; " +
        `${Object.keys(ROUTE_RATE_LIMIT_LEDGER).length} opt-out/override rate limit ` +
        "(ADR-0193) beralasan dan tercatat di ledger."
    );
    process.exit(0);
  }

  for (const file of unlisted) {
    console.error(
      `${file} — membuka transaksi tenant sendiri. ${remediationFor(file)}`
    );
  }

  for (const file of stale) {
    console.error(
      `${file} — terdaftar di NOT_YET_MIGRATED tapi sudah tidak membuka transaksi tenant ` +
        "sendiri (ter-migrasi atau terhapus). Hapus barisnya: daftar ini hanya boleh menyusut."
    );
  }

  for (const file of handRolledSuspension) {
    console.error(
      `${file} — memutuskan penangguhan ADR-0073 sendiri lewat isTenantServiceStopped(). ` +
        "Refusal itu milik defineSelfServiceTenantRoute/defineClientCredentialTenantRoute " +
        "(src/modules/_shared/tenant-route.ts). Sebuah rute yang tetap harus terjangkau saat " +
        "tenant ditangguhkan menyatakan ALASANNYA lewat `allowedWhileTenantSuspended`, bukan " +
        "dengan menyalin pemeriksaannya — salinan per-rute ditegakkan oleh siapa pun yang ingat."
    );
  }

  for (const { key, problem } of rateLimit.badReason) {
    console.error(`${key} — opt-out/override rate limit ditolak: ${problem}.`);
  }

  for (const key of rateLimit.unlisted) {
    console.error(
      `${key} — mendeklarasikan opt-out/override rate limit (ADR-0193) yang belum ada di ` +
        "ROUTE_RATE_LIMIT_LEDGER (scripts/lib/route-rate-limit-ledger.ts). Tambahkan entri " +
        "dengan alasan yang sama persis; opt-out baru adalah diff yang harus ditinjau."
    );
  }

  for (const key of rateLimit.stale) {
    console.error(
      `${key} — ada di ROUTE_RATE_LIMIT_LEDGER tetapi rutenya tidak lagi mendeklarasikan ` +
        "opt-out/override itu (atau jenis/alasannya berbeda). Hapus atau samakan entrinya."
    );
  }

  console.error(
    `\napi:tenant-route:check GAGAL — ${rateLimitFailures} masalah ledger rate limit (ADR-0193), ${unlisted.length} berkas membuka transaksinya sendiri tanpa terdaftar, ` +
      `${stale.length} entri allowlist basi, ` +
      `${handRolledSuspension.length} berkas menyalin penangguhan ADR-0073.`
  );

  process.exit(1);
}

if (import.meta.main) {
  await main();
}
