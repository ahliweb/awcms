/**
 * security-readiness.ts — `bun run security:readiness`.
 *
 * Issue #142. Ported from awcms-mini's own `scripts/security-readiness.ts`
 * and adapted to THIS repo's real surface (no tax/CRM/AI/POS/analytics/social
 * modules here, no `docker-compose.yml`, no per-area `checkXxxConfig`
 * exports in `scripts/validate-env.ts`). Runs a fixed list of named security
 * checks against the REAL codebase/database/environment — every check below
 * is backed by a real signal (a DB query, a grep over tracked source files,
 * a call into a real domain function, or an env var read). None of them are
 * hardcoded to "pass".
 *
 * ## Why this script exists (the bug it is built to catch)
 *
 * Migrations 002-008 and 010-012 shipped 23 tenant-scoped tables with only
 * `ENABLE ROW LEVEL SECURITY` and never `FORCE` — PostgreSQL lets a table's
 * OWNER bypass RLS unless `FORCE` is set, and this app connects as the
 * migration owner. So `awcms_*_tenant_isolation` policies were never
 * evaluated: RLS was inert for two years' worth of migrations and NOT ONE
 * check caught it (found by manual audit, fixed by `sql/017`). The
 * `"RLS enabled AND forced on tenant-scoped tables"` check below exists
 * precisely so that class of regression fails loudly the next time: it
 * requires `relforcerowsecurity`, not just `relrowsecurity`. Its companion
 * `"App DB connection role does not bypass RLS"` closes the other half —
 * `FORCE` still does nothing against a SUPERUSER/BYPASSRLS connection role.
 *
 * ## Gate rule
 *
 * Any `critical` check with `status: "fail"` blocks go-live (non-zero exit
 * code). `warning`/`info` findings are printed but never block.
 *
 * ## Not part of `bun run check`
 *
 * Deliberately: the DB-backed checks need a real, migrated database, and
 * `.github/workflows/ci.yml` has no Postgres service. This is an operator/
 * go-live command (run it with the APP's `DATABASE_URL`, not a privileged
 * migration/superuser URL — see `checkAppDbUserNotSuperuser`; a privileged
 * login for the rolled-back behavioural probes goes in
 * `SECURITY_READINESS_PROBE_DATABASE_URL`), and it is
 * wired into the `logging` module's job descriptor list, not into the
 * per-commit lint gate. `OUT_OF_SCOPE_ITEMS` below records the checklist
 * items that genuinely cannot be automated from this repo alone, with a
 * reason each — never silently dropped.
 */
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import { resolveSyncNodeKeyRing } from "../src/modules/sync-storage/domain/sync-node-key-ring";
import { resolveSyncSharedSecret } from "../src/modules/sync-storage/domain/sync-hmac";
import {
  closeProbeConnection,
  openProbeConnection,
  probeStatementsCutShort,
  probeConnection,
  redactProbeSecrets
} from "./lib/readiness-probe-connection";
import { readColumnGrants, readTableGrants } from "./lib/catalog-grants";
import {
  PROFILE_REFERRERS,
  PROFILE_REFERRER_EXEMPTIONS
} from "../src/modules/data-lifecycle/domain/retained-profile-referrers";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  HR_LOCATION_ERASURE_FUNCTIONS,
  HR_LOCATION_SUBJECT_ERASER_COLUMN_GRANTS,
  checkHrLocationEraserRoles
} from "./lib/hr-location-evidence-erasure-readiness";
import { isGeolocationErasureLinked } from "../src/modules/hr-workforce/domain/hr-geolocation-availability";
import { getDatabaseClient } from "../src/lib/database/client";
import {
  CANONICAL_TENANT_ISOLATION_EXPRESSIONS,
  findRestrictedCreatePrivileges,
  findTenantIsolationPolicyDrift,
  probeTenantIsolationUnderDefinerRead
} from "./lib/schema-create-and-tenant-policy-readiness";
import { findViewRlsBypass } from "./lib/view-rls-bypass-readiness";
import {
  isStrictReadiness,
  listSkippedProbes,
  resetSkippedProbes,
  skipProbe
} from "./lib/readiness-probe-skips";
import {
  CHANNEL_ACCOUNTS_ACCESS_GUARDS,
  pinChannelAccountsAccessGuards,
  probeChannelAccountsAccessGuards
} from "./lib/channel-accounts-access-guards";
import {
  CHANNEL_SECRET_ACCESS_POLICIES,
  CHANNEL_SECRET_GUARD_TRIGGERS,
  CHANNEL_SECRET_REKEY_COLUMN_GRANTS,
  CHANNEL_REKEY_ROLE,
  CHANNEL_WEBHOOK_SECRET_FUNCTION,
  CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS,
  CHANNEL_WEBHOOK_SECRET_READER_ROLE,
  findChannelSecretAppReadFindings,
  findChannelSecretRoleFindings,
  findNarrowRoleFindings,
  probeChannelSecretAccess
} from "./lib/channel-secret-access-readiness";
import {
  findSyncNodeKeyRightFindings,
  SYNC_NODE_KEY_APP_INSERT_COLUMNS,
  SYNC_NODE_KEY_APP_UPDATE_COLUMNS,
  SYNC_NODE_KEY_FUNCTION,
  SYNC_NODE_KEY_GUARD_TRIGGER,
  SYNC_NODE_KEY_READER_COLUMN_GRANTS,
  SYNC_NODE_KEY_READER_ROLE,
  SYNC_NODE_KEY_TABLE
} from "./lib/sync-node-key-access-readiness";
import {
  AUTH_PROVIDER_PURGER_COLUMN_GRANTS,
  DEFINER_PURGE_BOUNDARIES,
  MODULE_HEALTH_PURGER_COLUMN_GRANTS,
  TENANT_DOMAIN_PURGER_COLUMN_GRANTS
} from "./lib/definer-purge-readiness";
import { isChannelAccountsEnabled } from "../src/modules/channel-accounts/domain/channel-accounts-constants";
import { probeLegalHoldIntegrity } from "./lib/legal-hold-integrity-probe";
import {
  MEDIA_VISIBILITY_CHECKS,
  pinMediaVisibilityGuards,
  probeMediaVisibilityGuards
} from "./lib/media-visibility-guards";
import { evaluatePrivateMediaReadiness } from "../src/modules/media-library/domain/private-media-readiness";
import {
  isPresignedDownloadCeilingAboveHardMax,
  isPresignedDownloadTtlTooLong
} from "../src/modules/media-library/domain/media-r2-config";
import {
  pinChannelAccountsClaimGuards,
  probeChannelAccountsClaimGuards
} from "./lib/channel-accounts-claim-guards";
import { pinTelegramConsentStateReader } from "./lib/telegram-consent-state-reader-guards";
import { pinConsentLedgers } from "./lib/crm-follow-up-consent-ledger-guards";
import {
  CRM_LEAD_ERASURE_NOTICE_FUNCTION,
  CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES,
  CRM_LEAD_IDENTITY_ERASED_FUNCTION,
  CRM_LEAD_IDENTITY_ERASED_READER_COLUMN_GRANTS,
  CRM_LEAD_NOTICE_READER_COLUMN_GRANTS,
  CRM_LEAD_NOTICE_READER_FLOOR_POLICIES,
  checkCrmLeadIdentityErasedReader,
  checkCrmLeadNoticeReader,
  findNonUtcDefaults
} from "./lib/crm-lead-erasure-notice-readiness";
import {
  ACCOUNT_ERASURE_GATE_TRIGGER,
  ACCOUNT_ERASURE_NOTICE_FUNCTIONS,
  ACCOUNT_ERASURE_NOTIFIER_COLUMN_GRANTS,
  ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES,
  ACCOUNT_ERASURE_NOTIFIER_ROLE,
  checkAccountErasureNotifier
} from "./lib/account-erasure-notice-readiness";
import {
  checkErasureNotifier,
  ERASURE_NOTICE_FUNCTIONS,
  ERASURE_NOTICE_MAIL_TRIGGER,
  ERASURE_NOTIFIER_COLUMN_GRANTS,
  ERASURE_NOTICE_RETENTION_FLOOR,
  ERASURE_NOTIFIER_FLOOR_POLICIES,
  ERASURE_NOTIFIER_ROLE,
  readErasureNoticeState
} from "./lib/erasure-notice-readiness";
import {
  CRM_LEAD_REKEY_COLUMN_GRANTS,
  CRM_LEAD_REKEY_FLOOR_POLICIES,
  CRM_LEAD_REKEY_ROLE,
  checkCrmLeadRekeyRole
} from "./lib/crm-lead-rekey-readiness";
import { pinCrmFollowUpScopeReader } from "./lib/crm-follow-up-scope-reader-guards";
import { pinCrmFollowUpStampGuards } from "./lib/crm-follow-up-stamp-guards";
import { pinProfileLinkEvidenceCleanupGuards } from "./lib/profile-link-evidence-cleanup-guards";
import {
  PAYROLL_RETENTION_GRANTS,
  PAYROLL_RETENTION_PURGE,
  PAYROLL_RETENTION_ROLE,
  pinPayrollRetentionRole
} from "./lib/payroll-retention-role-guards";
import { probeTelegramEngagementDispatchRole } from "./lib/telegram-engagement-dispatch-probe";
import { probeSocialTokenRole } from "./lib/social-token-probe";
import { probeChannelReplyRole } from "./lib/channel-reply-role-probe";
import {
  pinAbacPolicyVersionBump,
  probeAbacPolicyVersionBump
} from "./lib/abac-policy-version-readiness";
import { findPasskeyStoreGuardDrift } from "./lib/passkey-store-readiness";
import {
  WORKFLOW_COMPLETED_CLOCK_TRIGGER,
  WORKFLOW_PURGE_EXEMPTION_TRIGGERS,
  WORKFLOW_PURGE_FLOOR_POLICIES,
  WORKFLOW_PURGE_FUNCTIONS,
  WORKFLOW_PURGE_JOB_COLUMN_GRANTS,
  WORKFLOW_PURGE_JOB_POLICIES,
  WORKFLOW_PURGE_OWNER_COLUMN_GRANTS,
  WORKFLOW_RETENTION_FUNCTIONS,
  WORKFLOW_RETENTION_TRIGGER_SETS,
  WORKFLOW_TOMBSTONE_TRIGGERS,
  pinPlainFunction,
  pinWorkflowPurgeRoles,
  pinWorkflowRetentionExpand,
  probeWorkflowPurge,
  probeWorkflowRetentionExpand
} from "./lib/workflow-retention-readiness";
import { findDedicatedRoleMembershipFindings } from "./lib/dedicated-role-membership";
import {
  APP_ROLE_SESSION_TIMEOUTS,
  findDedicatedRoleTimeoutFindings,
  WORKER_ROLE_SESSION_TIMEOUTS
} from "./lib/dedicated-role-timeouts";
import {
  SOCIAL_DISPATCH_ALLOWED_PHRASES,
  SOCIAL_DISPATCH_AUDIT_ACTIONS,
  SOCIAL_DISPATCH_CHANNEL_AUDIT_ACTIONS,
  SOCIAL_DISPATCH_AUDIT_ATTRIBUTE_KEYS,
  SOCIAL_DISPATCH_AUDIT_MESSAGES,
  SOCIAL_DISPATCH_FAILURE_CODES,
  SOCIAL_DISPATCH_PROVIDERS,
  ADMITTED_EXTERNAL_POST_ID_PATTERN,
  ADMITTED_EXTERNAL_POST_URL_PREFIX,
  ADMITTED_INSTAGRAM_POST_ID_PATTERN,
  ADMITTED_TELEGRAM_POST_ID_PATTERN,
  ADMITTED_TELEGRAM_POST_URL_PATTERN
} from "../src/modules/social-publishing/domain/social-dispatch-vocabulary";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { SYSTEM_WITHDRAWAL_REASONS } from "../src/modules/_shared/ports/website-submission-port";
import { countPushAuthSecretsByKeyId } from "../src/modules/push-delivery/application/push-auth-secret-backfill";
import { resolvePushAuthSecretRing } from "../src/modules/push-delivery/domain/push-auth-secret";
import { resolveProcurementIdentifierRings } from "../src/modules/procurement/domain/procurement-identifier-protection";
import { resolveProfileIdentifierRings } from "../src/modules/profile-identity/domain/identifier-protection";
import { countTelegramChatsByKeyId } from "../src/modules/telegram-delivery/application/telegram-chat-rekey";
import { resolveTelegramEncryptionRingUnchecked } from "../src/modules/telegram-delivery/domain/telegram-config";
import {
  countSourceTokensByKeyId,
  countSubmissionContactsByKeyId,
  probeKeyMaterial
} from "../src/modules/website-engagement/application/key-transition";
import {
  resolveWebsiteEngagementEncryptionRingUnchecked,
  resolveWebsiteEngagementHashRingUnchecked,
  resolveWebsiteEngagementLegacyHashKeysUnchecked
} from "../src/modules/website-engagement/domain/engagement-config";
import { hashPassword } from "../src/lib/auth/password";
import { resolveRecoveryPepperRing } from "../src/lib/auth/mfa-recovery-code";
import { listModules } from "../src/modules";
import {
  realExpectedPrivilegeFacts,
  validateModuleExpectedPrivileges
} from "./lib/module-expected-privileges";
import {
  collectRequiredEntitlementKeys,
  runEntitlementBackfill
} from "../src/modules/identity-access/application/entitlement-backfill-job";
import {
  fetchEligibleBreakGlassIdentityIds,
  getTenantAuthPolicy
} from "../src/modules/identity-access/application/tenant-auth-policy";
import { evaluateBreakGlassRequirement } from "../src/modules/identity-access/domain/tenant-sso-policy";
import { mfaRequiredPermissionKeys } from "../src/modules/identity-access/domain/mfa-required-permissions";
import { reportMfaRequiredPermissionHolders } from "../src/modules/identity-access/application/mfa-required-holders";
import { isMfaFeatureEnabled } from "../src/lib/auth/mfa-config";
import { isCrmLeadsScopeEnforced } from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  evaluateAccess,
  isHighRiskAction
} from "../src/modules/identity-access/domain/access-control";
import {
  formatLifecycleRegistryIssue,
  validateLifecycleRegistry
} from "../src/modules/data-lifecycle/domain/lifecycle-registry";
import { DATA_LIFECYCLE_PERMISSIONS } from "../src/modules/data-lifecycle/domain/data-lifecycle-permissions";
import { evaluateLoginAttempt } from "../src/modules/identity-access/domain/login-policy";
import { checkRateLimit } from "../src/lib/security/rate-limit";
import {
  parseStrictIsoDate,
  readRouteRateLimitSettings
} from "../src/modules/_shared/route-rate-limit";
import { enforceFenceProblem } from "../src/modules/_shared/route-rate-limit-contract-gap";
import { buildSecurityHeaders } from "../src/lib/security/security-headers";
import {
  isTurnstileEnabled,
  TURNSTILE_REQUIRED_WHEN_ENABLED
} from "../src/lib/security/turnstile";
import {
  isFullOnlineSecurityActive,
  isOnlineSecurityEnabled,
  resolveOnlineSecurityProfile
} from "../src/lib/auth/online-security-config";
import {
  resolvePlatformTenant,
  resolveTenancyMode
} from "../src/lib/tenant/platform-tenant";
import {
  listMissingCdnPurgeSettings,
  loadCdnPurgeConfig
} from "../src/lib/edge-cache/cdn-purge-config";
import { syncNodeKeyRingProblems, validateEnv } from "./validate-env";
import { readLiveSyncNodeKeys } from "../src/modules/sync-storage/application/sync-node-auth";
import { checkPayrollAddendumArtifact } from "./lib/payroll-addendum-artifact";
import {
  PAYROLL_ADDENDUM_GATED_MODULE_KEYS,
  readPayrollAddendumFromEnv
} from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { resolvePayoutAccountRings } from "../src/lib/security/payout-account-rings";

export type CheckSeverity = "critical" | "warning" | "info";
export type CheckStatus = "pass" | "fail";

export type SecurityCheckResult = {
  name: string;
  severity: CheckSeverity;
  status: CheckStatus;
  evidence: string;
};

export type OutOfScopeItem = {
  name: string;
  reason: string;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// 1. No hardcoded secret (critical)
// ---------------------------------------------------------------------------

/**
 * Heuristic, not a full secret-scanner. It flags lines that look like
 * `<name containing password/secret/apiKey/token> = "<literal>"`, the
 * object-literal form `name: "<literal>"`, the same with a quoted key
 * (`"x-api-key": "<literal>"`, so `package.json` is covered) or a `string`
 * type annotation (`name: string = "<literal>"`), where:
 *
 * - the line does NOT mention `process.env` (a fallback like
 *   `token: process.env.TOKEN ?? "..."` reads from env, not hardcoded);
 * - the assignment is not a member-expression write like `url.password =
 *   "****"` (excluded by requiring the char before the name not be `.`) —
 *   `scripts/db-migrate.ts` masks a URL password with the literal `"****"`,
 *   which is a redaction placeholder, not a secret;
 * - the literal isn't an obvious placeholder (`change-me`, `xxx`, `***`,
 *   `...`, `redacted`, `todo`) or an i18n/error-code lookup key.
 *
 * Known limitations (documented, not silently hidden):
 * - A line that mentions `process.env` is skipped as a whole, so a literal
 *   elsewhere on that line is not seen. For a wrapped literal this covers the
 *   joined pair of lines.
 * - Of the type annotations only `string` (optionally `| null` or
 *   `| undefined`) is read. `apiKey!: string` and `apiKey: null | string` are
 *   not; `apiKey: ApiKey = "..."` matches only because the type name holds a
 *   keyword.
 * - Not read: a value behind `??` or parentheses, a call argument
 *   (`headers.set("x-api-key", "...")`), the branches of a ternary, and a
 *   quoted key that holds `.`, `:` or `/`.
 * - A wrapped literal is read only when the name and its `=` or `:` end one
 *   line and the literal starts the very next one. A comment or an open
 *   bracket in between, or a type annotation wrapped on its own, hides it.
 * - A second assignment written inside the value of an earlier match is judged
 *   only when that earlier match was excluded.
 * - Cannot see through string concatenation, or through the VALUE of a
 *   template literal it skips (see `TEMPLATE_INTERPOLATION_MARKER` below): a
 *   secret assembled at runtime from pieces is invisible to a line regex.
 * - A variable whose name merely contains one of the four keywords is the
 *   dominant false-positive source. Each known shape is excluded narrowly and
 *   separately below; anything outside those shapes still fires.
 * - Only scans the `.ts`, `.astro` and `.mjs` files of `src/` and `scripts/`,
 *   `astro.config.mjs` and `package.json`. `tests/` is excluded so test
 *   fixtures never count as findings.
 */
const SECRET_KEYWORD = "(?:password|secret|api[_-]?key|token)";
// Either a quoted key (which may hold `-`, as a header name does), or an
// identifier with an optional `string` annotation in front of its `=`.
const SECRET_TARGET =
  `(?:(["'])(?<key>[\\w$-]*${SECRET_KEYWORD}[\\w$-]*)\\2\\]?` +
  `|(?<id>[A-Za-z0-9_$]*${SECRET_KEYWORD}[A-Za-z0-9_$]*)` +
  `(?:\\s*\\??\\s*:\\s*string(?:\\s*\\|\\s*(?:null|undefined))*(?=\\s*=))?)` +
  `\\s*(?<![=!<>])(?<separator>[:=])(?!=)`;

const HARDCODED_SECRET_PATTERN = new RegExp(
  `(^|[^.\\w])${SECRET_TARGET}\\s*(?<quote>["'\x60])(?<value>[^"'\x60]{3,})["'\x60]`,
  "i"
);

/** A line that stops at the `=` or `:`, so that its value is on the next one. */
const WRAPPED_ASSIGNMENT_PATTERN = new RegExp(
  `(^|[^.\\w])${SECRET_TARGET}\\s*$`,
  "i"
);

// Each scan works on a copy, so this shared global regex keeps no state.
const EVERY_HARDCODED_SECRET = new RegExp(
  HARDCODED_SECRET_PATTERN.source,
  "gi"
);

const PLACEHOLDER_VALUE_PATTERN = /^(\*+|x+|change-?me|redacted|todo|\.{3})$/i;

/**
 * An i18n/error-code lookup key (e.g. `"error.token_expired"`) — a lowercase
 * dot-namespaced identifier with no entropy. Real secrets are never valid
 * instances of this shape: they are read from `process.env` (already
 * excluded above) or are high-entropy opaque strings.
 */
const I18N_KEY_LIKE_VALUE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/**
 * A constant holding the NAME of an env var, not a secret — e.g.
 * `const IP_HASH_SECRET_ENV = "AUTH_IP_HASH_SECRET";`
 * (`src/lib/security/client-fingerprint.ts`). Found live by running this
 * script against this repo on the very first run: the variable name contains
 * "SECRET" (matching `HARDCODED_SECRET_PATTERN`'s name group) but the value
 * is the identifier the code later looks up in `process.env` — the line
 * itself never mentions `process.env`, so the existing exclusion misses it.
 * Without this, `bun run security:readiness` reports a false `critical` on
 * unmodified, already-merged, genuinely-secure code and blocks go-live for
 * no reason — the exact way a gate teaches people to ignore it.
 *
 * Deliberately narrow: BOTH the variable name must end in `_ENV` AND the
 * value must be SCREAMING_SNAKE_CASE with at least one underscore (the shape
 * of an env var name). A real leaked credential (`API_SECRET =
 * "AKIAIOSFODNN7EXAMPLE"`) satisfies neither and still fires.
 */
const ENV_VAR_NAME_HOLDER_NAME_PATTERN = /_ENV$/;
const ENV_VAR_NAME_LIKE_VALUE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/**
 * A TypeScript string-literal UNION, not an assignment — `secretSource:
 * "encrypted" | "env"`, `type PasswordResetDenyReason = "not_found" |
 * "expired" | ...`, `type ThemeTokenKind = "color" | "dimension" | ...`. Three
 * of the eleven false positives this exclusion set was written to remove.
 *
 * Recognised by what FOLLOWS the matched literal rather than by guessing at
 * "is this a type declaration", which a line regex cannot decide: a `|`
 * immediately followed by another quoted literal. That continuation has no
 * meaning as a VALUE — `"a" | "b"` evaluates to the number 0 — so a line
 * shaped this way is a type, and a type cannot hold a credential. A
 * single-member union (`type X = "lit"`) is deliberately NOT excluded: it is
 * indistinguishable from an assignment on one line, and no such case exists
 * here.
 */
const STRING_LITERAL_UNION_CONTINUATION = /^\s*\|\s*["'`]/;

/**
 * A constant naming a WIRE LABEL — an HTTP header name, a token prefix, an
 * action identifier — not holding a credential. Five of the eleven:
 * `MACHINE_CREDENTIAL_TOKEN_PREFIX = "awcmsm_"`, `PURGE_TOKEN_HEADER =
 * "X-Edge-Purge-Token"`, `ENROLLMENT_TOKEN_HEADER =
 * "x-awcms-mfa-enrollment-token"` (twice), `PASSWORD_RESET_TURNSTILE_ACTION =
 * "password_reset"`.
 *
 * Narrowed the same way `_ENV` above is, and for the same reason: BOTH halves
 * must agree. The name must END in one of exactly three SCREAMING_SNAKE
 * suffixes (case-sensitive — a lowercase `tokenHeader` is not this shape), AND
 * the value must be word-shaped: ASCII words joined by single `-`/`_`, with an
 * optional trailing `_` for the prefix case. That value shape is what keeps
 * the exclusion from being a hole: base64, hex-with-symbols, JWT-shaped and
 * URL-shaped values all contain characters it rejects (`.`, `/`, `+`, `=`),
 * so `const AUTH_TOKEN_HEADER = "eyJhbGciOi.eyJzdWIi.SflKxwRJ"` still fires.
 *
 * The residual trade, stated rather than hidden: a word-shaped secret
 * deliberately named `..._HEADER` would be skipped. That requires a name that
 * lies about what it holds, which is a different failure from the one this
 * heuristic exists to catch.
 */
const WIRE_LABEL_HOLDER_NAME_PATTERN = /_(?:PREFIX|HEADER|ACTION)$/;
const WIRE_LABEL_LIKE_VALUE_PATTERN =
  /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*_?$/;

/**
 * A template literal that INTERPOLATES — `` `${signingInput}.${sig}` ``
 * (vapid-jwt), `` `/theming/preview-tokens/${token}.css` `` (the preview
 * route), and one docblock line quoting the shape `` `${tenantId}~${rawToken}`
 * ``. The remaining three of the eleven.
 *
 * The value is composed at runtime, so the literal text on the line is not the
 * secret — it is the RECIPE. Requires the backtick delimiter as well as the
 * marker, so `const apiKey = "${literal-dollar-brace}"` in a plain quoted
 * string is untouched, and a template literal with NO interpolation
 * (`` const apiKey = `AKIAIOSFODNN7EXAMPLE` ``) still fires.
 */
const TEMPLATE_INTERPOLATION_MARKER = "${";

/**
 * A quoted value that is one interpolation and nothing else: `${name}`, or the
 * start of a call that the value pattern cut at a quote (`${list.join(`). This
 * is a shell assignment written inside a template literal. A literal before,
 * after or inside it (a suffix, a `??` fallback) does not fit.
 */
const WHOLE_INTERPOLATION_VALUE = /^\$\{[\w.$]+(?:(?:\(\))?\}|\()$/;

// `:(glob)` lets `**/` match no directory at all; without it the files directly
// under `src/` and `scripts/` are not listed.
const SECRET_SCAN_PATHSPECS = [
  ":(glob)src/**/*.ts",
  ":(glob)src/**/*.astro",
  ":(glob)src/**/*.mjs",
  ":(glob)scripts/**/*.ts",
  ":(glob)scripts/**/*.mjs",
  "astro.config.mjs",
  "package.json"
];

// This script's own file is excluded: it legitimately declares constants
// whose *names* contain "secret" (the sync placeholder below) while holding
// known-safe placeholder strings. A secret scanner should not flag itself.
const SECRET_SCAN_SELF_EXCLUDE = "scripts/security-readiness.ts";

/**
 * Values that carry no secret whatever the name is: a boolean, a redaction
 * marker, and a template made of `<placeholder>` parts (the whole value, so a
 * generated password that merely contains `<` and `>` still fires).
 */
const NON_SECRET_VALUE_PATTERNS = [
  /^(?:true|false)$/,
  /^\[redacted(?:-[a-z]+)*\]$/,
  /^(?:[a-z]{1,8}\d{0,2}\.)?<[a-z][A-Za-z]*>(?:\.<[a-z][A-Za-z]*>)*$/
];

/**
 * Shapes where BOTH the name and the value must agree, each written for one
 * kind of line in this repo: a DOM element id, a form field name, a CSS path,
 * a lock name, a generated-block marker, a database role name, an error
 * message, a dummy password hash, a key-derivation purpose prefix, and a token
 * format version. They are deliberately tight. The residual trade is a real
 * secret that has exactly the shape AND sits under a name that lies about it.
 */
const NAMED_VALUE_EXCLUSIONS: ReadonlyArray<{ name: RegExp; value: RegExp }> = [
  { name: /^secretId$/, value: /^[a-z]+(?:-[a-z]+)*-secret$/ },
  { name: /TokenField$/, value: /^[a-z]+(?:[A-Z][a-z]+)*Token$/ },
  {
    name: /^(?:tokensPath|TOKENS_FILE)$/,
    value: /^\/?src(?:\/[a-z][a-z-]*)+\.css$/
  },
  // An advisory lock is named after its job.
  { name: /_LOCK_NAME$/, value: /^[a-z]+(?:-[a-z]+)*:[a-z]+(?:-[a-z]+)*$/ },
  // The comment that marks where a generated block begins or ends.
  {
    name: /_(?:BEGIN|END)$/,
    value: /^# (?:BEGIN|END) GENERATED: [a-z ():-]+$/
  },
  { name: /_ROLE(?:_NAME)?$/, value: /^awcms(?:_[a-z]+)+$/ },
  // A sentence for a person: four or more words of letters only.
  { name: /_MESSAGE$/, value: /^[A-Za-z]+(?: [A-Za-z]+){3,}\.? ?$/ },
  // A password hash of a fixed string, verified so that a missing account costs
  // the same time as a wrong password.
  { name: /^DUMMY_PASSWORD_HASH$/, value: /^\$argon2id\$/ },
  { name: /_PREFIX$/, value: /^[a-z]+(?:_[a-z]+)*:v\d{1,2}:$/ },
  { name: /_TOKEN_VERSION$/, value: /^[a-z]{1,4}\d{1,2}$/ }
];

/**
 * Literals that were read one by one and are fixtures of a throwaway local or
 * CI environment, or of a schema format. File, name and value must all be
 * equal: a changed value, or the same line in another file, fires again.
 */
const REVIEWED_FIXTURE_LITERALS = [
  ["scripts/api-contract-fixtures.ts", "password", "example-password"],
  ["scripts/ci-local.ts", "E2E_PASSWORD", "e2e-password-123"],
  ["scripts/restore-drill.ts", "APP_PASSWORD", "drill_app_role_password"],
  ["scripts/restore-drill.ts", "WORKER_PASSWORD", "drill_worker_role_password"]
] as const;

const SECRET_WORD_AT_END = /(?:password|secret|key|token)s?_?\d*$/;

/**
 * A lookup table entry that maps a key to its own snake_case spelling, such as
 * `passwordReset: "password_reset"`. Only the object form (`:`), and never a
 * value that ends in a secret word: `adminPassword: "admin_password"` is a
 * default credential. `api_token` and `bot_token` are the two credential FIELD
 * names that are listed by themselves.
 */
function isSelfNamingEntry(
  name: string,
  separator: string,
  value: string
): boolean {
  const snakeName = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

  return (
    separator === ":" &&
    value === snakeName &&
    (/^(?:api|bot)_token$/.test(value) || !SECRET_WORD_AT_END.test(value))
  );
}

/**
 * `job: SocialTokenJob = "social-publishing:token-exchange"`: what matched as
 * the name is the TYPE of a parameter, and the value is a job name. The
 * identifier in front of the colon must not look like a secret itself.
 */
function isJobNameDefault(
  before: string,
  name: string,
  value: string
): boolean {
  const declared = /([A-Za-z0-9_$]+)\??\s*:\s*$/.exec(before)?.[1];

  return (
    declared !== undefined &&
    !/password|secret|api[_-]?key|token/i.test(declared) &&
    /Job$/.test(name) &&
    /^[a-z]+(?:-[a-z]+)*:[a-z]+(?:-[a-z]+)*$/.test(value)
  );
}

export function scanLineForHardcodedSecret(
  line: string,
  file?: string
): string | null {
  if (line.includes("process.env")) {
    return null;
  }

  // Every match: an excluded entry must not hide the next one, including one
  // written inside its own value, so the search resumes at the opening quote.
  const pattern = new RegExp(EVERY_HARDCODED_SECRET);
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(line)) !== null) {
    const [whole, lead = ""] = match;
    const { key, id, separator, quote, value } = match.groups!;
    const name = key ?? id;

    if (!name || !separator || !quote || !value) {
      continue;
    }

    // What follows the closing quote — the only way to tell a string-literal
    // UNION apart from an assignment, since both start identically.
    const rest = line.slice(match.index + whole.length);
    const before = line.slice(0, match.index + lead.length);

    const excluded =
      PLACEHOLDER_VALUE_PATTERN.test(value) ||
      I18N_KEY_LIKE_VALUE_PATTERN.test(value) ||
      STRING_LITERAL_UNION_CONTINUATION.test(rest) ||
      (quote === "`" && value.includes(TEMPLATE_INTERPOLATION_MARKER)) ||
      WHOLE_INTERPOLATION_VALUE.test(value) ||
      // `shown ? "password" : "text"` is a ternary, not a key.
      (key !== undefined && separator === ":" && /\?\s*$/.test(before)) ||
      (ENV_VAR_NAME_HOLDER_NAME_PATTERN.test(name) &&
        ENV_VAR_NAME_LIKE_VALUE_PATTERN.test(value)) ||
      (WIRE_LABEL_HOLDER_NAME_PATTERN.test(name) &&
        WIRE_LABEL_LIKE_VALUE_PATTERN.test(value)) ||
      // The exclusions below judge the whole value, so they apply only when
      // the literal ends with the quote it started with: the pattern also
      // ends a value at another kind of quote (`"true'..."`).
      (whole.endsWith(quote) &&
        (NON_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)) ||
          NAMED_VALUE_EXCLUSIONS.some(
            (shape) => shape.name.test(name) && shape.value.test(value)
          ) ||
          REVIEWED_FIXTURE_LITERALS.some(
            (entry) =>
              entry[0] === file && entry[1] === name && entry[2] === value
          ) ||
          isSelfNamingEntry(name, separator, value) ||
          isJobNameDefault(before, name, value)));

    if (!excluded) {
      return name;
    }

    // The quote itself stays in reach: it is the character in front of a name.
    pattern.lastIndex = match.index + whole.length - value.length - 2;
  }

  return null;
}

/**
 * Every finding of one file, by line number. A line that stops at the `=` or
 * `:` is also judged together with the literal the formatter moved below it,
 * after the line alone, so that the next line cannot hide its own finding.
 */
export function scanSourceForHardcodedSecrets(
  content: string,
  file?: string
): Array<{ line: number; name: string }> {
  const lines = content.split("\n");

  return lines.flatMap((line, index) => {
    const next = lines[index + 1]?.trim() ?? "";
    const wrapped =
      /^["'`]/.test(next) && WRAPPED_ASSIGNMENT_PATTERN.test(line);
    const name =
      scanLineForHardcodedSecret(line, file) ??
      (wrapped
        ? scanLineForHardcodedSecret(`${line.trimEnd()} ${next}`, file)
        : null);

    return name ? [{ line: index + 1, name }] : [];
  });
}

export async function checkNoHardcodedSecret(
  rootDir = process.cwd()
): Promise<SecurityCheckResult> {
  const name = "No hardcoded secret";
  const severity: CheckSeverity = "critical";

  try {
    const trackedOutput = execFileSync(
      "git",
      ["ls-files", ...SECRET_SCAN_PATHSPECS],
      { cwd: rootDir, encoding: "utf8" }
    );
    const trackedFiles = trackedOutput
      .split("\n")
      .filter(Boolean)
      .filter((file) => file !== SECRET_SCAN_SELF_EXCLUDE);

    const findings: string[] = [];

    for (const file of trackedFiles) {
      const content = await readFile(path.join(rootDir, file), "utf8");

      for (const hit of scanSourceForHardcodedSecrets(content, file)) {
        findings.push(`${file}:${hit.line} (variable "${hit.name}")`);
      }
    }

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Suspicious literal assigned to a secret-like variable: ${findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Scanned ${trackedFiles.length} tracked file(s) under src/, scripts/, and config — no literal secret-like assignment found (heuristic regex, see source comment for limits).`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not run the secret scan: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 2. .env not tracked by git (critical)
// ---------------------------------------------------------------------------

export function checkEnvNotTracked(
  rootDir = process.cwd()
): SecurityCheckResult {
  const name = ".env not tracked by git";
  const severity: CheckSeverity = "critical";

  try {
    const output = execFileSync("git", ["ls-files"], {
      cwd: rootDir,
      encoding: "utf8"
    });
    const trackedEnvFiles = output
      .split("\n")
      .filter(Boolean)
      .filter((file) => file === ".env" || file.endsWith("/.env"));

    if (trackedEnvFiles.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `.env file(s) are tracked by git: ${trackedEnvFiles.join(", ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence:
        "git ls-files does not include any .env file (only .env.example is tracked)."
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not run "git ls-files": ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Password hashing is modern (argon2id) (critical)
// ---------------------------------------------------------------------------

/**
 * Calls the real `hashPassword` and inspects the hash it actually produces
 * rather than grepping `src/lib/auth/password.ts` for a literal: the produced
 * hash is a stronger signal, and it also catches an options object that no
 * longer reaches `Bun.password.hash`.
 */
export async function checkPasswordHashingModern(): Promise<SecurityCheckResult> {
  const name = "Password hashing is modern (argon2id)";
  const severity: CheckSeverity = "critical";

  try {
    const hash = await hashPassword("security-readiness-synthetic-check");

    if (hash.startsWith("$argon2id$")) {
      return {
        name,
        severity,
        status: "pass",
        evidence:
          "hashPassword() produced a $argon2id$ hash (PASSWORD_HASH_OPTIONS in src/lib/auth/password.ts)."
      };
    }

    return {
      name,
      severity,
      status: "fail",
      evidence: `hashPassword() produced a hash that is not argon2id: "${hash.slice(0, 16)}...".`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not call hashPassword(): ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Login lockout is implemented (critical)
// ---------------------------------------------------------------------------

export async function checkLoginLockoutImplemented(): Promise<SecurityCheckResult> {
  const name = "Login lockout is implemented, and counted atomically";
  const severity: CheckSeverity = "critical";
  const now = new Date("2026-01-01T00:00:00.000Z");

  // TWO halves, because either alone can be true while lockout does not work
  // (Issue #483).
  //
  // The policy half is what this check used to be, and on its own it was
  // reassuring about the wrong thing: it confirmed that a pure function
  // returned a lockout timestamp, while the route wrote a JS-computed absolute
  // counter that concurrent requests overwrote. The check passed for two years
  // over a lockout that K parallel attempts could hold at one.
  const result = evaluateLoginAttempt({
    now,
    tenantStatus: "active",
    identity: { status: "active", failedLoginCount: 4, lockedUntil: null },
    tenantUserStatus: "active",
    passwordMatches: false,
    maxFailedAttempts: 5,
    lockoutMinutes: 15
  });

  const policyCounts =
    result.outcome === "deny" &&
    result.countFailedAttempt === true &&
    result.lockoutCandidateAt instanceof Date;

  // The mechanism half: the increment must be an expression over the COLUMN,
  // evaluated by PostgreSQL. A parameterised absolute value is the defect.
  //
  // ADR-0086 moved the counter off `awcms_identities` and onto
  // `awcms_principals`, so the writer moved with it — this check follows it
  // rather than keeping a green result about a mechanism that no longer decides
  // anything. That failure mode is not hypothetical: this check kept passing
  // against the old route until its own test went red, which is exactly the
  // "writer moved, readers did not" class it was meant to be immune to.
  const route = await readFile(
    path.join(
      process.cwd(),
      "src/modules/identity-access/application/principal-store.ts"
    ),
    "utf8"
  );
  const incrementsInDb =
    /failed_login_count\s*=\s*failed_login_count\s*\+\s*1/.test(route);
  const locksConditionallyInDb =
    /CASE\s+WHEN\s+failed_login_count\s*\+\s*1\s*>=/.test(route);

  if (policyCounts && incrementsInDb && locksConditionallyInDb) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "evaluateLoginAttempt() marks a 5th consecutive failure as countable with a lockout timestamp, and login.ts increments `failed_login_count = failed_login_count + 1` with a `CASE WHEN … >= max` lock — computed by PostgreSQL, not read-modify-written in JS."
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence: `login lockout is not enforced atomically — policyCounts=${policyCounts} incrementsInDb=${incrementsInDb} locksConditionallyInDb=${locksConditionallyInDb}; result=${JSON.stringify(result)}.`
  };
}

// ---------------------------------------------------------------------------
// 5. RLS enabled AND forced on tenant-scoped tables (critical) — Issue #142
// ---------------------------------------------------------------------------

/**
 * Single source of truth for every GLOBAL, RLS-free table. Maps each table's
 * name to the privileges `awcms_app` must NOT hold on it at runtime — and, by
 * its KEYS, defines the set of `awcms_%` tables that are intentionally RLS-free
 * because they are not tenant-scoped (no per-tenant row ownership). Derived by
 * reading `sql/*.sql` directly, not guessed: these are exactly the `awcms_%`
 * tables that are `CREATE TABLE`d but never `ENABLE ROW LEVEL SECURITY`d.
 *
 * - `awcms_schema_migrations` (sql/001) — migration bookkeeping ledger.
 * - `awcms_modules` (sql/008) — global module registry, no `tenant_id`.
 * - `awcms_module_dependencies`, `awcms_module_navigation`,
 *   `awcms_module_jobs`, `awcms_module_health_checks` (sql/008) —
 *   code-derived module registry metadata (dependency graph, admin nav,
 *   job/command catalog, instance-level health check history), synced from
 *   trusted per-module descriptors (each module's own `module.ts`), never
 *   tenant-writable.
 * - `awcms_tenants` (sql/002) — the tenant table itself; each row IS a
 *   tenant, it does not belong to one. `sql/017`'s header and
 *   `src/lib/jobs/batching.ts` both rely on this being RLS-free.
 * - `awcms_permissions` (sql/005) — global `module.activity.action`
 *   permission catalog, shared by every tenant.
 * - `awcms_setup_state` (sql/006) — global singleton setup lock that exists
 *   before any tenant does.
 *
 * ## Why ONE map, not two lists (Issue #162 / L2)
 *
 * This used to be two independent structures: an `RLS_FREE_TABLES` set (read by
 * `checkRlsEnabled`) plus a separate forbidden-privilege map (read by
 * `checkRuntimeRoleGrants`). The auditor of PR #161 flagged the "one-list
 * omission" gap: a future global RLS-free table added to the SET (to satisfy
 * `checkRlsEnabled`) but forgotten in the forbidden-privilege MAP was
 * `continue`d as "full DML kept by design" and passed silently — the exact "a
 * new global table inherits blanket DML from `ALTER DEFAULT PRIVILEGES`"
 * regression this whole check exists to catch. Merging them means you cannot
 * register a table in one place without the other: adding a key here FORCES an
 * explicit privilege declaration for it, and `checkRuntimeRoleGrants` fails
 * closed ("assert zero write") on any RLS-free table still missing one.
 *
 * The value is the list of privileges FORBIDDEN for `awcms_app`:
 * - `[]` — full DML legitimately kept. The five module-registry tables are
 *   written at request time by `descriptor-sync.ts`/`health-registry.ts` (see
 *   `sql/021`'s header). A DELIBERATE, explicit "allow" a reviewer can see and
 *   challenge — not an implicit default.
 * - `["INSERT", "UPDATE", "DELETE"]` — read-only at runtime, every write
 *   forbidden: `awcms_permissions` (global permission catalog, never written by
 *   the app) and `awcms_schema_migrations` (migration ledger, only `db:migrate`
 *   as owner writes it).
 * - `["DELETE"]` — keep SELECT/INSERT/UPDATE, forbid DELETE only:
 *   `awcms_setup_state` (setup-fallback singleton). `awcms_tenants` (tenant
 *   settings + lifecycle writers, setup-fallback bootstrap) is the same except
 *   that its UPDATE is COLUMN-level only: the exact columns are pinned in
 *   `GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS` (Issue #1996, `sql/1001`).
 *
 * Anything NOT keyed here that matches `awcms_%` is treated as tenant-scoped and
 * MUST have both `relrowsecurity` and `relforcerowsecurity` (`checkRlsEnabled`)
 * AND all four grants (`checkRuntimeRoleGrants`). That default-deny direction is
 * the point: a new migration adding a tenant table needs no registration to be
 * protected; a new genuinely-global table is the one case that requires a
 * deliberate edit here, with a reason — the correct place to force that
 * conversation.
 */
export const GLOBAL_TABLE_FORBIDDEN_PRIVILEGES: Record<string, string[]> = {
  // Module registry (sql/008) — global, code-derived, full DML kept by design.
  awcms_modules: [],
  awcms_module_dependencies: [],
  awcms_module_navigation: [],
  awcms_module_jobs: [],
  awcms_module_health_checks: [],
  // Read-only at runtime — every write forbidden.
  awcms_permissions: ["INSERT", "UPDATE", "DELETE"],
  awcms_schema_migrations: ["INSERT", "UPDATE", "DELETE"],
  // Write-limited — only DELETE forbidden at table level. UPDATE is further
  // limited to named columns by `GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS`.
  awcms_tenants: ["DELETE"],
  awcms_setup_state: ["DELETE"],
  // Global reference data (ADR-0046, sql/080) — Indonesia administrative
  // regions. Global because the rows are identical for every tenant (province
  // "Aceh" is not tenant-owned data), NOT because access is unguarded: every
  // endpoint over them still runs session + tenant context + default-deny ABAC.
  //
  // The dataset table keeps UPDATE: activate/rollback is a request-path action
  // that flips `status`/`activated_at`/`activated_by` (ADR-0046 §5). The region
  // table is read-only at request time — rows are written exclusively by the
  // import job as `awcms_worker`. Neither may DELETE: a dataset is superseded,
  // never deleted, so 91k rows are never one wrong query away.
  awcms_idn_region_datasets: ["INSERT", "DELETE"],
  awcms_idn_admin_regions: ["INSERT", "UPDATE", "DELETE"],
  // Workflow retention floors (ADR-0185, Issue #1818, sql/756) — the months an
  // approval is kept after it completed, per governed resource type. Global
  // because a floor is a policy of the platform, not tenant data, and written
  // ONLY by migrations: a request path that could write a floor could shorten
  // the retention of the evidence its own employment or tax obligations rest on.
  // `awcms_app` holds NO privilege on it at all (sql/756 revokes SELECT too);
  // the eligibility function reads it as the purge owner role (S2).
  awcms_workflow_resource_retention: ["INSERT", "UPDATE", "DELETE"],
  // Entitlement catalogue (ADR-0084, sql/109) — the operator's plan catalogue.
  // Global because a plan is not tenant-owned data: `pro` means the same thing
  // to every customer, exactly as `province "Aceh"` does above.
  //
  // Read-only at runtime, all three, and this is the strongest form of that
  // claim in this list. `awcms_permissions` is read-only because inventing a
  // permission at request time would be absurd; these are read-only because
  // writing one would be an ESCALATION. There is no `tenant_id` here for a
  // policy to police, so a request path holding INSERT on
  // `awcms_plan_entitlements` could award itself any feature and no RLS policy
  // would object. Creating or repricing a plan is a migration; assigning a
  // TENANT to a plan is a request-path write on `awcms_tenant_subscriptions`,
  // which is tenant-scoped, FORCE-RLS'd, and keeps all four verbs.
  // Global credential store (ADR-0085, sql/112). The ONLY global table here that
  // keeps write verbs, and the narrowing is the point: SELECT/INSERT/UPDATE are
  // what login and credential promotion need; DELETE is withheld permanently.
  //
  // A principal is what a human's login depends on across every tenant. The
  // runtime has no operation that should remove one, and recovery from a wrongly
  // deleted row is a RESTORE rather than an INSERT — every
  // `awcms_identities.principal_id` pointing at it would have to be re-derived.
  //
  // Three other controls stand in for the RLS this table does not have; see
  // ADR-0085. The one with teeth in this file is right here.
  awcms_principals: ["DELETE"],
  // Global MFA factor and recovery codes (ADR-0087, sql/114). Global for the
  // same reason the credential above is: the second factor authenticates a
  // HUMAN, and a person with identities in three tenants has one authenticator,
  // not three. The four controls standing in for RLS are ADR-0085's, reused.
  //
  // DELETE is granted here where it is withheld one line up, and the difference
  // is reasoned rather than inherited. A principal is what a human's whole login
  // rests on and recovery from a wrongly deleted one is a RESTORE. A recovery
  // code is the opposite: deleting one is what `disable`, `regenerate`, and
  // administrative reset have done since ADR-0027, and a missing row means "that
  // code is spent", not "this human cannot log in". The factor table keeps
  // DELETE because enrolment discards a superseded PENDING factor — a secret
  // that was displayed as a QR and never confirmed, which is the one row here
  // that should leave no trace. A CONFIRMED factor is never deleted; it is
  // disabled, which is why `disabled_by_tenant_id` can answer "who reset me".
  awcms_principal_mfa_factors: [],
  awcms_principal_mfa_recovery_codes: [],
  // Global display preferences (ADR-0095, sql/128) — UI locale and colour theme.
  // Global for the same reason as the two lines above: the language a person
  // reads is a property of that person, and ADR-0088's tenant-selection screen
  // renders before any tenant exists to scope it to.
  //
  // DELETE forbidden, unlike the recovery codes above. A spent recovery code is
  // deleted because "gone" is its correct end state; a preference is never gone,
  // it is reset — which this schema models as `NULL` ("not chosen"), reachable
  // with the UPDATE already granted. INSERT and UPDATE are the upsert the
  // account screen performs; SELECT is required BY that upsert's `ON CONFLICT`,
  // not merely by reads.
  awcms_principal_preferences: ["DELETE"],
  // Global passkey credentials (ADR-0168 S2b, sql/472). Global for the reason
  // the MFA factor two entries up is: a passkey authenticates the HUMAN. Only
  // DELETE is forbidden here: the runtime holds INSERT and UPDATE on named
  // COLUMNS only, and the column-level branch of this gate refuses a column
  // grant on any verb listed as forbidden, so listing them would flag the
  // reviewed grants themselves. The owner, credential id, key, algorithm,
  // backup-eligible flag, RP id and AAGUID are never in an UPDATE grant, so
  // they cannot change after registration; `checkPasskeyStoreGuards` pins the
  // EXACT INSERT and UPDATE column sets (`has_column_privilege` is true for a
  // table-wide grant too, so a widened grant fails there). DELETE is withheld
  // for good: a revoked credential stays, so its id can never be attached to
  // anyone again (ADR-0168 section 7).
  awcms_principal_passkeys: ["DELETE"],
  awcms_entitlements: ["INSERT", "UPDATE", "DELETE"],
  awcms_plans: ["INSERT", "UPDATE", "DELETE"],
  awcms_plan_entitlements: ["INSERT", "UPDATE", "DELETE"],
  // The worker's e-mail category allow-list (ADR-0164, sql/410). Global and
  // read-only at runtime for the strongest reason on this list: a runtime path
  // holding INSERT here could widen what the INSERT guard admits and no RLS
  // policy would object, there being no tenant column. The guard covers INSERT
  // only; its UPDATE is column-only since sql/415 (Issue #1364). Adding a category is a migration. `awcms_worker` keeps SELECT (the guard
  // trigger runs as the inserting role) and is keyed in `WORKER_ROLE_GRANTS`.
  awcms_email_worker_categories: ["INSERT", "UPDATE", "DELETE"],
  // The shared single-use burn ledger of the public-form challenge seam
  // (Issue #1524, sql/470). Global and RLS-free: the burn key is independent of
  // form and tenant by design, and a row is a hash and two database-clock
  // instants, nothing about a person. SELECT (for `ON CONFLICT`), INSERT (the
  // claim) and DELETE (the seam's bounded sweep, which a trigger confines to
  // rows past their expiry) are kept; UPDATE is forbidden, so a burn is
  // immutable once written and a writer cannot extend or shorten its window.
  awcms_public_form_challenge_burns: ["UPDATE"],
  // Inbox sources the worker may record a reply event for (Issue #2561,
  // sql/1520). Global and written only by migrations: a row widens what the
  // worker role may put into the event log, and `awcms_app` holds no privilege
  // on the table. `awcms_worker` keeps SELECT for the guard trigger and is
  // keyed in `WORKER_ROLE_GRANTS`.
  awcms_inbox_worker_reply_sources: ["INSERT", "UPDATE", "DELETE"]
};

/**
 * Privileges `awcms_app` MUST hold on a global RLS-free table (the other
 * direction of {@link GLOBAL_TABLE_FORBIDDEN_PRIVILEGES}), so a revoke that
 * would break its one writer fails the check instead of the first request.
 * Only tables whose writer is pinned here are listed; the rest keep the
 * forbidden-privileges direction alone.
 */
export const GLOBAL_TABLE_REQUIRED_PRIVILEGES: Record<string, string[]> = {
  // Claim (SELECT for ON CONFLICT, INSERT) and the seam's sweep (DELETE).
  awcms_public_form_challenge_burns: ["SELECT", "INSERT", "DELETE"]
};

/**
 * Global RLS-free tables on which `awcms_app` may UPDATE only the NAMED columns
 * (Issue #1996, `sql/1001`). A table-wide UPDATE is forbidden here even though
 * the table's `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` entry does not list UPDATE:
 * `checkRuntimeRoleGrants` flags a table-level UPDATE grant and compares the
 * set of columns `awcms_app` may update with this list exactly, both ways, via
 * `has_column_privilege` (true for a table-wide grant too, so a re-grant of
 * table-wide UPDATE turns the gate red).
 *
 * `awcms_tenants` has no RLS (ADR-0003), so the grant is the only fence that
 * survives an injection on an `awcms_app` path. Every writer, by call site:
 * `tenant-settings-directory.ts` (tenant_name, legal_name, default_locale,
 * default_theme, updated_at, updated_by) and `tenant-lifecycle.ts` (status,
 * suspended_at, suspension_reason, updated_at).
 */
export const GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS: Record<string, string[]> = {
  awcms_tenants: [
    "default_locale",
    "default_theme",
    "legal_name",
    "service_ended_at",
    "status",
    "suspended_at",
    "suspension_reason",
    "tenant_name",
    "updated_at",
    "updated_by"
  ]
};

/**
 * The set of intentionally RLS-free tables, DERIVED from the single source of
 * truth above so the two can never diverge (see that comment for the L2 gap
 * this closes). Read by `checkRlsEnabled` to know which `awcms_%` tables are
 * exempt from the RLS-forced requirement.
 */
const RLS_FREE_TABLES = new Set(Object.keys(GLOBAL_TABLE_FORBIDDEN_PRIVILEGES));

/**
 * Narrowed tenant tables whose UPDATE is column-level by design, with the exact
 * columns `awcms_app` may update.
 */
const NARROWED_TABLE_APP_COLUMN_UPDATE_GRANTS: Record<
  string,
  readonly string[]
> = {
  [SYNC_NODE_KEY_TABLE]: SYNC_NODE_KEY_APP_UPDATE_COLUMNS
};

/** The same for INSERT: a narrowed table whose INSERT is column-level. */
const NARROWED_TABLE_APP_COLUMN_INSERT_GRANTS: Record<
  string,
  readonly string[]
> = {
  [SYNC_NODE_KEY_TABLE]: SYNC_NODE_KEY_APP_INSERT_COLUMNS
};

/**
 * Tenant-scoped tables whose runtime privileges are deliberately NARROWER than
 * the default, with the exact set `awcms_app` may still hold.
 *
 * Two kinds live here, and the constant's name describes only the first. Most
 * entries are RETIRED tables narrowed to `SELECT`. `awcms_subject_requests`
 * (ADR-0094) is the other kind: a live, actively-written ledger that keeps
 * every verb except `DELETE`. The mechanism is identical — an exact set,
 * enforced both ways — so it earns its place here rather than a second registry
 * that would have to be kept in step with this one.
 *
 * The default for a tenant-scoped table is all four verbs, and that default is
 * load-bearing: a FORCE-RLS table the runtime cannot write is a `permission
 * denied` waiting for the first request, and nothing else in the repo would say
 * so. Retiring a table inverts that expectation, so the retirement has to be
 * DECLARED here rather than merely performed in a migration — the same
 * discipline `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` applies to RLS-free tables, and
 * for the same reason: the check must be able to tell "narrowed on purpose" from
 * "broken", and only a human can supply that difference.
 *
 * Both directions are then enforced against the entry, so this is not an escape
 * hatch: a listed table that regains INSERT fails just as loudly as an unlisted
 * one that loses SELECT.
 */
export const RETIRED_TENANT_TABLE_PRIVILEGES: Record<string, string[]> = {
  // ADR-0079 / `sql/103`. Read-only history of role grants made before
  // `awcms_access_policies` became the single grant table. SELECT is retained so
  // an investigator can still answer "who held what in March"; every write is
  // revoked, because a row that can be added or edited is not history, and a row
  // that cannot be revoked must not be one the runtime can create.
  // Issue #1341 / `sql/408`. NOT retired -- the audit trail, actively written on
  // every sensitive action. Narrowed to SELECT + INSERT: a row the runtime can
  // UPDATE or DELETE is not evidence, and a compromised web process must not be
  // able to rewrite or erase the record of what it did. Retention is the one
  // legitimate DELETE and it belongs to `awcms_worker` (`WORKER_ROLE_GRANTS`).
  // `sql/019` granted all four verbs schema-wide, so only the REVOKE achieves it.
  awcms_audit_events: ["SELECT", "INSERT"],
  // Issue #1918 / `sql/710`. NOT retired -- the legal-hold register every purge
  // and anonymisation path consults. The application INSERTs a hold and releases
  // it (an UPDATE) and does nothing else, so DELETE is removed: a hold is
  // released, never erased, and a role that could erase one could make the data
  // it freezes purgeable. The triggers of `LEGAL_HOLD_GUARD_TRIGGERS` are the
  // second layer (they bind every role): no DELETE, born active, UPDATE only
  // to release.
  awcms_data_lifecycle_legal_holds: ["SELECT", "INSERT", "UPDATE"],
  // Issue #960 / `sql/1400`. NOT retired -- the event log of a run, append-only. Only the
  // trigger of a run writes it, with the rights of the runtime, so no code of the module
  // does and the entry is here and not in its descriptor.
  awcms_hr_payroll_run_events: ["SELECT", "INSERT"],
  // Issue #2352 / `sql/1340`. NOT retired -- channel credentials, still stored,
  // replaced and erased by the runtime. Its SELECT is COLUMN-level, every column
  // but `ciphertext`; the exact columns are pinned by
  // `findChannelSecretAppReadFindings`.
  awcms_channel_secrets: ["INSERT", "UPDATE", "DELETE"],
  // ADR-0200 / `sql/1560`. NOT retired -- the signing key of a sync node. No
  // table-level verb at all: SELECT, UPDATE and (sql/1910) INSERT are
  // COLUMN-level (never a ciphertext read) and there is no DELETE. The exact
  // columns are pinned by
  // `findSyncNodeKeyRightFindings`.
  awcms_sync_node_keys: [],
  // ADR-0200 / `sql/1710`. NOT retired -- the replay store of sync version 3.
  // The web role stores a nonce and can neither change nor remove one.
  awcms_sync_node_nonces: ["SELECT", "INSERT"],
  // `sql/1154`: the approval of a netting. The same.
  awcms_hr_payroll_recovery_approvals: ["SELECT"],
  // Issue #958 / `sql/1381`. NOT retired -- what was decided about each finalized run
  // when a pay rule was published for its period. Only the trigger of a publication
  // writes it, with the rights of the runtime, and it is append-only. It is here and
  // not in the descriptor because no code of the module writes it.
  awcms_hr_payroll_rule_run_decisions: ["SELECT", "INSERT"],
  // Issue #1346 / `sql/409`. The remaining append-only ledgers, narrowed the same
  // way and for the same reason. Each was audited by call site: the runtime only
  // INSERTs and SELECTs them. The decision-log retention DELETE belongs to
  // `awcms_worker` (`WORKER_ROLE_GRANTS`); `awcms_domain_events` is an outbox
  // whose processing state lives in `awcms_domain_event_deliveries`, not here.
  awcms_abac_decision_logs: ["SELECT", "INSERT"],
  // Issue #1482 / `sql/432`. NOT retired -- the per-tenant ABAC policy version,
  // written ONLY by the SECURITY DEFINER trigger on `awcms_abac_policies`. The
  // runtime reads it and nothing more: a runtime that could write it could set
  // a version back to the one its stale policy cache holds.
  awcms_abac_policy_versions: ["SELECT"],
  // Issue #2109 / `sql/948`. NOT retired -- manifests of generated exports. The
  // runtime INSERTs a run and severs `requested_by` on erasure (an UPDATE; the
  // clock `expires_at` is guarded by `sql/192`), and nothing else: the one
  // legitimate DELETE is the retention purge, run as `awcms_worker` within the
  // `sql/191` floor (`WORKER_ROLE_GRANTS`). A runtime that could DELETE would
  // bypass that floor.
  awcms_reporting_export_runs: ["SELECT", "INSERT", "UPDATE"],
  // Issue #1681 / `sql/953`. The lead funnel projection and its state row: the
  // request role only READS them. The one writer is `awcms_crm_lead_funnel_refresh`
  // (a SECURITY DEFINER function owned by `awcms_crm_lead_funnel_builder`, pinned
  // by `checkCrmLeadFunnelBoundary`), reached by `awcms_worker` through EXECUTE.
  awcms_crm_lead_funnel_daily: ["SELECT"],
  awcms_crm_lead_funnel_state: ["SELECT"],
  awcms_access_policy_events: ["SELECT", "INSERT"],
  awcms_business_scope_assignment_events: ["SELECT", "INSERT"],
  // Issue #1397 / `sql/1590`. Append-only histories that only the archive job
  // removes, as `awcms_worker`.
  awcms_tenant_status_transitions: ["SELECT", "INSERT"],
  awcms_domain_event_replays: ["SELECT", "INSERT"],
  awcms_domain_events: ["SELECT", "INSERT"],
  awcms_access_assignments: ["SELECT"],
  // Issues #1521 and #1627 / `sql/468`, `sql/490`. NOT retired: the tenant's
  // test-recipient allowlist for the email test send, read by the test-send route
  // and added to / removed from by the management routes. The request role holds
  // exactly SELECT, INSERT and DELETE. UPDATE stays revoked on purpose: a row is
  // never edited (a different address is a different hash), and a verb no route
  // uses is one a compromised process could use to repoint an allowed hash at an
  // address of its choosing. The exact set is enforced both ways by
  // `checkRuntimeRoleGrants`; `checkEmailTestRecipientsGrants` proves it by
  // behaviour as `awcms_app` under FORCE RLS.
  awcms_email_test_recipients: ["SELECT", "INSERT", "DELETE"],
  // ADR-0087 / `sql/114`. The tenant-scoped MFA factor and its recovery codes,
  // superseded by the principal-scoped pair. Retained populated as history (the
  // ADR-0079 disposition) and narrowed to SELECT, which is the part that makes
  // the supersession real rather than nominal: a legacy table the runtime can
  // still WRITE is a second place a factor can be enrolled, and the day some
  // path writes there again is the day one human has two second factors and only
  // one of them is the one login checks.
  awcms_identity_mfa_factors: ["SELECT"],
  awcms_identity_mfa_recovery_codes: ["SELECT"],
  // ADR-0168 S2b / `sql/472` (Issue #1405). NOT retired -- the passkey
  // ceremony challenges, issued and consumed by the runtime. Narrowed by
  // removing DELETE: a challenge is consumed (a state the guard trigger lets
  // happen exactly once), never removed by the process that issued it, and only
  // the retention job (`awcms_worker`) purges it, on `expires_at`, which no
  // role can change after INSERT.
  awcms_passkey_challenges: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0094 / `sql/125`. NOT retired — actively written on every subject
  // request. Narrowed by removing exactly one verb: the row recording that an
  // erasure was requested, approved, and executed must not be removable by the
  // role that executes erasures, or the accountability record is only as
  // durable as the convenience of the person it would incriminate.
  //
  // The `REVOKE` is what achieves it. `sql/019` grants all four verbs over the
  // whole schema, so the migration's `GRANT SELECT, INSERT, UPDATE` withholds
  // nothing on its own — a distinction found by querying a real database, not
  // by reading the migration.
  awcms_subject_requests: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0155 / `sql/325` (Issue #1153). NOT retired -- the website intake's
  // source registry and its submissions, both actively written. Narrowed by
  // removing exactly one verb, DELETE: a source is revoked (a state), never
  // removed by the runtime that serves the public endpoint, and a submission is
  // evidence that only the retention job (`awcms_worker`, DELETE on a
  // column-only grant) may purge, so a compromised web process cannot erase it.
  awcms_engagement_sources: ["SELECT", "INSERT", "UPDATE"],
  awcms_engagement_submissions: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0157 / `sql/330` (Issue #1145). NOT retired -- the social publishing
  // settings, rules, publications, per-account jobs and attempt ledger, all
  // actively written. Narrowed by removing exactly one verb, DELETE: a rule is
  // disabled, a publication cancelled, a job's published state terminal and an
  // attempt is evidence, so the runtime that serves the API cannot erase what was
  // published under the tenant's name. (No retention sweep exists yet; see the
  // recorded follow-up in docs/awcms/social-publishing.md.)
  awcms_social_publishing_settings: ["SELECT", "INSERT", "UPDATE"],
  awcms_social_publish_rules: ["SELECT", "INSERT", "UPDATE"],
  awcms_social_publications: ["SELECT", "INSERT", "UPDATE"],
  awcms_social_publish_jobs: ["SELECT", "INSERT", "UPDATE"],
  awcms_social_publish_attempts: ["SELECT", "INSERT"],
  // `sql/464` (Issue #1500). NOT retired -- the shared contact link evidence,
  // actively written. DELETE is removed (a link is revoked in place, never
  // removed; a trigger also refuses it, and TRUNCATE) and the worker reads only
  // the tenant and cursor columns (a count for the lifecycle dry-run).
  awcms_contact_link_evidence: ["SELECT", "INSERT", "UPDATE"],
  // `sql/342` (Issue #1166). Moved here from `crm_leads.expectedPrivileges` by
  // Issue #1485 O2 (ADR-0187): a table with a central WORKER_COLUMN_GRANTS entry
  // cannot ALSO be declared on a descriptor (the central entry wins), and the
  // dispatcher now reads four columns of it (sql/970). The runtime privilege is
  // unchanged: actively written, DELETE removed (a lead is soft-deleted or
  // anonymised, never hard-deleted by the runtime).
  awcms_crm_leads: ["SELECT", "INSERT", "UPDATE"],
  // Moved here from `crm_leads.expectedPrivileges` for the same reason by
  // `sql/1321` (Issue #2463): awcms_worker reads four columns of the merge
  // records. The runtime privilege is unchanged.
  awcms_crm_lead_merges: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0152 / `sql/350` (Issue #1156). NOT retired -- the customer Telegram
  // endpoints, contacts, consent evidence, inbound receipts and outbound queue,
  // all actively written. Narrowed by removing DELETE everywhere (an endpoint is
  // revoked, a contact ended in place, a message finalised; only the retention
  // job may purge receipts and messages) and UPDATE on the two append-only
  // ledgers (consent evidence and receipts are evidence, a correction is a new row).
  // `sql/379` (Issue #1161). NOT retired -- the quarantine of provider-reported
  // events, actively written (and reviewed, hence UPDATE). The runtime role has
  // no DELETE at all: nothing in the request path deletes evidence, only the
  // retention job (`awcms_worker`, under a restrictive floor and a trigger) does.
  awcms_email_provider_events: ["SELECT", "INSERT", "UPDATE"],
  // `sql/393` (Issue #1298 L4). NOT retired -- the Meta webhook body-hash
  // receipts and 24-hour service windows, both actively written. A receipt is
  // only ever INSERTed (its stamp is the database clock, and only the purge,
  // as awcms_worker under a restrictive floor, deletes it); a window is
  // upserted but never deleted by the runtime.
  awcms_whatsapp_webhook_receipts: ["SELECT", "INSERT"],
  // `sql/1070` (Issue #2359). NOT retired -- files a module asked for. The
  // runtime asks and erases; only the purge, as awcms_worker under a restrictive
  // floor, deletes.
  awcms_whatsapp_media_requests: ["SELECT", "INSERT", "UPDATE"],
  // `sql/1006` (Issue #2332). NOT retired -- the accounts an app-level webhook
  // subscription covers. A row is added or removed, never changed.
  awcms_channel_webhook_subscription_accounts: ["SELECT", "INSERT", "DELETE"],
  awcms_whatsapp_service_windows: ["SELECT", "INSERT", "UPDATE"],
  awcms_telegram_engagement_endpoints: ["SELECT", "INSERT", "UPDATE"],
  awcms_telegram_engagement_contacts: ["SELECT", "INSERT", "UPDATE"],
  // `sql/1180` (Issue #2404): the ledger of executed erasures. Written only by
  // the recording functions; the runtime role reads it and nothing else.
  awcms_executed_erasures: ["SELECT"],
  // `sql/1233` (Issue #2403): requests to restrict processing. No DELETE, and a
  // trigger allows only the real steps (`checkProcessingRestrictionSteps`).
  awcms_processing_restrictions: ["SELECT", "INSERT", "UPDATE"],
  // `sql/1190` (Issue #2405): written only by the recording functions (`sql/1192` too). A
  // row written by hand would let an erasure start without its 72 hours.
  awcms_data_lifecycle_erasure_notices: ["SELECT"],
  awcms_telegram_engagement_consents: ["SELECT", "INSERT"],
  awcms_telegram_engagement_inbound: ["SELECT", "INSERT"],
  awcms_telegram_engagement_messages: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0159 / `sql/369` (Issue #1165). NOT retired -- the follow-up rules,
  // tasks, stops and notices, all actively written. DELETE is removed
  // everywhere (a rule is archived, a task cancelled, a stop permanent); UPDATE
  // is ALSO removed from the immutable revisions and the append-only actions
  // and stop signals, whose triggers bind the owner as well.
  awcms_crm_follow_up_settings: ["SELECT", "INSERT", "UPDATE"],
  awcms_crm_follow_up_rules: ["SELECT", "INSERT", "UPDATE"],
  awcms_crm_follow_up_rule_revisions: ["SELECT", "INSERT"],
  awcms_crm_follow_up_tasks: ["SELECT", "INSERT", "UPDATE"],
  awcms_crm_follow_up_task_actions: ["SELECT", "INSERT"],
  awcms_crm_follow_up_stop_signals: ["SELECT", "INSERT"],
  awcms_crm_follow_up_notifications: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0160 / `sql/382` (Issue #1164). NOT retired -- the omnichannel inbox.
  // Narrowed by removing DELETE from the conversation projection (only the
  // retention job, awcms_worker, purges it), from the tag catalogue (soft
  // delete) and from SLA policies (retired, never deleted); and both UPDATE and
  // DELETE from the append-only activity ledger (history is evidence; it goes
  // with its conversation by ON DELETE CASCADE, never by the runtime).
  awcms_inbox_conversations: ["SELECT", "INSERT", "UPDATE"],
  awcms_inbox_activity: ["SELECT", "INSERT"],
  awcms_inbox_tags: ["SELECT", "INSERT", "UPDATE"],
  awcms_inbox_sla_policies: ["SELECT", "INSERT", "UPDATE"],
  // sql/600 (Issue #1668): the internal-note ledger (a closed code, the author,
  // a time). Append-only for the runtime: no UPDATE, no DELETE.
  awcms_inbox_notes: ["SELECT", "INSERT"],
  // sql/474 (K19.12): the daily-summary idempotency key. The runtime reads,
  // inserts and prunes it; a recorded day is never edited.
  awcms_inbox_sla_summaries: ["SELECT", "INSERT", "DELETE"],
  // ADR-0126 / `sql/169`. NOT retired — the append-only stock ledger and its
  // low-stock signals. A finalised movement is corrected by a compensating
  // movement, never edited, so the runtime keeps exactly the two verbs posting
  // needs; a row trigger refuses UPDATE/DELETE as the second layer.
  awcms_inventory_movements: ["SELECT", "INSERT"],
  awcms_inventory_low_stock_signals: ["SELECT", "INSERT"],
  // Balances are UPDATEd by every posting and by rebuild, but never DELETEd: a
  // balance row is the lock target for "the last unit", and deleting one under
  // a waiting poster would let two rows for the same key exist.
  awcms_inventory_balances: ["SELECT", "INSERT", "UPDATE"],
  // Issue #2098 / `sql/950`. The runtime role only READS the stored verdicts
  // (the verdict endpoint); they are written solely by the two SECURITY DEFINER
  // functions the scheduled job calls as `awcms_worker`.
  awcms_inventory_reconciliation_verdicts: ["SELECT"],
  // ADR-0128 / `sql/174`. NOT retired — procurement documents and suppliers are
  // never DELETEd (cancel/reverse/soft-delete instead); a trigger refuses
  // DELETE as the second layer. The link and event tables are append-only.
  awcms_procurement_suppliers: ["SELECT", "INSERT", "UPDATE"],
  awcms_procurement_documents: ["SELECT", "INSERT", "UPDATE"],
  awcms_procurement_document_movements: ["SELECT", "INSERT"],
  awcms_procurement_document_events: ["SELECT", "INSERT"],
  // ADR-0132 / `sql/176`. NOT retired — an employment ends by a `terminated`
  // term (or is soft-deleted when entered by mistake) and the terms history is
  // append-only (the only UPDATE closes the open row); a trigger refuses DELETE
  // as the second layer. Settings are upserted, never deleted.
  awcms_hr_employments: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_employment_terms: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_workforce_settings: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0131 / `sql/180`. NOT retired -- nothing in `booking` is ever DELETEd (a
  // reservation is cancelled, a resource soft-deleted, an allocation released),
  // and a trigger refuses DELETE on the tables that matter as the second layer.
  // Reservation items and events are append-only: INSERT and SELECT only.
  awcms_booking_settings: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_resource_pools: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_resources: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_resource_units: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_service_offerings: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_schedules: ["SELECT", "INSERT", "UPDATE"],
  // `sql/186`: blocks are released (status), never deleted; DELETE is revoked
  // and a trigger refuses it as the second layer.
  awcms_booking_resource_blocks: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_reservations: ["SELECT", "INSERT", "UPDATE"],
  // Issue #943 (`sql/284`): reminder/confirmation intents. The runtime role only
  // READS; the one writer of new rows is the SECURITY DEFINER function of
  // `sql/285` (as the memberless `awcms_booking_reminders`), and the worker
  // settles them. Never deleted: a trigger refuses it as the second layer.
  awcms_booking_reminder_intents: ["SELECT"],
  awcms_booking_resource_allocations: ["SELECT", "INSERT", "UPDATE"],
  // Issue #949 (`sql/305`): the person serving a claim; released with the
  // allocation (UPDATE of released_* only, a trigger), never deleted.
  awcms_booking_staff_assignments: ["SELECT", "INSERT", "UPDATE"],
  awcms_booking_reservation_items: ["SELECT", "INSERT"],
  awcms_booking_reservation_events: ["SELECT", "INSERT"],
  // ADR-0132 / `sql/182`. NOT retired — a rule ends by being retired (a status
  // UPDATE) and a trigger refuses DELETE as the second layer.
  awcms_hr_commission_rules: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0132 / `sql/184`. NOT retired — a template is soft-deleted and an
  // assignment is cancelled, never deleted (a trigger refuses DELETE as the
  // second layer).
  awcms_hr_shift_templates: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_shift_assignments: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0132 / `sql/188`. NOT retired — an accrual ends by being voided (a status
  // UPDATE; its monetary facts are immutable by trigger) and a trigger refuses
  // DELETE as the second layer. The transition log is append-only and written
  // only by the accrual's own triggers: INSERT and SELECT only.
  awcms_hr_commission_accruals: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_commission_transitions: ["SELECT", "INSERT"],
  // ADR-0147 / `sql/316`. NOT retired. The tenant's intake switch is upserted,
  // never deleted. (The intake QUEUE keeps all four verbs: the poster purges
  // settled rows as `awcms_app`, and a trigger refuses to delete work.)
  awcms_hr_commission_intake_settings: ["SELECT", "INSERT", "UPDATE"],
  // `sql/1260` (Issue #2462): waiting commission steps. Never deleted.
  awcms_hr_commission_restriction_holds: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0132 / `sql/198`. The events are APPEND-ONLY: awcms_app holds no UPDATE
  // or DELETE (privilege), and a trigger refuses both as the second layer.
  awcms_hr_attendance_events: ["SELECT", "INSERT"],
  // NOT retired in the same way — a correction only ever changes its STATUS
  // (a trigger allows exactly the status moves and nothing else) and is never
  // deleted (privilege plus trigger).
  awcms_hr_attendance_corrections: ["SELECT", "INSERT", "UPDATE"],
  // ADR-0138 / `sql/306` (Issue #970). Geolocation evidence. The VERDICT rows,
  // the published notice versions and the acknowledgements are APPEND-ONLY for
  // awcms_app (no UPDATE or DELETE; a trigger refuses UPDATE for everyone, and
  // a verdict leaves only through the retention engine as awcms_worker).
  // Geofences are edited and soft-deleted, never DELETEd; the settings row is
  // upserted, never deleted.
  awcms_hr_attendance_location_evidence: ["SELECT", "INSERT"],
  // Issue #1990 / `sql/946`: the closed-week aggregate cache. Read, inserted and
  // replaced in place by the request role; deleted only by the retention engine.
  awcms_hr_workforce_group_aggregates: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_geolocation_notices: ["SELECT", "INSERT"],
  awcms_hr_geolocation_notice_acknowledgements: ["SELECT", "INSERT"],
  awcms_hr_geofences: ["SELECT", "INSERT", "UPDATE"],
  awcms_hr_geolocation_settings: ["SELECT", "INSERT", "UPDATE"],
  // #999 / `sql/252`. NOT retired. The decision log is APPEND-ONLY: a decision
  // is recorded once and never edited, because separation of duties (HR
  // attendance corrections, #947) reads `decided_by` / `on_behalf_of` from it.
  // An instance is never deleted, and its only legitimate UPDATE is the one
  // `pending -> approved|rejected|cancelled` move; a trigger freezes a terminal
  // instance and refuses DELETE on both as the second layer.
  awcms_workflow_decisions: ["SELECT", "INSERT"],
  awcms_workflow_instances: ["SELECT", "INSERT", "UPDATE"],
  // #1032 / `sql/301`. The engine never deletes a task, a seat or a join arrival
  // (it retires them by status). With DELETE open, a pending task could be
  // erased from under a pending instance so that the verdict check saw "no
  // approval needed".
  awcms_workflow_tasks: ["SELECT", "INSERT", "UPDATE"],
  awcms_workflow_task_assignments: ["SELECT", "INSERT", "UPDATE"],
  awcms_workflow_join_arrivals: ["SELECT", "INSERT", "UPDATE"],
  // Issue #1818 / ADR-0185 / `sql/757`. The tombstone of a purged instance:
  // `awcms_app` may READ its own tenant's rows (FORCE RLS) and write NONE; the
  // one writer is the purge definer function (S2), under its own owner role. A
  // trigger refuses UPDATE and DELETE for every role as the second layer.
  awcms_workflow_purge_tombstones: ["SELECT"],
  // Issue #1818 / ADR-0185 section 8 / `sql/956`. NOT retired by this slice's
  // job alone: a delegation is created, read and REVOKED (an UPDATE, which a
  // guard trigger limits to the one-way revocation) by the runtime and never
  // deleted by it. DELETE is revoked so only the purge owner, inside its
  // RESTRICTIVE floor and the DELETE trigger, can remove an expired delegation.
  awcms_workflow_delegations: ["SELECT", "INSERT", "UPDATE"],
  // #978 / `sql/224`. NOT retired — one counter row per (tenant, actor, module,
  // kind) is overwritten in place each window, so the table is bounded by its
  // primary key and never needs a purge. DELETE is revoked so an actor cannot
  // erase the window that is coalescing their reads.
  awcms_sensitive_read_windows: ["SELECT", "INSERT", "UPDATE"],
  // #1695 / `sql/991` and `sql/997`. NOT retired -- the push endpoint inserts
  // both and the resolve endpoint updates a conflict. DELETE is revoked on both
  // (the only legitimate DELETE is the 90-day retention purge, which belongs to
  // `awcms_worker` (`WORKER_ROLE_GRANTS`) behind the RESTRICTIVE floors of
  // `sql/990`), and UPDATE is revoked on the inbox (no UPDATE writer exists; the
  // floor rests on `received_at`). This matrix pins ONLY what is revoked: the
  // runtime role keeps UPDATE on `awcms_sync_conflicts`, so its status and
  // `resolved_at` are bound by the guard trigger of `sql/998`
  // (`SYNC_CONFLICTS_RESOLVE_TRIGGERS`), not by a privilege.
  awcms_sync_inbox: ["SELECT", "INSERT"],
  awcms_sync_conflicts: ["SELECT", "INSERT", "UPDATE"]
};

type RlsRow = {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
};

/**
 * THE check this issue exists for. `relrowsecurity` alone (what migrations
 * 002-008/010-012 set) is NOT enforcement: PostgreSQL exempts a table's
 * owner from RLS unless `relforcerowsecurity` is also set, and this app
 * connects as the migration owner by default. Requiring BOTH flags is the
 * difference between a policy that runs and a policy that is decorative.
 *
 * `relkind IN ('r', 'p')` — ordinary AND partitioned tables. There is no
 * partitioned table in this repo today; including `'p'` costs nothing and
 * means a future partitioned high-volume log table (an obvious candidate:
 * `awcms_abac_decision_logs`) cannot slip past this check by being a
 * different relkind. Note that RLS flags on a partitioned parent are what
 * matter — Postgres applies the parent's policies to partition access.
 */
export async function checkRlsEnabled(): Promise<SecurityCheckResult> {
  const name = "RLS enabled AND forced on tenant-scoped tables";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
      ORDER BY c.relname
    `) as RlsRow[];

    if (rows.length === 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence:
          "No awcms_% tables found in pg_class — has `bun run db:migrate` been run against this database?"
      };
    }

    const tenantScoped = rows.filter(
      (row) => !RLS_FREE_TABLES.has(row.relname)
    );
    const notEnforced = tenantScoped.filter(
      (row) => !row.relrowsecurity || !row.relforcerowsecurity
    );
    const excludedFound = [...RLS_FREE_TABLES].filter((table) =>
      rows.some((row) => row.relname === table)
    );

    if (notEnforced.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Tenant-scoped table(s) not fully enforced (need relrowsecurity AND relforcerowsecurity — ENABLE without FORCE leaves RLS inert for the table owner, see sql/017): ${notEnforced
          .map(
            (row) =>
              `${row.relname}(rls=${row.relrowsecurity},force=${row.relforcerowsecurity})`
          )
          .join(", ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${tenantScoped.length} tenant-scoped table(s) all have relrowsecurity=true AND relforcerowsecurity=true. Excluded as documented RLS-free (non-tenant-scoped): ${excludedFound.join(", ")}.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not connect to the database to verify RLS: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 6. App DB connection role does not bypass RLS (critical) — Issue #142
// ---------------------------------------------------------------------------

/**
 * The other half of the RLS gate. `FORCE ROW LEVEL SECURITY` still does not
 * apply to a SUPERUSER or a role with BYPASSRLS — so if the app's own
 * connection role is either, every policy on every table is skipped and
 * `checkRlsEnabled` passing above means nothing. This inspects the role of
 * the CURRENT connection (`DATABASE_URL`), which is the app's real posture:
 * run `security:readiness` with the app's `DATABASE_URL`, not a privileged
 * migration/superuser URL, or the result is meaningless.
 */
export async function checkAppDbUserNotSuperuser(): Promise<SecurityCheckResult> {
  const name = "App DB connection role does not bypass RLS";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT rolname, rolsuper, rolbypassrls
      FROM pg_roles WHERE rolname = current_user
    `) as { rolname: string; rolsuper: boolean; rolbypassrls: boolean }[];
    const role = rows[0];

    if (!role) {
      return {
        name,
        severity,
        status: "fail",
        evidence: "Could not resolve the current connection role."
      };
    }

    if (role.rolsuper || role.rolbypassrls) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `The app connects as "${role.rolname}" which is ${role.rolsuper ? "a SUPERUSER" : "BYPASSRLS"} — it bypasses RLS entirely regardless of FORCE, so tenant isolation is not enforced at the database. Connect as a least-privilege role instead (see the least-privilege role work tracked by Issue #141).`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `The app connects as "${role.rolname}" (rolsuper=false, rolbypassrls=false) — RLS policies are enforced for this role.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the connection role: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7. Dedicated least-privilege runtime role (warning) — Issue #141 in flight
// ---------------------------------------------------------------------------

const LEAST_PRIVILEGE_APP_ROLE = "awcms_app";

/**
 * `warning`, not `critical`, ON PURPOSE — and this severity is expected to
 * be revisited exactly once.
 *
 * `sql/017`'s header states the split: closing the table-owner bypass was
 * part 1; a least-privilege `awcms_app` role is part 2, deferred because
 * introducing a role is a deployment-affecting change. Issue #141 adds that
 * role (`sql/019_awcms_db_role_separation.sql`, `CREATE ROLE awcms_app
 * NOLOGIN` + grants). This check works either side of that line by design:
 * a database migrated BEFORE 019 legitimately has no such role, and failing
 * `critical` there would block go-live for a state that is merely
 * un-migrated rather than insecure — the gate would be crying wolf, which is
 * how gates get ignored or disabled. What it buys meanwhile: the gap is
 * reported loudly and by name instead of being invisible, which was the
 * whole complaint behind #142.
 *
 * Promote to `critical` once 019 has landed AND deployments have been
 * migrated onto it.
 *
 * Note this check is about the role EXISTING in the cluster, which is a
 * weaker statement than "the app actually connects as it" — that stronger
 * property is what `checkAppDbUserNotSuperuser` above already verifies
 * independently, and it is `critical` today.
 */
export async function checkLeastPrivilegeRoleProvisioned(): Promise<SecurityCheckResult> {
  const name = "Dedicated least-privilege app DB role is provisioned";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
      FROM pg_roles WHERE rolname = ${LEAST_PRIVILEGE_APP_ROLE}
    `) as {
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }[];
    const role = rows[0];

    if (!role) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" does not exist in this cluster. Expected until Issue #141 (least-privilege DB role) has landed AND this database has been migrated — reported, not blocking. Today the app connects as the migration owner, so tenant isolation rests on FORCE RLS (sql/017) alone, with no defense left if a future change adds BYPASSRLS/SUPERUSER to that owner.`
      };
    }

    if (role.rolsuper || role.rolbypassrls) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" exists but is ${role.rolsuper ? "a SUPERUSER" : "BYPASSRLS"} — it is not least-privilege and would bypass every RLS policy.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" exists (rolsuper=false, rolbypassrls=false, rolcanlogin=${role.rolcanlogin}). Whether the app actually CONNECTS as it is verified separately by "App DB connection role does not bypass RLS".`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the least-privilege role: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7b. Runtime role table grants match least-privilege matrix (critical) —
//     Issue #160
// ---------------------------------------------------------------------------

/**
 * The three write privileges. A GLOBAL, RLS-free table that is registered as
 * RLS-free (in `RLS_FREE_TABLES`) but has NO entry in
 * `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` is asserted fail-closed against this list
 * — "zero write allowed" — so a forgotten registration FAILS the check instead
 * of silently keeping blanket DML (Issue #162 / L2). In practice the two are
 * derived from one map so this cannot happen in shipped code; the fail-closed
 * default is the belt-and-suspenders guard against any future re-split.
 */
const ALL_WRITE_PRIVILEGES = ["INSERT", "UPDATE", "DELETE"];

/**
 * Privileges every TENANT-SCOPED table must grant `awcms_app`. `sql/019` grants
 * all four blanket + an `ALTER DEFAULT PRIVILEGES` that re-grants all four on
 * future tables. Requiring all four here is the exact mirror of that — and it
 * catches the failure mode `checkRlsEnabled` structurally cannot: a table
 * created by a DIFFERENT owner than the one the default privileges are bound to
 * ends up RLS-forced (so the RLS check passes) but UNGRANTED, which is
 * `permission denied` at runtime, not "no data". The reviewer of #159 flagged
 * exactly this (`ALTER DEFAULT PRIVILEGES` is executing-role-bound, so a
 * `db:migrate` under a second superuser produces forced-but-ungranted tables).
 */
const TENANT_SCOPED_REQUIRED_PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE"
];

type RoleGrantRow = {
  relname: string;
  sel: boolean;
  ins: boolean;
  upd: boolean;
  del: boolean;
  /**
   * Privileges the four-verb columns above cannot see (Issue #1341 audit M1).
   * `has_table_privilege(..., 'UPDATE')` is false for a COLUMN-level grant, so
   * `GRANT UPDATE (message) ON awcms_audit_events` left the gate green while
   * the role could rewrite the column; TRUNCATE ignores RLS, so a table-wide
   * TRUNCATE grant lets one tenant's context empty every tenant's rows.
   */
  trunc: boolean;
  trig: boolean;
  refs: boolean;
  col_ins: boolean;
  col_upd: boolean;
  col_refs: boolean;
};

/**
 * A grant check, distinct from `checkRlsEnabled` (flags) and
 * `checkLeastPrivilegeRoleProvisioned` (role attributes). Two directions, both
 * of which the other checks miss:
 *
 * - UNDER-granted: a tenant-scoped table missing any of SELECT/INSERT/UPDATE/
 *   DELETE for `awcms_app` — RLS-forced but unreachable, `permission denied`
 *   at runtime. The `ALTER DEFAULT PRIVILEGES`-is-executing-role-bound gap.
 * - OVER-granted: a global RLS-free table where `awcms_app` still holds a
 *   forbidden write — the residual #160 closes, and its regression guard for a
 *   FUTURE global table silently inheriting blanket DML from default privileges.
 *
 * The over-granted direction is FAIL-CLOSED (Issue #162 / L2): a table that is
 * RLS-free (present in `rlsFreeTables`) but carries NO explicit privilege
 * declaration in `forbiddenPrivileges` is asserted to hold ZERO writes. Any
 * write it does hold is reported as an over-grant with a "register the allowed
 * privileges" message, rather than being skipped as "full DML by design". This
 * closes the exact gap the auditor of #161 flagged: a future global table added
 * to the RLS-free set but forgotten in the forbidden-privilege map now FAILS
 * instead of passing silently.
 *
 * Uses `has_table_privilege(role, oid, priv)` so it reports the EFFECTIVE grant
 * (direct + default-privilege + PUBLIC), which is what the runtime actually
 * gets — reading `relacl` directly would miss default-privilege grants. The
 * function is available to any role and does not require membership in the
 * checked role, so this runs correctly even when `security:readiness` is run
 * AS `awcms_app` (the recommended way to run it).
 *
 * Non-blocking when `awcms_app` does not exist: a database migrated before
 * `sql/019` legitimately has no such role, and a `critical` fail there would
 * cry wolf over a merely-un-migrated state — the missing-role signal is already
 * the job of `checkLeastPrivilegeRoleProvisioned` (warning). Once the role
 * exists, wrong grants ARE `critical`.
 *
 * `policy` is injectable purely so tests can simulate the divergence the guard
 * defends against — an RLS-free table absent from the forbidden map — without
 * mutating shared module state (the `mock.module` cross-file-leak trap). It
 * defaults to the single source of truth, which is always internally consistent.
 */
export type RuntimeRoleGrantsPolicy = {
  rlsFreeTables: ReadonlySet<string>;
  forbiddenPrivileges: Record<string, string[]>;
  /** Tenant-scoped tables narrowed on purpose — see `RETIRED_TENANT_TABLE_PRIVILEGES`. */
  retiredTablePrivileges: Record<string, string[]>;
  /**
   * Global tables whose UPDATE is column-level only, with the exact columns
   * (`GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS`, Issue #1996).
   */
  columnUpdateGrants?: Record<string, string[]>;
  /**
   * Problems with the privileges modules declare on `expectedPrivileges` (Issue
   * #1471). Any entry makes `checkRuntimeRoleGrants` fail closed.
   */
  descriptorProblems?: readonly string[];
};

/**
 * Every central privilege matrix, in ONE list (Issue #1749). A table keyed by any
 * of them cannot be declared on a descriptor (the central entry always wins), and
 * `centralPrivilegeOwners` is DERIVED from this list, so a matrix is registered
 * once rather than spread by hand in a second place. A matrix that is exported
 * as `*_GRANTS` from this file or from `scripts/lib/*-readiness.ts` but missing
 * here is a red test (`tests/module-expected-privileges.test.ts`), not a silent
 * gap.
 *
 * A function, not a constant: several matrices are declared further down this
 * file, and a module-level list would read them before they are initialised.
 */
export function centralPrivilegeMatrices(): readonly Readonly<
  Record<string, unknown>
>[] {
  return [
    GLOBAL_TABLE_FORBIDDEN_PRIVILEGES,
    RETIRED_TENANT_TABLE_PRIVILEGES,
    WORKER_ROLE_GRANTS,
    SETUP_ROLE_GRANTS,
    WORKER_COLUMN_GRANTS,
    SETUP_COLUMN_GRANTS,
    GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS,
    SOCIAL_DISPATCH_ROLE_GRANTS,
    SOCIAL_DISPATCH_COLUMN_GRANTS,
    SOCIAL_SOURCE_CHECK_ROLE_GRANTS,
    SOCIAL_SOURCE_CHECK_COLUMN_GRANTS,
    SOCIAL_CREDENTIAL_REPORT_ROLE_GRANTS,
    SOCIAL_CREDENTIAL_REPORT_COLUMN_GRANTS,
    SOCIAL_TOKEN_ROLE_GRANTS,
    SOCIAL_TOKEN_COLUMN_GRANTS,
    CHANNEL_REPLY_COLUMN_GRANTS,
    TELEGRAM_ENGAGEMENT_DISPATCH_COLUMN_GRANTS,
    TELEGRAM_HEALTH_REPORT_COLUMN_GRANTS
  ];
}

/**
 * The column grants of the narrow SECURITY DEFINER OWNER roles (NOLOGIN, never
 * `awcms_app` or the worker). They are registered so the sweep test still
 * demands that EVERY exported `*_GRANTS` matrix is listed somewhere, but their
 * keys are NOT central owners: they say what the owner role may touch, not what
 * `awcms_app` holds, and a module legitimately declares the very same table on
 * `expectedPrivileges` for `awcms_app` (`crm_leads` does, for the tables
 * `CRM_LEAD_RETAINER_COLUMN_GRANTS` names). Only a matrix for a RUNTIME role
 * (app/worker/setup/dispatcher) belongs in `centralPrivilegeMatrices`.
 */
export function definerOwnerRoleMatrices(): readonly Readonly<
  Record<string, unknown>
>[] {
  return [
    RETENTION_PROPOSER_COLUMN_GRANTS,
    PROFILE_ANONYMIZER_COLUMN_GRANTS,
    EMAIL_SENDERS_VERIFY_COLUMN_GRANTS,
    SESSION_CONTAINMENT_COLUMN_GRANTS,
    CRM_LEAD_RETAINER_COLUMN_GRANTS,
    CRM_LEAD_NOTICE_READER_COLUMN_GRANTS,
    ERASURE_NOTIFIER_COLUMN_GRANTS,
    ACCOUNT_ERASURE_NOTIFIER_COLUMN_GRANTS,
    HR_LOCATION_SUBJECT_ERASER_COLUMN_GRANTS,
    CRM_LEAD_IDENTITY_ERASED_READER_COLUMN_GRANTS,
    CRM_LEAD_REKEY_COLUMN_GRANTS,
    WORKFLOW_PURGE_OWNER_COLUMN_GRANTS,
    WORKFLOW_PURGE_JOB_COLUMN_GRANTS,
    CRM_LEAD_INTAKER_COLUMN_GRANTS,
    CRM_LEAD_INBOUND_INTAKER_COLUMN_GRANTS,
    CRM_LEAD_CONSISTENCY_COLUMN_GRANTS,
    CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS,
    CHANNEL_GRANT_END_COLUMN_GRANTS,
    CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS,
    CHANNEL_SECRET_REKEY_COLUMN_GRANTS,
    SYNC_NODE_KEY_READER_COLUMN_GRANTS,
    INVENTORY_RECONCILER_COLUMN_GRANTS,
    AUTH_PROVIDER_PURGER_COLUMN_GRANTS,
    TENANT_DOMAIN_PURGER_COLUMN_GRANTS,
    MODULE_HEALTH_PURGER_COLUMN_GRANTS,
    CRM_LEAD_FUNNEL_BUILDER_COLUMN_GRANTS
  ];
}

/**
 * Keys of every central privilege matrix: a table owned by any of them cannot be
 * declared on a descriptor (the central entry always wins). Derived from
 * `centralPrivilegeMatrices`.
 */
export function centralPrivilegeOwners(): Set<string> {
  return new Set(centralPrivilegeMatrices().flatMap((m) => Object.keys(m)));
}

/**
 * The privileges modules declare on `ModuleDescriptor.expectedPrivileges`, under
 * the central ceiling (`scripts/lib/module-expected-privileges.ts`). Valid
 * entries only NARROW what `awcms_app` is expected to hold on a table the module
 * owns and are merged into the same comparison as the central map; the central
 * map is spread LAST, so it wins on any key.
 */
let descriptorPrivilegesCache:
  { narrowed: Record<string, string[]>; problems: string[] } | undefined;

export function collectDescriptorPrivileges(): {
  narrowed: Record<string, string[]>;
  problems: string[];
} {
  // Derived once per process (Issue #1681). It reads every migration and every
  // module's sources, which cannot change while a process runs, and costs about
  // 75 ms: `checkRuntimeRoleGrants` calls it on every run, and the fail-closed
  // test calls that about 65 times against bun's 5 s default test timeout, which
  // it was already using 4.7 s of. A copy is returned so no caller can mutate
  // the cache.
  if (descriptorPrivilegesCache === undefined) {
    const { narrowed, problems } = validateModuleExpectedPrivileges(
      listModules(),
      realExpectedPrivilegeFacts({
        centralOwned: centralPrivilegeOwners(),
        rlsFree: new Set(Object.keys(GLOBAL_TABLE_FORBIDDEN_PRIVILEGES))
      })
    );

    descriptorPrivilegesCache = {
      narrowed,
      problems: problems.map((problem) => problem.message)
    };
  }

  return {
    narrowed: Object.fromEntries(
      Object.entries(descriptorPrivilegesCache.narrowed).map(([k, v]) => [
        k,
        [...v]
      ])
    ),
    problems: [...descriptorPrivilegesCache.problems]
  };
}

/**
 * The real, internally-consistent policy `checkRuntimeRoleGrants` uses by
 * default. Exposed so tests can build a DIVERGENT policy from it (e.g. an
 * RLS-free table registered in `rlsFreeTables` but absent from
 * `forbiddenPrivileges`) to exercise the fail-closed guard, without mutating
 * shared module state.
 */
export function defaultRuntimeRoleGrantsPolicy(
  // Injectable so a test can plant a descriptor entry that collides with a
  // central one; the real call site passes nothing.
  declared: {
    narrowed: Record<string, string[]>;
    problems: string[];
  } = collectDescriptorPrivileges()
): RuntimeRoleGrantsPolicy {
  return {
    rlsFreeTables: RLS_FREE_TABLES,
    forbiddenPrivileges: GLOBAL_TABLE_FORBIDDEN_PRIVILEGES,
    // Descriptor entries first, the central map spread LAST: the central entry
    // wins on any key (the ceiling already refuses a duplicate; this is the
    // second layer).
    retiredTablePrivileges: {
      ...declared.narrowed,
      ...RETIRED_TENANT_TABLE_PRIVILEGES
    },
    columnUpdateGrants: GLOBAL_TABLE_APP_COLUMN_UPDATE_GRANTS,
    descriptorProblems: declared.problems
  };
}

export async function checkRuntimeRoleGrants(
  policy?: Partial<RuntimeRoleGrantsPolicy>,
  // Injectable so a test can drive the default-policy wiring of the descriptor
  // problems (Issue #1749); the real call site passes nothing.
  declared?: { narrowed: Record<string, string[]>; problems: string[] }
): Promise<SecurityCheckResult> {
  const name = "Runtime role table grants match least-privilege matrix";
  const severity: CheckSeverity = "critical";
  const rlsFreeTables = policy?.rlsFreeTables ?? RLS_FREE_TABLES;
  const forbiddenPrivileges =
    policy?.forbiddenPrivileges ?? GLOBAL_TABLE_FORBIDDEN_PRIVILEGES;
  const defaults = defaultRuntimeRoleGrantsPolicy(declared);
  const retiredTablePrivileges =
    policy?.retiredTablePrivileges ?? defaults.retiredTablePrivileges;
  const columnUpdateGrants =
    policy?.columnUpdateGrants ?? defaults.columnUpdateGrants ?? {};
  const descriptorProblems =
    policy?.descriptorProblems ?? defaults.descriptorProblems ?? [];

  if (descriptorProblems.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `A module's expectedPrivileges declaration is invalid (a descriptor may only NARROW a FORCE-RLS table it owns, and never one a central matrix owns): ${descriptorProblems.join("; ")}.`
    };
  }

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();

    const roleRows = (await sql`
      SELECT 1 AS present FROM pg_roles WHERE rolname = ${LEAST_PRIVILEGE_APP_ROLE}
    `) as { present: number }[];

    if (roleRows.length === 0) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" does not exist (this database has not been migrated onto sql/019 yet) — grants cannot be checked. The "Dedicated least-privilege app DB role is provisioned" warning covers the missing-role state; this check does not block for it.`
      };
    }

    const rows = (await sql`
      SELECT
        c.relname,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'SELECT') AS sel,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'INSERT') AS ins,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'UPDATE') AS upd,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'DELETE') AS del,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'TRUNCATE') AS trunc,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'TRIGGER') AS trig,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'REFERENCES') AS refs,
        has_any_column_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'INSERT') AS col_ins,
        has_any_column_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'UPDATE') AS col_upd,
        has_any_column_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'REFERENCES') AS col_refs
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
      ORDER BY c.relname
    `) as RoleGrantRow[];

    if (rows.length === 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence:
          "No awcms_% tables found in pg_class — has `bun run db:migrate` been run against this database?"
      };
    }

    // The columns `awcms_app` may UPDATE on the column-granted global tables.
    // `has_column_privilege` is true for a table-wide grant as well, so this is
    // the effective set, not only the column-level ACL.
    const updatableColumns = new Map<string, string[]>();
    const columnGrantTables = [
      ...Object.keys(columnUpdateGrants),
      ...Object.keys(NARROWED_TABLE_APP_COLUMN_UPDATE_GRANTS)
    ];

    if (columnGrantTables.length > 0) {
      const columnRows = (await sql`
        SELECT c.relname, a.attname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
          AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.relname = ANY(${sql.array(columnGrantTables, "text")})
          AND c.relkind IN ('r', 'p') AND n.nspname = current_schema()
          AND has_column_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, a.attnum, 'UPDATE')
        ORDER BY c.relname, a.attname
      `) as { relname: string; attname: string }[];

      for (const columnRow of columnRows) {
        const list = updatableColumns.get(columnRow.relname) ?? [];

        list.push(columnRow.attname);
        updatableColumns.set(columnRow.relname, list);
      }
    }

    const insertableColumns = new Map<string, string[]>();
    const insertRows = (await sql`
      SELECT c.relname, a.attname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
        AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relname = ANY(${sql.array(Object.keys(NARROWED_TABLE_APP_COLUMN_INSERT_GRANTS), "text")})
        AND c.relkind IN ('r', 'p') AND n.nspname = current_schema()
        AND has_column_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, a.attnum, 'INSERT')
      ORDER BY c.relname, a.attname
    `) as { relname: string; attname: string }[];

    for (const columnRow of insertRows) {
      const list = insertableColumns.get(columnRow.relname) ?? [];

      list.push(columnRow.attname);
      insertableColumns.set(columnRow.relname, list);
    }

    const held = (row: RoleGrantRow): Record<string, boolean> => ({
      SELECT: row.sel,
      INSERT: row.ins,
      UPDATE: row.upd,
      DELETE: row.del
    });

    const overGranted: string[] = [];
    const underGranted: string[] = [];

    for (const row of rows) {
      const privileges = held(row);

      if (rlsFreeTables.has(row.relname)) {
        // Global, RLS-free table. RLS can claw nothing back here (no policy),
        // so any write `awcms_app` holds is a real, un-mitigated privilege. The
        // table MUST carry an explicit privilege declaration. A registered
        // RLS-free table missing from `forbiddenPrivileges` is asserted
        // FAIL-CLOSED against every write (zero-write allowed) — the L2 guard:
        // a forgotten registration FAILS instead of silently keeping blanket
        // DML (Issue #162).
        const declared = forbiddenPrivileges[row.relname];
        const forbidden = declared ?? ALL_WRITE_PRIVILEGES;
        const excess = forbidden.filter((privilege) => privileges[privilege]);

        // Beyond the four verbs (Issue #1524 review F2): an RLS-free table has no
        // policy to claw anything back, and TRUNCATE ignores RLS anyway, so it
        // must also hold NO TRUNCATE, TRIGGER or REFERENCES and no column-level
        // INSERT/UPDATE/REFERENCES that the table-wide declaration does not
        // already allow (`has_table_privilege` is false for a column grant).
        if (row.trunc) excess.push("TRUNCATE");
        if (row.trig) excess.push("TRIGGER");
        if (row.refs) excess.push("REFERENCES");
        if (row.col_refs && !row.refs) excess.push("column-level REFERENCES");
        if (row.col_ins && !privileges.INSERT && forbidden.includes("INSERT"))
          excess.push("column-level INSERT");
        if (row.col_upd && !privileges.UPDATE && forbidden.includes("UPDATE"))
          excess.push("column-level UPDATE");

        // Column-granted tables (Issue #1996): UPDATE is column-level only, so a
        // table-wide UPDATE is excess, and the updatable column set must equal
        // the reviewed list exactly (a missing column breaks a writer, an extra
        // one is the privilege this exists to withhold).
        const allowedColumns = columnUpdateGrants[row.relname];

        if (allowedColumns !== undefined) {
          if (row.upd) excess.push("table-wide UPDATE");

          const actual = [...(updatableColumns.get(row.relname) ?? [])].sort();
          const expected = [...allowedColumns].sort();
          const extra = actual.filter((column) => !expected.includes(column));
          const absent = expected.filter((column) => !actual.includes(column));

          if (extra.length > 0) {
            excess.push(`UPDATE on column(s) ${extra.join(", ")}`);
          }
          if (absent.length > 0) {
            underGranted.push(
              `${row.relname} (missing column-level UPDATE on ${absent.join(", ")})`
            );
          }
        }

        // The other direction: privileges the table's one writer needs.
        const required = GLOBAL_TABLE_REQUIRED_PRIVILEGES[row.relname] ?? [];

        for (const privilege of required) {
          if (!privileges[privilege]) {
            underGranted.push(`${row.relname} (missing ${privilege})`);
          }
        }

        if (excess.length > 0) {
          overGranted.push(
            declared === undefined
              ? `${row.relname} (RLS-free but not declared in GLOBAL_TABLE_FORBIDDEN_PRIVILEGES — register the privileges awcms_app may hold; asserted zero-write until then, found ${excess.join(", ")})`
              : `${row.relname} (still has ${excess.join(", ")})`
          );
        }

        continue;
      }

      const retained = retiredTablePrivileges[row.relname];

      if (retained !== undefined) {
        // Deliberately narrowed (ADR-0079). Both directions, because a
        // declaration that only checked one of them would let the table drift
        // back to full DML — and a retired grant table that can be written is a
        // grant nobody can revoke.
        const missingRetained = retained.filter(
          (privilege) => !privileges[privilege]
        );
        const excess = ALL_FOUR_PRIVILEGES.filter(
          (privilege) => privileges[privilege] && !retained.includes(privilege)
        );

        if (missingRetained.length > 0) {
          underGranted.push(
            `${row.relname} (retired table missing its retained ${missingRetained.join(", ")})`
          );
        }

        // Beyond the four verbs: a narrowed table must also hold NO TRUNCATE,
        // TRIGGER or REFERENCES, and no COLUMN-level INSERT/UPDATE/REFERENCES
        // that its declaration does not already grant table-wide. Column
        // grants are the sneaky one: `has_table_privilege` stays false for
        // them (audit M1).
        if (row.trunc) excess.push("TRUNCATE");
        if (row.trig) excess.push("TRIGGER");
        if (row.refs) excess.push("REFERENCES");
        if (row.col_refs && !row.refs) excess.push("column-level REFERENCES");
        const insertColumns =
          NARROWED_TABLE_APP_COLUMN_INSERT_GRANTS[row.relname];

        if (insertColumns === undefined) {
          if (row.col_ins && !privileges.INSERT)
            excess.push("column-level INSERT");
        } else {
          const actual = insertableColumns.get(row.relname) ?? [];
          const extra = actual.filter(
            (column) => !insertColumns.includes(column)
          );
          const absent = insertColumns.filter(
            (column) => !actual.includes(column)
          );

          if (extra.length > 0) {
            excess.push(`INSERT on column(s) ${extra.join(", ")}`);
          }
          if (absent.length > 0) {
            underGranted.push(
              `${row.relname} (missing column-level INSERT on ${absent.join(", ")})`
            );
          }
        }

        const narrowedColumns =
          NARROWED_TABLE_APP_COLUMN_UPDATE_GRANTS[row.relname];

        if (narrowedColumns === undefined) {
          if (row.col_upd && !privileges.UPDATE)
            excess.push("column-level UPDATE");
        } else {
          // A table-wide UPDATE is already excess against the declaration above.
          const actual = updatableColumns.get(row.relname) ?? [];
          const extra = actual.filter(
            (column) => !narrowedColumns.includes(column)
          );
          const absent = narrowedColumns.filter(
            (column) => !actual.includes(column)
          );

          if (extra.length > 0) {
            excess.push(`UPDATE on column(s) ${extra.join(", ")}`);
          }
          if (absent.length > 0) {
            underGranted.push(
              `${row.relname} (missing column-level UPDATE on ${absent.join(", ")})`
            );
          }
        }

        if (excess.length > 0) {
          overGranted.push(
            `${row.relname} (narrowed table holds privileges beyond its declaration: ${excess.join(", ")})`
          );
        }

        continue;
      }

      const missing = TENANT_SCOPED_REQUIRED_PRIVILEGES.filter(
        (privilege) => !privileges[privilege]
      );

      if (missing.length > 0) {
        underGranted.push(`${row.relname} (missing ${missing.join(", ")})`);
      }

      // Default tenant-scoped table (#1625): the four DML verbs are required
      // (above), but nothing BEYOND them may be held. TRUNCATE is not subject to
      // row-level security, so one tenant context could empty every tenant's
      // rows; TRIGGER/REFERENCES and column-level grants widen the surface the
      // same way the narrowed branch already refuses.
      const beyond: string[] = [];

      if (row.trunc) beyond.push("TRUNCATE");
      if (row.trig) beyond.push("TRIGGER");
      if (row.refs) beyond.push("REFERENCES");
      if (row.col_refs && !row.refs) beyond.push("column-level REFERENCES");
      if (row.col_ins && !privileges.INSERT) beyond.push("column-level INSERT");
      if (row.col_upd && !privileges.UPDATE) beyond.push("column-level UPDATE");

      if (beyond.length > 0) {
        overGranted.push(
          `${row.relname} (tenant-scoped table holds privileges beyond SELECT/INSERT/UPDATE/DELETE: ${beyond.join(", ")})`
        );
      }
    }

    if (overGranted.length > 0 || underGranted.length > 0) {
      const parts: string[] = [];

      if (overGranted.length > 0) {
        parts.push(
          `over-granted on global RLS-free, narrowed or tenant-scoped table(s): ${overGranted.join("; ")}`
        );
      }

      if (underGranted.length > 0) {
        parts.push(
          `tenant-scoped table(s) unreachable at runtime (RLS-forced but ungranted -> permission denied; ALTER DEFAULT PRIVILEGES is executing-role-bound, see sql/021): ${underGranted.join("; ")}`
        );
      }

      return {
        name,
        severity,
        status: "fail",
        evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" grants do not match the least-privilege matrix — ${parts.join(". ")}.`
      };
    }

    const tenantScopedCount = rows.filter(
      (row) =>
        !rlsFreeTables.has(row.relname) &&
        retiredTablePrivileges[row.relname] === undefined
    ).length;
    const narrowedGlobalTables = Object.entries(forbiddenPrivileges)
      .filter(([, forbidden]) => forbidden.length > 0)
      .map(([table]) => table)
      .join(", ");
    const retiredTables = Object.keys(retiredTablePrivileges).join(", ");
    const retiredNote =
      retiredTables.length > 0
        ? ` Narrowed table(s) hold exactly their declared privileges (${retiredTables}).`
        : "";

    return {
      name,
      severity,
      status: "pass",
      evidence: `Role "${LEAST_PRIVILEGE_APP_ROLE}" holds SELECT/INSERT/UPDATE/DELETE on all ${tenantScopedCount} tenant-scoped table(s) and none of the forbidden writes on the narrowed global tables (${narrowedGlobalTables}).${retiredNote}`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify runtime role grants: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7c. Worker/setup least-privilege role grants match matrix (critical) —
//     Issue #163
// ---------------------------------------------------------------------------

/**
 * The purpose-specific runtime roles the worker/setup split (`sql/022`,
 * Issue #163) adds alongside `awcms_app`. Both are OPT-IN: `client.ts` falls
 * back to `DATABASE_URL` (`awcms_app`) when `WORKER_DATABASE_URL`/
 * `SETUP_DATABASE_URL` are unset, so a deployment can migrate onto `sql/022`
 * (creating the roles) without configuring them yet.
 */
const WORKER_ROLE = "awcms_worker";
const SETUP_ROLE = "awcms_setup";

/**
 * `awcms_worker`'s least-privilege grant matrix — table -> the exact verbs the
 * seven unattended cron scripts use, traced per-write-path (see `sql/022`'s
 * header and project memory `awcms-db-role-separation-notes`). This is the
 * SINGLE SOURCE OF TRUTH that `sql/022`'s GRANTs must match exactly:
 * `tests/db-role-separation-worker-setup-migration.test.ts` asserts the
 * migration text and this map agree, so neither can drift from the other.
 *
 * Any awcms_% table NOT keyed here MUST be ungranted for this role (fail-closed
 * least-privilege): the crown-jewel global catalogs (`awcms_permissions`,
 * `awcms_schema_migrations`, `awcms_setup_state`, the module registry) are
 * absent on purpose — the worker never touches them, and holding any privilege
 * on them would be the exact isolation breach this split exists to prevent.
 */
export const WORKER_ROLE_GRANTS: Record<string, string[]> = {
  awcms_tenants: ["SELECT"],
  awcms_audit_events: ["SELECT", "INSERT", "DELETE"],
  // DELETE added by `sql/096` (Issue #468) for `bun run sync:objects:purge`.
  awcms_object_sync_queue: ["SELECT", "UPDATE", "DELETE"],
  // DELETE added by `sql/095` (Issue #468) for `bun run email:queue:purge`.
  // `sql/022` gave the worker exactly what the DISPATCHER needs and nothing
  // more, which was right; the purge is a second worker entrypoint with a
  // different job, so it needs the verb the first one was deliberately denied.
  // UPDATE is column-only since sql/415 (Issue #1364): see WORKER_COLUMN_GRANTS.
  awcms_email_messages: ["SELECT", "DELETE"],
  // SELECT added by `sql/127`: the insert carries `ON CONFLICT ON CONSTRAINT
  // …_unique_attempt DO NOTHING`, and PostgreSQL reads the arbiter to decide a
  // conflict — so INSERT alone raises `permission denied`. Proven in production
  // by an email that WAS delivered and then failed to be recorded.
  awcms_email_delivery_attempts: ["INSERT", "DELETE", "SELECT"],
  awcms_email_templates: ["SELECT", "DELETE"],
  awcms_email_suppression_list: ["SELECT"],
  // `sql/410` (ADR-0164): the guard trigger of `awcms_email_messages` reads the
  // category allow-list as the inserting role. SELECT only, never a write verb.
  awcms_email_worker_categories: ["SELECT"],
  // `sql/1520` (Issue #2561): the guard trigger of `awcms_domain_events` reads
  // the registered reply sources as the inserting role. SELECT only.
  awcms_inbox_worker_reply_sources: ["SELECT"],
  // `sql/379` (Issue #1161) for `bun run email:queue:purge`: the quarantine of
  // provider-reported events, under a RESTRICTIVE delete floor on
  // `received_at` (a column only the table's trigger writes).
  awcms_email_provider_events: ["SELECT", "DELETE"],
  // `sql/735` (Issue #1829) for the same job: the test-send recipient allowlist,
  // under a RESTRICTIVE delete floor on `created_at` (the worker holds no INSERT
  // or UPDATE, so it cannot move the column the floor rests on).
  awcms_email_test_recipients: ["SELECT", "DELETE"],
  awcms_workflow_tasks: ["SELECT", "UPDATE"],
  awcms_workflow_instances: ["SELECT"],
  awcms_workflow_definitions: ["SELECT"],
  // SELECT added by `sql/127` — same `ON CONFLICT` arbiter read as
  // `awcms_email_delivery_attempts` above (`ON CONFLICT DO NOTHING`).
  awcms_workflow_task_assignments: ["INSERT", "SELECT"],
  // DELETE added by `sql/993` (Issue #1694) for
  // `bun run domain-events:events:purge`: the one exception to the append-only
  // outbox of `sql/409`, bounded per row by a RESTRICTIVE policy and a trigger
  // (`DOMAIN_EVENTS_RETENTION_FLOOR_POLICY`, `DOMAIN_EVENTS_RETENTION_TRIGGERS`).
  // UPDATE and TRUNCATE stay absent: `checkRuntimeRoleGrants` enforces the exact
  // set both ways. INSERT is column-only since sql/1540: see
  // WORKER_COLUMN_GRANTS.
  awcms_domain_events: ["SELECT", "DELETE"],
  // DELETE added by `sql/097` (Issue #468) for
  // `bun run domain-events:deliveries:purge`.
  awcms_domain_event_deliveries: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  awcms_domain_event_consumer_state: ["SELECT"],
  // DELETE added by `sql/1430` (Issue #1397) for the generic age purge, here and
  // on the other run histories and rollups it names.
  awcms_domain_event_consumer_effects: ["SELECT", "INSERT", "DELETE"],
  // SELECT added by `sql/127` — `ON CONFLICT (…) DO UPDATE` reads the arbiter.
  awcms_domain_event_activity_daily: ["INSERT", "UPDATE", "SELECT", "DELETE"],
  awcms_reporting_projection_cursors: ["SELECT", "INSERT", "UPDATE"],
  awcms_reporting_projection_metrics: ["SELECT", "INSERT", "UPDATE"],
  // SELECT added by `sql/127` — `ON CONFLICT (…) DO UPDATE` reads the arbiter.
  awcms_reporting_projection_state: ["INSERT", "UPDATE", "SELECT"],
  awcms_reporting_rebuild_runs: ["SELECT", "UPDATE", "DELETE"],
  // sql/1430: no job writes these; the generic age purge deletes them.
  awcms_reporting_reconciliation_runs: ["SELECT", "DELETE"],
  awcms_sync_push_batches: ["SELECT", "DELETE"],
  // sql/1430: SELECT is COLUMN-ONLY (WORKER_COLUMN_GRANTS), never `token_hash`.
  awcms_theming_preview_sessions: ["DELETE"],
  awcms_reporting_scheduled_exports: ["SELECT", "DELETE"],
  // sql/191 (Issue #1969): DELETE for reporting:exports:purge, bounded per row by
  // a RESTRICTIVE floor (REPORTING_EXPORT_RETENTION_FLOOR_POLICIES). Still no
  // UPDATE: `expires_at`, the clock the floor rests on, is not the worker's to move
  // (and the runtime role's UPDATE of it is bound by the guard of `sql/192`).
  awcms_reporting_export_runs: ["SELECT", "INSERT", "DELETE"],
  // ADR-0072 — DELETE added by sql/091 so the generic data_lifecycle purge,
  // which runs as `awcms_worker`, can actually delete. Without it the purge ran,
  // reported success, and removed nothing.
  awcms_abac_decision_logs: ["DELETE", "SELECT"],
  // Issue #1034 (sql/276) - the generic data_lifecycle purge hard-deletes
  // idempotency records past their retention window. SELECT to find them,
  // DELETE to remove them; never INSERT/UPDATE (records are written on the
  // request path as `awcms_app`, and a worker that could write them could
  // plant a replay).
  awcms_idempotency_keys: ["DELETE", "SELECT"],
  // ADR-0084 (sql/110) — `identity-access:subscription-lifecycle` reads each
  // tenant's subscription and moves it one rung down the ladder. SELECT and
  // UPDATE only: INSERT would let a cron job put any tenant on any plan (the
  // whole entitlement gate, granted to a timer), and DELETE would be a verb the
  // job never issues over the only record of what a customer was paying for.
  // `awcms_tenant_entitlements` and `awcms_tenants` are deliberately absent —
  // see sql/110's header for why the second one is the load-bearing omission.
  awcms_tenant_subscriptions: ["SELECT", "UPDATE"],
  // ADR-0074 (sql/093) — `push:dispatch` claims/updates queue rows and disables
  // dead subscriptions; `push:queue:purge` deletes terminal rows. The DELETE is
  // the one to notice: sql/091 records what its absence looks like — a purge
  // that runs, reports success, and removes nothing.
  // UPDATE is column-only since sql/314 (Issue #1089): see WORKER_COLUMN_GRANTS.
  // INSERT is revoked too (sql/314): only the app registers a device. A worker
  // that could DELETE + INSERT could re-point a row at an attacker endpoint.
  awcms_push_subscriptions: ["DELETE", "SELECT"],
  awcms_push_messages: ["DELETE", "INSERT", "SELECT", "UPDATE"],
  awcms_push_delivery_attempts: ["DELETE", "INSERT", "SELECT"],
  // ADR-0133 (sql/178) — `whatsapp:dispatch` claims/updates queue rows, writes
  // attempts, and records a hard-failure suppression; it re-reads consents but
  // never writes them. `whatsapp:queue:purge` deletes terminal rows (the DELETE
  // is the one to notice, per sql/091). Consents and suppressions are never
  // deleted by any job.
  // UPDATE is column-only since sql/392 (Issue #1298 L3): see WORKER_COLUMN_GRANTS.
  awcms_whatsapp_messages: ["DELETE", "INSERT", "SELECT"],
  awcms_whatsapp_delivery_attempts: ["DELETE", "INSERT", "SELECT"],
  awcms_whatsapp_consents: ["SELECT"],
  awcms_whatsapp_suppressions: ["INSERT", "SELECT"],
  // Issue #1141 (sql/322) - read-only. A worker that ENQUEUES through the port
  // (`booking:reminders:dispatch`) reads the default sender of the message's
  // scope; a worker that could write it could change which number and provider
  // speak for a tenant.
  awcms_whatsapp_sender_policies: ["SELECT"],
  // Issue #1143 (sql/365) - `whatsapp:dispatch` re-reads Meta template
  // approvals and WABA restrictions immediately before a send, read-only: a
  // worker that could write them would decide what Meta approved or whether a
  // WABA is banned. `whatsapp:queue:purge` deletes closed service windows and
  // old webhook receipts (the DELETE is the one to notice, per sql/091).
  awcms_whatsapp_meta_templates: ["SELECT"],
  // Issue #2254 (sql/1060) - read-only: the name of a template at Meta decides
  // the text people get.
  awcms_whatsapp_meta_template_identities: ["SELECT"],
  awcms_whatsapp_meta_sender_signals: ["SELECT"],
  awcms_whatsapp_service_windows: ["DELETE", "SELECT"],
  awcms_whatsapp_webhook_receipts: ["DELETE", "SELECT"],
  // Issue #2359 (sql/1070) - a job of the consuming module asks for a file, the
  // fetch job moves the request on (UPDATE is column-only: see
  // WORKER_COLUMN_GRANTS), and `whatsapp:queue:purge` deletes it after eight days.
  awcms_whatsapp_media_requests: ["DELETE", "INSERT", "SELECT"],
  // ADR-0157 / `sql/330` (Issue #1145). The article path enqueues from
  // `blog:publish:scheduled` (reads the two tenant switches and the rules, inserts
  // a publication and its jobs); `social-publishing:dispatch` claims and finalises
  // jobs (UPDATE) and writes the attempt ledger. Neither updates a publication
  // (its snapshot is immutable and its approval is an operator's act), and
  // neither writes the switches or the rules: a worker that could would decide
  // which accounts publish what. DELETE added by `sql/357` (Issue #1145) for
  // `social-publishing:retention:purge`, bounded by RESTRICTIVE row policies to
  // terminal evidence older than 365 days (pinned below).
  awcms_social_publishing_settings: ["SELECT"],
  awcms_social_publish_rules: ["SELECT"],
  awcms_social_publications: ["DELETE", "SELECT", "INSERT"],
  awcms_social_publish_jobs: ["DELETE", "SELECT", "INSERT", "UPDATE"],
  awcms_social_publish_attempts: ["DELETE", "SELECT", "INSERT"],
  // ADR-0140 (sql/216) — `telegram:dispatch` claims/updates queue rows, writes
  // attempts, and ends (revokes/suspends) a binding whose principal is gone or
  // whose chat Telegram reports unreachable, nulling its ciphertext; it reads the
  // tenant switch but never writes it and NEVER inserts a binding or a link code
  // (only the authenticated request and the webhook, as awcms_app, create them).
  // `telegram:queue:purge` deletes terminal messages, spent attempts, revoked
  // bindings and expired codes (the DELETEs are the ones to notice, per sql/091).
  awcms_telegram_settings: ["SELECT"],
  // SELECT is column-only since sql/304 (everything but `code_hash`): see WORKER_COLUMN_GRANTS.
  awcms_telegram_link_codes: ["DELETE"],
  // UPDATE here is COLUMN-scoped in sql/216 (status, the ciphertext, the captured
  // display data and the revocation stamp; never chat_hash or principal_id), so the
  // table-level matrix lists only DELETE and SELECT. The migration-grant parser
  // reads table-level grants only; the column list is pinned by the Telegram
  // integration tests (N2) instead.
  // SELECT is column-only since sql/304 (everything but `pin_hash`): see WORKER_COLUMN_GRANTS.
  awcms_telegram_bindings: ["DELETE"],
  awcms_telegram_messages: ["DELETE", "INSERT", "SELECT", "UPDATE"],
  awcms_telegram_delivery_attempts: ["DELETE", "INSERT", "SELECT"],
  // `awcms_identities` is ABSENT on purpose: sql/304 (Issue #1078) revoked the
  // table-wide SELECT sql/022 gave and re-granted six columns, none of them a
  // credential. See WORKER_COLUMN_GRANTS and WORKER_CREDENTIAL_COLUMN_EXCEPTIONS.
  awcms_sync_nodes: ["SELECT"],
  // ADR-0200 / `sql/1710` -- the generic purge of expired sync nonces.
  awcms_sync_node_nonces: ["SELECT", "DELETE"],
  // sync_storage -- sync:retention:purge (sql/990, Issue #1695): DELETE only; SELECT
  // is COLUMN-ONLY (see WORKER_COLUMN_GRANTS): never `payload_json` or
  // `resolution_note`. No INSERT and no UPDATE, so the clocks the floors rest on
  // (`received_at`, `resolved_at`, `status`) are not the worker's to move. Each
  // DELETE is bounded by a RESTRICTIVE floor (SYNC_RETENTION_FLOOR_POLICIES).
  awcms_sync_inbox: ["DELETE"],
  awcms_sync_conflicts: ["DELETE"],
  // Issue #180 — identity-access:business-scope:expiry (sql/027): SELECT the
  // expiry backlog + refresh gauges, UPDATE elapsed assignments to expired,
  // INSERT the append-only lifecycle event rows. No DELETE (status transition
  // only). The aggregate audit INSERT reuses awcms_audit_events above.
  // SELECT and DELETE on the events are the archive job's (sql/1590, Issue
  // #1397), under a RESTRICTIVE floor on marked rows.
  awcms_business_scope_assignments: ["SELECT", "UPDATE"],
  awcms_business_scope_assignment_events: ["INSERT", "SELECT", "DELETE"],
  // Issue #181 — the same expiry job's SoD-exception pass (sql/029): SELECT the
  // approved-but-elapsed backlog, UPDATE those rows to expired. No DELETE, and
  // NO access to awcms_sod_conflict_evaluations (request-path chokepoint only,
  // on awcms_app). The per-exception audit INSERT reuses awcms_audit_events.
  awcms_sod_conflict_exceptions: ["SELECT", "UPDATE"],
  // blog_content — blog:publish:scheduled (sql/035): SELECT the due-post
  // batch `FOR UPDATE`, UPDATE it to published. No DELETE (status transition
  // only, never removes a row). SELECT-only on the two tables the content
  // quality checklist reads (post-term count, tenant checklist policy). The
  // job's own audit INSERT reuses awcms_audit_events above.
  awcms_blog_posts: ["SELECT", "UPDATE"],
  awcms_blog_post_terms: ["SELECT"],
  awcms_blog_settings: ["SELECT"],
  // media_library — the same checklist asks whether the tenant uses managed
  // media (sql/1201). SELECT-only: a job never turns that switch.
  awcms_media_library_tenant_state: ["SELECT"],
  // blog_content — the same sweep records a revision per post it publishes
  // (sql/397): INSERT the append-only snapshot, SELECT the post's latest
  // revision number. No UPDATE/DELETE: history is never rewritten.
  awcms_blog_revisions: ["INSERT", "SELECT", "DELETE"],
  // blog_content — site-search:reconcile (sql/136, Issue #625). SELECT-only:
  // the index engine reads each registered search source and writes exclusively
  // to its own awcms_site_search_* tables, so an UPDATE here would be a
  // privilege no statement uses on the table holding the Pedoman Media Siber.
  // `site-search:sources:check` derives this requirement from the descriptor
  // rather than trusting this list to be remembered.
  awcms_blog_pages: ["SELECT"],
  // blog_content — site-search:reconcile again, one layer deeper (sql/140,
  // Issue #633). The term facets a search source declares are JOINS, so the
  // index engine now reads the vocabulary tables and their link tables in the
  // same statement as the source. SELECT-only for exactly the reason above.
  // These four are here because `site-search:sources:check` walks every table a
  // descriptor names — including the ones it reaches only through a facet join
  // — and would have gone red without them, which is the point: #625 was this
  // same gap one table shallower, and it was found in CI at night rather than
  // in review.
  awcms_blog_terms: ["SELECT", "DELETE"],
  awcms_blog_institutions: ["SELECT"],
  awcms_blog_post_institutions: ["SELECT"],
  // blog_content — blog:ads:ingest (sql/079, ADR-0044 §4 Fase 2). SELECT-only
  // on both legacy ad tables: the job reads them and never edits or deletes
  // them, because retiring them is the NEXT step's decision, taken by a human
  // who has read the residue report. SELECT + INSERT on the successor table —
  // it may add rows and read back what it already added (idempotency), never
  // rewrite one.
  awcms_blog_ads: ["SELECT", "DELETE"],
  awcms_blog_ad_placements: ["SELECT"],
  awcms_news_portal_ad_placements: ["SELECT", "INSERT", "DELETE"],
  // news_portal — news-media:reconcile (sql/041): SELECT the reconciliation
  // snapshot, UPDATE claiming pending_upload/uploaded rows to `failed`, DELETE
  // hard-deleting expired `failed` rows and (Issue #1819) soft-deleted rows
  // past 180 days that nothing references. The job's own audit INSERT reuses
  // awcms_audit_events above. The UPDATE is column-only since sql/870: see
  // WORKER_COLUMN_GRANTS; its DELETE is bounded by a RESTRICTIVE floor and its
  // status values by a guard trigger (both pinned below).
  awcms_news_media_objects: ["SELECT", "DELETE"],
  // media_library — the purge tombstones (sql/870 section 6, audit HIGH-1 of PR
  // #1840): SELECT (the R2 step's question), DELETE (the sweep, floored at 30
  // days); INSERT is column-only: see WORKER_COLUMN_GRANTS. No UPDATE.
  awcms_news_media_purge_tombstones: ["SELECT", "DELETE"],
  // idn_admin_regions — idn-regions:import (sql/080, ADR-0046). The import job
  // INSERTs one dataset row plus its regions and UPDATEs the dataset row's
  // counters; it never DELETEs, because a dataset is superseded rather than
  // removed, and 91,599 rows must not be one wrong query away. No UPDATE on the
  // region rows either: a new version is imported beside the old one, never
  // edited in place — that is what makes rollback a status flip. Activation
  // itself is a request-path action on awcms_app, not this job's business.
  awcms_idn_region_datasets: ["SELECT", "INSERT", "UPDATE"],
  awcms_idn_admin_regions: ["SELECT", "INSERT"],
  // visitor_analytics — analytics:rollup + analytics:purge (sql/050). Rollup
  // SELECTs raw events and SELECT/INSERT/UPDATEs the daily rollups; purge
  // DELETEs aged events, SELECT/DELETEs sessions (orphan delete) and UPDATEs
  // them (raw-detail clear, anonymisation), and DELETEs aged rollups. No audit
  // INSERT (analytics is log-like, not an audited high-risk action from the
  // scheduled path). The sessions' UPDATE is column-only since sql/610 (Issue
  // #1686): see WORKER_COLUMN_GRANTS; its DELETE is bounded by a RESTRICTIVE
  // floor and its UPDATE values by a guard trigger (both pinned below).
  awcms_visit_events: ["SELECT", "DELETE"],
  awcms_visitor_sessions: ["SELECT", "DELETE"],
  awcms_visitor_daily_rollups: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // data_lifecycle — data-lifecycle:archive-purge (sql/055, ADR-0037). Legal
  // holds are SELECT-ONLY for the worker: it reads holds to decide whether to
  // skip a descriptor's purge, but never creates/releases them (that stays an
  // admin/API action on awcms_app). Cursors + manifests are SELECT/INSERT/
  // UPDATE (bounded pause/resume state + archive evidence); runs are
  // SELECT/INSERT/DELETE (the generic engine purges its own aged run history).
  awcms_data_lifecycle_legal_holds: ["SELECT"],
  awcms_data_lifecycle_cursors: ["SELECT", "INSERT", "UPDATE"],
  awcms_data_lifecycle_archive_manifests: ["SELECT", "INSERT", "UPDATE"],
  awcms_data_lifecycle_runs: ["SELECT", "INSERT", "DELETE"],
  // seo_distribution — the generic data_lifecycle purge engine (ADR-0039,
  // sql/060) age-DELETEs stale 404 telemetry. The table is registered as a
  // `dataLifecycle` descriptor (hard_delete, analytics_telemetry), so the
  // worker needs SELECT (bounded cursor scan) + DELETE only. No INSERT/UPDATE:
  // the 404 upsert is a public-path write on awcms_app, never the worker.
  awcms_seo_not_found_observations: ["SELECT", "DELETE"],
  // form_drafts — form-drafts:purge (sql/062). Two phases on one table:
  // SELECT picks each bounded batch, UPDATE performs phase 1's
  // `status -> 'expired'` transition, DELETE performs phase 2's physical purge
  // of expired/abandoned rows past the retention cutoff. NO INSERT — the
  // worker never creates a draft; only an authenticated caller on awcms_app
  // does. The purge's own audit INSERT reuses awcms_audit_events above.
  awcms_form_drafts: ["SELECT", "UPDATE", "DELETE"],
  // site_search — site-search:reconcile (sql/064, ADR-0040). The scheduled
  // reconcile owns the index projection outright, so documents are
  // SELECT/INSERT/UPDATE/DELETE (upsert the current public set, delete what
  // went stale). Runs are SELECT/INSERT/UPDATE — the ledger is append-then-
  // finalize and nothing prunes it from the worker. Failures add DELETE
  // because each reconcile clears its source's prior failure rows before
  // re-recording, and the generic data_lifecycle purge ages the rest out.
  // The query log is SELECT + DELETE only: writing it is a public-path
  // action on awcms_app; the worker only purges it. Settings are read-only
  // (the reconcile never rewrites tenant config).
  awcms_site_search_documents: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  awcms_site_search_index_runs: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  awcms_site_search_index_failures: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  awcms_site_search_query_log: ["SELECT", "DELETE"],
  awcms_site_search_settings: ["SELECT"],
  // comments — `comments:retention` (sql/066, ADR-0041) plus the generic
  // data_lifecycle purge engine. Retention ANONYMIZES aged author identity in
  // place, so comments are SELECT + UPDATE with NO DELETE (the append-only
  // moderation history must keep pointing at a row) and NO INSERT (the worker
  // never authors a comment). Each anonymization appends its own
  // `anonymize` moderation event, hence SELECT + INSERT there. Abuse events and
  // unconfirmed reply subscriptions are SELECT + DELETE — both are aged out,
  // never rewritten, the same shape as `awcms_site_search_query_log` above.
  // Settings and threads are read-only: the sweep reads a tenant's retention
  // window and the thread a comment belongs to, and rewrites neither.
  awcms_comments_settings: ["SELECT"],
  awcms_comments_threads: ["SELECT"],
  awcms_comments_comments: ["SELECT", "UPDATE"],
  awcms_comments_moderation_events: ["SELECT", "INSERT"],
  awcms_comments_abuse_events: ["SELECT", "DELETE"],
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_comments_reply_subscriptions: ["DELETE"],
  // sql/985 (Issue #1933): the abuse-report retention. DELETE only at table
  // level (bounded per row by a RESTRICTIVE floor); SELECT and UPDATE are
  // column-only, see WORKER_COLUMN_GRANTS, and the UPDATE values are bounded by
  // awcms_comments_reports_worker_guard (both pinned below).
  awcms_comments_reports: ["DELETE"],
  // ADR-0103 — data-lifecycle:archive-purge (sql/139): the retention sweep for
  // `pending` rows nobody ever confirmed. SELECT to find them, DELETE to remove
  // them. No UPDATE: the job never changes a subscriber's STATE, and an
  // `active`, `unsubscribed` or `suppressed` row is never touched by it at all —
  // an unsubscribe record is what answers a later complaint. Since sql/1210
  // that is a RESTRICTIVE floor too (`AGE_PURGE_FLOOR_POLICIES`).
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_newsletter_subscribers: ["DELETE"],
  // ADR-0155 (Issue #1153) -- data-lifecycle:archive-purge (sql/325): the
  // retention sweep over website submissions. DELETE to remove aged rows; SELECT
  // is COLUMN-ONLY: see WORKER_COLUMN_GRANTS. No INSERT: a submission is evidence
  // written by the public intake on awcms_app. UPDATE is column-only since
  // sql/1025 (Issue #2340) and can only erase a live row
  // (ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY, ENGAGEMENT_SUBMISSION_TRIGGERS).
  // A compromised job can read no identifier, hash or ciphertext.
  awcms_engagement_submissions: ["DELETE"],
  // `sql/1180` (Issue #2404) -- data-lifecycle:archive-purge removes ledger
  // entries past their 400 days.
  awcms_executed_erasures: ["SELECT", "DELETE"],
  // `sql/1190` (Issue #2405) -- data-lifecycle:archive-purge removes them after two years.
  awcms_data_lifecycle_erasure_notices: ["SELECT", "DELETE"],
  // ADR-0152 (Issue #1156) -- data-lifecycle:archive-purge (sql/350): the
  // retention sweep over customer Telegram receipts and outbound rows. DELETE
  // only; SELECT is COLUMN-ONLY (id, tenant_id, cursor): see
  // WORKER_COLUMN_GRANTS. The dispatcher is NOT this role: it runs as its own
  // role awcms_telegram_engagement_dispatch (sql/353), pinned below by
  // checkTelegramEngagementDispatchRole.
  awcms_telegram_engagement_inbound: ["DELETE"],
  awcms_telegram_engagement_messages: ["DELETE"],
  // ADR-0160 (Issue #1164) -- data-lifecycle:archive-purge (sql/382): the
  // retention sweep over inbox conversations, DELETE; the activity history and
  // tag links go with a conversation by ON DELETE CASCADE. The domain-event
  // dispatcher also runs the inbox projector as this role (#1275 audit, H-1):
  // its SELECT/INSERT/UPDATE are COLUMN-ONLY (never the assignee or the
  // response stamps): see WORKER_COLUMN_GRANTS.
  awcms_inbox_conversations: ["DELETE"],
  // ADR-0127 — data-lifecycle:archive-purge (sql/172): SELECT to find aged tax
  // snapshots, DELETE to remove them. No UPDATE — a snapshot is never edited,
  // and the immutability trigger refuses to delete anything younger than 4018
  // days (sql/1130) no matter what this role is granted.
  awcms_tax_snapshots: ["SELECT", "DELETE"],
  // ADR-0042 — edge-cache:purge (sql/068): SELECT claimable rows, UPDATE to
  // take the lease and record the outcome, DELETE to prune rows that completed
  // outside the retention window (the job really does prune — this is not a
  // speculative grant). INSERT is column-only (sql/1202): see
  // WORKER_COLUMN_GRANTS.
  awcms_edge_cache_purges: ["SELECT", "UPDATE", "DELETE"],
  // tenant-domain:dns:sync (sql/069): SELECT the desired subdomain state only.
  // The job's side effect is in Cloudflare, not here — it writes nothing back,
  // so the worker never gets write access to the hostname->tenant mapping that
  // decides whose content a visitor is served.
  // `awcms_tenant_domains` SELECT is column-only since sql/304 (everything but
  // `verification_token_hash`): see WORKER_COLUMN_GRANTS.
  // identity_access — the generic data_lifecycle purge engine over spent
  // password-reset tokens (sql/073, Gelombang 2 delta auth). SELECT (bounded
  // cursor scan) + DELETE only, the same shape as
  // `awcms_seo_not_found_observations` above. NO INSERT and NO UPDATE: issuing
  // a token and burning it are both request-path writes on awcms_app, and a
  // worker able to write here could mint a credential-recovery token.
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_password_reset_tokens: ["DELETE"],
  // identity_access — the generic data_lifecycle purge over expired passkey
  // challenges (ADR-0168 S2b, sql/472). DELETE plus a column-only SELECT of
  // the key, tenant and cursor (WORKER_COLUMN_GRANTS): never the digest, and no
  // INSERT or UPDATE, because a worker that could write here could mint or
  // un-consume a ceremony challenge.
  awcms_passkey_challenges: ["DELETE"],
  // identity_access — the generic data_lifecycle purge over the four
  // "Kredensial sementara" tables, 30 days after EXPIRY (Issue #1833, sql/860).
  // DELETE plus a column-only SELECT of the key, tenant and cursor
  // (WORKER_COLUMN_GRANTS): never a token, code, state or nonce column, and no
  // INSERT or UPDATE, because a worker that could write here could mint a
  // session or un-consume a challenge. The DELETE is bounded per row by the
  // RESTRICTIVE floors in `TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES`, so a
  // credential that has not been expired for 30 days is not the worker's to remove.
  awcms_sessions: ["DELETE"],
  awcms_mfa_challenges: ["DELETE"],
  awcms_session_handoff_codes: ["DELETE"],
  awcms_oidc_auth_requests: ["DELETE"],
  // identity_access — the same generic data_lifecycle purge over reviewed
  // self-registration requests (sql/074). SELECT + DELETE only: submitting is a
  // public-path write on awcms_app and approving/rejecting is an admin action,
  // so a worker with INSERT or UPDATE here could manufacture an approved
  // registration — i.e. an account.
  awcms_registration_requests: ["SELECT", "DELETE"],
  // identity_access — the same generic purge over aged invitations (ADR-0082).
  // `sql/106` created the table with a `dataLifecycle` descriptor and granted
  // this role NOTHING, so the first scheduled run would have died on `permission
  // denied` — and `archive-purge-job.ts` has no catch, so it would have taken
  // every other descriptor's purge down with it, not just this one. `sql/108` is
  // the grant. SELECT for the bounded cursor scan and the DELETE's own
  // subquery/RETURNING, DELETE for the purge; no INSERT and no UPDATE, because a
  // worker able to write here could address an offer of membership to any
  // mailbox or rotate `token_hash` to a value it chose. The child
  // `awcms_invitation_policies` is deliberately absent: it goes with its parent
  // through `ON DELETE CASCADE`, which runs with the constraint owner's rights.
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_invitations: ["DELETE"],
  // identity_access — the same generic purge over partner support-access grants
  // (`sql/117`). Added by `sql/129`, and found the way `awcms_invitations` above
  // was NOT: by running the job. `bun run data-lifecycle:archive-purge
  // --dry-run` against production answered `permission denied for table
  // awcms_delegated_access_grants`, and because `archive-purge-job.ts` has no
  // catch, that one missing grant took every other descriptor's purge down with
  // it — the whole retention pass, not just this table.
  //
  // SELECT for the bounded cursor scan and the DELETE's own subquery; DELETE for
  // the purge. No UPDATE: the descriptor is `hard_delete`, and a worker able to
  // write here could extend a partner's reach into a tenant by moving
  // `expires_at` or clearing `revoked_at`.
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_delegated_access_grants: ["DELETE"],
  // data_lifecycle — the subject-request ledger (`sql/125`, ADR-0094). Same
  // story, same migration, same discovery. SELECT+DELETE only; the rows are
  // archived to JSONL before purge and the archive is written by the job, not
  // by a second table this role would need to write.
  awcms_subject_requests: ["SELECT", "DELETE"],
  // domain_event_runtime — `domain-events:deliveries:purge` reads this table as
  // an EXISTS guard so a delivery a replay row still points at is never deleted,
  // and `data-lifecycle:archive-purge` deletes archived replays older than 180
  // days (sql/1590, Issue #1397). No INSERT: replay rows are WRITTEN on the
  // request path as `awcms_app`, and a worker with INSERT here could fabricate a
  // replay that pins a delivery against retention.
  awcms_domain_event_replays: ["SELECT", "DELETE"],
  awcms_tenant_status_transitions: ["SELECT", "DELETE"],
  // omes_control — the generic data_lifecycle purge engine (sql/154's
  // descriptors, all `mode: "hard_delete"`, `executionMode: "generic"`). No
  // scheduled job in this module writes any of these eight tables — the
  // control API's mutations run as `awcms_app`, per-request — so the worker
  // gets exactly the bounded-cursor-scan shape of `awcms_seo_not_found_
  // observations`/`awcms_form_drafts`' purge phase: SELECT + DELETE, no
  // INSERT/UPDATE. `sql/154` originally granted the worker the SAME
  // SELECT/INSERT/UPDATE/DELETE it gave `awcms_app`; `sql/156` narrows it to
  // this.
  awcms_omes_servers: ["SELECT", "DELETE"],
  // SELECT is column-only since sql/304: see WORKER_COLUMN_GRANTS.
  awcms_omes_enrollments: ["DELETE"],
  awcms_omes_deployments: ["SELECT", "DELETE"],
  awcms_omes_operation_requests: ["SELECT", "DELETE"],
  awcms_omes_jobs: ["SELECT", "DELETE"],
  awcms_omes_health_snapshots: ["SELECT", "DELETE"],
  awcms_omes_backup_snapshots: ["SELECT", "DELETE"],
  awcms_omes_audit_projections: ["SELECT", "DELETE"],
  // ahliweb/omes#199 (sql/159) — same generic-purge shape, added alongside
  // the worker-enrollment/poll/result/heartbeat ingestion endpoints. Those
  // endpoints themselves run as `awcms_app` (the live request path), never
  // as this background-job role; `awcms_worker` here gets SELECT+DELETE
  // only, for a future retention sweep that has not been written yet.
  awcms_omes_worker_nonces: ["SELECT", "DELETE"],
  awcms_omes_worker_results: ["SELECT", "DELETE"],
  // ahliweb/omes#232 (sql/160) — same generic-purge shape: the AI-privacy
  // posture ingestion and egress-approval submission endpoints run as
  // `awcms_app` (the live request path); `awcms_worker` here gets
  // SELECT+DELETE only, for the same generic data-lifecycle retention purge
  // as every other `omes_control` table above.
  awcms_omes_ai_privacy_posture: ["SELECT", "DELETE"],
  awcms_omes_ai_egress_approvals: ["SELECT", "DELETE"],
  // ahliweb/omes#246 (sql/163) — same generic-purge shape: the Hermes
  // orchestration tree/event ingestion endpoints run as `awcms_app` (the
  // live request path); `awcms_worker` here gets SELECT+DELETE only, for
  // the same generic data-lifecycle retention purge as every other
  // `omes_control` table above.
  awcms_omes_hermes_orchestration_trees: ["SELECT", "DELETE"],
  awcms_omes_hermes_orchestration_events: ["SELECT", "DELETE"],
  // Issue ahliweb/omes#249 (ADR-0030). The poller reads the config table and
  // reads+writes the projection table via `awcms_worker`. No DELETE on the
  // config table since sql/1210 (Issue #2434): a setting never goes by age.
  awcms_omes_repository_progress_config: ["SELECT"],
  awcms_omes_repository_progress: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // Issue #887 (sql/169). SELECT only: the reporting engine's incremental
  // projection worker reads the low-stock transition log as `awcms_worker`
  // (`bun run reporting:projections:refresh`) and writes exclusively to its own
  // `awcms_reporting_projection_*` tables. No purge exists for this append-only
  // table, so no DELETE (ADR-0126 §7).
  awcms_inventory_low_stock_signals: ["SELECT"],
  // Issue #888 (sql/174). SELECT only: the reporting engine's projection worker
  // reads the document-event log as `awcms_worker` (ADR-0128 §7).
  awcms_procurement_document_events: ["SELECT"],
  // Issue #937 (sql/180). SELECT only: the reporting engine's projection worker
  // will read the reservation-event log as `awcms_worker` (ADR-0131 section
  // 7.2); it writes exclusively to its own `awcms_reporting_projection_*` tables.
  awcms_booking_reservation_events: ["SELECT"],
  // Issue #943 (`sql/284`). `booking:reminders:dispatch` settles intents (UPDATE)
  // and reads them; it does not INSERT (the DEFINER function of `sql/285` does)
  // and it holds NO privilege on the reservation tables, which it reads only
  // through the three narrow functions of `sql/285`. The UPDATE is COLUMN-scoped
  // in `sql/284` (status, outcome_code, message_id, settled_at, attempts,
  // reconciled_at, updated_at; never the identity of the debt), so the
  // table-level matrix records SELECT only.
  awcms_booking_reminder_intents: ["SELECT"],
  // Issue #998 (sql/280). The domain-event dispatcher runs the
  // `hr_workforce.attendance_correction_settler` consumer as `awcms_worker`:
  // it applies a finished approval's verdict to an attendance correction
  // exactly as `POST .../settle` does. Table-level verbs only here; the UPDATE
  // it needs is COLUMN-scoped (corrections: status/decided_by/decided_at/
  // updated_at; employments and workflow instances: updated_at, purely so
  // `SELECT ... FOR SHARE` in the guard triggers is permitted) and column
  // privileges are invisible to `has_table_privilege`. The events table is
  // append-only (no UPDATE/DELETE); the database guard, not this grant, is what
  // refuses a move the workflow's verdict does not support.
  // The corrections and workflow-decisions grants are COLUMN-scoped SELECTs
  // (neither `reason` nor `override_reason` is readable), so those two tables
  // are deliberately absent from this table-level map.
  awcms_hr_attendance_events: ["SELECT", "INSERT"],
  // ADR-0138 / `sql/306`: the retention engine's generic hard_delete over the
  // location-evidence verdicts. DELETE only at table level; its SELECT is
  // COLUMN-scoped (id, tenant_id, evaluated_at: see WORKER_COLUMN_GRANTS), so a
  // compromised worker cannot read a verdict, a band or an employment.
  awcms_hr_attendance_location_evidence: ["DELETE"],
  // Issue #1990 / `sql/946`: the same engine over the aggregate cache; SELECT is
  // COLUMN-scoped (see WORKER_COLUMN_GRANTS), so no figure is readable.
  awcms_hr_workforce_group_aggregates: ["DELETE"],
  awcms_hr_workforce_settings: ["SELECT"],
  awcms_hr_employments: ["SELECT"],
  // Issue #1189 / ADR-0147 (sql/316). The event consumer of a derived
  // repository runs in `domain-events:dispatch` as `awcms_worker` and SUBMITS a
  // commission request to the intake queue: INSERT and NOTHING else on it (no
  // SELECT, UPDATE or DELETE, so it cannot read back what it submitted or how it
  // was settled), and no privilege on any payroll-family relation. The queue is
  // drained by `hr-commission:intents:post` as `awcms_app`. The insert carries a
  // bare `ON CONFLICT DO NOTHING` (no arbiter), which is why INSERT alone is
  // enough here, unlike the `ON CONFLICT ON CONSTRAINT` rows sql/127 repaired.
  awcms_hr_commission_intents: ["INSERT"],
  // ADR-0159 / `sql/369` (Issue #1165). The `crm_follow_up.lead_signals`
  // consumer (in `domain-events:dispatch`) and `crm-follow-up:dispatch` both run
  // as `awcms_worker`: they READ the configuration (settings, rules, revisions;
  // never written by the worker), create and settle tasks and notices, and
  // append actions and stop signals. DELETE only on tasks, actions and
  // notifications, added by `sql/466` (Issue #1485) for
  // `crm-follow-up:retention:purge` and bounded by RESTRICTIVE row policies and
  // delete-floor triggers to closed/settled rows older than 365 days (pinned
  // below); never on settings, rules, revisions or stop signals. The triggers of
  // sql/369 keep actions and stop signals append-only and a closed task or a
  // settled notice frozen.
  awcms_crm_follow_up_settings: ["SELECT"],
  awcms_crm_follow_up_rules: ["SELECT"],
  awcms_crm_follow_up_rule_revisions: ["SELECT"],
  awcms_crm_follow_up_tasks: ["DELETE", "SELECT", "INSERT", "UPDATE"],
  awcms_crm_follow_up_task_actions: ["DELETE", "SELECT", "INSERT"],
  awcms_crm_follow_up_stop_signals: ["SELECT", "INSERT"],
  awcms_crm_follow_up_notifications: ["DELETE", "SELECT", "INSERT", "UPDATE"],
  // `awcms_hr_commission_intake_settings` is deliberately absent: the worker
  // holds only a COLUMN-level SELECT on (tenant_id, commission_intake_enabled)
  // (see WORKER_COLUMN_GRANTS), which the port and the intake insert trigger read.
  // sql/1450 (Issue #1397): the age purge of soft-deleted rows, each bounded by
  // a RESTRICTIVE floor (SOFT_DELETE_RETENTION_FLOOR_POLICIES).
  awcms_blog_menus: ["SELECT", "DELETE"],
  awcms_blog_redirects: ["SELECT", "DELETE"],
  awcms_blog_templates: ["SELECT", "DELETE"],
  awcms_blog_widgets: ["SELECT", "DELETE"],
  awcms_seo_redirects: ["SELECT", "DELETE"],
  // SELECT on this one is COLUMN-ONLY (WORKER_COLUMN_GRANTS).
  awcms_news_portal_homepage_sections: ["DELETE"]
};

/**
 * `awcms_setup`'s least-privilege grant matrix — exactly what
 * `bootstrapPlatformTenant` writes on the one-time
 * `POST /api/v1/setup/initialize`. SELECT accompanies INSERT on every table it
 * inserts into WITH a `RETURNING id` (Postgres requires SELECT for a column to
 * appear in RETURNING). `awcms_permissions` is READ-only (source of the
 * role-permission seed's `INSERT ... SELECT`); no DELETE anywhere; the module
 * registry and migration ledger are absent (never touched by the bootstrap).
 */
export const SETUP_ROLE_GRANTS: Record<string, string[]> = {
  awcms_setup_state: ["SELECT", "INSERT", "UPDATE"],
  awcms_tenants: ["SELECT", "INSERT"],
  awcms_permissions: ["SELECT"],
  awcms_tenant_settings: ["INSERT"],
  awcms_offices: ["SELECT", "INSERT"],
  awcms_profiles: ["SELECT", "INSERT"],
  // INSERT only since sql/310 (Issue #1082): the SELECT it used to hold was
  // table-wide and so reached `password_hash`. What the wizard reads back is
  // column-scoped: see SETUP_COLUMN_GRANTS.
  awcms_identities: ["INSERT"],
  awcms_tenant_users: ["SELECT", "INSERT"],
  awcms_roles: ["SELECT", "INSERT"],
  awcms_role_permissions: ["INSERT"],
  // ADR-0079 / `sql/103`. The bootstrap's grant moved to `awcms_access_policies`
  // in PR 3.2 and this matrix did not follow, so the wizard failed with
  // `permission denied` under `SETUP_DATABASE_URL` while this check stayed green:
  // it compares the grants against this table, and both sides still agreed with
  // each other. `SELECT` because that INSERT uses `RETURNING id`; the events
  // table is INSERT-only.
  awcms_access_policies: ["SELECT", "INSERT"],
  awcms_access_policy_events: ["INSERT"]
};

/**
 * COLUMN-ONLY grants `awcms_worker` holds: table -> privilege -> exact column
 * list. `has_table_privilege` cannot see these (it is false for a column grant),
 * so a column list that quietly grew by one (a `reason`, a `status`) passed the
 * table-level matrix above untouched (audit M2 of #1044). "Column-only" means
 * the columns the role holds the privilege on WITHOUT holding it table-wide.
 *
 * Pinned to `sql/280` (attendance settlement), `sql/284` (booking reminder intents), `sql/302` (requester notice) and
 * `sql/304` (credential-column revoke, Issue #1078: every table whose table-wide
 * SELECT reached a credential column now holds an explicit column list, and none
 * of those lists contains a credential column).
 * A table-wide grant elsewhere in `WORKER_ROLE_GRANTS` is not repeated here.
 */
/**
 * Issue #1160 audit M3. The canonical form of a policy expression: the
 * `pg_get_expr` deparse with whitespace and `::text` casts removed and
 * lower-cased, so the pin is exact about every predicate, literal and operator
 * while not depending on how a server version indents its deparse.
 */
export function normalizeWorkerPolicyExpression(expression: string): string {
  return expression
    .replace(/::text/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/** The exact sql/348 expression of `awcms_channel_secrets_worker_dispatch_purposes`, normalised. Changing the policy means changing THIS constant in the same reviewed change. */
export const WORKER_SECRET_POLICY_EXPRESSION =
  "((purpose=any(array['provider_access_token','api_token','device_key']))and((exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_channel_secrets.tenant_id)and(a.secret_id=awcms_channel_secrets.id)and(a.provider=any(array['whatsapp_cloud','starsender']))and(a.deleted_atisnull))))or(exists(select1fromawcms_channel_provider_connectionscwhere((c.tenant_id=awcms_channel_secrets.tenant_id)and(c.access_secret_id=awcms_channel_secrets.id)and(c.provider='whatsapp_cloud'))))or((purpose='api_token')and(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_channel_secrets.tenant_id)and(a.secret_id=awcms_channel_secrets.id)and(a.provider='mailketing')and(a.account_kind='esp_account')and(a.status='connected')and(a.deleted_atisnull)))))))";

import { probeWorkerSecretVisibility } from "./lib/worker-secret-probe";
import {
  EMAIL_SENDERS_VERIFY_COLUMN_GRANTS,
  EMAIL_SENDERS_VERIFY_POLICIES,
  EMAIL_SENDERS_VERIFY_ROLE,
  pinEmailSendersVerifyRole,
  probeEmailSendersVerifyRole,
  type PinnedEmailVerifyPolicy
} from "./lib/email-senders-verify-readiness";
import {
  pinSessionContainment,
  SESSION_CONTAINMENT_COLUMN_GRANTS,
  SESSION_CONTAINMENT_FUNCTION,
  SESSION_CONTAINMENT_ROLE
} from "./lib/session-containment-readiness";
import {
  probeEmailTestRecipientsGrants,
  probeEmailTestRecipientsRetentionFloor
} from "./lib/email-test-recipients-readiness";
import {
  countEmailRecipientHashesByKeyId,
  evaluateEmailRecipientHashReadiness,
  probeEmailRecipientHashMaterial
} from "./lib/email-recipient-hash-readiness";
import { resolveEmailRecipientRing } from "../src/modules/email/domain/email-recipient-ring-env";
import { LEAD_REFERRERS } from "../src/modules/crm-leads/domain/lead-retention-referrers";
import {
  CRM_LEAD_CONSISTENCY_COLUMN_GRANTS,
  CRM_LEAD_CONSISTENCY_FUNCTION,
  CRM_LEAD_INTAKE_RULES_ENABLED_AT_TRIGGER,
  CRM_LEAD_INBOUND_INTAKE_FUNCTION,
  CRM_LEAD_INBOUND_INTAKER_COLUMN_GRANTS,
  CRM_LEAD_INBOUND_INTAKER_FLOOR_POLICIES,
  CRM_LEAD_INBOUND_INTAKER_ROLE,
  CRM_LEAD_INTAKER_COLUMN_GRANTS,
  CRM_LEAD_INTAKER_FLOOR_POLICIES,
  CRM_LEAD_INTAKER_ROLE,
  CRM_LEAD_INTAKE_FUNCTION,
  checkCrmLeadConsistencyRole,
  checkCrmLeadIntakeRuleChecks,
  checkCrmLeadIntakerPrivileges,
  probeCrmLeadInboundIntake,
  probeCrmLeadWebsiteIntake
} from "./lib/crm-lead-intake-readiness";

export { probeWorkerSecretVisibility };

export const WORKER_COLUMN_GRANTS: Record<
  string,
  Partial<Record<"SELECT" | "INSERT" | "UPDATE", string[]>>
> = {
  // sql/1540: the columns `appendDomainEvent` writes. `id`, `event_sequence` and
  // `recorded_at` keep their defaults (log order and the retention clock).
  awcms_domain_events: {
    INSERT: [
      "tenant_id",
      "event_type",
      "event_version",
      "aggregate_type",
      "aggregate_id",
      "aggregate_version",
      "order_key",
      "correlation_id",
      "causation_id",
      "producer_module",
      "schema_ref",
      "actor_tenant_user_id",
      "actor_profile_id",
      "payload",
      "occurred_at"
    ]
  },
  // The #1145 audit, M4 and L-5: the social enqueue path and dispatcher honour a
  // tenant's decision to switch the module off, so they read the enablement flag.
  // Exactly the columns `resolveModuleEnabled` selects; never `disable_reason`
  // (free text) or the actor stamps.
  awcms_tenant_modules: {
    SELECT: ["tenant_id", "module_key", "enabled"]
  },
  // sql/1202 (Issue #2435): blog:publish:scheduled publishes and withdraws, and
  // queues the purge in that transaction. A request starts as `pending`: the
  // outcome columns are not writable on insert.
  awcms_edge_cache_purges: {
    INSERT: ["tenant_id", "surrogate_key", "reason"]
  },
  awcms_hr_attendance_corrections: {
    SELECT: [
      "id",
      "tenant_id",
      "employment_id",
      "kind",
      "target_event_id",
      "proposed_kind",
      "proposed_occurred_at",
      "status",
      "workflow_instance_id",
      "requested_by",
      "subject_tenant_user_id",
      "decided_by",
      "decided_at",
      "created_at",
      "updated_at"
    ],
    UPDATE: ["status", "decided_by", "decided_at", "updated_at"]
  },
  awcms_hr_employments: { UPDATE: ["updated_at"] },
  // sql/1450 (Issue #1397): only what the age purge and its dry run read.
  awcms_blog_menu_items: { SELECT: ["tenant_id", "menu_id"] },
  // sql/1590 (Issue #1397): the archive pass marks what it has written.
  awcms_business_scope_assignment_events: { UPDATE: ["archived_at"] },
  awcms_tenant_status_transitions: { UPDATE: ["archived_at"] },
  awcms_domain_event_replays: { UPDATE: ["archived_at"] },
  awcms_roles: { SELECT: ["id", "tenant_id", "deleted_at"] },
  awcms_offices: { SELECT: ["id", "tenant_id", "deleted_at"] },
  // sql/1430 (Issue #1397): the age purge of preview sessions reads these only.
  awcms_theming_preview_sessions: {
    SELECT: ["id", "tenant_id", "expires_at"]
  },
  // sql/1320 (Issue #2463): the archive pass marks what it has written.
  awcms_subject_requests: { UPDATE: ["archived_at"] },
  // sql/414 (Issue ahliweb/awcms#1335): the omes_control workflow-verdict settler
  // moves a pending request / egress approval to the workflow's verdict. The
  // request itself (operation, parameters, requester, link) is not writable.
  awcms_omes_operation_requests: {
    UPDATE: ["status", "approved_by", "updated_at"]
  },
  awcms_omes_ai_egress_approvals: {
    UPDATE: ["decision", "decided_at", "updated_at"]
  },
  // sql/392 (Issue #1298 L3): the dispatcher and the expiry sweep write exactly
  // these columns. The provider-reported status (`provider_status*`, written by
  // a signed webhook as awcms_app), the recipient, template, purpose and sender
  // columns are not writable by the worker; the values it may write are bounded
  // by the awcms_whatsapp_messages_worker_guard trigger (pinned below).
  // sql/1002 (Issue #2324) adds `send_started_at`; `delivery_policy` is not writable.
  awcms_whatsapp_messages: {
    UPDATE: [
      "status",
      "next_attempt_at",
      "retry_count",
      "updated_at",
      "sent_at",
      "send_started_at",
      "provider_name",
      "provider_message_id",
      "body",
      "variables",
      "failure_code",
      "last_error"
    ]
  },
  // sql/1070 (Issue #2359): how far a request is. Which file, for which module
  // and from whom is not writable by the worker.
  awcms_whatsapp_media_requests: {
    UPDATE: ["status", "reason", "attempts", "next_attempt_at", "updated_at"]
  },
  // sql/316 (Issue #1189, ADR-0147): the commission intake switch. The port and
  // the intake insert trigger read exactly these two columns; the intake system
  // actor and the stamps are not readable by the worker.
  awcms_hr_commission_intake_settings: {
    SELECT: ["tenant_id", "commission_intake_enabled"]
  },
  // sql/314 (Issue #1089): the dispatcher settles a delivery / disables a dead
  // device, and the auth-secret backfill moves the secret from plaintext to
  // ciphertext. The endpoint, its hash and the p256dh key are not writable.
  awcms_push_subscriptions: {
    UPDATE: [
      "status",
      "disabled_reason",
      "last_success_at",
      "updated_at",
      "auth_secret",
      "auth_secret_ciphertext"
    ]
  },
  // sql/284 (Issue #943): the booking reminder dispatcher settles an intent. The
  // identity of the debt (reservation, kind, occurrence, due time) is not
  // writable. Found unpinned by the column sweep added with Issue #1082.
  awcms_booking_reminder_intents: {
    UPDATE: [
      "status",
      "outcome_code",
      "message_id",
      "settled_at",
      "attempts",
      "reconciled_at",
      "updated_at"
    ]
  },
  awcms_workflow_instances: { UPDATE: ["updated_at"] },
  // sql/870 (Issue #1819): the reconciliation claims an upload session that never
  // completed as `failed` and nothing else. `deleted_at`, `created_at`,
  // `tenant_id` and `id` are NOT writable by the worker, so the age the 180-day
  // DELETE floor rests on is not the worker's to move. The status VALUES are
  // bounded by awcms_news_media_objects_worker_guard.
  awcms_news_media_objects: { UPDATE: ["status", "updated_at"] },
  // sql/870 section 6: the purge writes the key and the tenant of a tombstone
  // and NOTHING else, so it cannot date one (`purged_at` takes its default).
  awcms_news_media_purge_tombstones: { INSERT: ["tenant_id", "object_key"] },
  // sql/870 (Issue #1819): exactly the reference columns the two reference
  // functions read, so "is this media object still used?" is answered under the
  // worker's own view. Ids and the tenant only: no title, URL or setting value.
  awcms_seo_tenant_settings: {
    SELECT: [
      "tenant_id",
      "default_social_media_id",
      "feed_logo_media_id",
      "organization_logo_media_id"
    ]
  },
  awcms_site_profile: {
    SELECT: ["tenant_id", "logo_media_id", "favicon_media_id"]
  },
  awcms_theming_config_versions: { SELECT: ["tenant_id", "config"] },
  // sql/870, plus the two columns the age purge reads (sql/1450).
  awcms_news_portal_homepage_sections: {
    SELECT: ["tenant_id", "config_json", "id", "deleted_at"]
  },
  // sql/610 (Issue #1686): exactly the columns analytics:purge writes (the
  // raw-detail clear and the anonymisation). `last_seen_at`, `first_seen_at`,
  // `created_at`, `tenant_id` and `id` are NOT writable by the worker, so the
  // age every retention floor on this table rests on is not the worker's to move.
  // The values it may write are bounded by awcms_visitor_sessions_worker_guard.
  awcms_visitor_sessions: {
    UPDATE: [
      "ip_address",
      "login_identifier_snapshot",
      "visitor_key_hash",
      "ip_hash",
      "user_agent_hash",
      "identity_id",
      "city",
      "region",
      "updated_at"
    ]
  },
  awcms_workflow_decisions: {
    SELECT: [
      "id",
      "tenant_id",
      "workflow_task_id",
      "decision",
      "decided_by_tenant_user_id",
      "on_behalf_of_tenant_user_id",
      "is_administrative_override",
      "created_at"
    ]
  },
  awcms_email_messages: {
    // sql/415 (Issue #1364): exactly what the dispatcher writes. Never the
    // recipient, subject, variables, template or category; the sender snapshot
    // and purpose are immutable for every role (sql/346).
    UPDATE: [
      "status",
      "next_attempt_at",
      "retry_count",
      "last_error",
      "sent_at",
      "provider_name",
      "provider_message_id"
    ],
    INSERT: [
      "tenant_id",
      "correlation_id",
      "category",
      "template_key",
      "to_address",
      "to_address_hash",
      "to_address_masked",
      "subject",
      "variables",
      "priority"
    ]
  },
  // sql/306 (Issue #970): the generic purge's candidate selection and delete
  // subquery need the key, the tenant and the cursor, nothing about the verdict.
  // sql/1233 (Issue #2403): and whose verdict it is, to skip a restricted person.
  awcms_hr_attendance_location_evidence: {
    SELECT: ["id", "tenant_id", "evaluated_at", "employment_id"]
  },
  // sql/1233: who is restricted. No note and no reason.
  awcms_processing_restrictions: {
    SELECT: ["tenant_id", "profile_id", "status"]
  },
  // sql/1280 (Issue #2463): the email purge matches the addresses of a
  // restricted person. A restrictive policy shows the worker email rows only
  // (EMAIL_PURGE_IDENTIFIER_FLOOR_POLICY).
  awcms_profile_identifiers: {
    SELECT: ["tenant_id", "profile_id", "identifier_type", "normalized_value"]
  },
  // sql/1310 (Issue #2463): the person a lead is linked to, so that the
  // follow-up tasks of a restricted one stay.
  awcms_profile_entity_links: {
    SELECT: [
      "tenant_id",
      "module_key",
      "entity_type",
      "entity_id",
      "profile_id"
    ]
  },
  // sql/946 (Issue #1990): the same, over the aggregate cache (cursor
  // `computed_at`); the stored figures are not readable by the worker.
  awcms_hr_workforce_group_aggregates: {
    SELECT: ["id", "tenant_id", "computed_at"]
  },
  awcms_tenant_users: { SELECT: ["id", "tenant_id", "identity_id", "status"] },
  awcms_profiles: { SELECT: ["id", "tenant_id", "display_name"] },
  // ---- sql/304 (Issue #1078): no credential column in any list below ----
  // workflow:escalations:dispatch (recipient resolution: status + login_identifier
  // via profile_id) and reporting:projections:refresh (tenant_id + created_at).
  awcms_identities: {
    SELECT: [
      "id",
      "tenant_id",
      "profile_id",
      "status",
      "login_identifier",
      "created_at"
    ]
  },
  // Generic hard_delete purge (data-lifecycle:archive-purge): id + tenant +
  // cursor, plus what its `purgeableRows` conditions read (sql/1210).
  awcms_password_reset_tokens: {
    SELECT: ["id", "tenant_id", "created_at", "expires_at"]
  },
  // sql/472 (ADR-0168 S2b): the generic purge's cursor is `expires_at`.
  awcms_passkey_challenges: { SELECT: ["id", "tenant_id", "expires_at"] },
  // sql/860 (Issue #1833): the generic purge's cursor is `expires_at`; no
  // credential column (token_hash, challenge_token_hash, code_hash, state_hash,
  // nonce, code_verifier) is in any list.
  awcms_sessions: { SELECT: ["id", "tenant_id", "expires_at"] },
  awcms_mfa_challenges: { SELECT: ["id", "tenant_id", "expires_at"] },
  awcms_session_handoff_codes: { SELECT: ["id", "tenant_id", "expires_at"] },
  awcms_oidc_auth_requests: { SELECT: ["id", "tenant_id", "expires_at"] },
  // The next four carry the columns of their `purgeableRows` (sql/1210).
  // sql/1290 (Issue #2463): the account that accepted, to skip a restricted
  // person. sql/1300: the invited address, to match an invitation nobody
  // accepted.
  awcms_invitations: {
    SELECT: [
      "id",
      "tenant_id",
      "created_at",
      "expires_at",
      "accepted_tenant_user_id",
      "login_identifier"
    ]
  },
  awcms_delegated_access_grants: {
    SELECT: ["id", "tenant_id", "created_at", "expires_at"]
  },
  awcms_omes_enrollments: {
    SELECT: [
      "id",
      "tenant_id",
      "created_at",
      "server_id",
      "status",
      "challenge_expires_at",
      "updated_at"
    ]
  },
  // sql/1310 (Issue #2463): the address, to match a restricted person.
  awcms_newsletter_subscribers: {
    SELECT: [
      "email_normalized",
      "id",
      "tenant_id",
      "created_at",
      "status",
      "confirmation_sent_at",
      "unsubscribed_at"
    ]
  },
  // sql/325 (Issue #1153): the generic purge's candidate selection and delete
  // subquery need the key, the tenant and the cursor, nothing about the person.
  // sql/1025 (Issue #2340): the withdrawal without a person reads the state and
  // what its event carries, and writes the emptied columns and the withdrawal.
  // Never `withdrawn_by`.
  awcms_engagement_submissions: {
    SELECT: [
      "id",
      "tenant_id",
      "received_at",
      "status",
      "source_id",
      "privacy_class"
    ],
    UPDATE: [
      "contact_encrypted",
      "email_hash",
      "phone_hash",
      "email_masked",
      "phone_masked",
      "status",
      "withdrawn_at",
      "withdrawal_reason"
    ]
  },
  // sql/1025: the code of the source, for the same event. No name, no token.
  awcms_engagement_sources: { SELECT: ["id", "tenant_id", "code"] },
  // sql/350 (Issue #1156): the generic purge (receipts, messages) and the
  // lifecycle dry-run count (endpoints, contacts, consents) need the key, the
  // tenant and the cursor only: no hash, ciphertext, label or secret reference.
  awcms_telegram_engagement_endpoints: {
    SELECT: ["id", "tenant_id", "created_at"]
  },
  awcms_telegram_engagement_contacts: {
    SELECT: ["id", "tenant_id", "started_at"]
  },
  awcms_telegram_engagement_consents: {
    SELECT: ["id", "tenant_id", "recorded_at"]
  },
  awcms_telegram_engagement_inbound: {
    SELECT: ["id", "tenant_id", "received_at"]
  },
  awcms_telegram_engagement_messages: {
    SELECT: ["id", "tenant_id", "created_at"]
  },
  // sql/464 (Issue #1500): the lifecycle dry-run count of the retained
  // descriptor needs the tenant and the cursor only (a count, no key): no contact
  // reference, provenance, lead or actor. sql/970 (Issue #1485 O2, ADR-0187)
  // adds the five columns of the READ-ONLY "which leads are linked to this
  // contact" lookup behind `CrmLeadPort.listLeadIdsLinkedToContact`: the lead,
  // the channel account, the contact reference and the two lifecycle stamps.
  // Never the method, the provenance, the author or the revoker; and never a
  // write of any kind.
  awcms_contact_link_evidence: {
    SELECT: [
      "tenant_id",
      "recorded_at",
      "lead_id",
      "channel_account_id",
      "contact_ref",
      "revoked_at",
      "erased_at"
    ]
  },
  // sql/970 (Issue #1485 O2, ADR-0187): the same lookup joins the lead to say
  // whether it is still open. The id, the tenant, the status and the soft-delete
  // stamp only: never a name, a contact point, an owner, a stage or a pipeline.
  // sql/1310 (Issue #2463): merged_into_lead_id, so that a restriction holds
  // both sides of a merge.
  awcms_crm_leads: {
    SELECT: ["tenant_id", "id", "status", "deleted_at", "merged_into_lead_id"]
  },
  // sql/1321 (Issue #2463): the live merges, for the same hold.
  awcms_crm_lead_merges: {
    SELECT: ["tenant_id", "survivor_lead_id", "absorbed_lead_id", "reverted_at"]
  },
  // sql/382 (Issue #1164): the generic purge's key, tenant and cursor, plus
  // what the projector reads and writes when the domain-event dispatcher runs it
  // as this role (#1275 audit, H-1). Never `assignee_tenant_user_id` or
  // `assigned_at`: the dispatcher cannot assign work. sql/1360 (Issue #2322)
  // adds `contact_ref` and the response stamps; the worker guard trigger moves
  // the stamps only to what a stored reply event says. The worker may also
  // append events, so for a neutral source this is not proof of a real reply
  // (residual risk, inbox README). sql/1371 adds `source_module`, on INSERT only.
  awcms_inbox_conversations: {
    SELECT: [
      "id",
      "tenant_id",
      "source_kind",
      "source_ref",
      "channel_account_id",
      "business_scope_type",
      "business_scope_id",
      "first_inbound_at",
      "last_inbound_at",
      "awaiting_since",
      "customer_state",
      "customer_state_sequence",
      "status",
      "first_responded_at",
      "answered_through",
      "sla_policy_id",
      "response_due_kind",
      "response_due_at",
      "sla_breached_at",
      "version",
      "created_at",
      "updated_at",
      "contact_ref",
      "last_responded_at",
      "reply_event_sequence"
    ],
    INSERT: [
      "tenant_id",
      "source_kind",
      "source_ref",
      "channel_account_id",
      "business_scope_type",
      "business_scope_id",
      "first_inbound_at",
      "last_inbound_at",
      "contact_ref",
      "source_module"
    ],
    UPDATE: [
      "business_scope_type",
      "business_scope_id",
      "first_inbound_at",
      "last_inbound_at",
      "awaiting_since",
      "customer_state",
      "customer_state_sequence",
      "status",
      "answered_through",
      "sla_policy_id",
      "response_due_kind",
      "response_due_at",
      "sla_breached_at",
      "version",
      "updated_at",
      "first_responded_at",
      "last_responded_at",
      "reply_event_sequence"
    ]
  },
  // sql/382: the delegated descriptors' dry-run snapshot (tenant, cursor); the
  // projector appends a reopen row (append-only: no UPDATE, no DELETE).
  awcms_inbox_activity: {
    SELECT: ["id", "tenant_id", "created_at"],
    INSERT: ["tenant_id", "conversation_id", "kind", "detail_code"]
  },
  awcms_inbox_conversation_tags: {
    SELECT: ["tenant_id", "conversation_id", "created_at"]
  },
  // sql/600: the delegated descriptor's dry-run snapshot (tenant, cursor).
  awcms_inbox_notes: { SELECT: ["id", "tenant_id", "created_at"] },
  // sql/474: the delegated descriptor's dry-run snapshot (tenant, cursor).
  awcms_inbox_sla_summaries: {
    SELECT: ["id", "tenant_id", "created_at"]
  },
  awcms_inbox_tags: { SELECT: ["id", "tenant_id", "created_at"] },
  // The projector resolves the policy that starts an SLA clock: its TERMS,
  // never the author stamps.
  awcms_inbox_sla_policies: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "name",
      "timezone",
      "first_response_minutes",
      "next_response_minutes",
      "working_hours",
      "holidays",
      "status",
      "retired_at",
      "created_at"
    ]
  },
  // `confirmed` too: comments:retention filters `confirmed = false`.
  awcms_comments_reply_subscriptions: {
    SELECT: ["id", "tenant_id", "created_at", "confirmed"]
  },
  // sql/985 (Issue #1933): exactly the columns the report retention sweep's
  // predicates and floors read (never `detail`, `reason_code`, `comment_id` or
  // the email hash) and the two it overwrites. `created_at` (the 90-day clock)
  // and `resolved_at` (the 395-day clock, stamped by a trigger) are NOT writable
  // by the worker.
  awcms_comments_reports: {
    SELECT: [
      "id",
      "tenant_id",
      "status",
      "created_at",
      "resolved_at",
      "reporter_ip_hash"
    ],
    UPDATE: ["reporter_ip_hash", "detail"]
  },
  // Every column except the credential the job never reads.
  awcms_tenant_domains: {
    SELECT: [
      "id",
      "tenant_id",
      "hostname",
      "normalized_hostname",
      "domain_type",
      "route_mode",
      "status",
      "is_primary",
      "redirect_to_primary",
      "verification_method",
      "verification_record_name",
      "verification_record_value",
      "verified_at",
      "last_checked_at",
      "created_at",
      "updated_at",
      "created_by",
      "updated_by",
      "deleted_at",
      "deleted_by",
      "delete_reason"
    ]
  },
  awcms_telegram_link_codes: {
    SELECT: [
      "id",
      "tenant_id",
      "principal_id",
      "expires_at",
      "consumed_at",
      "invalidated_at",
      "created_at"
    ]
  },
  // sql/322 (Issue #1141, ADR-0148 section 4): `whatsapp:dispatch` resolves a
  // tenant-owned sender through the `channel_accounts` capability ports, READ
  // ONLY and in the claimed row's tenant. Exactly the columns that resolution
  // reads; no refresh-token, OAuth-state, authorisation-code or webhook
  // reference.
  // sql/1111 (ADR-0205): `channel-accounts:authorization-notice` reads the name
  // of the account and who is responsible for it, and its ONE write on these
  // tables is the stamp `ended_notice_at`.
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "provider",
      "account_kind",
      "external_id",
      "auth_mode",
      "connection_id",
      "parent_account_id",
      "secret_id",
      "status",
      "deleted_at",
      "display_name"
    ]
  },
  awcms_channel_account_assignments: {
    SELECT: ["tenant_id", "account_id", "tenant_user_id", "kind"]
  },
  awcms_channel_account_capabilities: {
    SELECT: [
      "tenant_id",
      "account_id",
      "capability",
      "state",
      "evidence_kind",
      "evidence_ref",
      "matrix_version"
    ]
  },
  awcms_channel_provider_connections: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      "auth_mode",
      "grant_state",
      "access_secret_id",
      "expires_at",
      // sql/1110 (ADR-0205): may this account publish? Asked when an article is
      // published on schedule and its social posts are queued.
      "purpose",
      "connected_by",
      "ended_notice_at",
      "updated_at"
    ],
    UPDATE: ["ended_notice_at"]
  },
  awcms_channel_secrets: {
    SELECT: ["id", "tenant_id", "purpose", "ciphertext"]
  },
  // sql/348 (Issue #1160, ADR-0151 section 2): `email:dispatch` holds a tenant
  // sender whose verification or account credit is stale, unknown or below the
  // floor. It reads the latest health row: state, fixed reason code, when it was
  // checked and the reported balance. No token expiry, no quota limit, and no
  // write (a worker that could write health could mark a sender verified).
  awcms_channel_account_health: {
    SELECT: [
      "tenant_id",
      "account_id",
      "state",
      "reason_code",
      "checked_at",
      "quota_remaining"
    ]
  },
  // sql/340 (Issue #1142, ADR-0148 section 7): the send decision asks whether the
  // tenant's acknowledgement of an UNOFFICIAL provider's current text is still in
  // force. Exactly those five columns: not the acting person, not the text hash,
  // not who revoked it, and no write of any kind.
  awcms_channel_provider_risk_acknowledgements: {
    SELECT: ["id", "tenant_id", "provider", "text_version", "revoked_at"]
  },
  awcms_telegram_bindings: {
    // sql/216 + sql/288: the dispatcher and purge only END a binding.
    UPDATE: [
      "status",
      "chat_ciphertext",
      "display_name",
      "username_masked",
      "pending_expires_at",
      "revoked_at",
      "revoke_cause",
      "revoked_by",
      "updated_at",
      "pin_hash"
    ],
    SELECT: [
      "id",
      "tenant_id",
      "principal_id",
      "status",
      "chat_ciphertext",
      "chat_hash",
      "hash_key_id",
      "chat_masked",
      "display_name",
      "username_masked",
      "pending_expires_at",
      "confirmed_at",
      "revoked_at",
      "revoke_cause",
      "revoked_by",
      "created_at",
      "updated_at",
      "pin_attempts"
    ]
  },
  // sql/990 (Issue #1695): exactly what the purge's predicate, its ORDER BY and
  // the RESTRICTIVE floors read; never `payload_json`, `resolution_note`,
  // `batch_id`, `resolved_by` or any other column. No UPDATE, no INSERT.
  awcms_sync_inbox: {
    SELECT: ["id", "tenant_id", "received_at"]
  },
  awcms_sync_conflicts: {
    SELECT: ["id", "tenant_id", "status", "resolved_at"]
  }
};

/**
 * COLUMN-ONLY grants `awcms_setup` holds (`sql/310`, Issue #1082), pinned in both
 * directions exactly as `WORKER_COLUMN_GRANTS` is. The only flow is the setup
 * wizard's owner creation and principal link (`bootstrapPlatformTenant`):
 *
 * - `awcms_identities`: `SELECT (id, principal_id)` and `UPDATE (principal_id)`
 *   for `UPDATE ... SET principal_id = $1 WHERE id = $2 AND principal_id IS NULL`
 *   (`linkIdentityToPrincipal`). INSERT is table-level in SETUP_ROLE_GRANTS.
 * - `awcms_principals`: NOTHING. The find-or-create of the owner's principal is
 *   the SECURITY DEFINER `awcms_ensure_principal_id(text)`.
 */
export const SETUP_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS = {
  awcms_identities: {
    SELECT: ["id", "principal_id"],
    UPDATE: ["principal_id"]
  }
};

/**
 * `awcms_social_dispatch` (sql/358, Issue #1145, ADR-0157 section 6): the
 * SEPARATE role through which the social dispatcher may read a publishing
 * token. It holds NO table-level privilege anywhere and exactly these column
 * reads, so the matrix below is empty and every awcms_% table must be fully
 * ungranted at table level. The rows it may see of `awcms_channel_secrets` are
 * bounded by the RESTRICTIVE policy `awcms_channel_secrets_social_dispatch_publish`,
 * pinned in `checkWorkerSetupRoleGrants`.
 */
export const SOCIAL_DISPATCH_ROLE = "awcms_social_dispatch";

export const SOCIAL_DISPATCH_ROLE_GRANTS: Record<string, string[]> = {};

export const SOCIAL_DISPATCH_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS = {
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "provider",
      "account_kind",
      "external_id",
      "auth_mode",
      "connection_id",
      "parent_account_id",
      "secret_id",
      "status",
      "deleted_at",
      // sql/570 (Issue #1157): the verification queue's order.
      "updated_at",
      // sql/660 (Issue #1712): READ ONLY. The row policies of sql/661 test the
      // "may publish" marker of a Telegram bot; the role can never write it.
      "publish_authorized"
      // sql/426 (the #1145 credential-path review, HIGH): no `version` read
      // and NO UPDATE any more. The degrade report is the fixed-body SECURITY
      // DEFINER `awcms_social_report_credential_rejected`; with the old
      // column UPDATE the role could set `version = 2147483647` and make the
      // account impossible to disconnect or revoke.
    ]
  },
  awcms_channel_account_capabilities: {
    SELECT: [
      "tenant_id",
      "account_id",
      "capability",
      "state",
      // sql/373: `resolvePublisher` evaluates the evidence and matrix version.
      "evidence_kind",
      "evidence_ref",
      "matrix_version"
    ]
  },
  // sql/373 (Issue #1146): what the WHOLE dispatch job needs once it runs as
  // this role and nothing else (the dedicated-role job class).
  awcms_tenants: { SELECT: ["id", "status"] },
  awcms_tenant_modules: { SELECT: ["tenant_id", "module_key", "enabled"] },
  // sql/426: NO grant on awcms_channel_account_health (the definer writes it).
  awcms_social_publications: {
    SELECT: [
      "id",
      "tenant_id",
      "state",
      "not_before",
      "title",
      "caption",
      "link_url",
      "media_snapshot",
      // sql/386 (ADR-0157 L8): which source the dispatcher re-checks. Ids
      // and a kind only; the article and the media object themselves are
      // answered by two SECURITY DEFINER functions, never read.
      "source_kind",
      "source_id",
      "media_object_id"
    ]
  },
  awcms_social_publish_jobs: {
    SELECT: [
      "id",
      "tenant_id",
      "publication_id",
      "channel_account_id",
      "provider",
      "account_kind",
      "variant",
      "idempotency_key",
      "status",
      "attempt_count",
      "max_attempts",
      "hold_count",
      "next_attempt_at",
      "published_at"
    ],
    UPDATE: [
      "status",
      "attempt_count",
      "dedupe_key_supported",
      "next_attempt_at",
      "external_post_id",
      "external_post_url",
      "published_at",
      "failure_code",
      "last_error",
      "hold_count",
      "updated_at"
    ]
  },
  awcms_social_publish_attempts: {
    SELECT: ["tenant_id", "job_id", "attempt_no"],
    INSERT: [
      "tenant_id",
      "job_id",
      "attempt_no",
      "outcome",
      "error_code",
      "error_message"
    ]
  },
  awcms_audit_events: {
    INSERT: [
      "tenant_id",
      "actor_tenant_user_id",
      "actor_tenant_id",
      "delegated_grant_id",
      "module_key",
      "action",
      "resource_type",
      "resource_id",
      "severity",
      "message",
      "attributes",
      "correlation_id"
    ]
  },
  awcms_domain_events: {
    SELECT: ["id", "event_sequence", "producer_module", "event_type"],
    INSERT: [
      "tenant_id",
      "event_type",
      "event_version",
      "aggregate_type",
      "aggregate_id",
      "aggregate_version",
      "order_key",
      "correlation_id",
      "causation_id",
      "producer_module",
      "schema_ref",
      "actor_tenant_user_id",
      "actor_profile_id",
      "payload",
      "occurred_at"
    ]
  },
  // sql/373 (the #1271 audit, M1): NO grant on awcms_domain_event_deliveries.
  awcms_channel_provider_connections: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      // sql/1110 (ADR-0205): the token policy names the purpose.
      "purpose",
      "grant_state",
      "access_secret_id",
      "expires_at"
    ]
  },
  awcms_channel_secrets: {
    SELECT: ["id", "tenant_id", "purpose", "ciphertext"]
  }
};

/**
 * A row policy pinned to its EXACT canonical expression (M-1/M-3 of the #1261
 * audit). A substring pin (`LIKE '%365 days%'`) passes `... OR true`, a
 * reversed comparison or a dropped condition; an exact pin passes only the
 * policy that was reviewed. `expression` is `pg_get_expr(polqual, polrelid)`
 * with every run of whitespace collapsed to one space (PostgreSQL's deparse
 * indents sub-selects; the words are what is reviewed, not the layout).
 * Changing a pinned policy is a migration AND an edit here, on purpose.
 */
export type PinnedPolicy = {
  table: string;
  policy: string;
  role: string;
  /** `pg_policy.polcmd`: r = SELECT, d = DELETE, a = INSERT, w = UPDATE, * = ALL. */
  command: "r" | "a" | "w" | "d" | "*";
  /** The USING expression; `""` for a policy that has none (an INSERT policy). */
  expression: string;
  /**
   * The WITH CHECK expression of a write policy (Issue #1146). Absent means the
   * policy must have NO WITH CHECK at all, as every read and delete pin does.
   */
  withCheck?: string;
};

export function normalizePolicyExpression(expression: string): string {
  return expression.replace(/\s+/g, " ").trim();
}

const SIX_SOCIAL_PROVIDERS =
  "ARRAY['facebook'::text, 'instagram'::text, 'threads'::text, 'tiktok'::text, 'youtube'::text, 'linkedin'::text]";

/** A PostgreSQL text array in its canonical deparse: `ARRAY['a'::text, 'b''c'::text]`. */
function deparsedTextArray(values: readonly string[]): string {
  return `ARRAY[${values.map((value) => `'${value.replace(/'/g, "''")}'::text`).join(", ")}]`;
}

const UUID_SHAPE =
  "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text";
const ALLOWED_PHRASES_ARRAY = deparsedTextArray(
  SOCIAL_DISPATCH_ALLOWED_PHRASES
);
const FAILURE_CODES_ARRAY = deparsedTextArray(SOCIAL_DISPATCH_FAILURE_CODES);
const SOCIAL_PROVIDERS_ARRAY = deparsedTextArray(SOCIAL_DISPATCH_PROVIDERS);

/** sql/358, narrowed by sql/427 (MEDIUM-1, L3): what `awcms_social_dispatch` may see. */
export const SOCIAL_DISPATCH_PINNED_POLICIES: readonly PinnedPolicy[] = [
  {
    // The #1145 credential-path review, MEDIUM-1 + L3 (sql/427): only what the
    // credential adapter decrypts. An `active` grant, a `connected` account, a
    // granted publish capability, of Facebook (and, sql/775, Issue #1147, of
    // Instagram); and (sql/570, Issue #1157) the
    // BOT token of a connected Telegram bot that authorises a live channel.
    table: "awcms_channel_secrets",
    policy: "awcms_channel_secrets_social_dispatch_publish",
    role: SOCIAL_DISPATCH_ROLE,
    command: "r",
    expression:
      "(((purpose = 'provider_access_token'::text) AND (EXISTS ( SELECT 1 FROM ((awcms_channel_provider_connections c JOIN awcms_channel_accounts a ON (((a.tenant_id = c.tenant_id) AND (a.connection_id = c.id) AND (a.provider = c.provider)))) JOIN awcms_channel_account_capabilities k ON (((k.tenant_id = a.tenant_id) AND (k.account_id = a.id)))) WHERE ((c.tenant_id = awcms_channel_secrets.tenant_id) AND (c.access_secret_id = awcms_channel_secrets.id) AND (c.provider = ANY (ARRAY['facebook'::text, 'instagram'::text])) AND (c.purpose = 'publishing'::text) AND (c.grant_state = 'active'::text) AND (a.deleted_at IS NULL) AND (a.status = 'connected'::text) AND (k.capability = 'publish'::text) AND (k.state = 'granted'::text))))) OR ((purpose = 'bot_token'::text) AND (EXISTS ( SELECT 1 FROM (awcms_channel_accounts b JOIN awcms_channel_accounts ch ON (((ch.tenant_id = b.tenant_id) AND (ch.parent_account_id = b.id)))) WHERE ((b.tenant_id = awcms_channel_secrets.tenant_id) AND (b.secret_id = awcms_channel_secrets.id) AND (b.provider = 'telegram'::text) AND (b.account_kind = 'bot'::text) AND (b.auth_mode = 'bot_token'::text) AND (b.deleted_at IS NULL) AND (b.status = 'connected'::text) AND b.publish_authorized AND (ch.provider = 'telegram'::text) AND (ch.account_kind = 'channel'::text) AND (ch.deleted_at IS NULL) AND (ch.status = ANY (ARRAY['pending'::text, 'connected'::text, 'degraded'::text]))))))) "
  },
  {
    table: "awcms_channel_accounts",
    policy: "awcms_channel_accounts_social_dispatch_providers",
    role: SOCIAL_DISPATCH_ROLE,
    command: "r",
    // sql/570 (Issue #1157) added `telegram`; sql/661 (Issue #1712) narrows it:
    // the two Telegram kinds that exist, a BOT only while a person authorised
    // it to publish.
    expression: `((provider = ANY (${SIX_SOCIAL_PROVIDERS})) OR ((provider = 'telegram'::text) AND (account_kind = 'channel'::text)) OR ((provider = 'telegram'::text) AND (account_kind = 'bot'::text) AND publish_authorized))`
  },
  {
    table: "awcms_channel_provider_connections",
    policy: "awcms_channel_provider_connections_social_dispatch_providers",
    role: SOCIAL_DISPATCH_ROLE,
    command: "r",
    expression: `(provider = ANY (${SIX_SOCIAL_PROVIDERS}))`
  }
];

const SOCIAL_DISPATCH_EVENT_TYPES =
  "ARRAY['awcms.social_publishing.job.published'::text, 'awcms.social_publishing.job.failed'::text]";

/** The sql/427 audit-row bound (L1), built from the dispatcher's vocabulary. */
const SOCIAL_DISPATCH_AUDIT_CHECK = [
  "(module_key = 'social_publishing'::text)",
  `(((action = ANY (${deparsedTextArray(SOCIAL_DISPATCH_AUDIT_ACTIONS)})) AND (resource_type = 'social_publish_job'::text)) OR ((action = ANY (${deparsedTextArray(SOCIAL_DISPATCH_CHANNEL_AUDIT_ACTIONS)})) AND (resource_type = 'channel_account'::text)))`,
  `(resource_id ~ ${UUID_SHAPE})`,
  "(severity = ANY (ARRAY['info'::text, 'warning'::text]))",
  "(actor_tenant_user_id IS NULL)",
  "(actor_tenant_id IS NULL)",
  "(delegated_grant_id IS NULL)",
  `((correlation_id IS NULL) OR (correlation_id ~ ${UUID_SHAPE}))`,
  `(message = ANY (${deparsedTextArray(Object.values(SOCIAL_DISPATCH_AUDIT_MESSAGES))}))`,
  "(jsonb_typeof(attributes) = 'object'::text)",
  `((attributes - ${deparsedTextArray(SOCIAL_DISPATCH_AUDIT_ATTRIBUTE_KEYS)}) = '{}'::jsonb)`,
  `((NOT (attributes ? 'publicationId'::text)) OR ((attributes ->> 'publicationId'::text) ~ ${UUID_SHAPE}))`,
  `((NOT (attributes ? 'accountId'::text)) OR ((attributes ->> 'accountId'::text) ~ ${UUID_SHAPE}))`,
  `((NOT (attributes ? 'provider'::text)) OR ((attributes ->> 'provider'::text) = ANY (${SOCIAL_PROVIDERS_ARRAY})))`,
  "((NOT (attributes ? 'attemptNo'::text)) OR ((jsonb_typeof((attributes -> 'attemptNo'::text)) = 'number'::text) AND ((attributes ->> 'attemptNo'::text) ~ '^[0-9]{1,4}$'::text)))",
  `((NOT (attributes ? 'code'::text)) OR ((attributes ->> 'code'::text) = ANY (${FAILURE_CODES_ARRAY})))`,
  `((NOT (attributes ? 'failureCode'::text)) OR ((attributes ->> 'failureCode'::text) = ANY (${FAILURE_CODES_ARRAY})))`,
  "((NOT (attributes ? 'accountDegraded'::text)) OR (jsonb_typeof((attributes -> 'accountDegraded'::text)) = 'boolean'::text))"
].join(" AND ");

/**
 * sql/373 (Issue #1146), bounded further by sql/426 and sql/427 (the #1145
 * credential-path review): the row and value bounds of every WRITE the social
 * dispatcher makes once the whole job runs as `awcms_social_dispatch`. Each is
 * pinned with its USING and its WITH CHECK, exactly: a widened status list, a
 * dropped provider test, a `true OR` on either side, or a phrase, message or
 * attribute key outside the vocabulary of
 * `social-dispatch-vocabulary.ts` is a finding. The account and health writes
 * are no longer here: sql/426 revoked them for the definer function pinned in
 * `SOCIAL_DISPATCH_DEFINER_FUNCTIONS`.
 */
export const SOCIAL_DISPATCH_WRITE_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_social_publish_jobs",
    policy: "awcms_social_publish_jobs_social_dispatch_update",
    role: SOCIAL_DISPATCH_ROLE,
    command: "w",
    expression:
      "(status = ANY (ARRAY['queued'::text, 'retry_wait'::text, 'publishing'::text]))",
    withCheck: `((status = ANY (ARRAY['queued'::text, 'publishing'::text, 'retry_wait'::text, 'published'::text, 'failed'::text, 'needs_reconciliation'::text])) AND ((last_error IS NULL) OR (last_error = ANY (${ALLOWED_PHRASES_ARRAY}))) AND ((failure_code IS NULL) OR (failure_code = ANY (${FAILURE_CODES_ARRAY}))) AND ((external_post_id IS NULL) OR ((provider = 'facebook'::text) AND (external_post_id ~ '${ADMITTED_EXTERNAL_POST_ID_PATTERN}'::text)) OR ((provider = 'instagram'::text) AND (external_post_id ~ '${ADMITTED_INSTAGRAM_POST_ID_PATTERN}'::text)) OR ((provider = 'telegram'::text) AND (external_post_id ~ '${ADMITTED_TELEGRAM_POST_ID_PATTERN}'::text))) AND ((external_post_url IS NULL) OR ((provider = 'facebook'::text) AND (external_post_url = ('${ADMITTED_EXTERNAL_POST_URL_PREFIX}'::text || external_post_id))) OR ((provider = 'telegram'::text) AND (external_post_url ~ '${ADMITTED_TELEGRAM_POST_URL_PATTERN}'::text) AND ("right"(external_post_url, (length(external_post_id) + 1)) = ('/'::text || external_post_id)))))`
  },
  {
    // L1 (sql/427): the attempt ledger's free text is a fixed phrase.
    table: "awcms_social_publish_attempts",
    policy: "awcms_social_publish_attempts_social_dispatch_insert",
    role: SOCIAL_DISPATCH_ROLE,
    command: "a",
    expression: "",
    withCheck: `(((error_code IS NULL) OR (error_code = ANY (${FAILURE_CODES_ARRAY}))) AND ((error_message IS NULL) OR (error_message = ANY (${ALLOWED_PHRASES_ARRAY}))))`
  },
  {
    // L1 (sql/427): only the dispatcher's own audit rows, in its vocabulary.
    table: "awcms_audit_events",
    policy: "awcms_audit_events_social_dispatch_insert",
    role: SOCIAL_DISPATCH_ROLE,
    command: "a",
    expression: "",
    withCheck: `(${SOCIAL_DISPATCH_AUDIT_CHECK})`
  },
  {
    table: "awcms_domain_events",
    policy: "awcms_domain_events_social_dispatch_insert",
    role: SOCIAL_DISPATCH_ROLE,
    command: "a",
    expression: "",
    // L1, the re-audit of #1483 (sql/427): the envelope and the payload of
    // the two events, per event type.
    withCheck: `((producer_module = 'social_publishing'::text) AND (event_type = ANY (${SOCIAL_DISPATCH_EVENT_TYPES})) AND (event_version = '1.0'::text) AND (aggregate_type = 'social_publish_job'::text) AND (aggregate_version IS NULL) AND (order_key = ('social_publish_job:'::text || (aggregate_id)::text)) AND ((correlation_id IS NULL) OR (correlation_id ~ ${UUID_SHAPE})) AND (causation_id IS NULL) AND (schema_ref IS NULL) AND (actor_tenant_user_id IS NULL) AND (actor_profile_id IS NULL) AND (jsonb_typeof(payload) = 'object'::text) AND ((payload - ARRAY['jobId'::text, 'publicationId'::text, 'accountId'::text, 'provider'::text, 'attemptNo'::text, 'failureCode'::text]) = '{}'::jsonb) AND ((payload ->> 'jobId'::text) = (aggregate_id)::text) AND ((payload ->> 'publicationId'::text) ~ ${UUID_SHAPE}) AND ((payload ->> 'accountId'::text) ~ ${UUID_SHAPE}) AND ((payload ->> 'provider'::text) = ANY (${SOCIAL_PROVIDERS_ARRAY})) AND (jsonb_typeof((payload -> 'attemptNo'::text)) = 'number'::text) AND ((payload ->> 'attemptNo'::text) ~ '^[0-9]{1,4}$'::text) AND (((event_type = 'awcms.social_publishing.job.published'::text) AND (NOT (payload ? 'failureCode'::text))) OR ((event_type = 'awcms.social_publishing.job.failed'::text) AND ((payload ->> 'failureCode'::text) = ANY (${FAILURE_CODES_ARRAY})))))`
  },
  {
    // The #1271 audit, M1: the role reads back only its own module's events.
    table: "awcms_domain_events",
    policy: "awcms_domain_events_social_dispatch_select",
    role: SOCIAL_DISPATCH_ROLE,
    command: "r",
    expression: `((producer_module = 'social_publishing'::text) AND (event_type = ANY (${SOCIAL_DISPATCH_EVENT_TYPES})))`
  }
];

/** sql/357: the per-row floors under the worker's retention DELETE. */
export const SOCIAL_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_social_publish_attempts",
    policy: "awcms_social_publish_attempts_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((created_at < (now() - '365 days'::interval)) AND (EXISTS ( SELECT 1 FROM awcms_social_publish_jobs j WHERE ((j.tenant_id = awcms_social_publish_attempts.tenant_id) AND (j.id = awcms_social_publish_attempts.job_id) AND (j.status = ANY (ARRAY['published'::text, 'failed'::text, 'cancelled'::text])) AND (j.terminal_at < (now() - '365 days'::interval))))))"
  },
  {
    table: "awcms_social_publish_jobs",
    policy: "awcms_social_publish_jobs_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((status = ANY (ARRAY['published'::text, 'failed'::text, 'cancelled'::text])) AND (terminal_at < (now() - '365 days'::interval)))"
  },
  {
    table: "awcms_social_publications",
    policy: "awcms_social_publications_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((state = ANY (ARRAY['ready'::text, 'cancelled'::text, 'refused'::text])) AND (terminal_at < (now() - '365 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_social_publish_jobs j WHERE ((j.tenant_id = awcms_social_publications.tenant_id) AND (j.publication_id = awcms_social_publications.id))))))"
  }
];

/**
 * sql/379 (Issue #1161, audit M-3 of PR #1272): the worker's retention DELETE
 * on the Mailketing quarantine, pinned to its exact canonical expression.
 */
export const EMAIL_PROVIDER_EVENT_RETENTION_FLOOR_POLICY: PinnedPolicy = {
  table: "awcms_email_provider_events",
  policy: "awcms_email_provider_events_worker_retention_floor",
  role: WORKER_ROLE,
  command: "d",
  expression:
    "((received_at < (now() - '30 days'::interval)) AND ((review_status <> 'pending'::text) OR (received_at < (now() - '365 days'::interval))))"
};

/**
 * sql/1320 (Issue #2463): the worker never deletes a data-subject request record
 * that was not archived, one that still waits for a decision, or one younger than
 * the descriptor's `retentionMinDays`.
 */
export const SUBJECT_REQUEST_ARCHIVE_FLOOR_POLICY: PinnedPolicy = {
  table: "awcms_subject_requests",
  policy: "awcms_subject_requests_worker_retention_floor",
  role: WORKER_ROLE,
  command: "d",
  expression:
    "((archived_at IS NOT NULL) AND (status <> 'pending_approval'::text) AND (created_at < (now() - '730 days'::interval)))"
};

/** sql/1320 (Issue #2463): the application role never sets the archive mark. */
export const SUBJECT_REQUEST_ARCHIVE_MARK_TRIGGER: PinnedTrigger = {
  table: "awcms_subject_requests",
  trigger: "awcms_subject_requests_archive_mark_guard",
  fn: "awcms_subject_requests_archive_mark_guard",
  columns: ["archived_at"],
  body: "BEGIN IF current_user = 'awcms_app' AND NEW.archived_at IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.archived_at END) THEN RAISE EXCEPTION 'only the archive job marks a data-subject request as archived' USING ERRCODE = '42501'; END IF; RETURN NEW; END;"
};

/** The append-only histories of Issue #1397 with their retention periods. */
const ARCHIVED_HISTORIES = [
  {
    table: "awcms_business_scope_assignment_events",
    cursor: "occurred_at",
    days: 730
  },
  {
    table: "awcms_tenant_status_transitions",
    cursor: "created_at",
    days: 730
  },
  { table: "awcms_domain_event_replays", cursor: "created_at", days: 180 }
];

/**
 * sql/1590 (Issue #1397): the worker never deletes a history row that was not
 * archived, or one younger than the period of its descriptor.
 */
export const APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES: readonly PinnedPolicy[] =
  ARCHIVED_HISTORIES.map(({ table, cursor, days }) => ({
    table,
    policy: `${table}_worker_retention_floor`,
    role: WORKER_ROLE,
    command: "d" as const,
    expression: `((archived_at IS NOT NULL) AND (${cursor} < (now() - '${days} days'::interval)))`
  }));

const HISTORY_ARCHIVE_MARK_GUARD_BODY =
  "BEGIN IF current_user = 'awcms_app' AND NEW.archived_at IS NOT NULL THEN RAISE EXCEPTION 'only the archive job marks a history row as archived' USING ERRCODE = '42501'; END IF; RETURN NEW; END;";

/** sql/1590 (Issue #1397): the application role never inserts a marked row. */
export const HISTORY_ARCHIVE_MARK_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_business_scope_assignment_events",
    trigger: "awcms_business_scope_assignment_events_archive_mark_guard",
    fn: "awcms_history_archive_mark_guard",
    columns: ["archived_at"],
    body: HISTORY_ARCHIVE_MARK_GUARD_BODY
  },
  {
    table: "awcms_tenant_status_transitions",
    trigger: "awcms_tenant_status_transitions_archive_mark_guard",
    fn: "awcms_history_archive_mark_guard",
    columns: ["archived_at"],
    body: HISTORY_ARCHIVE_MARK_GUARD_BODY
  },
  {
    table: "awcms_domain_event_replays",
    trigger: "awcms_domain_event_replays_archive_mark_guard",
    fn: "awcms_history_archive_mark_guard",
    columns: ["archived_at"],
    body: HISTORY_ARCHIVE_MARK_GUARD_BODY
  }
];

/**
 * sql/735 (Issue #1829): the worker's retention DELETE on the test-send
 * recipient allowlist, pinned to its exact canonical expression. The floor is
 * 30 days (the descriptor's `retentionMinDays`); the 180-day window is the
 * job's own cut-off.
 */
export const EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY: PinnedPolicy = {
  table: "awcms_email_test_recipients",
  policy: "awcms_email_test_recipients_worker_retention_floor",
  role: WORKER_ROLE,
  command: "d",
  expression: "(created_at < (now() - '30 days'::interval))"
};

/**
 * sql/1280 (Issue #2463): the worker reads profile identifiers only to match an
 * email address, so it sees no other type (phone, national or tax number).
 */
export const EMAIL_PURGE_IDENTIFIER_FLOOR_POLICY: PinnedPolicy = {
  table: "awcms_profile_identifiers",
  policy: "awcms_profile_identifiers_worker_email_only",
  role: WORKER_ROLE,
  command: "r",
  expression: "(identifier_type = 'email'::text)"
};

/**
 * sql/1025 (Issue #2340): the worker's UPDATE on website submissions, pinned to
 * its exact canonical expressions. A live row becomes a withdrawn one, now, for a
 * reason of the system, with its five contact columns empty.
 */
export const ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY: PinnedPolicy = {
  table: "awcms_engagement_submissions",
  policy: "awcms_engagement_submissions_worker_withdrawal",
  role: WORKER_ROLE,
  command: "w",
  expression: "(status = 'received'::text)",
  withCheck: `((status = 'withdrawn'::text) AND (withdrawn_at = now()) AND (withdrawal_reason = ANY (${deparsedTextArray(SYSTEM_WITHDRAWAL_REASONS)})) AND (contact_encrypted IS NULL) AND (email_hash IS NULL) AND (phone_hash IS NULL) AND (email_masked IS NULL) AND (phone_masked IS NULL))`
};

/** A trigger whose function body is pinned exactly (whitespace-normalised `prosrc`). */
export type PinnedTrigger = {
  table: string;
  trigger: string;
  fn: string;
  body: string;
  /**
   * Default `insert_update`: BEFORE INSERT OR UPDATE FOR EACH ROW (the INSERT and
   * UPDATE bits must be set; other bits are not examined, as before). `insert`
   * and `update` are EXACT: the named event and no other
   * (sql/392, sql/393).
   */
  events?: "insert_update" | "delete" | "insert" | "update";
  /**
   * Issue #1768: the exact `proconfig` the function must carry, as the value of
   * its one `SET search_path` (default `public, pg_temp`). A function that lost
   * it resolves unqualified names through the caller's `pg_temp`, which a role
   * holding TEMP can fill with look-alike relations.
   */
  searchPath?: string;
  /**
   * Issue #1768: unset (the default) means the function MUST be SECURITY
   * INVOKER -- `ALTER FUNCTION ... SECURITY DEFINER` turns `current_user` into
   * the owner, so a guard that keys on `current_user` returns early. A trigger
   * function that is a definer BY DESIGN names its NOLOGIN owner here (one that
   * also appears in `DEFINER_OWNER_ROLES`); the pin then requires SECURITY
   * DEFINER and that exact owner instead. One pin declares it:
   * `awcms_channel_provider_connections_authorization_ended` (sql/1111). The
   * other definer trigger function (`awcms_crm_follow_up_pipeline_stamp`) is
   * pinned by `pinDefinerFunction`, whose shape is the stricter one.
   */
  definerOwner?: string;
  /**
   * Issue #1937: the EXACT column list the trigger fires on, in `attnum` order,
   * as `BEFORE ... UPDATE OF a, b` declares it. Unset (the default) means the
   * trigger carries NO column list and therefore fires on every column: a
   * guard recreated as `UPDATE OF <some other column>` keeps its `tgtype`
   * bits, passes the shape check, and simply never runs for the write it
   * exists to refuse. A pin that names columns is accepting that narrowing as
   * reviewed, and the narrowing is then pinned too.
   *
   * No pin declares a `WHEN` condition, and none may: `pinTriggerFunction`
   * requires `tgqual IS NULL` unconditionally, because `WHEN (false)` is the
   * cheapest way to keep a guard that never fires. A guard that genuinely
   * needs one has to add the support here, in its own reviewed change.
   */
  columns?: readonly string[];
};

/**
 * sql/379: the only writer of `received_at` (the stamp the retention floor rests
 * on) and the immutability of the quarantine; and the role-independent DELETE
 * floor that holds where the restrictive policy does not bind (an owner, or a
 * single-role deployment).
 */
export const EMAIL_PROVIDER_EVENT_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_email_provider_events",
    trigger: "awcms_email_provider_events_guard",
    fn: "awcms_email_provider_events_guard",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.received_at := now(); NEW.authenticity := 'unauthenticated'; IF NEW.review_status NOT IN ('pending', 'informational') THEN RAISE EXCEPTION 'a provider event is recorded unreviewed' USING ERRCODE = '23514'; END IF; RETURN NEW; END IF; IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.subscription_id IS DISTINCT FROM OLD.subscription_id OR NEW.esp_account_id IS DISTINCT FROM OLD.esp_account_id OR NEW.email_message_id IS DISTINCT FROM OLD.email_message_id OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.event_type IS DISTINCT FROM OLD.event_type OR NEW.correlation IS DISTINCT FROM OLD.correlation OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id OR NEW.recipient_hash IS DISTINCT FROM OLD.recipient_hash OR NEW.recipient_masked IS DISTINCT FROM OLD.recipient_masked OR NEW.bounce_class IS DISTINCT FROM OLD.bounce_class OR NEW.status_code IS DISTINCT FROM OLD.status_code OR NEW.link_host IS DISTINCT FROM OLD.link_host OR NEW.link_hash IS DISTINCT FROM OLD.link_hash OR NEW.provider_reported_at IS DISTINCT FROM OLD.provider_reported_at OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key OR NEW.authenticity IS DISTINCT FROM OLD.authenticity OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN RAISE EXCEPTION 'a provider event is immutable except its review' USING ERRCODE = '23514'; END IF; IF NEW.review_status IS DISTINCT FROM OLD.review_status THEN IF OLD.review_status <> 'pending' OR NEW.review_status NOT IN ('confirmed', 'dismissed') THEN RAISE EXCEPTION 'a provider event is reviewed once, from pending' USING ERRCODE = '23514'; END IF; NEW.reviewed_at := now(); ELSIF NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at OR NEW.suppression_id IS DISTINCT FROM OLD.suppression_id THEN RAISE EXCEPTION 'a provider event review is final' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_email_provider_events",
    trigger: "awcms_email_provider_events_delete_floor",
    fn: "awcms_email_provider_events_delete_floor",
    events: "delete",
    body: "BEGIN IF OLD.received_at >= now() - interval '30 days' OR (OLD.review_status = 'pending' AND OLD.received_at >= now() - interval '365 days') THEN RAISE EXCEPTION 'a provider event is deleted only by retention, past its window' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  }
];

/**
 * sql/1025 (Issue #2340), re-created in sql/1050 with the consent columns (Issue
 * #2379): the evidence guard of website submissions. Its first
 * branch refuses a job with one message before anything is compared with the
 * stored row. Without it, the error of an UPDATE tells a job whether a guess at a
 * contact value is right.
 */
export const ENGAGEMENT_SUBMISSION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_engagement_submissions",
    trigger: "awcms_engagement_submissions_evidence_guard",
    fn: "awcms_engagement_submissions_evidence_guard",
    events: "update",
    body: "BEGIN IF pg_has_role(current_user, 'awcms_worker', 'USAGE') AND NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) AND (NEW.status IS DISTINCT FROM 'withdrawn' OR NEW.contact_encrypted IS NOT NULL OR NEW.email_hash IS NOT NULL OR NEW.phone_hash IS NOT NULL OR NEW.email_masked IS NOT NULL OR NEW.phone_masked IS NOT NULL) THEN RAISE EXCEPTION 'a job may only withdraw a website submission and empty its contact' USING ERRCODE = '42501'; END IF; IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.source_id IS DISTINCT FROM OLD.source_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.interaction_type IS DISTINCT FROM OLD.interaction_type OR NEW.topic IS DISTINCT FROM OLD.topic OR NEW.locale IS DISTINCT FROM OLD.locale OR NEW.privacy_class IS DISTINCT FROM OLD.privacy_class OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at OR NEW.received_at IS DISTINCT FROM OLD.received_at OR NEW.consent_mode IS DISTINCT FROM OLD.consent_mode OR NEW.notice_lawful_basis IS DISTINCT FROM OLD.notice_lawful_basis OR NEW.notice_lawful_basis_reference IS DISTINCT FROM OLD.notice_lawful_basis_reference OR NEW.consent_purposes IS DISTINCT FROM OLD.consent_purposes OR NEW.consent_copy_version IS DISTINCT FROM OLD.consent_copy_version OR NEW.consent_page_path IS DISTINCT FROM OLD.consent_page_path OR NEW.consent_at IS DISTINCT FROM OLD.consent_at OR NEW.landing_path IS DISTINCT FROM OLD.landing_path OR NEW.referrer_host IS DISTINCT FROM OLD.referrer_host OR NEW.utm_source IS DISTINCT FROM OLD.utm_source OR NEW.utm_medium IS DISTINCT FROM OLD.utm_medium OR NEW.utm_campaign IS DISTINCT FROM OLD.utm_campaign OR NEW.utm_term IS DISTINCT FROM OLD.utm_term OR NEW.utm_content IS DISTINCT FROM OLD.utm_content OR NEW.origin_host IS DISTINCT FROM OLD.origin_host OR NEW.origin_via IS DISTINCT FROM OLD.origin_via OR NEW.challenge_outcome IS DISTINCT FROM OLD.challenge_outcome OR NEW.contract_version IS DISTINCT FROM OLD.contract_version THEN RAISE EXCEPTION 'a website submission is evidence; only its withdrawal may change' USING ERRCODE = '23514'; END IF; -- The identifiers (blob, hashes, masked values) change only BY a withdrawal, -- which erases them; until then, and after it, they are immutable. The shape -- CHECK additionally forces them to NULL on a withdrawn row. IF (NEW.contact_encrypted IS DISTINCT FROM OLD.contact_encrypted OR NEW.email_hash IS DISTINCT FROM OLD.email_hash OR NEW.phone_hash IS DISTINCT FROM OLD.phone_hash OR NEW.email_masked IS DISTINCT FROM OLD.email_masked OR NEW.phone_masked IS DISTINCT FROM OLD.phone_masked) AND NOT (OLD.status = 'received' AND NEW.status = 'withdrawn') THEN RAISE EXCEPTION 'a website submission is evidence; only its withdrawal may change' USING ERRCODE = '23514'; END IF; IF OLD.status = 'withdrawn' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at OR NEW.withdrawal_reason IS DISTINCT FROM OLD.withdrawal_reason OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by) THEN RAISE EXCEPTION 'a withdrawal is one-way' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/735 (Issue #1829): the clamp that keeps `created_at` (the stamp the
 * retention floor rests on) from being in the future, and the worker-keyed
 * DELETE floor that holds where the restrictive policy does not bind. The
 * request role may still delete a row of any age (the management route), so the
 * floor is keyed on the worker role and its members (`pg_has_role(...,
 * 'USAGE')`, the test a `TO awcms_worker` policy applies), superusers aside.
 */
export const EMAIL_TEST_RECIPIENT_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_email_test_recipients",
    trigger: "awcms_email_test_recipients_stamp",
    fn: "awcms_email_test_recipients_stamp",
    events: "insert",
    body: "BEGIN IF NEW.created_at > now() THEN NEW.created_at := now(); END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_email_test_recipients",
    trigger: "awcms_email_test_recipients_delete_floor",
    fn: "awcms_email_test_recipients_delete_floor",
    events: "delete",
    body: "BEGIN IF pg_has_role(current_user, 'awcms_worker', 'USAGE') AND NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) AND OLD.created_at >= now() - interval '30 days' THEN RAISE EXCEPTION 'a test recipient is purged only past its retention window' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  }
];

/**
 * sql/410 (ADR-0164, audit Low of PR #1361): the BEFORE INSERT guard on the
 * worker's e-mail queue. Pinned so an override, a disable or a detach shows up
 * whatever lexer trick a later migration used to hide it.
 */
export const EMAIL_WORKER_GUARD_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_email_messages",
    trigger: "awcms_email_messages_worker_guard",
    fn: "awcms_email_guard_worker_insert",
    events: "insert",
    body: "DECLARE by_worker boolean; BEGIN by_worker := NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname IN (session_user, current_user) AND r.rolsuper ) AND (pg_has_role(session_user, 'awcms_worker', 'MEMBER') OR pg_has_role(current_user, 'awcms_worker', 'MEMBER')); IF NOT by_worker THEN RETURN NEW; END IF; IF NOT EXISTS ( SELECT 1 FROM awcms_email_worker_categories c WHERE c.category = NEW.category ) THEN RAISE EXCEPTION 'awcms_email: EMAIL_WORKER_CATEGORY_NOT_ALLOWED' USING ERRCODE = '42501'; END IF; IF NEW.category IN ('crm.follow_up_assigned', 'crm.follow_up_due', 'crm.follow_up_escalated') THEN IF NOT EXISTS ( SELECT 1 FROM awcms_tenant_users tu JOIN awcms_identities i ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id WHERE tu.tenant_id = NEW.tenant_id AND tu.status = 'active' AND lower(btrim(i.login_identifier)) = NEW.to_address ) THEN RAISE EXCEPTION 'awcms_email: EMAIL_WORKER_RECIPIENT_NOT_STAFF' USING ERRCODE = '42501'; END IF; IF NEW.variables IS NOT NULL AND (jsonb_typeof(NEW.variables) <> 'object' OR EXISTS ( SELECT 1 FROM jsonb_object_keys(NEW.variables) AS k(key) WHERE k.key NOT IN ('userName', 'taskTitle', 'dueAt', 'taskReference') )) THEN RAISE EXCEPTION 'awcms_email: EMAIL_WORKER_VARIABLE_NOT_ALLOWED' USING ERRCODE = '42501'; END IF; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/392 and sql/393 (Issue #1298): the value guard on the dispatcher's queue
 * writes, the database clock of the webhook receipts (the stamp the worker's
 * purge floor rests on) and the cap on a service window's time.
 */
export const WHATSAPP_META_AUDIT_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_whatsapp_messages",
    trigger: "awcms_whatsapp_messages_worker_guard",
    fn: "awcms_whatsapp_messages_worker_guard",
    events: "update",
    body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF OLD.status IN ('sent', 'failed', 'expired', 'cancelled') THEN RAISE EXCEPTION 'the WhatsApp dispatcher does not change a terminal message' USING ERRCODE = '23514'; END IF; IF NEW.status IS DISTINCT FROM OLD.status AND NOT ( (NEW.status = 'sending' AND OLD.status IN ('queued', 'retry_wait')) OR (NEW.status IN ('retry_wait', 'sent', 'failed') AND OLD.status = 'sending') OR (NEW.status = 'cancelled' AND OLD.status IN ('queued', 'retry_wait', 'sending')) OR (NEW.status = 'expired' AND OLD.status IN ('queued', 'retry_wait', 'sending')) ) THEN RAISE EXCEPTION 'the WhatsApp dispatcher made a status change the queue does not allow' USING ERRCODE = '23514'; END IF; IF NEW.body IS DISTINCT FROM OLD.body AND NOT (NEW.body = '' AND (OLD.contains_secret OR OLD.clear_content_at_end)) THEN RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the body of a message that asks for it' USING ERRCODE = '23514'; END IF; IF NEW.variables IS DISTINCT FROM OLD.variables AND NOT (NEW.variables = '{}'::jsonb AND (OLD.contains_secret OR OLD.clear_content_at_end)) THEN RAISE EXCEPTION 'the WhatsApp dispatcher may only clear the variables of a message that asks for it' USING ERRCODE = '23514'; END IF; IF (NEW.provider_name IS DISTINCT FROM OLD.provider_name OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id OR NEW.sent_at IS DISTINCT FROM OLD.sent_at) AND NOT (NEW.status = 'sent' AND OLD.status = 'sending') THEN RAISE EXCEPTION 'the WhatsApp dispatcher records a provider acceptance only when it marks a message sent' USING ERRCODE = '23514'; END IF; IF NEW.send_started_at IS DISTINCT FROM OLD.send_started_at AND NOT ( (OLD.send_started_at IS NULL AND OLD.status = 'sending' AND NEW.status = 'sending') OR (NEW.send_started_at IS NULL AND OLD.status IN ('queued', 'retry_wait') AND NEW.status = 'sending') ) THEN RAISE EXCEPTION 'the start of a WhatsApp send is marked once per claim and never removed while it is being sent' USING ERRCODE = '23514'; END IF; IF NEW.retry_count < OLD.retry_count THEN RAISE EXCEPTION 'the WhatsApp retry count never goes down' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_whatsapp_webhook_receipts",
    trigger: "awcms_whatsapp_webhook_receipts_clock",
    fn: "awcms_whatsapp_webhook_receipts_clock",
    events: "insert",
    body: "BEGIN NEW.received_at := now(); RETURN NEW; END;"
  },
  {
    table: "awcms_whatsapp_service_windows",
    trigger: "awcms_whatsapp_service_windows_clock",
    fn: "awcms_whatsapp_service_windows_clock",
    body: "BEGIN NEW.last_inbound_at := LEAST(NEW.last_inbound_at, now()); RETURN NEW; END;"
  },
  {
    table: "awcms_whatsapp_messages",
    trigger: "awcms_whatsapp_messages_worker_insert_guard",
    fn: "awcms_whatsapp_messages_worker_insert_guard",
    events: "insert",
    body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF NEW.status <> 'queued' OR NEW.provider_name IS NOT NULL OR NEW.provider_message_id IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.provider_status IS NOT NULL OR NEW.provider_status_rank <> 0 OR NEW.failure_code IS NOT NULL OR NEW.last_error IS NOT NULL OR NEW.send_started_at IS NOT NULL OR NEW.retry_count <> 0 THEN RAISE EXCEPTION 'the WhatsApp dispatcher role may only enqueue a fresh queued message' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  // Issue #2342: no name, reference or hash of a file outlives its message.
  {
    table: "awcms_whatsapp_messages",
    trigger: "awcms_whatsapp_messages_attachment_clear",
    fn: "awcms_whatsapp_messages_attachment_clear",
    events: "insert_update",
    body: "BEGIN IF NEW.status IN ('sent', 'failed', 'cancelled', 'expired') THEN NEW.attachment_reference := NULL; NEW.attachment_sha256 := NULL; NEW.attachment_name := NULL; END IF; RETURN NEW; END;"
  },
  // sql/1070 (Issue #2359): an ended request stays ended and names no file, and
  // the purge floor rests on the clock of the database.
  {
    table: "awcms_whatsapp_media_requests",
    trigger: "awcms_whatsapp_media_requests_guard",
    fn: "awcms_whatsapp_media_requests_guard",
    events: "insert_update",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.created_at := now(); ELSIF OLD.status IN ('delivered', 'failed', 'cancelled') AND NEW.status <> OLD.status THEN RAISE EXCEPTION 'an ended WhatsApp media request stays ended' USING ERRCODE = '23514'; END IF; IF NEW.status IN ('delivered', 'failed', 'cancelled') THEN NEW.media_id := NULL; NEW.expected_sha256 := NULL; NEW.next_attempt_at := NULL; END IF; RETURN NEW; END;"
  },
  // sql/1006 (Issue #2332): which accounts an app-level webhook may cover.
  {
    table: "awcms_channel_webhook_subscription_accounts",
    trigger: "awcms_channel_webhook_subscription_accounts_guard",
    fn: "awcms_channel_webhook_subscription_accounts_guard",
    body: "BEGIN IF NOT EXISTS ( SELECT 1 FROM awcms_channel_webhook_subscriptions s JOIN awcms_channel_accounts a ON a.tenant_id = s.tenant_id AND a.provider = s.provider WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.subscription_id AND s.status <> 'revoked' AND s.verification_mode = 'hmac_signature' AND a.id = NEW.account_id AND a.deleted_at IS NULL AND a.status NOT IN ('revoked', 'disabled') AND (a.provider, a.account_kind) IN ( ('facebook', 'page'), ('instagram', 'professional_account'), ('tiktok', 'business_account') ) ) THEN RAISE EXCEPTION 'an app-level webhook covers only live accounts of its own provider' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/** sql/357: the only writers of `terminal_at`, the stamp the floors rest on. */
export const SOCIAL_TERMINAL_STAMP_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_social_publish_jobs",
    trigger: "awcms_social_publish_jobs_terminal_stamp",
    fn: "awcms_social_publish_jobs_terminal_stamp",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.terminal_at := NULL; ELSIF NEW.status NOT IN ('published', 'failed', 'cancelled') THEN NEW.terminal_at := NULL; ELSIF OLD.status IN ('published', 'failed', 'cancelled') THEN NEW.terminal_at := OLD.terminal_at; ELSE NEW.terminal_at := now(); END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_social_publications",
    trigger: "awcms_social_publications_terminal_stamp",
    fn: "awcms_social_publications_terminal_stamp",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.terminal_at := CASE WHEN NEW.state IN ('ready', 'cancelled', 'refused') THEN now() ELSE NULL END; ELSIF NEW.state IS DISTINCT FROM OLD.state AND NEW.state IN ('ready', 'cancelled', 'refused') THEN NEW.terminal_at := now(); ELSE NEW.terminal_at := OLD.terminal_at; END IF; RETURN NEW; END;"
  }
];

/** sql/466 (Issue #1485): the worker's retention DELETE on closed follow-up tasks, their actions and their settled notifications, each pinned to its EXACT canonical expression. */
export const CRM_FOLLOW_UP_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_crm_follow_up_tasks",
    policy: "awcms_crm_follow_up_tasks_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((status = ANY (ARRAY['completed'::text, 'cancelled'::text])) AND (terminal_at < (now() - '365 days'::interval)))"
  },
  {
    table: "awcms_crm_follow_up_task_actions",
    policy: "awcms_crm_follow_up_task_actions_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_follow_up_tasks t WHERE ((t.tenant_id = awcms_crm_follow_up_task_actions.tenant_id) AND (t.id = awcms_crm_follow_up_task_actions.task_id) AND (t.status = ANY (ARRAY['completed'::text, 'cancelled'::text])) AND (t.terminal_at < (now() - '365 days'::interval)))))"
  },
  {
    table: "awcms_crm_follow_up_notifications",
    policy: "awcms_crm_follow_up_notifications_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((status <> 'pending'::text) AND (terminal_at < (now() - '365 days'::interval)) AND (EXISTS ( SELECT 1 FROM awcms_crm_follow_up_tasks t WHERE ((t.tenant_id = awcms_crm_follow_up_notifications.tenant_id) AND (t.id = awcms_crm_follow_up_notifications.task_id) AND (t.status = ANY (ARRAY['completed'::text, 'cancelled'::text])) AND (t.terminal_at < (now() - '365 days'::interval))))))"
  }
];

/**
 * sql/466: the only writers of `terminal_at` (the stamp the floors rest on) and
 * the role-independent DELETE floors that hold where the restrictive policy does
 * not bind (an owner, or a single-role deployment).
 */
export const CRM_FOLLOW_UP_RETENTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    // sql/466 narrowed this trigger from UPDATE OR DELETE to UPDATE only (the
    // DELETE half became the delete floor below): the action history is still
    // never changed, and `events: "update"` is EXACT, so a DELETE bit coming
    // back (or the trigger vanishing) is a finding.
    table: "awcms_crm_follow_up_task_actions",
    trigger: "awcms_crm_follow_up_task_actions_immutable",
    fn: "awcms_crm_follow_up_immutable_row_guard",
    events: "update",
    body: "BEGIN RAISE EXCEPTION '% is append-only: rows are never changed or removed', TG_TABLE_NAME USING ERRCODE = '23514'; END;"
  },
  {
    table: "awcms_crm_follow_up_tasks",
    trigger: "awcms_crm_follow_up_tasks_terminal_stamp",
    fn: "awcms_crm_follow_up_tasks_terminal_stamp",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.terminal_at := CASE WHEN NEW.status IN ('completed', 'cancelled') THEN now() ELSE NULL END; ELSIF NEW.status NOT IN ('completed', 'cancelled') THEN NEW.terminal_at := NULL; ELSIF OLD.status IN ('completed', 'cancelled') THEN NEW.terminal_at := OLD.terminal_at; ELSE NEW.terminal_at := now(); END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_crm_follow_up_notifications",
    trigger: "awcms_crm_follow_up_notifications_terminal_stamp",
    fn: "awcms_crm_follow_up_notifications_terminal_stamp",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.terminal_at := CASE WHEN NEW.status <> 'pending' THEN now() ELSE NULL END; ELSIF NEW.status = 'pending' THEN NEW.terminal_at := NULL; ELSIF OLD.status <> 'pending' THEN NEW.terminal_at := OLD.terminal_at; ELSE NEW.terminal_at := now(); END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_crm_follow_up_tasks",
    trigger: "awcms_crm_follow_up_tasks_delete_floor",
    fn: "awcms_crm_follow_up_tasks_delete_floor",
    events: "delete",
    body: "BEGIN IF OLD.status NOT IN ('completed', 'cancelled') OR OLD.terminal_at IS NULL OR OLD.terminal_at >= now() - interval '365 days' THEN RAISE EXCEPTION 'awcms_crm_follow_up: a task is deleted only by retention, once closed for the whole window' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  },
  {
    table: "awcms_crm_follow_up_task_actions",
    trigger: "awcms_crm_follow_up_task_actions_delete_floor",
    fn: "awcms_crm_follow_up_task_actions_delete_floor",
    events: "delete",
    body: "BEGIN IF NOT EXISTS ( SELECT 1 FROM awcms_crm_follow_up_tasks t WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.task_id AND t.status IN ('completed', 'cancelled') AND t.terminal_at < now() - interval '365 days' ) THEN RAISE EXCEPTION 'awcms_crm_follow_up: an action is deleted only with its task, by retention' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  },
  {
    table: "awcms_crm_follow_up_notifications",
    trigger: "awcms_crm_follow_up_notifications_delete_floor",
    fn: "awcms_crm_follow_up_notifications_delete_floor",
    events: "delete",
    body: "BEGIN IF OLD.status = 'pending' OR OLD.terminal_at IS NULL OR OLD.terminal_at >= now() - interval '365 days' OR NOT EXISTS ( SELECT 1 FROM awcms_crm_follow_up_tasks t WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.task_id AND t.status IN ('completed', 'cancelled') AND t.terminal_at < now() - interval '365 days' ) THEN RAISE EXCEPTION 'awcms_crm_follow_up: a notification is deleted only with its closed task, by retention, once settled for the whole window' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  }
];

/**
 * sql/1023 (Issue #2337): the unattended worker makes tasks of rules only. A
 * staff task survives a reply, so a job that could make one would be a way
 * around the stop.
 */
export const CRM_FOLLOW_UP_STAFF_TASK_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_crm_follow_up_tasks",
    policy: "awcms_crm_follow_up_tasks_worker_rule_source",
    role: WORKER_ROLE,
    command: "a",
    expression: "",
    withCheck: "(source = 'rule'::text)"
  }
];

/**
 * sql/1023 (Issue #2337): the free-text title of a staff task does not outlive the
 * task unless a legal hold covers it, whoever writes the closing statement; no
 * path inserts a task that a stop or an opt-out refuses; and the source, the maker
 * and the words of a task never change.
 */
export const CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_crm_follow_up_tasks",
    trigger: "awcms_crm_follow_up_tasks_title_erasure",
    fn: "awcms_crm_follow_up_task_title_erasure",
    events: "insert_update",
    body: "BEGIN IF TG_OP = 'INSERT' THEN NEW.title_erased_at := NULL; RETURN NEW; END IF; IF OLD.source = 'staff' AND NEW.title IS NOT NULL AND OLD.status NOT IN ('completed', 'cancelled') AND NEW.status IN ('completed', 'cancelled') AND NOT awcms_crm_follow_up_record_held(NEW.tenant_id) THEN NEW.title := NULL; END IF; NEW.title_erased_at := CASE WHEN OLD.title IS NOT NULL AND NEW.title IS NULL THEN now() ELSE OLD.title_erased_at END; RETURN NEW; END;"
  },
  {
    table: "awcms_crm_follow_up_tasks",
    trigger: "awcms_crm_follow_up_tasks_insert_guard",
    fn: "awcms_crm_follow_up_task_insert_guard",
    events: "insert",
    body: "BEGIN IF NEW.status <> 'open' OR NEW.version <> 1 THEN RAISE EXCEPTION 'awcms_crm_follow_up: a task is created open at version 1' USING ERRCODE = '23514'; END IF; IF awcms_crm_follow_up_stop_applies( NEW.tenant_id, NEW.lead_id, true, NEW.source_event_sequence, NEW.source) THEN RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_LEAD_STOPPED' USING ERRCODE = '23514'; END IF; -- An opt-out in force holds a cadence that would start, and a staff task too: -- fail-closed here, whatever path inserts the task. IF awcms_crm_follow_up_contact_opted_out(NEW.tenant_id, NEW.lead_id) THEN RAISE EXCEPTION 'awcms_crm_follow_up: CRM_FOLLOW_UP_CONSENT_HOLD' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_crm_follow_up_tasks",
    trigger: "awcms_crm_follow_up_tasks_update_guard",
    fn: "awcms_crm_follow_up_task_update_guard",
    events: "update",
    body: "BEGIN IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id OR NEW.source IS DISTINCT FROM OLD.source OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.rule_id IS DISTINCT FROM OLD.rule_id OR NEW.rule_revision_id IS DISTINCT FROM OLD.rule_revision_id OR NEW.source_event_id IS DISTINCT FROM OLD.source_event_id OR NEW.trigger_kind IS DISTINCT FROM OLD.trigger_kind OR (NEW.title IS DISTINCT FROM OLD.title AND NOT (OLD.source = 'staff' AND NEW.title IS NULL)) OR NEW.assignee_mode IS DISTINCT FROM OLD.assignee_mode OR NEW.due_at IS DISTINCT FROM OLD.due_at OR NEW.escalate_at IS DISTINCT FROM OLD.escalate_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN RAISE EXCEPTION 'awcms_crm_follow_up: the identity of a task is immutable (%)', OLD.id USING ERRCODE = '23514'; END IF; IF OLD.status IN ('completed', 'cancelled') THEN IF NOT (OLD.title IS NOT NULL AND NEW.title IS NULL AND to_jsonb(NEW) - ARRAY['title', 'title_erased_at'] = to_jsonb(OLD) - ARRAY['title', 'title_erased_at']) THEN RAISE EXCEPTION 'awcms_crm_follow_up: a closed task is frozen (%)', OLD.id USING ERRCODE = '23514'; END IF; RETURN NEW; END IF; IF NEW.status IS DISTINCT FROM OLD.status AND NOT ( (OLD.status = 'open' AND NEW.status IN ('escalated', 'completed', 'cancelled')) OR (OLD.status = 'escalated' AND NEW.status IN ('completed', 'cancelled')) ) THEN RAISE EXCEPTION 'awcms_crm_follow_up: transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514'; END IF; IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'awcms_crm_follow_up: a task change must bump its version by one' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/** sql/1023 (Issue #2337): what those triggers ask. */
export const CRM_FOLLOW_UP_STAFF_TASK_FUNCTIONS: readonly PinnedInvokerFunction[] =
  [
    {
      signature: "awcms_crm_follow_up_record_held(uuid)",
      returns: "boolean",
      volatility: "v",
      language: "plpgsql",
      executors: [WORKER_ROLE, LEAST_PRIVILEGE_APP_ROLE],
      body: "BEGIN PERFORM pg_advisory_xact_lock_shared(890417234, hashtext(p_tenant_id::text)); RETURN EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key IN ('crm_follow_up.tasks', 'crm_follow_up.task_actions', 'crm_follow_up.notifications')) ); END;"
    },
    {
      signature: "awcms_crm_follow_up_stop_covers(text,text)",
      returns: "boolean",
      volatility: "i",
      executors: [WORKER_ROLE, LEAST_PRIVILEGE_APP_ROLE],
      body: "SELECT p_kind IS DISTINCT FROM 'reply_received' OR p_task_source IS DISTINCT FROM 'staff'"
    },
    {
      signature:
        "awcms_crm_follow_up_stop_applies(uuid,uuid,boolean,bigint,text)",
      returns: "boolean",
      executors: [WORKER_ROLE, LEAST_PRIVILEGE_APP_ROLE],
      body: "SELECT EXISTS ( SELECT 1 FROM awcms_crm_follow_up_stop_signals s WHERE s.tenant_id = p_tenant_id AND s.lead_id = p_lead_id AND awcms_crm_follow_up_stop_covers(s.kind, p_task_source) AND (p_task_source IS NOT DISTINCT FROM 'staff' OR s.source_event_sequence IS NULL OR awcms_crm_follow_up_cadence_start( p_tenant_id, p_lead_id, p_has_candidate, p_candidate) IS NULL OR s.source_event_sequence > awcms_crm_follow_up_cadence_start( p_tenant_id, p_lead_id, p_has_candidate, p_candidate)) AND (s.source <> 'inbound_event' OR s.kind NOT IN ('consent_withdrawn', 'sender_blocked') OR awcms_crm_follow_up_contact_opted_out(p_tenant_id, p_lead_id)) )"
    }
  ];

/**
 * sql/500 (ADR-0177, audit INFO-1 of PR #1662): the trigger that makes a worker's
 * `signature_scheme` immutable. Without it a writer of the row could move a
 * worker from a producer-form scheme back to `omes-worker-legacy` (a downgrade
 * the verifier would then honour, since it trusts the stored value). Pinned
 * exactly (BEFORE UPDATE only, enabled, the pinned function and body).
 */
export const OMES_ENROLLMENT_SCHEME_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_omes_enrollments",
    trigger: "awcms_omes_enrollments_scheme_immutable",
    fn: "awcms_omes_enrollments_scheme_immutable",
    events: "update",
    searchPath: "pg_catalog, pg_temp",
    body: "BEGIN IF NEW.signature_scheme IS DISTINCT FROM OLD.signature_scheme THEN RAISE EXCEPTION 'awcms_omes_enrollments.signature_scheme is immutable once the enrollment row exists' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/1233 (Issue #2403): the steps of a restriction of processing. Without this
 * trigger the runtime role could end one, or change its answer, with no trace in
 * the row. And the guard that keeps a restricted profile from being merged away.
 */
export const PROCESSING_RESTRICTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_processing_restrictions",
    trigger: "awcms_processing_restrictions_step_guard",
    fn: "awcms_guard_processing_restriction_step",
    body: "DECLARE decision text[] := ARRAY['status', 'decided_by', 'decided_at', 'decision_reason', 'continues', 'refusal_ground', 'close_cause']; lift text[] := ARRAY['status', 'lifted_by', 'lifted_at', 'lift_cause', 'lift_reason']; told text[] := ARRAY['informed_by', 'informed_at']; allowed text[]; BEGIN IF TG_OP = 'INSERT' THEN IF NEW.status <> 'requested' OR NEW.informed_at IS NOT NULL THEN RAISE EXCEPTION 'a processing restriction starts as a request' USING ERRCODE = '55000'; END IF; RETURN NEW; END IF; IF OLD.status = 'requested' AND NEW.status IN ('applied', 'refused', 'closed') THEN allowed := decision; ELSIF OLD.status = 'applied' AND NEW.status = 'lifted' THEN allowed := lift; ELSIF OLD.status = NEW.status AND OLD.status <> 'requested' AND OLD.informed_at IS NULL THEN allowed := told; END IF; IF allowed IS NULL OR (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN RAISE EXCEPTION 'this step of a processing restriction is not allowed' USING ERRCODE = '55000'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_profiles",
    trigger: "awcms_profiles_restriction_merge_guard",
    fn: "awcms_guard_restricted_profile_merge",
    events: "update",
    columns: ["merged_into_profile_id"],
    body: "BEGIN IF NEW.merged_into_profile_id IS NOT NULL AND NEW.merged_into_profile_id IS DISTINCT FROM OLD.merged_into_profile_id AND EXISTS ( SELECT 1 FROM awcms_processing_restrictions r WHERE r.tenant_id = NEW.tenant_id AND r.profile_id = NEW.id AND r.status IN ('requested', 'applied') ) THEN RAISE EXCEPTION 'a profile with an open processing restriction cannot be merged' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/710 (Issue #1918): the legal-hold register is a state machine. A hold is
 * born `active` with the release columns empty and the clock stamped by the
 * database (INSERT guard), is released (and then final) and never edited, so
 * `descriptor_key`, `starts_at`, `ends_at` and the rest of the scope cannot be
 * moved to make the data it freezes purgeable, and `released_at` is the
 * database clock whatever the writer sent (UPDATE guard), and is never deleted
 * (DELETE guard). All three bind every role, the owner and a superuser included;
 * the `awcms_app` DELETE privilege is the matrix. Each is pinned exactly (the
 * one event, enabled, SECURITY INVOKER, search_path `pg_catalog, pg_temp`, this
 * body).
 */
export const LEGAL_HOLD_GUARD_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_data_lifecycle_legal_holds",
    trigger: "awcms_data_lifecycle_legal_hold_guard",
    fn: "awcms_data_lifecycle_legal_hold_guard",
    events: "update",
    searchPath: "pg_catalog, pg_temp",
    body: "DECLARE release_stamp text[] := ARRAY[ 'status', 'released_by', 'released_at', 'release_reason', 'updated_at']; BEGIN IF OLD.status = 'released' THEN RAISE EXCEPTION 'awcms_data_lifecycle: a released legal hold is final and cannot be changed (hold %)', OLD.id USING ERRCODE = '55000'; END IF; IF NEW.status = 'released' THEN IF NEW.released_by IS NULL OR NEW.release_reason IS NULL THEN RAISE EXCEPTION 'awcms_data_lifecycle: releasing a legal hold needs released_by and release_reason (hold %)', OLD.id USING ERRCODE = '55000'; END IF; IF (to_jsonb(NEW) - release_stamp) IS DISTINCT FROM (to_jsonb(OLD) - release_stamp) THEN RAISE EXCEPTION 'awcms_data_lifecycle: releasing a legal hold may change only its release stamp (hold %)', OLD.id USING ERRCODE = '55000'; END IF; NEW.released_at := clock_timestamp(); RETURN NEW; END IF; IF NEW.status <> 'active' OR (to_jsonb(NEW) - 'updated_at'::text) IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at'::text) THEN RAISE EXCEPTION 'awcms_data_lifecycle: an active legal hold keeps its scope and clock; it can only be released (hold %)', OLD.id USING ERRCODE = '55000'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_data_lifecycle_legal_holds",
    trigger: "awcms_data_lifecycle_legal_hold_insert_guard",
    fn: "awcms_data_lifecycle_legal_hold_insert_guard",
    events: "insert",
    searchPath: "pg_catalog, pg_temp",
    body: "BEGIN IF NEW.status <> 'active' OR NEW.released_by IS NOT NULL OR NEW.released_at IS NOT NULL OR NEW.release_reason IS NOT NULL THEN RAISE EXCEPTION 'awcms_data_lifecycle: a legal hold is created active with no release stamp' USING ERRCODE = '55000'; END IF; NEW.created_at := clock_timestamp(); NEW.updated_at := NEW.created_at; RETURN NEW; END;"
  },
  {
    table: "awcms_data_lifecycle_legal_holds",
    trigger: "awcms_data_lifecycle_legal_hold_no_delete",
    fn: "awcms_data_lifecycle_legal_hold_no_delete",
    events: "delete",
    searchPath: "pg_catalog, pg_temp",
    body: "BEGIN RAISE EXCEPTION 'awcms_data_lifecycle: a legal hold is released, never deleted (hold %)', OLD.id USING ERRCODE = '55000'; END;"
  }
];

/** sql/610 (Issue #1686): the worker's DELETE of a visitor session, floored at 395 days of inactivity, pinned to its EXACT canonical expression. */
export const VISITOR_SESSIONS_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_visitor_sessions",
      policy: "awcms_visitor_sessions_worker_retention_floor",
      role: WORKER_ROLE,
      command: "d",
      expression: "(last_seen_at < (now() - '395 days'::interval))"
    }
  ];

/**
 * sql/990 (Issue #1695): the worker's DELETE of a sync inbox row (90 days after
 * `received_at`, whatever the status) and of a sync conflict (ONLY a resolved
 * one, 90 days after `resolved_at`), pinned to their EXACT canonical
 * expressions. The conflicts pin is the one that keeps an OPEN conflict out of
 * the worker's reach: a substring pin would let a dropped `status` condition
 * through.
 */
export const SYNC_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_sync_inbox",
    policy: "awcms_sync_inbox_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression: "(received_at < (now() - '90 days'::interval))"
  },
  {
    table: "awcms_sync_conflicts",
    policy: "awcms_sync_conflicts_worker_retention_floor",
    role: WORKER_ROLE,
    command: "d",
    expression:
      "((status = 'resolved'::text) AND (resolved_at < (now() - '90 days'::interval)))"
  }
];

/**
 * sql/191 (Issue #1969): the worker's DELETE of an export run, one day after
 * `expires_at`, pinned to its EXACT canonical expression. A NULL `expires_at`
 * (a failed run) is never true here, which is what keeps it out of reach.
 */
export const REPORTING_EXPORT_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_reporting_export_runs",
      policy: "awcms_reporting_export_runs_worker_retention_floor",
      role: WORKER_ROLE,
      command: "d",
      expression: "(expires_at < (now() - '1 day'::interval))"
    }
  ];

/**
 * sql/192 (Issue #2091): the BEFORE UPDATE OF expires_at guard that keeps the
 * runtime role (`awcms_app`, which must keep UPDATE for the data-subject
 * erasure path) from moving backward, or clearing, the clock the worker's
 * one-day floor of sql/191 rests on. `events: "update"` and
 * `columns: ["expires_at"]` are EXACT: `sql/192` declares `UPDATE OF
 * expires_at`, so the narrowing is reviewed and pinned (a column list that
 * names another column, or none, is a finding), and `pinTriggerFunction`
 * refuses any WHEN condition. The body is pinned exactly so dropping either
 * refusal, or widening the role test, is a finding.
 */
export const REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_reporting_export_runs",
    trigger: "awcms_reporting_export_runs_expiry_guard",
    fn: "awcms_reporting_export_runs_expiry_guard",
    events: "update",
    columns: ["expires_at"],
    body: "BEGIN IF NOT pg_has_role(current_user, 'awcms_app', 'USAGE') OR EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RETURN NEW; END IF; IF OLD.expires_at IS NOT NULL AND (NEW.expires_at IS NULL OR NEW.expires_at < OLD.expires_at) THEN RAISE EXCEPTION 'an export run expiry cannot be moved backward or cleared' USING ERRCODE = '23514'; END IF; IF OLD.expires_at IS NULL AND NEW.expires_at IS NOT NULL AND NEW.expires_at < now() THEN RAISE EXCEPTION 'an export run expiry cannot be stamped in the past' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/998 (Issue #1695, audit M-1 of PR #1951): the BEFORE UPDATE guard that
 * keeps the runtime role (`awcms_app`, which must keep UPDATE for the resolve
 * endpoint) from back-dating the clock the 90-day retention of a resolved
 * conflict rests on: a resolved row is final, and a row becomes resolved only
 * at the transaction clock. `events: "update"` is EXACT. The body is pinned
 * exactly so dropping either refusal, or widening the role test, is a finding.
 */
export const SYNC_CONFLICTS_RESOLVE_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_sync_conflicts",
    trigger: "awcms_sync_conflicts_resolve_guard",
    fn: "awcms_sync_conflicts_resolve_guard",
    events: "update",
    body: "BEGIN IF NOT pg_has_role(current_user, 'awcms_app', 'USAGE') OR EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RETURN NEW; END IF; IF OLD.status = 'resolved' THEN RAISE EXCEPTION 'a resolved sync conflict is final' USING ERRCODE = '23514'; END IF; IF NEW.status = 'resolved' AND NEW.resolved_at IS DISTINCT FROM now() THEN RAISE EXCEPTION 'a sync conflict is resolved at the database clock, now' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * The four "Kredensial sementara" tables the worker may purge 30 days after
 * expiry (sql/860, Issue #1833): one RESTRICTIVE `FOR DELETE TO awcms_worker`
 * floor on `expires_at` per table, pinned to its EXACT canonical expression. The
 * floor rests on `expires_at`, which `awcms_worker` cannot write (no UPDATE
 * grant). `TEMPORARY_CREDENTIAL_TABLES` is what the probe seeds and walks.
 */
export const TEMPORARY_CREDENTIAL_TABLES: readonly string[] = [
  "awcms_sessions",
  "awcms_mfa_challenges",
  "awcms_session_handoff_codes",
  "awcms_oidc_auth_requests"
];

export const TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  TEMPORARY_CREDENTIAL_TABLES.map((table) => ({
    table,
    policy: `${table}_worker_retention_floor`,
    role: WORKER_ROLE,
    command: "d" as const,
    expression: "(expires_at < (now() - '30 days'::interval))"
  }));

/**
 * sql/1210 (Issue #2434): what the age purge may delete at most on the tables
 * where a wrong delete costs most. The engine applies the descriptors'
 * `purgeableRows`; these floors still hold when a job of an older release, which
 * chose rows by age alone, runs against this schema. Each uses the shortest
 * period its descriptor allows.
 */
export const AGE_PURGE_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_newsletter_subscribers",
    expression:
      "(((status = 'pending'::text) AND (COALESCE(confirmation_sent_at, created_at) < (now() - '7 days'::interval))) OR ((status = 'unsubscribed'::text) AND (unsubscribed_at < (now() - '365 days'::interval))))"
  },
  {
    table: "awcms_delegated_access_grants",
    expression: "(expires_at < (now() - '90 days'::interval))"
  },
  {
    table: "awcms_omes_servers",
    expression:
      "((status = 'decommissioned'::text) AND (updated_at < (now() - '30 days'::interval)))"
  },
  {
    table: "awcms_omes_enrollments",
    expression:
      "(((status = ANY (ARRAY['revoked'::text, 'expired'::text])) AND (updated_at < (now() - '7 days'::interval))) OR ((status = 'pending'::text) AND (COALESCE(challenge_expires_at, created_at) < (now() - '7 days'::interval))) OR (EXISTS ( SELECT 1 FROM awcms_omes_servers s WHERE ((s.tenant_id = awcms_omes_enrollments.tenant_id) AND (s.server_id = awcms_omes_enrollments.server_id) AND (s.status = 'decommissioned'::text) AND (s.updated_at < (now() - '7 days'::interval))))))"
  },
  {
    table: "awcms_omes_jobs",
    expression:
      "((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text])) AND (updated_at < (now() - '14 days'::interval)) AND (operation_request_id IS NULL) AND (NOT (EXISTS ( SELECT 1 FROM awcms_omes_worker_results r WHERE ((r.tenant_id = awcms_omes_jobs.tenant_id) AND (r.server_id = awcms_omes_jobs.server_id) AND (r.idempotency_key = awcms_omes_jobs.idempotency_key))))))"
  },
  // sql/1540: an inbox conversation is purged only past the shortest retention
  // its descriptor allows.
  {
    table: "awcms_inbox_conversations",
    expression: "(last_inbound_at < (now() - '30 days'::interval))"
  }
].map(({ table, expression }) => ({
  table,
  policy: `${table}_worker_retention_floor`,
  role: WORKER_ROLE,
  command: "d" as const,
  expression
}));

/**
 * sql/1450 (Issue #1397): the worker purges only rows removed at least 180 days
 * ago from these tables; a live row has no `deleted_at` and never qualifies.
 */
export const SOFT_DELETE_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  "awcms_blog_ads",
  "awcms_blog_menus",
  "awcms_blog_terms",
  "awcms_blog_redirects",
  "awcms_blog_templates",
  "awcms_blog_widgets",
  "awcms_news_portal_ad_placements",
  "awcms_news_portal_homepage_sections",
  "awcms_email_templates",
  "awcms_reporting_scheduled_exports",
  "awcms_seo_redirects"
].map((table) => ({
  table,
  policy: `${table}_worker_retention_floor`,
  role: WORKER_ROLE,
  command: "d" as const,
  expression: "(deleted_at < (now() - '180 days'::interval))"
}));

/**
 * sql/1450 (Issue #1397): the worker deletes a revision only when it belongs to
 * a post and 50 newer ones exist. A trigger, because a policy cannot count rows
 * of its own table.
 */
export const BLOG_REVISIONS_PURGE_FLOOR_TRIGGER: PinnedTrigger = {
  table: "awcms_blog_revisions",
  trigger: "awcms_blog_revisions_purge_floor",
  fn: "awcms_blog_revisions_purge_floor",
  events: "delete",
  body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN OLD; END IF; IF OLD.resource_type <> 'post' OR NOT EXISTS ( SELECT 1 FROM awcms_blog_revisions n WHERE n.tenant_id = OLD.tenant_id AND n.resource_type = OLD.resource_type AND n.resource_id = OLD.resource_id AND n.revision_number > OLD.revision_number OFFSET 49 ) THEN RAISE EXCEPTION 'the newest 50 revisions of a post, and every revision of a page, are kept' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
};

/**
 * sql/1430 (Issue #1397): the floors under the age purge of the two tables where
 * a row gone too early does harm. A push batch is what makes a resent batch a
 * duplicate; an effect marker is what stops a second delivery from applying an
 * effect twice. Each uses the shortest period its descriptor allows.
 */
export const OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_sync_push_batches",
      expression: "(created_at < (now() - '90 days'::interval))"
    },
    {
      table: "awcms_domain_event_consumer_effects",
      expression:
        "((applied_at < (now() - '180 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_domain_event_deliveries d WHERE ((d.tenant_id = awcms_domain_event_consumer_effects.tenant_id) AND (d.consumer_name = awcms_domain_event_consumer_effects.consumer_name) AND (d.event_id = awcms_domain_event_consumer_effects.event_id))))))"
    }
  ].map(({ table, expression }) => ({
    table,
    policy: `${table}_worker_retention_floor`,
    role: WORKER_ROLE,
    command: "d" as const,
    expression
  }));

/**
 * sql/880 (Issue #1834): the BEFORE INSERT OR UPDATE trigger that is the ONLY
 * writer of `awcms_tenant_users.deactivated_at`, the clock of the 90-day
 * anonymisation sweep. It derives the stamp from `status` and ignores whatever
 * the statement wrote, so a statement cannot back-date the clock to make an
 * account eligible early. A disabled or reshaped trigger is a finding.
 */
export const DEACTIVATION_CLOCK_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_tenant_users",
    trigger: "awcms_tenant_users_deactivation_clock",
    fn: "awcms_tenant_users_deactivation_clock",
    body: "BEGIN IF NEW.status = 'inactive' THEN IF TG_OP = 'UPDATE' AND OLD.status = 'inactive' THEN NEW.deactivated_at := OLD.deactivated_at; ELSE NEW.deactivated_at := now(); END IF; ELSE NEW.deactivated_at := NULL; END IF; RETURN NEW; END;"
  }
];

/** sql/881 (Issue #1834): the owner of the three functions of the retention proposal. */
export const RETENTION_PROPOSER_ROLE = "awcms_retention_proposer";

/**
 * sql/1192: the rule "who is due" with the days as an argument (read only, STABLE, a set),
 * for the owner of the account notices alone. sql/881: "who is due" today, which calls it,
 * and the proposer (a count, VOLATILE). The proposer is executable by the worker alone; the eligibility
 * function by the worker (the job and its dry run) and the app (the checker's
 * re-check at approval time).
 */
export const RETENTION_ANONYMIZATION_FUNCTIONS: readonly PinnedDefinerFunction[] =
  [
    {
      signature: "awcms_retention_anonymization_due(uuid,uuid,boolean,integer)",
      owner: RETENTION_PROPOSER_ROLE,
      executors: [ACCOUNT_ERASURE_NOTIFIER_ROLE],
      returns: "set",
      body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not an empty -- answer that reads as \"nothing is due\". IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'retention candidates are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_lead_days IS NULL OR p_lead_days NOT BETWEEN 0 AND 7 THEN RAISE EXCEPTION 'the lead is 0 to 7 days' USING ERRCODE = '22023'; END IF; RETURN QUERY WITH grants AS ( SELECT ap.tenant_user_id AS holder, ap.role_id FROM awcms_access_policies ap WHERE ap.tenant_id = p_tenant_id AND ap.subject_type = 'tenant_user' AND ap.status = 'active' AND ap.effective_from <= now() AND (ap.effective_to IS NULL OR ap.effective_to > now()) UNION ALL SELECT m.tenant_user_id AS holder, ap.role_id FROM awcms_access_policies ap JOIN awcms_user_groups gr ON gr.id = ap.user_group_id AND gr.tenant_id = ap.tenant_id AND gr.deleted_at IS NULL JOIN awcms_user_group_members m ON m.user_group_id = gr.id AND m.tenant_id = gr.tenant_id WHERE ap.tenant_id = p_tenant_id AND ap.subject_type = 'user_group' AND ap.status = 'active' AND ap.effective_from <= now() AND (ap.effective_to IS NULL OR ap.effective_to > now()) ), administrators AS ( SELECT DISTINCT g.holder FROM grants g JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = p_tenant_id WHERE r.is_system = true AND r.deleted_at IS NULL ) SELECT tu.id, tu.deactivated_at FROM awcms_tenant_users tu WHERE tu.tenant_id = p_tenant_id AND tu.status = 'inactive' AND tu.deactivated_at <= now() - make_interval(days => 90 - p_lead_days) AND (p_tenant_user_id IS NULL OR tu.id = p_tenant_user_id) -- Not the last administrator (setTenantUserStatus applies the same rule). AND NOT ( EXISTS (SELECT 1 FROM administrators a WHERE a.holder = tu.id) AND NOT EXISTS ( SELECT 1 FROM administrators a JOIN awcms_tenant_users other ON other.id = a.holder AND other.tenant_id = p_tenant_id WHERE a.holder <> tu.id AND other.status = 'active' ) ) -- No active legal hold that reaches the class (holds are per descriptor, not -- per person, so the whole class waits). AND NOT EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND ( h.descriptor_key IS NULL OR h.descriptor_key LIKE 'identity\\_access.%' OR h.descriptor_key LIKE 'profile\\_identity.%' ) ) -- Issue #2463: a person whose processing is restricted, or asked to be, is -- neither told nor erased until the request has ended. AND NOT EXISTS ( SELECT 1 FROM awcms_identities i JOIN awcms_processing_restrictions pr ON pr.tenant_id = i.tenant_id AND pr.profile_id = i.profile_id WHERE i.tenant_id = p_tenant_id AND i.id = tu.identity_id AND pr.status IN ('requested', 'applied') ) -- A person erased once is not erased again. AND NOT EXISTS ( SELECT 1 FROM awcms_subject_requests sr WHERE sr.tenant_id = p_tenant_id AND sr.subject_tenant_user_id = tu.id AND sr.request_type = 'erasure' AND sr.status = 'completed' ) AND ( NOT p_unhandled_only OR NOT EXISTS ( SELECT 1 FROM awcms_subject_requests sr WHERE sr.tenant_id = p_tenant_id AND sr.subject_tenant_user_id = tu.id AND sr.request_type = 'erasure' AND ( sr.status = 'pending_approval' OR (sr.origin = 'retention_sweep' AND sr.requested_at >= tu.deactivated_at) ) ) ); END;"
    },
    {
      signature:
        "awcms_retention_anonymization_eligible(uuid,uuid,boolean,integer)",
      owner: RETENTION_PROPOSER_ROLE,
      executors: [WORKER_ROLE, "awcms_app"],
      returns: "set",
      body: "BEGIN RETURN QUERY SELECT d.tenant_user_id, d.deactivated_at FROM awcms_retention_anonymization_due( p_tenant_id, p_tenant_user_id, p_unhandled_only, 0 ) d ORDER BY d.deactivated_at, d.tenant_user_id LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000); END;"
    },
    {
      signature: "awcms_propose_retention_anonymizations(uuid,integer)",
      owner: RETENTION_PROPOSER_ROLE,
      executors: [WORKER_ROLE],
      volatility: "v",
      returns: "integer",
      body: "DECLARE v_opened integer; BEGIN -- The eligible function re-checks the tenant against the transaction's, so a -- caller cannot propose for another tenant by passing its id. WITH due AS ( SELECT e.tenant_user_id, e.deactivated_at FROM awcms_retention_anonymization_eligible( p_tenant_id, NULL, true, p_limit ) e ), opened AS ( INSERT INTO awcms_subject_requests (tenant_id, subject_tenant_user_id, request_type, status, reason, origin, scope) SELECT p_tenant_id, d.tenant_user_id, 'erasure', 'pending_approval', 'Retention policy (owner decision of 2026-12-06, epic #1397): the account has been inactive since ' || to_char(d.deactivated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ', more than 90 days. Anonymisation of the identity and profile records is proposed; a checker decides.', 'retention_sweep', 'account_class' FROM due d ON CONFLICT DO NOTHING RETURNING 1 ) SELECT count(*)::integer INTO v_opened FROM opened; RETURN v_opened; END;"
    }
  ];

/**
 * sql/881: every privilege the owner role holds, EXACTLY. All column-scoped, no
 * table-level grant, one INSERT (the proposal columns of the request ledger) and
 * no UPDATE or DELETE anywhere: a function body that is ever edited to reach
 * further still cannot, because the role cannot.
 */
export const RETENTION_PROPOSER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "INSERT", readonly string[]>>>
> = {
  awcms_access_policies: {
    SELECT: [
      "effective_from",
      "effective_to",
      "role_id",
      "status",
      "subject_type",
      "tenant_id",
      "tenant_user_id",
      "user_group_id"
    ],
    INSERT: []
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"],
    INSERT: []
  },
  // sql/1250 (Issue #2463): from an account to its profile, and whether that
  // person is restricted. No login, no name, no note and no reason.
  awcms_identities: { SELECT: ["id", "profile_id", "tenant_id"], INSERT: [] },
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"],
    INSERT: []
  },
  awcms_roles: {
    SELECT: ["deleted_at", "id", "is_system", "tenant_id"],
    INSERT: []
  },
  awcms_subject_requests: {
    SELECT: [
      "id",
      "origin",
      "request_type",
      "requested_at",
      "status",
      "subject_tenant_user_id",
      "tenant_id"
    ],
    INSERT: [
      "origin",
      "reason",
      "request_type",
      "scope",
      "status",
      "subject_tenant_user_id",
      "tenant_id"
    ]
  },
  awcms_tenant_users: {
    SELECT: ["deactivated_at", "id", "identity_id", "status", "tenant_id"],
    INSERT: []
  },
  awcms_user_group_members: {
    SELECT: ["tenant_id", "tenant_user_id", "user_group_id"],
    INSERT: []
  },
  awcms_user_groups: { SELECT: ["deleted_at", "id", "tenant_id"], INSERT: [] }
};

/** sql/940 (Issue #1843): the owner of the two functions that anonymise a profile or an identifier no account owns. */
export const PROFILE_ANONYMIZER_ROLE = "awcms_profile_anonymizer";

/**
 * sql/940: "who is due" (read only, STABLE, a set) and the anonymiser (two
 * counts, VOLATILE). The anonymiser is executable by the worker alone; the due
 * list by the worker (the job and its dry run). Owned by the NOLOGIN role.
 */
export const RETAINED_PROFILE_FUNCTIONS: readonly PinnedDefinerFunction[] = [
  {
    signature: "awcms_retained_profile_eligible(uuid,integer)",
    owner: PROFILE_ANONYMIZER_ROLE,
    executors: [WORKER_ROLE],
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not an -- empty answer that reads as \"nothing is due\". IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'retained profiles are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; ELSIF p_limit > 1000 THEN p_limit := 1000; END IF; -- A legal hold that reaches the class pauses all of it (fail closed). IF EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND ( h.descriptor_key IS NULL OR h.descriptor_key LIKE 'profile\\_identity.%' ) ) THEN RETURN; END IF; RETURN QUERY ( SELECT 'profile'::text, p.id, p.deleted_at FROM awcms_profiles p WHERE p.tenant_id = p_tenant_id AND p.deleted_at IS NOT NULL AND p.deleted_at <= now() - interval '90 days' AND NOT EXISTS ( SELECT 1 FROM awcms_identities ri WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = p.id ) AND NOT EXISTS ( SELECT 1 FROM awcms_procurement_suppliers rs WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = p.id AND rs.deleted_at IS NULL ) AND NOT EXISTS ( SELECT 1 FROM awcms_hr_employments re WHERE re.tenant_id = p_tenant_id AND re.profile_id = p.id AND re.deleted_at IS NULL ) AND NOT EXISTS ( SELECT 1 FROM awcms_whatsapp_messages rm WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = p.id ) AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links rl WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = p.id ) AND ( p.display_name IS DISTINCT FROM '[erased]' OR p.legal_name IS DISTINCT FROM '[erased]' ) -- Issue #2463: a restricted person waits, also before the LIMIT, so that the -- others in the batch still go. AND NOT EXISTS ( SELECT 1 FROM awcms_processing_restrictions pr WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = p.id AND pr.status IN ('requested', 'applied') ) -- Told 72 hours ago or more, or recorded as somebody who cannot be told. AND EXISTS ( SELECT 1 FROM awcms_data_lifecycle_erasure_notices n WHERE n.tenant_id = p_tenant_id AND n.profile_id = p.id AND n.episode_started_at = p.deleted_at AND (n.before_outcome <> 'queued' OR n.before_recorded_at <= now() - interval '72 hours') ) ORDER BY p.deleted_at, p.id LIMIT p_limit ) UNION ALL ( SELECT 'identifier'::text, d.id, d.due_since FROM ( SELECT i.id, -- No join to awcms_profiles: the owner role sees only profiles past -- the floor, so a join would drop an identifier deleted on its own -- whose profile is live. NULLs are ignored by LEAST. LEAST( i.deleted_at, (SELECT pr.deleted_at FROM awcms_profiles pr WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id) ) AS due_since FROM awcms_profile_identifiers i WHERE i.tenant_id = p_tenant_id AND ( (i.deleted_at IS NOT NULL AND i.deleted_at <= now() - interval '90 days') OR EXISTS ( SELECT 1 FROM awcms_profiles pr WHERE pr.id = i.profile_id AND pr.tenant_id = i.tenant_id AND pr.deleted_at IS NOT NULL AND pr.deleted_at <= now() - interval '90 days' AND NOT EXISTS ( SELECT 1 FROM awcms_identities ri WHERE ri.tenant_id = p_tenant_id AND ri.profile_id = pr.id ) AND NOT EXISTS ( SELECT 1 FROM awcms_procurement_suppliers rs WHERE rs.tenant_id = p_tenant_id AND rs.profile_id = pr.id AND rs.deleted_at IS NULL ) AND NOT EXISTS ( SELECT 1 FROM awcms_hr_employments re WHERE re.tenant_id = p_tenant_id AND re.profile_id = pr.id AND re.deleted_at IS NULL ) AND NOT EXISTS ( SELECT 1 FROM awcms_whatsapp_messages rm WHERE rm.tenant_id = p_tenant_id AND rm.profile_id = pr.id ) AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links rl WHERE rl.tenant_id = p_tenant_id AND rl.profile_id = pr.id ) -- With its profile, or after it (an erased profile stays erased). AND ( (pr.display_name = '[erased]' AND pr.legal_name = '[erased]') OR EXISTS ( SELECT 1 FROM awcms_data_lifecycle_erasure_notices n WHERE n.tenant_id = p_tenant_id AND n.profile_id = pr.id AND n.episode_started_at = pr.deleted_at AND (n.before_outcome <> 'queued' OR n.before_recorded_at <= now() - interval '72 hours') ) ) ) ) -- Issue #2463: nor any identifier of a restricted person. AND NOT EXISTS ( SELECT 1 FROM awcms_processing_restrictions pr WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = i.profile_id AND pr.status IN ('requested', 'applied') ) AND ( i.normalized_value IS DISTINCT FROM '[erased]' OR i.masked_value IS DISTINCT FROM '[erased]' OR i.value_encrypted IS DISTINCT FROM '[erased]' OR i.value_hash NOT LIKE '[erased]:%' OR i.value_hash_keyed IS NULL OR i.value_hash_keyed NOT LIKE '[erased]:%' ) ) d ORDER BY d.due_since, d.id LIMIT p_limit ); END;"
  },
  {
    signature: "awcms_anonymize_retained_profiles(uuid,integer)",
    owner: PROFILE_ANONYMIZER_ROLE,
    executors: [WORKER_ROLE],
    volatility: "v",
    returns: "set",
    body: "DECLARE v_profiles integer; v_identifiers integer; v_profile_ids uuid[]; v_identifier_ids uuid[]; v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN -- Only the transaction's own tenant, checked HERE and not left to the eligible -- function: when the target scan is empty (RLS hides the other tenant's rows) -- the planner never evaluates that function, and a wrong tenant id would read -- as a silent \"nothing to do\" instead of an error. IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'retained profiles are anonymised only for the transaction tenant' USING ERRCODE = '42501'; END IF; -- ONE call of the due list per pass (it is the expensive part), split by kind. SELECT coalesce(array_agg(e.row_id) FILTER (WHERE e.kind = 'profile'), '{}'), coalesce(array_agg(e.row_id) FILTER (WHERE e.kind = 'identifier'), '{}') INTO v_profile_ids, v_identifier_ids FROM awcms_retained_profile_eligible(p_tenant_id, p_limit) e; WITH done AS ( UPDATE awcms_profiles p SET display_name = '[erased]', legal_name = '[erased]', updated_at = now() WHERE p.id = ANY(v_profile_ids) AND p.tenant_id = p_tenant_id RETURNING 1 ) SELECT count(*)::integer INTO v_profiles FROM done; WITH done AS ( UPDATE awcms_profile_identifiers i SET normalized_value = '[erased]', value_hash = '[erased]:' || gen_random_uuid()::text, masked_value = '[erased]', value_encrypted = '[erased]', value_hash_keyed = '[erased]:' || gen_random_uuid()::text, updated_at = now() WHERE i.id = ANY(v_identifier_ids) AND i.tenant_id = p_tenant_id RETURNING 1 ) SELECT count(*)::integer INTO v_identifiers FROM done; RETURN QUERY SELECT v_profiles, v_identifiers; END;"
  }
];

/**
 * sql/940, sql/1191 and sql/1250: the eight RESTRICTIVE floors that bound the owner role in the
 * database, each pinned to its EXACT canonical expression. The SELECT floors
 * rest on `deleted_at`, which the role cannot write. The UPDATE floors add what
 * keeps a row out of the job even if the function body were edited: a live
 * referrer (an account, a supplier, an employment, a WhatsApp message, an
 * entity link) and an active legal hold; the UPDATE WITH CHECK pins the only
 * VALUES the role may write (the erasure sentinel and `updated_at = now()`).
 */
export const RETAINED_PROFILE_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_profiles",
    policy: "awcms_profiles_anonymizer_floor_select",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "r",
    expression:
      "((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval)))"
  },
  {
    table: "awcms_profiles",
    policy: "awcms_profiles_anonymizer_floor_update",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_identities ri WHERE ((ri.tenant_id = awcms_profiles.tenant_id) AND (ri.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_procurement_suppliers rs WHERE ((rs.tenant_id = awcms_profiles.tenant_id) AND (rs.profile_id = awcms_profiles.id) AND (rs.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_hr_employments re WHERE ((re.tenant_id = awcms_profiles.tenant_id) AND (re.profile_id = awcms_profiles.id) AND (re.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_whatsapp_messages rm WHERE ((rm.tenant_id = awcms_profiles.tenant_id) AND (rm.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_profile_entity_links rl WHERE ((rl.tenant_id = awcms_profiles.tenant_id) AND (rl.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_profiles.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'profile\\_identity.%'::text)))))))",
    withCheck:
      "((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval)) AND (display_name = '[erased]'::text) AND (legal_name = '[erased]'::text) AND (updated_at = now()))"
  },
  {
    table: "awcms_profile_identifiers",
    policy: "awcms_profile_identifiers_anonymizer_floor_select",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "r",
    expression:
      "(((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval))) OR (EXISTS ( SELECT 1 FROM awcms_profiles p WHERE ((p.id = awcms_profile_identifiers.profile_id) AND (p.tenant_id = awcms_profile_identifiers.tenant_id) AND (p.deleted_at IS NOT NULL) AND (p.deleted_at <= (now() - '90 days'::interval))))))"
  },
  {
    table: "awcms_profile_identifiers",
    policy: "awcms_profile_identifiers_anonymizer_floor_update",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "((((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval))) OR (EXISTS ( SELECT 1 FROM awcms_profiles p WHERE ((p.id = awcms_profile_identifiers.profile_id) AND (p.tenant_id = awcms_profile_identifiers.tenant_id) AND (p.deleted_at IS NOT NULL) AND (p.deleted_at <= (now() - '90 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_identities ri WHERE ((ri.tenant_id = p.tenant_id) AND (ri.profile_id = p.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_procurement_suppliers rs WHERE ((rs.tenant_id = p.tenant_id) AND (rs.profile_id = p.id) AND (rs.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_hr_employments re WHERE ((re.tenant_id = p.tenant_id) AND (re.profile_id = p.id) AND (re.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_whatsapp_messages rm WHERE ((rm.tenant_id = p.tenant_id) AND (rm.profile_id = p.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_profile_entity_links rl WHERE ((rl.tenant_id = p.tenant_id) AND (rl.profile_id = p.id))))))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_profile_identifiers.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'profile\\_identity.%'::text)))))))",
    withCheck:
      "((((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval))) OR (EXISTS ( SELECT 1 FROM awcms_profiles p WHERE ((p.id = awcms_profile_identifiers.profile_id) AND (p.tenant_id = awcms_profile_identifiers.tenant_id) AND (p.deleted_at IS NOT NULL) AND (p.deleted_at <= (now() - '90 days'::interval)))))) AND (normalized_value = '[erased]'::text) AND (value_hash ~ '^\\[erased\\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (masked_value = '[erased]'::text) AND (value_encrypted = '[erased]'::text) AND (value_hash_keyed ~ '^\\[erased\\]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (updated_at = now()))"
  },
  // sql/1191 (Issue #2405): no erasure without its notices, and an identifier not
  // before its profile.
  {
    table: "awcms_profiles",
    policy: "awcms_profiles_anonymizer_notice_floor",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_data_lifecycle_erasure_notices n WHERE ((n.tenant_id = awcms_profiles.tenant_id) AND (n.profile_id = awcms_profiles.id) AND (n.episode_started_at = awcms_profiles.deleted_at) AND (n.after_recorded_at = now()) AND (((n.before_outcome = 'queued'::text) AND (n.before_recorded_at <= (now() - '72:00:00'::interval))) OR ((n.before_outcome <> 'queued'::text) AND (n.before_recorded_at = now()))))))"
  },
  {
    table: "awcms_profile_identifiers",
    policy: "awcms_profile_identifiers_anonymizer_notice_floor",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "(((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '90 days'::interval))) OR (EXISTS ( SELECT 1 FROM awcms_profiles p WHERE ((p.tenant_id = awcms_profile_identifiers.tenant_id) AND (p.id = awcms_profile_identifiers.profile_id) AND (p.display_name = '[erased]'::text) AND (p.legal_name = '[erased]'::text)))))"
  },
  // sql/1250 (Issue #2463): nothing of a restricted person is overwritten.
  {
    table: "awcms_profiles",
    policy: "awcms_profiles_anonymizer_restriction_floor",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "(NOT (EXISTS ( SELECT 1 FROM awcms_processing_restrictions pr WHERE ((pr.tenant_id = awcms_profiles.tenant_id) AND (pr.profile_id = awcms_profiles.id) AND (pr.status = ANY (ARRAY['requested'::text, 'applied'::text]))))))"
  },
  {
    table: "awcms_profile_identifiers",
    policy: "awcms_profile_identifiers_anonymizer_restriction_floor",
    role: PROFILE_ANONYMIZER_ROLE,
    command: "w",
    expression:
      "(NOT (EXISTS ( SELECT 1 FROM awcms_processing_restrictions pr WHERE ((pr.tenant_id = awcms_profile_identifiers.tenant_id) AND (pr.profile_id = awcms_profile_identifiers.profile_id) AND (pr.status = ANY (ARRAY['requested'::text, 'applied'::text]))))))"
  }
];

/**
 * sql/940: every privilege the owner role holds, EXACTLY. All column-scoped, no
 * table-level grant, and UPDATE only on the columns an erasure overwrites plus
 * `updated_at`: never `deleted_at`, never a status, never DELETE. A function
 * body that is ever edited to reach further still cannot, because the role
 * cannot.
 */
export const PROFILE_ANONYMIZER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "UPDATE", readonly string[]>>>
> = {
  awcms_data_lifecycle_erasure_notices: {
    SELECT: [
      "after_recorded_at",
      "before_outcome",
      "before_recorded_at",
      "episode_started_at",
      "profile_id",
      "tenant_id"
    ],
    UPDATE: []
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"],
    UPDATE: []
  },
  awcms_hr_employments: {
    SELECT: ["deleted_at", "profile_id", "tenant_id"],
    UPDATE: []
  },
  awcms_identities: {
    SELECT: ["profile_id", "tenant_id"],
    UPDATE: []
  },
  awcms_procurement_suppliers: {
    SELECT: ["deleted_at", "profile_id", "tenant_id"],
    UPDATE: []
  },
  // sql/1250 (Issue #2463): who is restricted. No note and no reason.
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"],
    UPDATE: []
  },
  awcms_profile_entity_links: {
    SELECT: ["profile_id", "tenant_id"],
    UPDATE: []
  },
  awcms_profile_identifiers: {
    SELECT: [
      "deleted_at",
      "id",
      "masked_value",
      "normalized_value",
      "profile_id",
      "tenant_id",
      "updated_at",
      "value_encrypted",
      "value_hash",
      "value_hash_keyed"
    ],
    UPDATE: [
      "masked_value",
      "normalized_value",
      "updated_at",
      "value_encrypted",
      "value_hash",
      "value_hash_keyed"
    ]
  },
  awcms_profiles: {
    SELECT: [
      "deleted_at",
      "display_name",
      "id",
      "legal_name",
      "tenant_id",
      "updated_at"
    ],
    UPDATE: ["display_name", "legal_name", "updated_at"]
  },
  awcms_whatsapp_messages: {
    SELECT: ["profile_id", "tenant_id"],
    UPDATE: []
  }
};

/**
 * sql/610: the BEFORE UPDATE guard that bounds the VALUES `awcms_worker` may
 * write to `awcms_visitor_sessions` (the raw address and login snapshot only
 * ever erased; the hashes, linked identity and city/region only by anonymising
 * the whole row once it has been idle for 90 days). `events: "update"` is EXACT.
 */
export const VISITOR_SESSIONS_RETENTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_visitor_sessions",
    trigger: "awcms_visitor_sessions_worker_guard",
    fn: "awcms_visitor_sessions_worker_guard",
    events: "update",
    body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF (NEW.ip_address IS DISTINCT FROM OLD.ip_address AND NEW.ip_address IS NOT NULL) OR (NEW.login_identifier_snapshot IS DISTINCT FROM OLD.login_identifier_snapshot AND NEW.login_identifier_snapshot IS NOT NULL) THEN RAISE EXCEPTION 'the visitor-analytics purge may only erase the raw address and login snapshot of a session' USING ERRCODE = '23514'; END IF; IF NEW.visitor_key_hash IS DISTINCT FROM OLD.visitor_key_hash OR NEW.ip_hash IS DISTINCT FROM OLD.ip_hash OR NEW.user_agent_hash IS DISTINCT FROM OLD.user_agent_hash OR NEW.identity_id IS DISTINCT FROM OLD.identity_id OR NEW.city IS DISTINCT FROM OLD.city OR NEW.region IS DISTINCT FROM OLD.region THEN IF OLD.last_seen_at >= now() - interval '90 days' OR NEW.visitor_key_hash !~ '^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR NEW.ip_hash IS NOT NULL OR NEW.user_agent_hash IS NOT NULL OR NEW.identity_id IS NOT NULL OR NEW.city IS NOT NULL OR NEW.region IS NOT NULL OR NEW.ip_address IS NOT NULL OR NEW.login_identifier_snapshot IS NOT NULL THEN RAISE EXCEPTION 'the visitor-analytics purge anonymises a whole session, idle for 90 days, or nothing' USING ERRCODE = '23514'; END IF; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/985 (Issue #1933): the worker's DELETE of an abuse report, floored at 395
 * days after it was RESOLVED (`reviewed`/`dismissed`; any other status is never
 * the worker's to remove), pinned to its EXACT canonical expression.
 */
export const COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_comments_reports",
      policy: "awcms_comments_reports_worker_retention_floor",
      role: WORKER_ROLE,
      command: "d",
      expression:
        "((status = ANY (ARRAY['reviewed'::text, 'dismissed'::text])) AND (resolved_at < (now() - '395 days'::interval)))"
    }
  ];

/**
 * sql/985 (Issue #1933): the stamp that is the ONLY writer of
 * `awcms_comments_reports.resolved_at` (the deletion clock), and the BEFORE UPDATE
 * guard that bounds the VALUES `awcms_worker` may write (a whole report
 * anonymised once it was created 90 days ago, any status, or nothing).
 */
export const COMMENTS_REPORTS_RETENTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_comments_reports",
    trigger: "awcms_comments_reports_resolved_stamp",
    fn: "awcms_comments_reports_resolved_stamp",
    body: "BEGIN IF NEW.status NOT IN ('reviewed', 'dismissed') THEN NEW.resolved_at := NULL; ELSIF TG_OP = 'INSERT' THEN NEW.resolved_at := now(); ELSE NEW.resolved_at := COALESCE(OLD.resolved_at, now()); END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_comments_reports",
    trigger: "awcms_comments_reports_worker_guard",
    fn: "awcms_comments_reports_worker_guard",
    events: "update",
    body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF OLD.created_at >= now() - interval '90 days' OR NEW.detail IS NOT NULL OR NEW.reporter_ip_hash !~ '^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'the comments retention sweep anonymises a whole report, created 90 days ago, or nothing' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/870 (Issue #1819): the worker's DELETE of a media registry row, floored in
 * two branches pinned to their EXACT canonical expression: a soft-deleted row
 * more than 180 days past `deleted_at` that no uuid column references, or a
 * `failed`, not-soft-deleted row (the existing TTL cleanup of an upload session
 * that never completed).
 */
export const MEDIA_REGISTRY_RETENTION_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_news_media_objects",
      policy: "awcms_news_media_objects_worker_retention_floor",
      role: WORKER_ROLE,
      command: "d",
      expression:
        "(((deleted_at IS NOT NULL) AND (deleted_at < (now() - '180 days'::interval)) AND (NOT awcms_media_object_has_column_reference(tenant_id, id))) OR ((status = 'failed'::text) AND (deleted_at IS NULL)))"
    }
  ];

/**
 * sql/870 section 6 (audit HIGH-1 of PR #1840): the worker's DELETE of a purge
 * tombstone, floored at 30 days. A tombstone is what keeps the bytes of a purged
 * registry row out of the R2 step for 30 days; a younger one is not the
 * worker's to remove.
 */
export const MEDIA_PURGE_TOMBSTONE_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_news_media_purge_tombstones",
    policy: "awcms_news_media_purge_tombstones_worker_floor",
    role: WORKER_ROLE,
    command: "d",
    expression: "(purged_at < (now() - '30 days'::interval))"
  }
];

/**
 * sql/870: the BEFORE UPDATE guard that bounds the `status` values
 * `awcms_worker` may write to `awcms_news_media_objects` (`pending_upload` or
 * `uploaded` -> `failed`, on a row that is not soft-deleted AND was created more
 * than one hour ago; the age arrived with sql/920, Issue #1841). It is what keeps
 * the `failed` branch of the DELETE floor from reaching a live object or a
 * running upload session.
 */
export const MEDIA_REGISTRY_RETENTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_news_media_objects",
    trigger: "awcms_news_media_objects_worker_guard",
    fn: "awcms_news_media_objects_worker_guard",
    events: "update",
    body: "BEGIN IF current_user <> 'awcms_worker' THEN RETURN NEW; END IF; IF NEW.status IS DISTINCT FROM OLD.status AND NOT ( NEW.status = 'failed' AND OLD.status IN ('pending_upload', 'uploaded') AND OLD.deleted_at IS NULL AND OLD.created_at < now() - interval '1 hour' ) THEN RAISE EXCEPTION 'the media reconciliation may only fail an upload session that never completed and is more than one hour old' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * A SECURITY INVOKER SQL function pinned EXACTLY: not a definer, STABLE,
 * `search_path = public, pg_temp`, the reviewed return type, EXECUTE held by its
 * owner and `executors` only (PUBLIC only where a pin names it), and its
 * whitespace-normalised body.
 * An invoker function reads with the caller's own view; a body that dropped a
 * reference table would silently make a still-used object look unreferenced.
 */
export type PinnedInvokerFunction = {
  /** `regprocedure` text, e.g. `awcms_x(uuid,uuid)`. */
  signature: string;
  returns: "boolean" | "SETOF uuid";
  /** `pg_proc.provolatile`; STABLE when left out. */
  volatility?: "i" | "s" | "v";
  /** `sql` when left out. */
  language?: "plpgsql";
  executors: readonly string[];
  body: string;
};

/** sql/870: the two functions that say where a media object is referenced. */
export const MEDIA_REGISTRY_REFERENCE_FUNCTIONS: readonly PinnedInvokerFunction[] =
  [
    {
      signature: "awcms_media_object_has_column_reference(uuid,uuid)",
      returns: "boolean",
      executors: [WORKER_ROLE, LEAST_PRIVILEGE_APP_ROLE],
      body: "SELECT EXISTS ( SELECT 1 FROM awcms_news_portal_ad_placements r WHERE r.tenant_id = p_tenant_id AND r.media_object_id = p_media_object_id) OR EXISTS ( SELECT 1 FROM awcms_blog_posts r WHERE r.tenant_id = p_tenant_id AND (r.featured_media_id = p_media_object_id OR r.seo_image_media_id = p_media_object_id)) OR EXISTS ( SELECT 1 FROM awcms_blog_pages r WHERE r.tenant_id = p_tenant_id AND r.featured_media_id = p_media_object_id) OR EXISTS ( SELECT 1 FROM awcms_blog_institutions r WHERE r.tenant_id = p_tenant_id AND r.logo_media_id = p_media_object_id) OR EXISTS ( SELECT 1 FROM awcms_seo_tenant_settings r WHERE r.tenant_id = p_tenant_id AND (r.default_social_media_id = p_media_object_id OR r.feed_logo_media_id = p_media_object_id OR r.organization_logo_media_id = p_media_object_id)) OR EXISTS ( SELECT 1 FROM awcms_site_profile r WHERE r.tenant_id = p_tenant_id AND (r.logo_media_id = p_media_object_id OR r.favicon_media_id = p_media_object_id)) OR EXISTS ( SELECT 1 FROM awcms_social_publications r WHERE r.tenant_id = p_tenant_id AND r.media_object_id = p_media_object_id)"
    },
    {
      signature:
        "awcms_media_registry_document_referenced_ids(uuid,timestamp with time zone)",
      returns: "SETOF uuid",
      executors: [WORKER_ROLE, LEAST_PRIVILEGE_APP_ROLE],
      body: "WITH eligible AS ( SELECT m.id, m.public_url FROM awcms_news_media_objects m WHERE m.tenant_id = p_tenant_id AND m.deleted_at IS NOT NULL AND m.deleted_at < p_cutoff ), mentions AS MATERIALIZED ( SELECT lower(g[1]) AS ref FROM awcms_blog_posts d CROSS JOIN LATERAL regexp_matches( coalesce(d.content_json::text, '') || ' ' || coalesce(d.body_portable_text::text, ''), '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi' ) AS g WHERE d.tenant_id = p_tenant_id UNION ALL SELECT lower(g[1]) FROM awcms_blog_pages d CROSS JOIN LATERAL regexp_matches( coalesce(d.content_json::text, '') || ' ' || coalesce(d.body_portable_text::text, ''), '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi' ) AS g WHERE d.tenant_id = p_tenant_id UNION ALL SELECT lower(g[1]) FROM awcms_news_portal_homepage_sections d CROSS JOIN LATERAL regexp_matches( d.config_json::text, '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi' ) AS g WHERE d.tenant_id = p_tenant_id UNION ALL SELECT lower(g[1]) FROM awcms_blog_settings d CROSS JOIN LATERAL regexp_matches( d.settings::text, '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi' ) AS g WHERE d.tenant_id = p_tenant_id UNION ALL SELECT lower(g[1]) FROM awcms_theming_config_versions d CROSS JOIN LATERAL regexp_matches( d.config::text, '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi' ) AS g WHERE d.tenant_id = p_tenant_id ) SELECT e.id FROM eligible e WHERE e.id::text IN (SELECT ref FROM mentions) OR EXISTS ( SELECT 1 FROM awcms_blog_ads a WHERE a.tenant_id = p_tenant_id AND a.image_url = e.public_url)"
    }
  ];

/** `null` when the function exists exactly as pinned; else a finding naming what differs. */
export async function pinInvokerFunction(
  db: Bun.SQL,
  pin: PinnedInvokerFunction
): Promise<string | null> {
  const rows = (await db`
    SELECT p.prosecdef AS definer,
           p.provolatile::text AS volatility,
           l.lanname AS language,
           pg_get_function_result(p.oid) AS result,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosrc AS body,
           ARRAY(
             SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                         ELSE pg_get_userbyid(a.grantee) END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.privilege_type = 'EXECUTE'
             ORDER BY 1
           ) AS executors
    FROM pg_proc p
    JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid = to_regprocedure(${pin.signature})
  `) as {
    definer: boolean;
    volatility: string;
    language: string;
    result: string;
    config: string[];
    owner: string;
    body: string;
    executors: string[];
  }[];
  const row = rows[0];
  const label = `function ${pin.signature}`;

  if (!row) return `${label} is missing`;

  const differences: string[] = [];

  if (row.definer) differences.push("is SECURITY DEFINER");
  if (row.volatility !== (pin.volatility ?? "s")) {
    differences.push(
      pin.volatility ? `volatility is ${row.volatility}` : "not STABLE"
    );
  }
  if (row.language !== (pin.language ?? "sql")) {
    differences.push(`not ${pin.language ?? "sql"}`);
  }
  if (row.result !== pin.returns) {
    differences.push(`returns ${row.result}, expected ${pin.returns}`);
  }
  if (
    row.config.length !== 1 ||
    row.config[0] !== "search_path=public, pg_temp"
  ) {
    differences.push(`search_path is not exactly "public, pg_temp"`);
  }

  const expectedExecutors = [...new Set([row.owner, ...pin.executors])].sort();
  const heldExecutors = [...new Set(row.executors)].sort();

  if (heldExecutors.join(",") !== expectedExecutors.join(",")) {
    differences.push(`EXECUTE is held by ${heldExecutors.join(", ")}`);
  }
  if (
    normalizePolicyExpression(row.body) !== normalizePolicyExpression(pin.body)
  ) {
    differences.push("its body is no longer the reviewed one");
  }

  return differences.length === 0
    ? null
    : `${label} differs from its reviewed definition: ${differences.join("; ")}`;
}

/**
 * `null` when the policy exists, is RESTRICTIVE, has exactly the pinned command
 * and role, no WITH CHECK, and its canonical expression equals the pin; else a
 * finding that names what differs.
 */
export async function pinPolicyExpression(
  db: Bun.SQL,
  pin: PinnedPolicy
): Promise<string | null> {
  const rows = (await db`
    SELECT NOT p.polpermissive AS restrictive,
           p.polcmd::text AS command,
           p.polroles = ARRAY[to_regrole(${pin.role})::oid] AS role_ok,
           pg_get_expr(p.polqual, p.polrelid) AS expression,
           pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
    FROM pg_policy p
    WHERE p.polrelid = to_regclass(${pin.table}) AND p.polname = ${pin.policy}
  `) as {
    restrictive: boolean;
    command: string;
    role_ok: boolean;
    expression: string | null;
    with_check: string | null;
  }[];
  const row = rows[0];
  const label = `${pin.table} restrictive policy ${pin.policy}`;

  if (!row) return `${label} is missing`;

  if (!row.restrictive || row.command !== pin.command || !row.role_ok) {
    return `${label} is no longer RESTRICTIVE ${pin.command} TO ${pin.role}`;
  }

  const actual = normalizePolicyExpression(row.expression ?? "");
  const actualCheck = normalizePolicyExpression(row.with_check ?? "");
  const checkMatches =
    pin.withCheck === undefined
      ? row.with_check === null
      : actualCheck === normalizePolicyExpression(pin.withCheck);

  if (!checkMatches || actual !== normalizePolicyExpression(pin.expression)) {
    const excerpt = (
      actual !== normalizePolicyExpression(pin.expression)
        ? actual
        : actualCheck
    ).slice(0, 160);

    return `${label} no longer matches its reviewed expression exactly (got: ${excerpt}...)`;
  }

  return null;
}

/**
 * `null` when the trigger exists, is enabled (`tgenabled = 'O'`: it fires under
 * the default `session_replication_role = origin`; `'R'` ENABLE REPLICA and `'D'`
 * do not, and `'A'` ALWAYS is not what any pinned guard means), fires BEFORE INSERT OR UPDATE per row, runs the pinned function, and the function body equals the pin. */
export async function pinTriggerFunction(
  db: Bun.SQL,
  pin: PinnedTrigger
): Promise<string | null> {
  // tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE.
  const exactEvents =
    pin.events === "insert" ? 4 : pin.events === "update" ? 16 : null;
  const shapeMask =
    exactEvents !== null
      ? 1 | 2 | 4 | 8 | 16
      : pin.events === "delete"
        ? 1 | 2 | 8
        : 1 | 2 | 4 | 16;
  const shapeWant = exactEvents !== null ? 1 | 2 | exactEvents : shapeMask;
  const rows = (await db`
    SELECT t.tgenabled = 'O' AS enabled,
           (t.tgtype & ${shapeMask}) = ${shapeWant} AS shape_ok,
           t.tgfoid = to_regproc(${pin.fn}) AS fn_ok,
           p.prosecdef AS definer,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosrc AS body,
           t.tgqual IS NULL AS unconditional,
           t.tgnargs::int AS arguments,
           -- Issue #1937: tgattr is an int2vector of attnums, empty when the
           -- trigger names no column list. It has no cast to int2[], so it is
           -- read through its space-separated text form.
           (
             SELECT COALESCE(array_agg(a.attname ORDER BY k.ord), ARRAY[]::text[])
             FROM unnest(
                    CASE
                      WHEN btrim(t.tgattr::text) = '' THEN ARRAY[]::int2[]
                      ELSE string_to_array(btrim(t.tgattr::text), ' ')::int2[]
                    END
                  ) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a
               ON a.attrelid = t.tgrelid AND a.attnum = k.attnum
           ) AS columns
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = to_regclass(${pin.table}) AND t.tgname = ${pin.trigger}
      AND NOT t.tgisinternal
  `) as {
    enabled: boolean;
    shape_ok: boolean;
    fn_ok: boolean;
    definer: boolean;
    config: string[];
    owner: string;
    body: string;
    unconditional: boolean;
    arguments: number;
    columns: string[];
  }[];
  const row = rows[0];
  const label = `${pin.table} trigger ${pin.trigger}`;

  if (!row) return `${label} is missing`;

  if (
    !row.enabled ||
    !row.shape_ok ||
    !row.fn_ok ||
    normalizePolicyExpression(row.body) !== normalizePolicyExpression(pin.body)
  ) {
    return `${label} is disabled, reshaped or no longer runs its reviewed body (a retention floor's stamp could be forged or its floor bypassed)`;
  }

  // Issue #1937: the two narrowings the `tgtype` bits cannot see. Both keep a
  // guard that looks present in `\dS` and in `pg_trigger` but stops running for
  // the write it exists to refuse.
  const wantColumns = pin.columns ?? [];
  const asColumnList = (columns: readonly string[]): string =>
    columns.length === 0 ? "every column" : `UPDATE OF ${columns.join(", ")}`;

  if (
    row.columns.length !== wantColumns.length ||
    row.columns.some((name, index) => name !== wantColumns[index])
  ) {
    return `${label} fires on ${asColumnList(row.columns)}, not ${asColumnList(wantColumns)} (a write to a column the trigger does not name never reaches the guard)`;
  }

  if (!row.unconditional) {
    return `${label} carries a WHEN condition, so the guard is skipped for every row that condition excludes; no pin declares one`;
  }

  // A trigger function's signature is always `()`: arguments travel in
  // `TG_ARGV`, so adding one changes what the pinned body does without
  // changing the body. No pinned guard reads `TG_ARGV`.
  if (row.arguments !== 0) {
    return `${label} now passes ${row.arguments} argument(s) to ${pin.fn}, which reads TG_ARGV nowhere in its pinned body`;
  }

  // Issue #1768: the function's own attributes. An INVOKER function runs as the
  // session role (what the guards key on); a definer one runs as its owner.
  const wantDefiner = pin.definerOwner !== undefined;
  const wantConfig = `search_path=${pin.searchPath ?? "public, pg_temp"}`;
  const attributes: string[] = [];

  if (row.definer !== wantDefiner) {
    attributes.push(
      wantDefiner
        ? "no longer SECURITY DEFINER"
        : "SECURITY DEFINER (current_user becomes its owner, so a guard keyed on current_user returns early)"
    );
  }
  if (wantDefiner && row.owner !== pin.definerOwner) {
    attributes.push(`owned by ${row.owner}`);
  }
  if (row.config.length !== 1 || row.config[0] !== wantConfig) {
    attributes.push(
      `search_path is not exactly "${pin.searchPath ?? "public, pg_temp"}" (pg_temp could shadow what it reads)`
    );
  }
  if (attributes.length > 0) {
    return `${label} function ${pin.fn} differs from its reviewed attributes: ${attributes.join("; ")}`;
  }

  return null;
}

/**
 * Issue #1613: the EXACT set of non-internal triggers on a guarded table. A
 * pinned guard proves one trigger; it does not prove that no other trigger is
 * ordered after it (BEFORE triggers fire by name) and rewrites `NEW` once the
 * guard has passed. Every trigger on these tables is listed, so a new one is a
 * finding until it is reviewed and added here in the migration's own PR.
 */
export type PinnedTriggerSet = {
  table: string;
  /** Every non-internal trigger the table carries, any order. */
  triggers: readonly string[];
};

/**
 * sql/993 (Issue #1694): the worker's retention DELETE on the domain-event
 * outbox, pinned to its exact canonical expression. Events recorded more than
 * 120 days ago that no delivery row names; nothing else.
 */
export const DOMAIN_EVENTS_RETENTION_FLOOR_POLICY: PinnedPolicy = {
  table: "awcms_domain_events",
  policy: "awcms_domain_events_worker_retention_floor",
  role: WORKER_ROLE,
  command: "d",
  expression:
    "((recorded_at < (now() - '120 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_domain_event_deliveries d WHERE ((d.tenant_id = awcms_domain_events.tenant_id) AND (d.event_id = awcms_domain_events.id))))))"
};

/**
 * sql/993: the worker-keyed DELETE floor that holds where the restrictive
 * policy does not bind. The request role has no DELETE at all, so the floor is
 * keyed on the worker role and its members (`pg_has_role(..., 'USAGE')`, the
 * test a `TO awcms_worker` policy applies), superusers aside.
 */
export const DOMAIN_EVENTS_RETENTION_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_domain_events",
    trigger: "awcms_domain_events_delete_floor",
    fn: "awcms_domain_events_delete_floor",
    events: "delete",
    body: "BEGIN IF pg_has_role(current_user, 'awcms_worker', 'USAGE') AND NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) AND ( OLD.recorded_at >= now() - interval '120 days' OR EXISTS ( SELECT 1 FROM awcms_domain_event_deliveries d WHERE d.tenant_id = OLD.tenant_id AND d.event_id = OLD.id ) ) THEN RAISE EXCEPTION 'a domain event is purged only past its retention window and after its deliveries' USING ERRCODE = '23514'; END IF; RETURN OLD; END;"
  }
];

/**
 * sql/1520 (Issue #2561) and sql/1540: which events the worker role may append
 * where the conversation projection reads them, and the clock of its
 * conversation delete floor (`AGE_PURGE_FLOOR_POLICIES`).
 */
export const INBOX_WORKER_WRITE_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_domain_events",
    trigger: "awcms_domain_events_inbox_worker_reply",
    fn: "awcms_inbox_guard_worker_reply_event",
    events: "insert",
    body: "BEGIN IF NEW.event_type NOT IN ( 'awcms.inbox_source.reply.recorded', 'awcms.inbox_source.consent.changed', 'awcms.inbox_source.contact.erased', 'awcms.telegram_engagement.consent.changed', 'awcms.website_engagement.submission.withdrawn' ) OR NOT awcms_inbox_is_worker() OR pg_has_role( current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE' ) THEN RETURN NEW; END IF; IF NEW.event_type = 'awcms.telegram_engagement.consent.changed' THEN RAISE EXCEPTION 'awcms_inbox: WORKER_EVENT_TYPE_REFUSED' USING ERRCODE = '42501'; END IF; IF NEW.event_type = 'awcms.website_engagement.submission.withdrawn' THEN IF NEW.producer_module <> 'website_engagement' OR lower(NEW.payload->>'submissionId') IS DISTINCT FROM NEW.aggregate_id::text OR NOT EXISTS ( SELECT 1 FROM public.awcms_engagement_submissions w WHERE w.tenant_id = NEW.tenant_id AND w.id = NEW.aggregate_id AND w.status = 'withdrawn' ) THEN RAISE EXCEPTION 'awcms_inbox: WORKER_WITHDRAWAL_NOT_STORED' USING ERRCODE = '42501'; END IF; RETURN NEW; END IF; IF NOT EXISTS ( SELECT 1 FROM public.awcms_inbox_worker_reply_sources s WHERE s.source_key = NEW.payload->>'sourceKey' AND s.module_key = NEW.producer_module AND s.event_type = NEW.event_type ) THEN RAISE EXCEPTION 'awcms_inbox: WORKER_SOURCE_EVENT_NOT_REGISTERED' USING ERRCODE = '42501'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_inbox_conversations",
    trigger: "awcms_inbox_conversations_worker_inbound_guard",
    fn: "awcms_inbox_conversations_worker_inbound_guard",
    events: "update",
    body: "BEGIN IF NEW.last_inbound_at < OLD.last_inbound_at AND awcms_inbox_is_worker() THEN RAISE EXCEPTION 'awcms_inbox: WORKER_INBOUND_TIME_ONLY_MOVES_FORWARD' USING ERRCODE = '42501'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/384: the role test the guard of `sql/1520` (and the other inbox worker
 * guards) returns early on. A body that answered otherwise would disable the
 * guard while its trigger still matched the pin. EXECUTE keeps the default.
 */
export const INBOX_WORKER_GUARD_HELPER_FUNCTIONS: readonly PinnedInvokerFunction[] =
  [
    {
      signature: "awcms_inbox_is_worker()",
      returns: "boolean",
      executors: ["PUBLIC"],
      body: "SELECT NOT awcms_inbox_is_superuser() AND (pg_has_role(session_user, 'awcms_worker', 'MEMBER') OR pg_has_role(current_user, 'awcms_worker', 'MEMBER'));"
    },
    {
      signature: "awcms_inbox_is_superuser()",
      returns: "boolean",
      executors: ["PUBLIC"],
      body: "SELECT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper );"
    }
  ];

export const GUARDED_TABLE_TRIGGER_SETS: readonly PinnedTriggerSet[] = [
  // sql/1590 (Issue #1397): the mark guard is the only trigger of each history.
  {
    table: "awcms_business_scope_assignment_events",
    triggers: ["awcms_business_scope_assignment_events_archive_mark_guard"]
  },
  {
    table: "awcms_tenant_status_transitions",
    triggers: ["awcms_tenant_status_transitions_archive_mark_guard"]
  },
  {
    table: "awcms_domain_event_replays",
    triggers: ["awcms_domain_event_replays_archive_mark_guard"]
  },
  {
    // sql/1180 (Issue #2404): no trigger may drop or rewrite a ledger entry.
    table: "awcms_executed_erasures",
    triggers: []
  },
  {
    // sql/1008 (Issue #2338): the relationship-end stamp decides when the
    // identity of a converted lead may be erased; nothing may rewrite it later.
    table: "awcms_crm_leads",
    triggers: [
      "awcms_crm_leads_consent_ref_erasure",
      "awcms_crm_leads_conversion_consistency",
      // sql/1180: AFTER UPDATE, records an anonymization. It cannot rewrite NEW.
      "awcms_crm_leads_record_erasure",
      "awcms_crm_leads_relationship_end_stamp",
      "awcms_crm_leads_stage_guard"
    ]
  },
  {
    table: "awcms_crm_leads_settings",
    triggers: ["awcms_crm_leads_settings_identity_stamp"]
  },
  {
    // sql/985 (Issue #1933): the deletion-clock stamp and the worker's UPDATE
    // guard. No other trigger may sit beside them.
    table: "awcms_comments_reports",
    triggers: [
      "awcms_comments_reports_resolved_stamp",
      "awcms_comments_reports_worker_guard"
    ]
  },
  {
    // sql/1025 (Issue #2340): no trigger may run beside the evidence guard.
    // sql/1180 adds an AFTER UPDATE recorder, which cannot rewrite NEW.
    table: "awcms_engagement_submissions",
    triggers: [
      "awcms_engagement_submissions_evidence_guard",
      "awcms_engagement_submissions_record_erasure"
    ]
  },
  {
    table: "awcms_processing_restrictions",
    triggers: [
      "awcms_processing_restrictions_step_guard",
      // sql/1580 (Issue #2437): the restore ledger. Pinned with the recorders.
      "awcms_processing_restrictions_record_request",
      "awcms_processing_restrictions_record_application"
    ]
  },
  {
    table: "awcms_profiles",
    triggers: [
      "awcms_hr_profiles_merge_guard",
      "awcms_profiles_restriction_merge_guard"
    ]
  },
  {
    table: "awcms_data_lifecycle_legal_holds",
    triggers: [
      "awcms_data_lifecycle_legal_hold_guard",
      "awcms_data_lifecycle_legal_hold_insert_guard",
      "awcms_data_lifecycle_legal_hold_no_delete"
    ]
  },
  {
    table: "awcms_email_test_recipients",
    triggers: [
      "awcms_email_test_recipients_delete_floor",
      "awcms_email_test_recipients_stamp"
    ]
  },
  {
    table: "awcms_email_provider_events",
    triggers: [
      "awcms_email_provider_events_delete_floor",
      "awcms_email_provider_events_guard"
    ]
  },
  {
    table: "awcms_email_messages",
    triggers: [
      // sql/1190: the two erasure notice categories belong to their function.
      "awcms_email_messages_erasure_notice_guard",
      "awcms_email_messages_sender_guard",
      // sql/590: AFTER INSERT / AFTER UPDATE wake triggers (NOTIFY only; an
      // AFTER trigger cannot rewrite NEW).
      "awcms_email_messages_wake_insert",
      "awcms_email_messages_wake_update",
      "awcms_email_messages_worker_guard"
    ]
  },
  {
    table: "awcms_email_sender_policies",
    triggers: [
      "awcms_email_sender_policies_guard",
      "awcms_email_sender_policies_no_delete"
    ]
  },
  {
    table: "awcms_whatsapp_messages",
    triggers: [
      "awcms_whatsapp_messages_attachment_clear",
      "awcms_whatsapp_messages_sender_guard",
      "awcms_whatsapp_messages_wake_insert",
      "awcms_whatsapp_messages_wake_update",
      "awcms_whatsapp_messages_worker_guard",
      "awcms_whatsapp_messages_worker_insert_guard"
    ]
  },
  {
    table: "awcms_whatsapp_webhook_receipts",
    triggers: ["awcms_whatsapp_webhook_receipts_clock"]
  },
  {
    table: "awcms_whatsapp_media_requests",
    triggers: ["awcms_whatsapp_media_requests_guard"]
  },
  {
    table: "awcms_whatsapp_service_windows",
    triggers: ["awcms_whatsapp_service_windows_clock"]
  },
  {
    table: "awcms_social_publish_jobs",
    triggers: [
      "awcms_social_publish_jobs_dedupe_flag_guard",
      "awcms_social_publish_jobs_guard",
      "awcms_social_publish_jobs_insert_guard",
      "awcms_social_publish_jobs_terminal_stamp"
    ]
  },
  {
    table: "awcms_social_publications",
    triggers: [
      "awcms_social_publications_snapshot_guard",
      "awcms_social_publications_terminal_stamp"
    ]
  },
  {
    table: "awcms_identities",
    triggers: ["awcms_identities_principal_link_once"]
  },
  {
    table: "awcms_channel_webhook_subscription_accounts",
    triggers: ["awcms_channel_webhook_subscription_accounts_guard"]
  },
  {
    table: "awcms_channel_provider_risk_acknowledgements",
    triggers: ["awcms_channel_provider_risk_acks_guard"]
  },
  {
    table: "awcms_channel_accounts",
    triggers: [
      "awcms_channel_accounts_access_mode_guard",
      "awcms_channel_accounts_claim_basis_guard",
      // Pinned by scripts/lib/email-senders-verify-readiness.ts.
      "awcms_channel_accounts_email_senders_verify_guard",
      "awcms_channel_accounts_identity_guard",
      // Pinned by scripts/lib/channel-accounts-access-guards.ts.
      "awcms_channel_accounts_publish_authorization_guard",
      "awcms_channel_accounts_risk_ack_guard"
    ]
  },
  {
    // Pinned by scripts/lib/abac-policy-version-readiness.ts.
    table: "awcms_abac_policies",
    triggers: [
      "awcms_abac_policies_version_bump",
      "awcms_abac_policies_version_bump_truncate"
    ]
  },
  {
    // sql/192 (Issue #2091). Pinned above by REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS.
    table: "awcms_reporting_export_runs",
    triggers: ["awcms_reporting_export_runs_expiry_guard"]
  },
  {
    // sql/998 (Issue #1695). Pinned above by SYNC_CONFLICTS_RESOLVE_TRIGGERS.
    table: "awcms_sync_conflicts",
    triggers: ["awcms_sync_conflicts_resolve_guard"]
  },
  {
    // sql/993 (Issue #1694): the worker's DELETE floor on the outbox.
    // sql/1520 (Issue #2561): the worker's guard on inbox reply events.
    table: "awcms_domain_events",
    triggers: [
      "awcms_domain_events_delete_floor",
      "awcms_domain_events_inbox_worker_reply"
    ]
  },
  {
    // sql/1540 pins the inbound-time guard above; sql/384 (the three guards) and
    // sql/418 (the wake hints) are the rest of the set.
    table: "awcms_inbox_conversations",
    triggers: [
      "awcms_inbox_conversations_guard",
      "awcms_inbox_conversations_state_provenance",
      "awcms_inbox_conversations_wake_insert",
      "awcms_inbox_conversations_wake_update",
      "awcms_inbox_conversations_worker_guard",
      "awcms_inbox_conversations_worker_inbound_guard"
    ]
  },

  // Issue #1937. Every remaining table that carries a trigger this file pins.
  // A pinned guard proves its own trigger; until its table is listed here, a
  // SECOND trigger can be ordered after it (BEFORE triggers fire by name) and
  // rewrite `NEW` once the guard has passed, with no finding anywhere. These
  // ten tables were pinned trigger by trigger but never as a set.
  {
    // sql/369 (insert/update guards), sql/466 (terminal stamp + DELETE floor),
    // sql/750 (pipeline stamp, the one SECURITY DEFINER among them),
    // sql/970 (sequence guard), sql/1023 (the end of a staff title).
    table: "awcms_crm_follow_up_tasks",
    triggers: [
      "awcms_crm_follow_up_tasks_delete_floor",
      "awcms_crm_follow_up_tasks_insert_guard",
      "awcms_crm_follow_up_tasks_pipeline_stamp",
      "awcms_crm_follow_up_tasks_sequence_guard",
      "awcms_crm_follow_up_tasks_terminal_stamp",
      "awcms_crm_follow_up_tasks_title_erasure",
      "awcms_crm_follow_up_tasks_update_guard"
    ]
  },
  {
    // sql/369 (update guard), sql/466 (terminal stamp + DELETE floor).
    table: "awcms_crm_follow_up_notifications",
    triggers: [
      "awcms_crm_follow_up_notifications_delete_floor",
      "awcms_crm_follow_up_notifications_terminal_stamp",
      "awcms_crm_follow_up_notifications_update_guard"
    ]
  },
  {
    // sql/466: the action log is append-only and carries its own DELETE floor.
    table: "awcms_crm_follow_up_task_actions",
    triggers: [
      "awcms_crm_follow_up_task_actions_delete_floor",
      "awcms_crm_follow_up_task_actions_immutable"
    ]
  },
  {
    // sql/500 (Issue #1631): the signature scheme of a recorded enrollment is
    // immutable, and this is the table's only trigger.
    table: "awcms_omes_enrollments",
    triggers: ["awcms_omes_enrollments_scheme_immutable"]
  },
  {
    // sql/880: the deactivation clock the retention floors rest on.
    table: "awcms_tenant_users",
    triggers: ["awcms_tenant_users_deactivation_clock"]
  },
  {
    // sql/610: the worker's UPDATE guard on the analytics session rows.
    table: "awcms_visitor_sessions",
    triggers: ["awcms_visitor_sessions_worker_guard"]
  },
  {
    // sql/870 (worker guard), sql/892 (visibility is set once).
    table: "awcms_news_media_objects",
    triggers: [
      "awcms_news_media_objects_visibility_set_once",
      "awcms_news_media_objects_worker_guard"
    ]
  },
  {
    // sql/320 (identity guard), sql/479 and sql/482 (the split-role guards),
    // sql/480 (set-once on the subject column), sql/1110 (the purpose), sql/1111
    // (the accounts of a conversation grant end with it). The narrower closed map
    // SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS covers the BEFORE UPDATE
    // triggers alone; this set covers every event.
    table: "awcms_channel_provider_connections",
    triggers: [
      "awcms_channel_provider_connections_authorization_ended",
      "awcms_channel_provider_connections_identity_guard",
      "awcms_channel_provider_connections_purpose_of_state",
      "awcms_channel_provider_connections_purpose_set_once",
      "awcms_channel_provider_connections_social_token_guard",
      "awcms_channel_provider_connections_social_token_insert_guard",
      "awcms_channel_provider_connections_subject_set_once"
    ]
  },
  {
    // sql/320 (single use), sql/1110 (its purpose and session never change).
    table: "awcms_channel_oauth_states",
    triggers: [
      "awcms_channel_oauth_states_origin_set_once",
      "awcms_channel_oauth_states_single_use_guard"
    ]
  },
  {
    // sql/320 (ciphertext immutability), sql/482 (a secret the split role
    // deletes must be unreferenced), sql/1086 (what the rekey role may write).
    table: "awcms_channel_secrets",
    triggers: [
      "awcms_channel_secrets_immutability_guard",
      "awcms_channel_secrets_rekey_guard",
      "awcms_channel_secrets_social_token_referenced"
    ]
  },
  {
    // sql/352 (contact guard), sql/436 (dispatch version stamp).
    table: "awcms_telegram_engagement_contacts",
    triggers: [
      "awcms_telegram_engagement_contacts_dispatch_version",
      "awcms_telegram_engagement_contacts_guard",
      // sql/1180: AFTER UPDATE, records an ended contact.
      "awcms_telegram_engagement_contacts_record_erasure"
    ]
  }
];

/** `null` when the table's non-internal triggers are exactly the pinned set, all `ENABLE`d (`tgenabled = 'O'`); else a finding. A missing table is not this pin's finding (its own pins report it). */
export async function pinTriggerSet(
  db: Bun.SQL,
  pin: PinnedTriggerSet
): Promise<string | null> {
  const rows = (await db`
    SELECT t.tgname::text AS name, t.tgenabled::text AS enabled
    FROM pg_trigger t
    WHERE t.tgrelid = to_regclass(${pin.table}) AND NOT t.tgisinternal
  `) as { name: string; enabled: string }[];
  const unexpected = rows
    .filter((row) => !pin.triggers.includes(row.name))
    .map((row) => row.name)
    .sort();
  const notEnabled = rows
    .filter((row) => pin.triggers.includes(row.name) && row.enabled !== "O")
    .map((row) => `${row.name} (tgenabled ${row.enabled})`)
    .sort();

  if (unexpected.length === 0 && notEnabled.length === 0) return null;

  const parts: string[] = [];

  if (unexpected.length > 0) {
    parts.push(`unreviewed trigger(s) ${unexpected.join(", ")}`);
  }
  if (notEnabled.length > 0) {
    parts.push(`not firing under origin: ${notEnabled.join(", ")}`);
  }

  return `${pin.table} trigger set differs from the reviewed one: ${parts.join("; ")} (a later-ordered trigger can rewrite NEW after a pinned guard passed)`;
}

class RollbackProbe extends Error {}

/**
 * The behavioural half of the sql/358 pin (M-1 of the #1261 audit), narrowed
 * by sql/427: in ONE transaction that is always rolled back, seed a throwaway
 * tenant with one secret the role SHOULD see and eight it must not (an
 * unreferenced token, a WhatsApp connection token behind a publish-granted
 * account, a denied capability, a revoked account, a refresh token, a degraded
 * account, an expired grant, an Instagram account), `SET LOCAL ROLE
 * awcms_social_dispatch`, and require that exactly the first is visible.
 *
 * It needs a SUPERUSER connection (it assumes the role and seeds bots already
 * authorised to publish). A connection that is not one (the usual `awcms_app`
 * DATABASE_URL in production) skips it and says so: the exact expression pin
 * above is then the guard.
 */
export async function probeSocialDispatchSecretVisibility(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  // A superuser, not merely a member that may SET the role: the seed below
  // creates bots already authorised to publish, which the guard of sql/660
  // refuses for every role but a superuser (Issue #1712).
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeSocialDispatchSecretVisibility", { ran: false });

  let visible: string[] = [];
  let expected = "";
  // sql/775 (Issue #1147): the access token of a live, publish-granted
  // Instagram professional account is the third secret the role may see.
  let expectedInstagram = "";
  // sql/570 (Issue #1157): the bot token of a connected bot that authorises a
  // live Telegram channel is the second secret the role may see.
  let expectedBot = "";

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const secret = async (purpose: string): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
          VALUES (${tenant}, ${purpose}, 'v2:k1:AA:AA:AA', 'k1')
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };
      let seq = 0;
      const account = async (input: {
        provider: string;
        kind: string;
        status: string;
        purpose: string;
        capability: "granted" | "denied";
        grantState?: string;
        connectionPurpose?: "publishing" | "conversation";
      }): Promise<string> => {
        const secretId = await secret(input.purpose);
        const connection = (await tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, access_secret_id,
             purpose)
          VALUES (${tenant}, ${input.provider}, 'oauth2',
                  ${input.grantState ?? "active"}, ${secretId},
                  ${input.connectionPurpose ?? "publishing"})
          RETURNING id
        `) as { id: string }[];
        const created = (await tx`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, status, connection_id)
          VALUES (${tenant}, ${input.provider}, ${input.kind},
                  ${`probe-${(seq += 1)}`}, 'probe', 'oauth2', ${input.status},
                  ${connection[0]!.id})
          RETURNING id
        `) as { id: string }[];
        const granted = input.capability === "granted";

        await tx`
          INSERT INTO awcms_channel_account_capabilities
            (tenant_id, account_id, capability, state, evidence_kind,
             evidence_ref, matrix_version, verified_at)
          VALUES (${tenant}, ${created[0]!.id}, 'publish', ${input.capability},
                  ${granted ? "app_review_reference" : null},
                  ${granted ? "probe" : null}, 1, ${granted ? new Date() : null})
        `;

        return secretId;
      };

      expected = await account({
        provider: "facebook",
        kind: "page",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await secret("provider_access_token");
      await account({
        provider: "whatsapp_cloud",
        kind: "waba_phone_number",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "facebook",
        kind: "page",
        status: "connected",
        purpose: "provider_access_token",
        capability: "denied"
      });
      await account({
        provider: "facebook",
        kind: "page",
        status: "revoked",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "facebook",
        kind: "page",
        status: "connected",
        purpose: "provider_refresh_token",
        capability: "granted"
      });
      // The #1145 credential-path review, MEDIUM-1 + L3 (sql/427): a token the
      // adapter never decrypts is not visible either. A degraded account (the
      // provider just refused its token), an expired grant, and a social
      // provider with no admitted connector.
      await account({
        provider: "facebook",
        kind: "page",
        status: "degraded",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "facebook",
        kind: "page",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted",
        grantState: "expired"
      });
      await account({
        provider: "threads",
        kind: "profile",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "youtube",
        kind: "channel",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted"
      });

      // sql/775 (Issue #1147): Instagram is admitted exactly as Facebook is.
      // One live shape is visible; each negative differs from it in one
      // condition the policy decides (capability, status, grant state, purpose).
      expectedInstagram = await account({
        provider: "instagram",
        kind: "professional_account",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "instagram",
        kind: "professional_account",
        status: "connected",
        purpose: "provider_access_token",
        capability: "denied"
      });
      await account({
        provider: "instagram",
        kind: "professional_account",
        status: "revoked",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "instagram",
        kind: "professional_account",
        status: "degraded",
        purpose: "provider_access_token",
        capability: "granted"
      });
      await account({
        provider: "instagram",
        kind: "professional_account",
        status: "connected",
        purpose: "provider_access_token",
        capability: "granted",
        grantState: "expired"
      });
      await account({
        provider: "instagram",
        kind: "professional_account",
        status: "connected",
        purpose: "provider_refresh_token",
        capability: "granted"
      });

      // sql/1110 (ADR-0205): the token of a conversation connection is not the
      // publisher's, even when somebody recorded `publish` on its account.
      for (const [provider, kind] of [
        ["facebook", "page"],
        ["instagram", "professional_account"]
      ] as const) {
        await account({
          provider,
          kind,
          status: "connected",
          purpose: "provider_access_token",
          capability: "granted",
          connectionPurpose: "conversation"
        });
      }

      // sql/570: Telegram. One bot token is visible (a `connected` bot with a
      // live `pending` channel); every other shape is not.
      const bot = async (input: {
        purpose: string;
        botStatus: string;
        channelStatus: string | null;
        channelDeleted?: boolean;
        botDeleted?: boolean;
        botAuthMode?: string;
        /** The PARENT's provider and kind (default: a Telegram bot). */
        parent?: { provider: string; kind: string };
        /**
         * The CHILD's provider and kind (default: a Telegram channel). A child
         * row carries the marker too (`true`), so that a child of kind `bot` is
         * VISIBLE to the role (sql/661 shows a Telegram bot only when marked)
         * and the child-kind test is judged by the secret policy alone.
         */
        child?: { provider: string; kind: string };
        /**
         * Issue #1712: whether a person authorised the parent to publish (the
         * "may publish" marker, default true so each OTHER condition is tested
         * alone; the one negative that clears it is the marker's own).
         */
        authorized?: boolean;
      }): Promise<string> => {
        const secretId = await secret(input.purpose);
        const authorized = input.authorized ?? true;
        const botRow = (await tx`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, status, secret_id, deleted_at, publish_authorized,
             publish_authorized_at)
          VALUES (${tenant}, ${input.parent?.provider ?? "telegram"},
                  ${input.parent?.kind ?? "bot"}, ${`probe-${(seq += 1)}`},
                  'probe', ${input.botAuthMode ?? "bot_token"},
                  ${input.botDeleted ? "deleted" : input.botStatus}, ${secretId},
                  ${input.botDeleted ? new Date() : null}, ${authorized},
                  ${authorized ? new Date() : null})
          RETURNING id
        `) as { id: string }[];

        if (input.channelStatus !== null) {
          await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status, parent_account_id, deleted_at,
               publish_authorized, publish_authorized_at)
            VALUES (${tenant}, ${input.child?.provider ?? "telegram"},
                    ${input.child?.kind ?? "channel"}, ${`probe-${(seq += 1)}`},
                    'probe', 'bot_token',
                    ${input.channelDeleted ? "deleted" : input.channelStatus},
                    ${botRow[0]!.id},
                    ${input.channelDeleted ? new Date() : null}, true, now())
          `;
        }

        return secretId;
      };

      expectedBot = await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "pending"
      });
      // A bot that authorises no channel, a bot that is not connected, a
      // channel that is revoked, disabled or deleted, a bot that is deleted, a
      // bot whose secret is another purpose, and a non-bot-token bot.
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: null
      });
      // Issue #1712: the marker ALONE. A connected bot with a live pending
      // channel, in every way the legitimate one, that no person authorised to
      // publish: its token (possibly a conversation bot's) stays invisible.
      for (const channelStatus of ["pending", "connected", "degraded"]) {
        await bot({
          purpose: "bot_token",
          botStatus: "connected",
          channelStatus,
          authorized: false
        });
      }
      for (const botStatus of ["pending", "degraded", "revoked", "disabled"]) {
        await bot({
          purpose: "bot_token",
          botStatus,
          channelStatus: "connected"
        });
      }
      for (const channelStatus of ["revoked", "disabled"]) {
        await bot({
          purpose: "bot_token",
          botStatus: "connected",
          channelStatus
        });
      }
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        channelDeleted: true
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        botDeleted: true
      });
      await bot({
        purpose: "webhook_signing_secret",
        botStatus: "connected",
        channelStatus: "connected"
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        botAuthMode: "api_token"
      });
      // The BEHAVIOUR of each provider and kind test of the bot branch (a pin
      // alone passes a policy mutated in a way no fixture notices): a bot whose
      // only child is another kind (a second bot) or another provider (a
      // Facebook Page); a parent of another kind or another provider with a
      // live Telegram channel child.
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        child: { provider: "telegram", kind: "bot" }
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        child: { provider: "facebook", kind: "page" }
      });
      // The provider tests ALONE (the kind matches): a `channel` of another
      // provider under a Telegram bot, and a Telegram channel under a `bot` of
      // another provider.
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        child: { provider: "youtube", kind: "channel" }
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        parent: { provider: "facebook", kind: "bot" }
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        parent: { provider: "telegram", kind: "channel" }
      });
      await bot({
        purpose: "bot_token",
        botStatus: "connected",
        channelStatus: "connected",
        parent: { provider: "whatsapp_cloud", kind: "waba" }
      });

      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

      const rows = (await tx`
        SELECT id FROM awcms_channel_secrets
      `) as { id: string }[];

      visible = rows.map((row) => row.id);

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_social_dispatch visibility probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (
    visible.length !== 3 ||
    !visible.includes(expected) ||
    !visible.includes(expectedInstagram) ||
    !visible.includes(expectedBot)
  ) {
    return {
      ran: true,
      finding: `awcms_social_dispatch saw ${visible.length} secret(s) where exactly three were expected: the one live, publish-granted Facebook access token, the one live, publish-granted Instagram access token and the bot token of a connected, publish-authorised Telegram bot that authorises a live channel (the row policies admit WhatsApp, refresh, unreferenced, denied, revoked, degraded, expired-grant, unauthorised-bot or unadmitted-provider secrets, or hide the legitimate one)`
    };
  }

  return { ran: true };
}

/**
 * The behavioural half of the sql/570 pin of
 * `awcms_social_report_telegram_channel_check` (Issue #1157, security audit
 * LOW-1): in ONE transaction that is always rolled back, as the dispatcher's
 * role, prove the verdict function is closed (another tenant's argument 42501,
 * a foreign verdict 22023, a bot id and a channel of a bot that is not
 * connected `NOT_A_CHANNEL`), that `OK` connects a pending channel with a
 * granted `publish` capability but never overwrites an administrator's
 * `denied`, that a failing verdict degrades a connected channel exactly once
 * (`version + 1`, then `UNCHANGED`) and leaves a pending one alone, and that the
 * role still cannot write the account, health or capability rows around it.
 * Skipped (and says so) when the connection is not a superuser: it seeds bots
 * already authorised to publish, which sql/660 refuses for every other role.
 */
export async function probeSocialTelegramChannelCheck(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  // A superuser, as for the secret visibility probe: it seeds bots already
  // authorised to publish (sql/660 refuses that for every other role).
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeSocialTelegramChannelCheck", { ran: false });

  const failures: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, ${`probe-${id.slice(0, 8)}`})
        `;
      }

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      let seq = 0;
      const bot = async (status: string, authorized = true): Promise<string> =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status, publish_authorized, publish_authorized_at)
            VALUES (${tenant}, 'telegram', 'bot', ${`probe-${(seq += 1)}`},
                    'probe', 'bot_token', ${status}, ${authorized},
                    ${authorized ? new Date() : null})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const channel = async (parent: string): Promise<string> =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status, parent_account_id)
            VALUES (${tenant}, 'telegram', 'channel', ${`probe-${(seq += 1)}`},
                    'probe', 'bot_token', 'pending', ${parent})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const liveBot = await bot("connected");
      const idleBot = await bot("pending");
      // Issue #1712: connected, with a live pending channel, but never
      // authorised to publish by a person.
      const unmarkedBot = await bot("connected", false);
      const unmarkedChannel = await channel(unmarkedBot);
      const okChannel = await channel(liveBot);
      const deniedChannel = await channel(liveBot);
      const orphan = await channel(idleBot);
      const quietChannel = await channel(liveBot);

      await tx`
        INSERT INTO awcms_channel_account_capabilities
          (tenant_id, account_id, capability, state, matrix_version)
        VALUES (${tenant}, ${deniedChannel}, 'publish', 'denied', 1)
      `;

      const verdict = async (
        tenantArg: string,
        account: string,
        value: string
      ): Promise<string> =>
        (
          (await tx`
            SELECT awcms_social_report_telegram_channel_check(
              ${tenantArg}::uuid, ${account}::uuid, ${value}
            ) AS code
          `) as { code: string }[]
        )[0]!.code;
      /** The SQLSTATE of a refusal (or "allowed"), the statement undone either way. */
      const refusal = async (run: () => Promise<unknown>): Promise<string> => {
        try {
          await tx.savepoint(async () => {
            await run();
            throw new RollbackProbe();
          });
        } catch (error) {
          if (error instanceof RollbackProbe) return "allowed";

          return (error as { errno?: string }).errno ?? "error";
        }

        return "allowed";
      };
      const read = async (account: string) =>
        (
          (await tx`
            SELECT a.status, a.version, c.state AS capability
            FROM awcms_channel_accounts a
            LEFT JOIN awcms_channel_account_capabilities c
              ON c.tenant_id = a.tenant_id AND c.account_id = a.id
             AND c.capability = 'publish'
            WHERE a.id = ${account}
          `) as { status: string; version: number; capability: string | null }[]
        )[0]!;

      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

      const expect = (label: string, got: unknown, want: unknown) => {
        if (got !== want) failures.push(`${label} (got ${String(got)})`);
      };

      expect(
        "another tenant's argument is not refused with 42501",
        await refusal(() => verdict(other, okChannel, "OK")),
        "42501"
      );
      expect(
        "a foreign verdict is not refused with 22023",
        await refusal(() => verdict(tenant, okChannel, "MAYBE")),
        "22023"
      );
      expect(
        "a bot id is not NOT_A_CHANNEL",
        await verdict(tenant, liveBot, "OK"),
        "NOT_A_CHANNEL"
      );
      expect(
        "a channel of a bot that is not connected is not NOT_A_CHANNEL",
        await verdict(tenant, orphan, "OK"),
        "NOT_A_CHANNEL"
      );
      expect(
        "a channel of a connected bot that no person authorised to publish is not NOT_A_CHANNEL",
        await verdict(tenant, unmarkedChannel, "OK"),
        "NOT_A_CHANNEL"
      );

      // Issue #1712: the role sees the authorised bot and NOT the other, and
      // cannot write the marker (it holds no UPDATE on the account table).
      const visibleBots = (await tx`
        SELECT id FROM awcms_channel_accounts
        WHERE id IN (${liveBot}, ${unmarkedBot})
      `) as { id: string }[];

      expect(
        "the dispatcher does not see exactly the authorised bot",
        visibleBots.length === 1 && visibleBots[0]!.id === liveBot,
        true
      );
      expect(
        "the dispatcher could write the publish authorisation marker",
        await refusal(
          () =>
            tx`UPDATE awcms_channel_accounts SET publish_authorized = true, publish_authorized_at = now() WHERE id = ${unmarkedBot}`
        ),
        "42501"
      );

      // The role holds no write around the function.
      for (const [what, run] of [
        [
          "a direct account status write",
          () =>
            tx`UPDATE awcms_channel_accounts SET status = 'connected' WHERE id = ${okChannel}`
        ],
        [
          "a direct capability insert",
          () =>
            tx`INSERT INTO awcms_channel_account_capabilities (tenant_id, account_id, capability, state, evidence_kind, evidence_ref, matrix_version, verified_at) VALUES (${tenant}, ${orphan}, 'publish', 'granted', 'scope_list_hash', 'x', 1, now())`
        ],
        [
          "a direct health write",
          () =>
            tx`UPDATE awcms_channel_account_health SET state = 'ok' WHERE account_id = ${okChannel}`
        ]
      ] as const) {
        expect(`${what} is not refused`, await refusal(run), "42501");
      }

      expect(
        "OK on a pending channel is not CONNECTED",
        await verdict(tenant, okChannel, "OK"),
        "CONNECTED"
      );
      expect(
        "OK on an administrator's denied channel is not CONNECTED",
        await verdict(tenant, deniedChannel, "OK"),
        "CONNECTED"
      );
      const quietBefore = await (async () => {
        await tx.unsafe("RESET ROLE");

        const row = await read(quietChannel);

        await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

        return row;
      })();

      expect(
        "a failing verdict on a pending channel is not UNCHANGED",
        await verdict(tenant, quietChannel, "NOT_ADMIN"),
        "UNCHANGED"
      );

      await tx.unsafe("RESET ROLE");

      const connected = await read(okChannel);

      const quiet = await read(quietChannel);

      expect(
        "a failing verdict moved a pending channel",
        quiet.status,
        quietBefore.status
      );
      expect(
        "a failing verdict on a pending channel moved its version",
        quiet.version,
        quietBefore.version
      );
      expect("OK did not connect the channel", connected.status, "connected");
      expect(
        "a verdict moved a channel of an unauthorised bot",
        (await read(unmarkedChannel)).status,
        "pending"
      );
      expect(
        "OK did not record the publish capability",
        connected.capability,
        "granted"
      );
      expect(
        "an administrator's denied capability was overwritten",
        (await read(deniedChannel)).capability,
        "denied"
      );

      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);
      expect(
        "a failing verdict on a connected channel is not DEGRADED",
        await verdict(tenant, okChannel, "NOT_ADMIN"),
        "DEGRADED"
      );
      expect(
        "a second failing verdict is not UNCHANGED",
        await verdict(tenant, okChannel, "RIGHT_MISSING"),
        "UNCHANGED"
      );
      await tx.unsafe("RESET ROLE");

      const degraded = await read(okChannel);

      expect("the channel was not degraded", degraded.status, "degraded");

      // Issue #1712: nor can the owner of the definer functions write the
      // marker (its UPDATE list is status, status_reason, updated_at, version,
      // connected_at). Skipped on a connection that cannot assume that role.
      const canReport = (await tx`
        SELECT pg_has_role(current_user, ${SOCIAL_CREDENTIAL_REPORT_ROLE}, 'SET') AS can
      `) as { can: boolean }[];

      if (!canReport[0]?.can) {
        skipProbe(
          "probeSocialTelegramChannelCheck (credential-report owner half)",
          null
        );
      }

      if (canReport[0]?.can) {
        await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_CREDENTIAL_REPORT_ROLE}`);
        expect(
          "the verification function's owner could write the publish authorisation marker",
          await refusal(
            () =>
              tx`UPDATE awcms_channel_accounts SET publish_authorized = true, publish_authorized_at = now() WHERE id = ${unmarkedBot}`
          ),
          "42501"
        );
        await tx.unsafe("RESET ROLE");
      }
      expect(
        "the version did not move by exactly one",
        degraded.version,
        connected.version + 1
      );

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_social_report_telegram_channel_check probe could not run: ${errorMessage(error)}`
      };
    }
  }

  return failures.length === 0
    ? { ran: true }
    : {
        ran: true,
        finding: `awcms_social_report_telegram_channel_check does not behave as reviewed (sql/570): ${failures.join("; ")}`
      };
}

/**
 * The behavioural half of the sql/379 pins (Issue #1161, audit M-3 of PR
 * #1272). In ONE transaction that is always rolled back: seed a throwaway
 * tenant with four quarantined events whose `received_at` is back-dated (the
 * guard trigger would stamp `now()`, so triggers are suspended for the seed via
 * `session_replication_role`, superuser only), `SET LOCAL ROLE awcms_worker`,
 * try to delete each one in its own savepoint, and require that exactly the two
 * the retention rule allows are gone: a reviewed row of 100 days and a pending
 * row of 400 days; never a reviewed row of 10 days or a pending row of 100.
 *
 * Skipped (and said so) on a connection that is not a superuser or cannot
 * assume the worker role; the exact pins above are then the guard.
 */
export async function probeEmailProviderEventRetentionFloor(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeEmailProviderEventRetentionFloor", { ran: false });

  const expectedGone = new Set<string>();
  const gone = new Set<string>();

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const esp = (await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${tenant}, 'mailketing', 'esp_account', ${`probe-${code}`},
                'probe', 'api_token', 'connected')
        RETURNING id
      `) as { id: string }[];
      const subscription = crypto.randomUUID();

      await tx`
        INSERT INTO awcms_channel_webhook_subscriptions
          (id, tenant_id, account_id, provider, callback_token_hash,
           verification_mode, status)
        VALUES (${subscription}, ${tenant}, ${esp[0]!.id}, 'mailketing',
                ${`sha256:${"0".repeat(64)}`}, 'unauthenticated', 'active')
      `;

      await tx`SET LOCAL session_replication_role = replica`;

      const seed = async (
        reviewStatus: "pending" | "dismissed",
        ageDays: number,
        shouldGo: boolean
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_email_provider_events
            (tenant_id, subscription_id, esp_account_id, email_message_id,
             event_type, correlation, recipient_hash, recipient_masked,
             dedupe_key, review_status, reviewed_at, received_at)
          VALUES
            (${tenant}, ${subscription}, ${esp[0]!.id}, ${crypto.randomUUID()},
             'unsubscribe', 'recipient_only',
             ${crypto.randomUUID().replaceAll("-", "").repeat(2)}, 'p***',
             ${crypto.randomUUID().replaceAll("-", "").repeat(2)},
             ${reviewStatus},
             ${reviewStatus === "pending" ? null : new Date()},
             now() - make_interval(days => ${ageDays}))
          RETURNING id
        `) as { id: string }[];

        if (shouldGo) expectedGone.add(rows[0]!.id);

        return rows[0]!.id;
      };

      const ids = [
        await seed("dismissed", 10, false),
        await seed("dismissed", 100, true),
        await seed("pending", 100, false),
        await seed("pending", 400, true)
      ];

      await tx`SET LOCAL session_replication_role = origin`;
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      for (const id of ids) {
        try {
          await tx.savepoint(async (sp) => {
            const deleted = (await sp`
              DELETE FROM awcms_email_provider_events WHERE id = ${id}
              RETURNING id
            `) as { id: string }[];

            if (deleted.length > 0) gone.add(id);
          });
        } catch {
          // tx-swallow-ok: savepoint — the trigger refusing an ineligible row
          // rolls back to the savepoint only; the probe records "not gone".
        }
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_email_provider_events retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  const same =
    gone.size === expectedGone.size &&
    [...gone].every((id) => expectedGone.has(id));

  if (!same) {
    return {
      ran: true,
      finding: `awcms_worker deleted ${gone.size} of 4 probe rows from awcms_email_provider_events where exactly the 2 past their retention window were expected (the floor no longer protects young or pending quarantine rows, or the purge can no longer remove expired ones)`
    };
  }

  return { ran: true };
}

/**
 * The behavioural half of the sql/466 pins (Issue #1485). In ONE transaction
 * that is always rolled back: seed a throwaway tenant with follow-up tasks,
 * actions and notifications whose `terminal_at` is back-dated (the stamp
 * triggers would write `now()`, and the foreign keys would want parents, so
 * triggers are suspended for the seed via `session_replication_role`, superuser
 * only), `SET LOCAL ROLE awcms_worker`, try to delete each row in its own
 * savepoint, and require that exactly three go: the action and the settled
 * notification of a task closed 400 days ago, and that task, deleted after
 * them. Never a task closed 100 days ago, an open task of 400 days, a pending
 * or recently settled notification, a task one of those still hangs on, a childless
 * young or open task, or the children of a young task.
 *
 * Skipped (and said so) on a connection that is not a superuser or cannot
 * assume the worker role; the exact pins above are then the guard.
 */
export async function probeCrmFollowUpRetentionFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeCrmFollowUpRetentionFloors", { ran: false });

  const expectedGone = new Set<string>();
  const gone = new Set<string>();
  let seeded = 0;

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx`SET LOCAL session_replication_role = replica`;

      const task = async (
        status: "open" | "completed",
        ageDays: number
      ): Promise<string> => {
        const closed = status === "completed";
        const rows = (await tx`
          INSERT INTO awcms_crm_follow_up_tasks
            (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
             trigger_kind, title, status, assignee_mode, due_at, outcome,
             closed_at, terminal_at)
          VALUES
            (${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
             ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'lead_created',
             'probe', ${status}, 'lead_owner', now(),
             ${closed ? "other" : null},
             ${closed ? new Date() : null},
             ${closed ? tx`now() - make_interval(days => ${ageDays})` : null})
          RETURNING id
        `) as { id: string }[];

        seeded += 1;

        return rows[0]!.id;
      };

      const action = async (taskId: string): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_crm_follow_up_task_actions
            (tenant_id, task_id, action, to_status)
          VALUES (${tenant}, ${taskId}, 'created', 'open')
          RETURNING id
        `) as { id: string }[];

        seeded += 1;

        return rows[0]!.id;
      };

      const notification = async (
        taskId: string,
        kind: "assigned" | "due",
        settledDaysAgo: number | null
      ): Promise<string> => {
        const settled = settledDaysAgo !== null;
        const rows = (await tx`
          INSERT INTO awcms_crm_follow_up_notifications
            (tenant_id, task_id, kind, recipient_tenant_user_id, scheduled_at,
             status, settled_at, terminal_at)
          VALUES
            (${tenant}, ${taskId}, ${kind}, ${crypto.randomUUID()}, now(),
             ${settled ? "enqueued" : "pending"},
             ${settled ? new Date() : null},
             ${settled ? tx`now() - make_interval(days => ${settledDaysAgo})` : null})
          RETURNING id
        `) as { id: string }[];

        seeded += 1;

        return rows[0]!.id;
      };

      const oldTask = await task("completed", 400);
      const busyOldTask = await task("completed", 400);
      const youngTask = await task("completed", 100);
      const openTask = await task("open", 400);
      // Childless, so only the floor (not a foreign key) can keep them.
      const youngLoneTask = await task("completed", 100);
      const openLoneTask = await task("open", 400);
      const oldAction = await action(oldTask);
      const oldNotification = await notification(oldTask, "assigned", 400);
      const youngAction = await action(youngTask);
      const youngNotification = await notification(youngTask, "assigned", 400);
      const pendingNotification = await notification(openTask, "due", null);
      const recentNotification = await notification(busyOldTask, "due", 10);

      // The only three rows the retention rule lets go, children first.
      expectedGone.add(oldAction);
      expectedGone.add(oldNotification);
      expectedGone.add(oldTask);

      await tx`SET LOCAL session_replication_role = origin`;
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      const attempts: [string, string][] = [
        ["awcms_crm_follow_up_task_actions", youngAction],
        ["awcms_crm_follow_up_notifications", youngNotification],
        ["awcms_crm_follow_up_notifications", pendingNotification],
        ["awcms_crm_follow_up_notifications", recentNotification],
        ["awcms_crm_follow_up_tasks", youngTask],
        ["awcms_crm_follow_up_tasks", openTask],
        ["awcms_crm_follow_up_tasks", youngLoneTask],
        ["awcms_crm_follow_up_tasks", openLoneTask],
        // Old, but a recent notification still hangs on it (a foreign key).
        ["awcms_crm_follow_up_tasks", busyOldTask],
        ["awcms_crm_follow_up_task_actions", oldAction],
        ["awcms_crm_follow_up_notifications", oldNotification],
        ["awcms_crm_follow_up_tasks", oldTask]
      ];

      for (const [table, id] of attempts) {
        try {
          await tx.savepoint(async (savepoint) => {
            const deleted = (await savepoint.unsafe(
              `DELETE FROM ${table} WHERE id = $1 RETURNING id`,
              [id]
            )) as { id: string }[];

            if (deleted.length > 0) gone.add(id);
          });
        } catch {
          // tx-swallow-ok: savepoint — the trigger or policy refusing an
          // ineligible row rolls back to the savepoint only; the probe
          // records "not gone".
        }
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the crm_follow_up retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  const same =
    gone.size === expectedGone.size &&
    [...gone].every((id) => expectedGone.has(id));

  if (!same) {
    return {
      ran: true,
      finding: `awcms_worker deleted ${gone.size} of ${seeded} crm_follow_up probe rows where exactly ${expectedGone.size} past their retention window were expected (the floors no longer protect young, open or pending rows, or the purge can no longer remove expired ones)`
    };
  }

  return { ran: true };
}

/**
 * Issue #1833 (sql/860): a BEHAVIOURAL probe of the worker's DELETE on the four
 * "Kredensial sementara" tables, in a transaction that is always rolled back.
 * For each table it seeds, in a throwaway tenant, rows expired 45 days, 30 days
 * plus an hour, 30 days minus an hour, one day and not at all (plus, for
 * sessions, one revoked 45 days ago whose `expires_at` is still in the future),
 * and one 45-days-expired row in ANOTHER tenant. Then, as `awcms_worker` in the
 * first tenant, it issues the abusive statement the purge engine never would, an
 * unconditional `DELETE FROM <table>`, and requires that exactly the two rows
 * expired for more than 30 days (the POSITIVE CONTROL: a policy that blocks
 * everything fails) go and every other row stays, the other tenant's included.
 * It also requires that the worker holds no UPDATE on `expires_at` (the column
 * the floor rests on).
 *
 * Seeded with `session_replication_role = replica` so the parents (identity,
 * client, provider) need not exist; it is put back to `origin` before the role
 * switch, so the worker's own statements run with triggers and constraints on.
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeTemporaryCredentialRetentionFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeTemporaryCredentialRetentionFloors", { ran: false });

  const unexpected: string[] = [];
  // `$1` = tenant, `$2` = hours before now() at which the row expired (a
  // negative number is the future).
  const EXPIRES = "now() - make_interval(hours => $2::int)";
  const INSERTS: Record<string, string> = {
    awcms_sessions: `INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, ${EXPIRES}) RETURNING id`,
    awcms_mfa_challenges: `INSERT INTO awcms_mfa_challenges (tenant_id, identity_id, challenge_token_hash, expires_at)
      VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, ${EXPIRES}) RETURNING id`,
    awcms_session_handoff_codes: `INSERT INTO awcms_session_handoff_codes
        (tenant_id, client_id, code_hash, identity_id, assurance_level, redirect_uri,
         issued_by_session_id, created_at, expires_at)
      VALUES ($1, gen_random_uuid(),
        'ho-sha256:' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
        gen_random_uuid(), 'aal1', 'https://probe.example.test/cb', gen_random_uuid(),
        ${EXPIRES} - interval '30 seconds', ${EXPIRES}) RETURNING id`,
    awcms_oidc_auth_requests: `INSERT INTO awcms_oidc_auth_requests
        (tenant_id, provider_id, state_hash, nonce, code_verifier, purpose, expires_at)
      VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, 'n', 'v', 'login', ${EXPIRES}) RETURNING id`
  };

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();

      await tx.unsafe("SET LOCAL session_replication_role = replica");

      const seed = async (
        table: string,
        tenantId: string,
        hoursAgo: number
      ): Promise<string> => {
        const rows = (await tx.unsafe(INSERTS[table]!, [
          tenantId,
          hoursAgo
        ])) as { id: string }[];

        return rows[0]!.id;
      };

      const seeded = new Map<
        string,
        { due: string[]; kept: string[]; otherTenant: string }
      >();

      for (const table of TEMPORARY_CREDENTIAL_TABLES) {
        const due = [
          await seed(table, tenant, 24 * 45),
          await seed(table, tenant, 24 * 30 + 1)
        ];
        const kept = [
          await seed(table, tenant, 24 * 30 - 1),
          await seed(table, tenant, 24),
          await seed(table, tenant, -1)
        ];

        if (table === "awcms_sessions") {
          // Revoked long ago, not yet expired: the floor rests on expires_at.
          const rows = (await tx.unsafe(
            `INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at, revoked_at)
             VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text,
                     now() + interval '1 hour', now() - interval '45 days') RETURNING id`,
            [tenant]
          )) as { id: string }[];

          kept.push(rows[0]!.id);
        }

        seeded.set(table, {
          due,
          kept,
          otherTenant: await seed(table, other, 24 * 45)
        });
      }

      await tx.unsafe("SET LOCAL session_replication_role = origin");
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      for (const table of TEMPORARY_CREDENTIAL_TABLES) {
        const plan = seeded.get(table)!;
        let deleted: string[] = [];

        try {
          await tx.savepoint(async (savepoint) => {
            const rows = (await savepoint.unsafe(
              `DELETE FROM ${table} RETURNING id`
            )) as { id: string }[];

            deleted = rows.map((row) => row.id);
          });
        } catch (error) {
          // tx-swallow-ok: savepoint — a missing grant or a failing policy rolls
          // back to the savepoint only; the probe records the finding below.
          unexpected.push(
            `${table}: an unconditional DELETE as the worker failed (${errorMessage(error).slice(0, 120)}) instead of removing the rows expired for more than 30 days`
          );
          continue;
        }

        const leaked = [...plan.kept, plan.otherTenant].filter((id) =>
          deleted.includes(id)
        ).length;
        const missed = plan.due.filter((id) => !deleted.includes(id)).length;

        if (leaked > 0 || missed > 0) {
          unexpected.push(
            `${table}: the unconditional DELETE removed ${leaked} row(s) it must keep (expired for 30 days or less, not expired, or another tenant's) and left ${missed} of ${plan.due.length} row(s) expired for more than 30 days`
          );
        }

        // `WHERE false`: PostgreSQL checks the UPDATE privilege before it reads
        // a row, so this answers "may the worker write expires_at" without
        // touching one. It must NOT run against the seeded rows: a row inserted
        // earlier in this transaction has its foreign keys re-checked on any
        // UPDATE, and the replica-mode seed deliberately has no parents, so the
        // statement would be refused for that reason and a real grant would go
        // unnoticed.
        let moved = false;

        try {
          await tx.savepoint(async (savepoint) => {
            await savepoint.unsafe(
              `UPDATE ${table} SET expires_at = expires_at WHERE false`
            );
            moved = true;
          });
        } catch {
          // tx-swallow-ok: savepoint — the missing UPDATE grant refusing the
          // statement is the expected outcome; only a success is a finding.
          moved = false;
        }

        if (moved) {
          unexpected.push(
            `${table}: the worker holds UPDATE on expires_at, the column the 30-day floor rests on`
          );
        }
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the temporary-credential retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `awcms_worker does not behave as the temporary-credential retention floors require (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * Issue #1834 (sql/880, sql/881): the BEHAVIOUR of the 90-day anonymisation
 * sweep's clock and due-list, in a transaction that is always rolled back, with
 * real parents so the foreign keys are enforced as in production.
 *
 * It seeds, in a throwaway tenant, five accounts (inactive 91 days: the POSITIVE
 * CONTROL, the only one that may be due; inactive 89 days; active; the last
 * administrator, inactive 120 days; and one reactivated after 120 days) and one
 * account inactive for 100 days in ANOTHER tenant. As the superuser it requires
 * that an UPDATE which tries to back-date the clock of the 91-day account leaves
 * it where it was, and that the reactivated account has no clock. Then, as
 * `awcms_worker` in the throwaway tenant, it requires that the due-list is
 * exactly the 91-day account, that the proposer opens exactly one pending
 * request (and none on a second call), that asking about another tenant raises,
 * and that the worker holds no UPDATE on the membership.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeRetentionAnonymizationSweep(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeRetentionAnonymizationSweep", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;
      }

      const account = async (
        tenantId: string,
        label: string,
        inactiveDays?: number
      ): Promise<string> => {
        const profile = (await tx`
          INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
          VALUES (${tenantId}, 'person', ${label}) RETURNING id
        `) as { id: string }[];
        const identity = (await tx`
          INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
          VALUES (${tenantId}, ${profile[0]!.id}, ${`${label}-${crypto.randomUUID()}`}, 'x')
          RETURNING id
        `) as { id: string }[];
        const user = (await tx`
          INSERT INTO awcms_tenant_users (tenant_id, identity_id)
          VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
        `) as { id: string }[];
        const id = user[0]!.id;

        if (inactiveDays !== undefined) {
          // The trigger stamps "now"; back-dating is something only a
          // superuser with triggers off can do, which is the point.
          await tx`UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${id}`;
          await tx.unsafe("SET LOCAL session_replication_role = replica");
          await tx`
            UPDATE awcms_tenant_users
            SET deactivated_at = now() - make_interval(days => ${inactiveDays}::int)
            WHERE id = ${id}
          `;
          await tx.unsafe("SET LOCAL session_replication_role = origin");
        }

        return id;
      };

      const due = await account(tenant, "due", 91);
      await account(tenant, "young", 89);
      await account(tenant, "active");
      const lastAdmin = await account(tenant, "last-admin", 120);
      const returner = await account(tenant, "returner", 120);
      const foreign = await account(other, "foreign", 100);

      const role = (await tx`
        INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
        VALUES (${tenant}, 'owner', 'Owner', true) RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
        VALUES (${tenant}, 'tenant_user', ${lastAdmin}, ${role[0]!.id}, 'tenant', ${tenant})
      `;

      // The clock cannot be back-dated by a statement, and a reactivation clears it.
      const stamped = (await tx`
        SELECT deactivated_at FROM awcms_tenant_users WHERE id = ${due}
      `) as { deactivated_at: Date }[];

      await tx`
        UPDATE awcms_tenant_users
        SET deactivated_at = now() - interval '1000 days' WHERE id = ${due}
      `;

      const after = (await tx`
        SELECT deactivated_at FROM awcms_tenant_users WHERE id = ${due}
      `) as { deactivated_at: Date }[];

      if (
        stamped[0]!.deactivated_at.getTime() !==
        after[0]!.deactivated_at.getTime()
      ) {
        unexpected.push(
          "an UPDATE back-dated awcms_tenant_users.deactivated_at (the clock trigger no longer derives it from status)"
        );
      }

      await tx`UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${returner}`;

      const cleared = (await tx`
        SELECT deactivated_at FROM awcms_tenant_users WHERE id = ${returner}
      `) as { deactivated_at: Date | null }[];

      if (cleared[0]!.deactivated_at !== null) {
        unexpected.push(
          "a reactivation left a deactivation clock on awcms_tenant_users"
        );
      }

      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const listed = (await tx`
        SELECT tenant_user_id
        FROM awcms_retention_anonymization_eligible(${tenant}, NULL, true, 100)
      `) as { tenant_user_id: string }[];

      if (listed.length !== 1 || listed[0]!.tenant_user_id !== due) {
        unexpected.push(
          `the due-list is not exactly the one account inactive for 91 days (got ${listed.length}: it must exclude 89 days, an active account, the last administrator, a reactivated account and another tenant's)`
        );
      }

      const first = (await tx`
        SELECT awcms_propose_retention_anonymizations(${tenant}, 10) AS opened
      `) as { opened: number }[];
      const second = (await tx`
        SELECT awcms_propose_retention_anonymizations(${tenant}, 10) AS opened
      `) as { opened: number }[];

      if (Number(first[0]!.opened) !== 1 || Number(second[0]!.opened) !== 0) {
        unexpected.push(
          `the proposer opened ${first[0]!.opened} then ${second[0]!.opened} request(s); it must open exactly 1 and then 0`
        );
      }

      let crossTenantRefused = false;

      try {
        await tx.savepoint(async (savepoint) => {
          await savepoint`
            SELECT * FROM awcms_retention_anonymization_eligible(${other}, NULL, true, 10)
          `;
        });
      } catch {
        // tx-swallow-ok: savepoint — the refusal IS the expected outcome.
        crossTenantRefused = true;
      }

      if (!crossTenantRefused) {
        unexpected.push(
          "the due-list answered for a tenant other than the transaction's"
        );
      }

      let workerWrites = false;

      try {
        await tx.savepoint(async (savepoint) => {
          await savepoint.unsafe(
            "UPDATE awcms_tenant_users SET status = status WHERE false"
          );
          workerWrites = true;
        });
      } catch {
        // tx-swallow-ok: savepoint — the missing UPDATE grant refusing the
        // statement is the expected outcome; only a success is a finding.
        workerWrites = false;
      }

      if (workerWrites) {
        unexpected.push("the worker holds UPDATE on awcms_tenant_users");
      }

      await tx.unsafe("RESET ROLE");

      const requests = (await tx`
        SELECT subject_tenant_user_id, origin, scope, requested_by, status
        FROM awcms_subject_requests WHERE tenant_id = ${tenant}
      `) as {
        subject_tenant_user_id: string;
        origin: string;
        scope: string;
        requested_by: string | null;
        status: string;
      }[];

      if (
        requests.length !== 1 ||
        requests[0]!.subject_tenant_user_id !== due ||
        requests[0]!.origin !== "retention_sweep" ||
        requests[0]!.scope !== "account_class" ||
        requests[0]!.requested_by !== null ||
        requests[0]!.status !== "pending_approval"
      ) {
        unexpected.push(
          "the proposer's request is not a pending, maker-less account-class sweep request for the due account"
        );
      }

      const foreignRequests = (await tx`
        SELECT count(*)::int AS n FROM awcms_subject_requests
        WHERE subject_tenant_user_id = ${foreign}
      `) as { n: number }[];

      if (foreignRequests[0]!.n !== 0) {
        unexpected.push("the proposer opened a request in another tenant");
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the retention-anonymization probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `the 90-day anonymisation sweep does not behave as sql/880 and sql/881 require (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * sql/881: the owner role of the retention-proposal functions holds EXACTLY the
 * reviewed column privileges (`RETENTION_PROPOSER_COLUMN_GRANTS`), no table-level
 * privilege, and owns exactly the reviewed functions, so a function added to
 * it later (which would run with those reads and that INSERT) is a finding.
 * Returns the findings.
 */
export async function checkRetentionProposerPrivileges(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const held = await readColumnGrants(db, RETENTION_PROPOSER_ROLE);
  const tableLevel = await readTableGrants(db, RETENTION_PROPOSER_ROLE);

  if (tableLevel.length > 0) {
    findings.push(
      `${RETENTION_PROPOSER_ROLE} holds table-level privileges (${tableLevel.map((row) => `${row.privilege_type} on ${row.table_name}`).join(", ")}); every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    RETENTION_PROPOSER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns) {
        expected.add(`${privilege} ${table}.${column}`);
      }
    }
  }

  const actual = new Set(
    held.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${RETENTION_PROPOSER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${RETENTION_PROPOSER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  const owned = (await db`
    SELECT p.oid::regprocedure::text AS signature
    FROM pg_proc p
    WHERE p.proowner = to_regrole(${RETENTION_PROPOSER_ROLE})::oid
    ORDER BY 1
  `) as { signature: string }[];
  const reviewed = new Set(
    RETENTION_ANONYMIZATION_FUNCTIONS.map((pin) => pin.signature)
  );

  for (const row of owned) {
    if (!reviewed.has(row.signature)) {
      findings.push(
        `function ${row.signature} is owned by ${RETENTION_PROPOSER_ROLE} and is not a reviewed pin (it runs with that role's reads and INSERT)`
      );
    }
  }

  return findings;
}

/** sql/982 (Issue #1682, pattern of sql/303): the count-only dry-run read of the lead lifecycle descriptor, pinned exactly. */
export const CRM_LEADS_LIFECYCLE_COUNT_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_crm_leads_lifecycle_eligible_count(text,uuid,timestamptz)",
  owner: "awcms_crm_leads_lifecycle_counter",
  executors: [WORKER_ROLE],
  returns: "integer",
  body: "DECLARE v_count integer; BEGIN IF p_table = 'awcms_crm_leads' THEN SELECT count(*)::integer INTO v_count FROM awcms_crm_leads AS x WHERE x.tenant_id = p_tenant_id AND x.stage_entered_at < p_cutoff; ELSE RAISE EXCEPTION 'awcms_crm_leads_lifecycle_eligible_count: table is not one of this module''s lifecycle descriptors' USING ERRCODE = '22023'; END IF; RETURN v_count; END;"
};

/** sql/981 (Issue #1682): the owner of the two functions that sweep the leads past their retention window. */
export const CRM_LEAD_RETAINER_ROLE = "awcms_crm_lead_retainer";

/**
 * sql/981: "who is due" (read only, STABLE, a set) and the sweep (two counts,
 * VOLATILE). The sweep is executable by the worker alone; the due list by the
 * worker (the job and its dry run) and by the owner role itself (the sweep
 * calls it). Owned by the NOLOGIN role.
 */
export const CRM_LEAD_RETENTION_FUNCTIONS: readonly PinnedDefinerFunction[] = [
  {
    signature: "awcms_crm_lead_retention_due(uuid,integer)",
    owner: CRM_LEAD_RETAINER_ROLE,
    executors: [WORKER_ROLE, CRM_LEAD_RETAINER_ROLE],
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_unconverted integer; v_closed integer; v_text integer; BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not an -- empty answer that reads as \"nothing is due\". IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'lead retention is read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_limit IS NULL OR p_limit < 1 THEN p_limit := 1; ELSIF p_limit > 1000 THEN p_limit := 1000; END IF; -- A legal hold that reaches the class pauses all of it (fail closed). IF EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\\_leads.%') ) THEN RETURN; END IF; -- The tenant's windows, never longer than the platform's (the CHECKs say so -- too). No settings row, or a row never changed, is the platform limit. SELECT s.retention_unconverted_months, s.retention_closed_months, s.retention_converted_text_days INTO v_unconverted, v_closed, v_text FROM awcms_crm_leads_settings s WHERE s.tenant_id = p_tenant_id; v_unconverted := GREATEST(LEAST(COALESCE(v_unconverted, 12), 12), 1); v_closed := GREATEST(LEAST(COALESCE(v_closed, 6), 6), 1); v_text := GREATEST(LEAST(COALESCE(v_text, 90), 90), 7); RETURN QUERY ( SELECT 'anonymize'::text, l.id, l.stage_entered_at FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND ( ( l.stage_category IN ('new', 'working', 'qualified') AND l.stage_entered_at <= now() - make_interval(months => v_unconverted) ) OR ( l.stage_category IN ('lost', 'disqualified') AND l.stage_entered_at <= now() - make_interval(months => v_closed) ) ) ORDER BY l.stage_entered_at, l.id LIMIT p_limit ) UNION ALL ( -- A MERGED lead keeps its personal data like any other (merging a stale lead -- into a fresh one must not extend its retention). It is due on its OWN -- clock, once its merge can no longer be undone: the merge wrote the lead's -- `updated_at`, the undo window is at most 720 hours (sql/342 CHECK), so a -- lead not written for 30 days is past it. Any later write only delays. SELECT 'anonymize_merged'::text, l.id, l.stage_entered_at FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'merged' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.updated_at <= now() - interval '30 days' AND ( ( l.stage_category IN ('new', 'working', 'qualified') AND l.stage_entered_at <= now() - make_interval(months => v_unconverted) ) OR ( l.stage_category IN ('lost', 'disqualified') AND l.stage_entered_at <= now() - make_interval(months => v_closed) ) ) ORDER BY l.stage_entered_at, l.id LIMIT p_limit ) UNION ALL ( -- A converted lead is due only while some free text is left on it, so a -- lead already cleaned is never counted, never starves one that is not, -- and a note written after the first clean is caught by the next pass. SELECT 'erase_text'::text, l.id, l.stage_entered_at FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.stage_category = 'converted' AND l.stage_entered_at <= now() - make_interval(days => v_text) AND ( EXISTS ( SELECT 1 FROM awcms_crm_lead_transitions t WHERE t.tenant_id = l.tenant_id AND t.lead_id = l.id AND t.reason IS NOT NULL ) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_conversions c WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id AND c.note IS NOT NULL ) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_notes n WHERE n.tenant_id = l.tenant_id AND n.lead_id = l.id AND n.erased_at IS NULL ) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND l.id IN (m.survivor_lead_id, m.absorbed_lead_id) AND m.note IS NOT NULL ) ) ORDER BY l.stage_entered_at, l.id LIMIT p_limit ) UNION ALL ( -- The NAME and the CONTACT POINTS of a converted lead (Issue #2338). Off -- until the tenant sets a period, and never without a reported end of the -- relationship. No COALESCE and no GREATEST around the setting: either would -- turn \"off\" (NULL) into a number. Only once the text window has passed too, -- because the floors do not show the lead to this role before that. A -- REVOKED contact point still holds its value, so what counts is `erased_at`. SELECT 'erase_identity'::text, l.id, l.relationship_ended_at FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.status = 'open' AND NOT EXISTS ( SELECT 1 FROM awcms_profile_entity_links k JOIN awcms_processing_restrictions pr ON pr.tenant_id = k.tenant_id AND pr.profile_id = k.profile_id WHERE k.tenant_id = l.tenant_id AND k.module_key = 'crm_leads' AND k.entity_type = 'lead' AND ( k.entity_id IN (l.id, l.merged_into_lead_id) OR EXISTS ( SELECT 1 FROM awcms_crm_lead_merges m WHERE m.tenant_id = l.tenant_id AND m.survivor_lead_id = l.id AND m.absorbed_lead_id = k.entity_id AND m.reverted_at IS NULL ) ) AND pr.status IN ('requested', 'applied') ) AND l.stage_category = 'converted' AND l.stage_entered_at <= now() - make_interval(days => v_text) AND EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = l.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at <= now() - interval '30 days' AND l.relationship_end_recorded_at <= now() - interval '30 days' AND l.relationship_ended_at <= now() - make_interval(months => s.retention_converted_identity_months) ) AND ( l.display_name IS NOT NULL OR EXISTS ( SELECT 1 FROM awcms_crm_lead_contact_points c WHERE c.tenant_id = l.tenant_id AND c.lead_id = l.id AND c.erased_at IS NULL ) ) ORDER BY l.relationship_ended_at, l.id LIMIT p_limit ); END;"
  },
  {
    signature: "awcms_crm_lead_retention_held(uuid)",
    owner: CRM_LEAD_RETAINER_ROLE,
    executors: [WORKER_ROLE],
    returns: "boolean",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'lead retention is read only for the transaction tenant' USING ERRCODE = '42501'; END IF; RETURN EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\\_leads.%') ); END;"
  },
  {
    signature: "awcms_crm_lead_retention_sweep(uuid,integer)",
    owner: CRM_LEAD_RETAINER_ROLE,
    executors: [WORKER_ROLE],
    volatility: "v",
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_candidates uuid[]; v_text_candidates uuid[]; v_identity_candidates uuid[]; v_anonymize uuid[]; v_text uuid[]; v_identity uuid[]; v_anonymized integer := 0; v_texts integer := 0; v_merged integer := 0; v_identities integer := 0; BEGIN -- Only the transaction's own tenant, checked HERE and not left to the due -- function (see the profile sweep of sql/940 for why). IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'lead retention is applied only for the transaction tenant' USING ERRCODE = '42501'; END IF; -- The guard triggers of the lead tables include two DEFERRED constraint -- triggers; run them inside this function (as the owner role) and not at -- commit (as the worker, which holds no table privilege). SET CONSTRAINTS awcms_crm_leads_conversion_consistency, awcms_crm_lead_conversions_consistency IMMEDIATE; SELECT coalesce(array_agg(d.lead_id) FILTER (WHERE d.action IN ('anonymize', 'anonymize_merged')), '{}'), coalesce(array_agg(d.lead_id) FILTER (WHERE d.action = 'erase_text'), '{}'), coalesce(array_agg(d.lead_id) FILTER (WHERE d.action = 'erase_identity'), '{}') INTO v_candidates, v_text_candidates, v_identity_candidates FROM awcms_crm_lead_retention_due(p_tenant_id, p_limit) d; -- Lock the rows and re-check them: the SELECT ... FOR UPDATE goes through the -- UPDATE floor, so a lead that moved stage (or was anonymised by a person) -- since the list was read is no longer returned and nothing is erased for it. SELECT coalesce(array_agg(x.id), '{}'), count(*) FILTER (WHERE x.status = 'merged')::integer INTO v_anonymize, v_merged FROM ( SELECT l.id, l.status FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_candidates) AND l.status IN ('open', 'merged') AND l.stage_category <> 'converted' ORDER BY l.id FOR UPDATE ) x; SELECT coalesce(array_agg(x.id), '{}') INTO v_text FROM ( SELECT l.id FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_text_candidates) AND l.status = 'open' AND l.stage_category = 'converted' ORDER BY l.id FOR UPDATE ) x; -- The same lock for the name and the contact points, with the WHOLE condition -- repeated: a relationship reported as active again since the list was read is -- skipped here, instead of failing the pass at the floor. SELECT coalesce(array_agg(x.id), '{}') INTO v_identity FROM ( SELECT l.id FROM awcms_crm_leads l WHERE l.tenant_id = p_tenant_id AND l.id = ANY (v_identity_candidates) AND l.status = 'open' AND l.stage_category = 'converted' AND EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE s.tenant_id = l.tenant_id AND s.retention_converted_identity_months BETWEEN 1 AND 120 AND s.retention_converted_identity_changed_at <= now() - interval '30 days' AND l.relationship_end_recorded_at <= now() - interval '30 days' AND l.relationship_ended_at <= now() - make_interval(months => s.retention_converted_identity_months) ) ORDER BY l.id FOR UPDATE ) x; IF cardinality(v_identity) > 0 THEN UPDATE awcms_crm_lead_contact_points SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now() WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_identity) AND erased_at IS NULL; -- The lead stays open and converted: the stage, the conversion and every -- funnel fact are untouched. `identity_erased_at` says what happened. WITH done AS ( UPDATE awcms_crm_leads SET display_name = NULL, identity_erased_at = now(), version = version + 1, updated_at = now(), updated_by = NULL WHERE tenant_id = p_tenant_id AND id = ANY (v_identity) RETURNING 1 ) SELECT count(*)::integer INTO v_identities FROM done; END IF; IF cardinality(v_anonymize) > 0 THEN UPDATE awcms_crm_lead_contact_points SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now() WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize) AND erased_at IS NULL; -- The contact link is revoked (no person revokes it: `revoked_by` stays -- NULL, which sql/980 allows for this one code) and its reference erased. UPDATE awcms_contact_link_evidence SET contact_ref = NULL, erased_at = now(), revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, 'lead_anonymized') WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize) AND erased_at IS NULL; UPDATE awcms_crm_lead_extensions SET value_text = NULL, value_number = NULL, value_date = NULL, value_boolean = NULL, updated_at = now(), updated_by = NULL WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize) AND num_nonnulls(value_text, value_number, value_date, value_boolean) > 0; END IF; IF cardinality(v_text) > 0 THEN UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'retention_sweep' WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_text) AND erased_at IS NULL; END IF; IF cardinality(v_anonymize) + cardinality(v_text) > 0 THEN UPDATE awcms_crm_lead_transitions SET reason = NULL WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize || v_text) AND reason IS NOT NULL; UPDATE awcms_crm_lead_conversions SET note = NULL WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize || v_text) AND note IS NOT NULL; UPDATE awcms_crm_lead_merges SET note = NULL WHERE tenant_id = p_tenant_id AND (survivor_lead_id = ANY (v_anonymize || v_text) OR absorbed_lead_id = ANY (v_anonymize || v_text)) AND note IS NOT NULL; END IF; IF cardinality(v_anonymize) > 0 THEN -- A merged lead keeps its pointer only while it is `merged`; an erased lead -- is never a rollback target (as in the person's own erasure). WITH done AS ( UPDATE awcms_crm_leads SET display_name = NULL, status = 'anonymized', merged_into_lead_id = NULL, anonymized_at = now(), version = version + 1, updated_at = now(), updated_by = NULL WHERE tenant_id = p_tenant_id AND id = ANY (v_anonymize) AND status IN ('open', 'merged') RETURNING 1 ) SELECT count(*)::integer INTO v_anonymized FROM done; -- AFTER the lead says `anonymized`: the milestone guard (sql/821) and the -- floor of the notes allow these changes only for an anonymised lead. UPDATE awcms_crm_lead_notes SET body = NULL, erased_at = now(), erase_reason = 'lead_anonymized' WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize) AND erased_at IS NULL; UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL WHERE tenant_id = p_tenant_id AND lead_id = ANY (v_anonymize) AND evidence_ref IS NOT NULL; END IF; v_texts := cardinality(v_text); -- A hold placed by another session while this pass ran makes the floors refuse -- the writes that came after it: the pass would then have erased the contact -- points of a lead it did not anonymise. Roll the whole transaction back -- (serialization_failure) rather than commit half an erasure; with a hold -- present from the start the due list is empty and nothing reaches here. IF cardinality(v_candidates) + cardinality(v_text_candidates) + cardinality(v_identity_candidates) > 0 AND EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE h.tenant_id = p_tenant_id AND h.status = 'active' AND (h.descriptor_key IS NULL OR h.descriptor_key LIKE 'crm\\_leads.%') ) THEN RAISE EXCEPTION 'a legal hold appeared while the lead retention pass ran' USING ERRCODE = '40001'; END IF; SET CONSTRAINTS awcms_crm_leads_conversion_consistency, awcms_crm_lead_conversions_consistency DEFERRED; RETURN QUERY SELECT v_anonymized, v_texts, v_merged, v_identities; END;"
  }
];

/**
 * sql/981: the eighteen RESTRICTIVE floors that bound the owner role in the
 * database, each pinned to its EXACT canonical expression. The SELECT floor of
 * `awcms_crm_leads` rests on `stage_entered_at`, which the role cannot write,
 * and on the tenant's windows, which it cannot write either, each capped at the
 * platform limit; every child floor is "my lead is visible to this role". The
 * UPDATE floors add the legal hold and the VALUES the role may write (the
 * erasure values, `now()` stamps, and which lead class each kind of erasure
 * belongs to: a converted lead's own row is never writable).
 */
export const CRM_LEAD_RETAINER_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_contact_link_evidence",
    policy: "awcms_contact_link_evidence_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_contact_link_evidence.tenant_id) AND (l.id = awcms_contact_link_evidence.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_contact_link_evidence.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((contact_ref IS NULL) AND (erased_at = now()) AND (revoked_at IS NOT NULL) AND ((revoked_by IS NOT NULL) OR (revoked_at = now())) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_contact_link_evidence.tenant_id) AND (l.id = awcms_contact_link_evidence.lead_id) AND (l.stage_category <> 'converted'::text)))))"
  },
  {
    table: "awcms_contact_link_evidence",
    policy: "awcms_contact_link_evidence_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_contact_link_evidence.tenant_id) AND (l.id = awcms_contact_link_evidence.lead_id))))"
  },
  {
    table: "awcms_crm_lead_contact_points",
    policy: "awcms_crm_lead_contact_points_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (l.id = awcms_crm_lead_contact_points.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((value_encrypted IS NULL) AND (value_hash IS NULL) AND (value_masked IS NULL) AND (erased_at = now()) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (l.id = awcms_crm_lead_contact_points.lead_id) AND ((l.stage_category <> 'converted'::text) OR ((l.status = 'open'::text) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE ((s.tenant_id = l.tenant_id) AND ((s.retention_converted_identity_months >= 1) AND (s.retention_converted_identity_months <= 120)) AND (s.retention_converted_identity_changed_at <= (now() - '30 days'::interval)) AND (l.relationship_end_recorded_at <= (now() - '30 days'::interval)) AND (l.relationship_ended_at <= (now() - make_interval(months => s.retention_converted_identity_months))))))))))))"
  },
  {
    table: "awcms_crm_lead_contact_points",
    policy: "awcms_crm_lead_contact_points_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_contact_points.tenant_id) AND (l.id = awcms_crm_lead_contact_points.lead_id))))"
  },
  {
    table: "awcms_crm_lead_conversions",
    policy: "awcms_crm_lead_conversions_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_conversions.tenant_id) AND (l.id = awcms_crm_lead_conversions.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_conversions.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((note IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_conversions.tenant_id) AND (l.id = awcms_crm_lead_conversions.lead_id)))))"
  },
  {
    table: "awcms_crm_lead_conversions",
    policy: "awcms_crm_lead_conversions_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_conversions.tenant_id) AND (l.id = awcms_crm_lead_conversions.lead_id))))"
  },
  {
    table: "awcms_crm_lead_extensions",
    policy: "awcms_crm_lead_extensions_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_extensions.tenant_id) AND (l.id = awcms_crm_lead_extensions.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_extensions.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((value_text IS NULL) AND (value_number IS NULL) AND (value_date IS NULL) AND (value_boolean IS NULL) AND (updated_at = now()) AND (updated_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_extensions.tenant_id) AND (l.id = awcms_crm_lead_extensions.lead_id) AND (l.stage_category <> 'converted'::text)))))"
  },
  {
    table: "awcms_crm_lead_extensions",
    policy: "awcms_crm_lead_extensions_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_extensions.tenant_id) AND (l.id = awcms_crm_lead_extensions.lead_id))))"
  },
  {
    table: "awcms_crm_lead_merges",
    policy: "awcms_crm_lead_merges_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_merges.tenant_id) AND (l.id = ANY (ARRAY[awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id]))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_merges.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((note IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_merges.tenant_id) AND (l.id = ANY (ARRAY[awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id]))))))"
  },
  {
    table: "awcms_crm_lead_merges",
    policy: "awcms_crm_lead_merges_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_merges.tenant_id) AND (l.id = ANY (ARRAY[awcms_crm_lead_merges.survivor_lead_id, awcms_crm_lead_merges.absorbed_lead_id])))))"
  },
  {
    table: "awcms_crm_lead_milestones",
    policy: "awcms_crm_lead_milestones_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_milestones.tenant_id) AND (l.id = awcms_crm_lead_milestones.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_milestones.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((evidence_ref IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_milestones.tenant_id) AND (l.id = awcms_crm_lead_milestones.lead_id) AND (l.status = 'anonymized'::text)))))"
  },
  {
    table: "awcms_crm_lead_milestones",
    policy: "awcms_crm_lead_milestones_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_milestones.tenant_id) AND (l.id = awcms_crm_lead_milestones.lead_id))))"
  },
  {
    table: "awcms_crm_lead_notes",
    policy: "awcms_crm_lead_notes_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_notes.tenant_id) AND (l.id = awcms_crm_lead_notes.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_notes.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((body IS NULL) AND (erased_at = now()) AND (erased_by IS NULL) AND (((erase_reason = 'lead_anonymized'::text) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_notes.tenant_id) AND (l.id = awcms_crm_lead_notes.lead_id) AND (l.status = 'anonymized'::text))))) OR ((erase_reason = 'retention_sweep'::text) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_notes.tenant_id) AND (l.id = awcms_crm_lead_notes.lead_id) AND (l.stage_category = 'converted'::text)))))))"
  },
  {
    table: "awcms_crm_lead_notes",
    policy: "awcms_crm_lead_notes_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_notes.tenant_id) AND (l.id = awcms_crm_lead_notes.lead_id))))"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_transitions.tenant_id) AND (l.id = awcms_crm_lead_transitions.lead_id)))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_lead_transitions.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "((reason IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_transitions.tenant_id) AND (l.id = awcms_crm_lead_transitions.lead_id)))))"
  },
  {
    table: "awcms_crm_lead_transitions",
    policy: "awcms_crm_lead_transitions_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(EXISTS ( SELECT 1 FROM awcms_crm_leads l WHERE ((l.tenant_id = awcms_crm_lead_transitions.tenant_id) AND (l.id = awcms_crm_lead_transitions.lead_id))))"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_retainer_floor_update",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "w",
    expression:
      "((((status = 'open'::text) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 12), 12), 1))))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 6), 6), 1))))) OR ((stage_category = 'converted'::text) AND (stage_entered_at <= (now() - make_interval(days => GREATEST(LEAST(COALESCE(( SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 90), 90), 7))))))) OR ((status = 'merged'::text) AND (updated_at <= (now() - '30 days'::interval)) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 12), 12), 1))))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 6), 6), 1)))))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_crm_leads.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'crm\\_leads.%'::text)))))))",
    withCheck:
      "(((status = 'anonymized'::text) AND (display_name IS NULL) AND (merged_into_lead_id IS NULL) AND (anonymized_at = now()) AND (updated_at = now()) AND (updated_by IS NULL) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 12), 12), 1))))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 6), 6), 1))))))) OR ((status = 'open'::text) AND (stage_category = 'converted'::text) AND (display_name IS NULL) AND (merged_into_lead_id IS NULL) AND (anonymized_at IS NULL) AND (identity_erased_at = now()) AND (updated_at = now()) AND (updated_by IS NULL) AND (EXISTS ( SELECT 1 FROM awcms_crm_leads_settings s WHERE ((s.tenant_id = awcms_crm_leads.tenant_id) AND ((s.retention_converted_identity_months >= 1) AND (s.retention_converted_identity_months <= 120)) AND (s.retention_converted_identity_changed_at <= (now() - '30 days'::interval)) AND (awcms_crm_leads.relationship_end_recorded_at <= (now() - '30 days'::interval)) AND (awcms_crm_leads.relationship_ended_at <= (now() - make_interval(months => s.retention_converted_identity_months))))))))"
  },
  {
    table: "awcms_crm_leads",
    policy: "awcms_crm_leads_retainer_floor_select",
    role: CRM_LEAD_RETAINER_ROLE,
    command: "r",
    expression:
      "(((status = ANY (ARRAY['open'::text, 'anonymized'::text])) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 12), 12), 1))))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 6), 6), 1))))) OR ((stage_category = 'converted'::text) AND (stage_entered_at <= (now() - make_interval(days => GREATEST(LEAST(COALESCE(( SELECT s.retention_converted_text_days FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 90), 90), 7))))))) OR ((status = 'merged'::text) AND (updated_at <= (now() - '30 days'::interval)) AND (((stage_category = ANY (ARRAY['new'::text, 'working'::text, 'qualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_unconverted_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 12), 12), 1))))) OR ((stage_category = ANY (ARRAY['lost'::text, 'disqualified'::text])) AND (stage_entered_at <= (now() - make_interval(months => GREATEST(LEAST(COALESCE(( SELECT s.retention_closed_months FROM awcms_crm_leads_settings s WHERE (s.tenant_id = awcms_crm_leads.tenant_id)), 6), 6), 1))))))))"
  }
];

/**
 * sql/1008 (Issue #2338): the only writers of the two stamps a converted lead's
 * erasure waits 30 days on, whoever writes the row. Without them a caller could
 * backdate a report or a setting and the name would go at the next daily pass.
 */
export const CRM_LEAD_RELATIONSHIP_END_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_crm_leads",
    trigger: "awcms_crm_leads_relationship_end_stamp",
    fn: "awcms_crm_leads_relationship_end_stamp",
    body: "BEGIN IF NEW.stage_category <> 'converted' OR NEW.status = 'anonymized' THEN -- A report is about a live conversion. After a reversal the next conversion -- starts with none, and an anonymised lead carries no reference. NEW.relationship_ended_at := NULL; NEW.relationship_end_change_ref := NULL; NEW.relationship_end_occurred_at := NULL; END IF; IF NEW.relationship_ended_at IS NULL THEN NEW.relationship_end_recorded_at := NULL; NEW.identity_erased_at := NULL; ELSIF TG_OP = 'INSERT' OR OLD.relationship_ended_at IS DISTINCT FROM NEW.relationship_ended_at THEN NEW.relationship_end_recorded_at := now(); ELSE NEW.relationship_end_recorded_at := OLD.relationship_end_recorded_at; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_crm_leads_settings",
    trigger: "awcms_crm_leads_settings_identity_stamp",
    fn: "awcms_crm_leads_settings_identity_stamp",
    body: "BEGIN IF NEW.retention_converted_identity_months IS NULL THEN NEW.retention_converted_identity_changed_at := NULL; ELSIF TG_OP = 'INSERT' OR OLD.retention_converted_identity_months IS NULL OR NEW.retention_converted_identity_months < OLD.retention_converted_identity_months THEN NEW.retention_converted_identity_changed_at := now(); ELSE -- Unchanged or longer: nothing becomes due sooner. NEW.retention_converted_identity_changed_at := OLD.retention_converted_identity_changed_at; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/981: every privilege the owner role holds, EXACTLY. All column-scoped, no
 * table-level grant, and UPDATE only on the columns an erasure overwrites: never
 * `stage_entered_at`, `stage_category`, `deleted_at`, a reported end of the
 * relationship (sql/1008), a settings column or a legal hold, never DELETE. A function body that is ever edited to reach further
 * still cannot, because the role cannot.
 */
export const CRM_LEAD_RETAINER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<"SELECT" | "UPDATE", readonly string[]>>>
> = {
  // sql/1311 (Issue #2463): the link from a lead to a person, and whether that
  // person is restricted. No note and no reason.
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"],
    UPDATE: []
  },
  awcms_profile_entity_links: {
    SELECT: [
      "entity_id",
      "entity_type",
      "module_key",
      "profile_id",
      "tenant_id"
    ],
    UPDATE: []
  },
  awcms_contact_link_evidence: {
    SELECT: [
      "contact_ref",
      "erased_at",
      "id",
      "lead_id",
      "revoke_reason",
      "revoked_at",
      "revoked_by",
      "tenant_id"
    ],
    UPDATE: ["contact_ref", "erased_at", "revoke_reason", "revoked_at"]
  },
  awcms_crm_lead_contact_points: {
    SELECT: [
      "erased_at",
      "id",
      "lead_id",
      "tenant_id",
      "value_encrypted",
      "value_hash",
      "value_masked"
    ],
    UPDATE: ["erased_at", "value_encrypted", "value_hash", "value_masked"]
  },
  awcms_crm_lead_conversions: {
    SELECT: ["id", "lead_id", "note", "reversed_at", "tenant_id"],
    UPDATE: ["note"]
  },
  awcms_crm_lead_extensions: {
    SELECT: [
      "id",
      "lead_id",
      "tenant_id",
      "updated_at",
      "updated_by",
      "value_boolean",
      "value_date",
      "value_number",
      "value_text"
    ],
    UPDATE: [
      "updated_at",
      "updated_by",
      "value_boolean",
      "value_date",
      "value_number",
      "value_text"
    ]
  },
  // sql/1321 (Issue #2463): `reverted_at`, so only a live merge holds.
  awcms_crm_lead_merges: {
    SELECT: [
      "absorbed_lead_id",
      "id",
      "note",
      "reverted_at",
      "survivor_lead_id",
      "tenant_id"
    ],
    UPDATE: ["note"]
  },
  awcms_crm_lead_milestones: {
    SELECT: ["evidence_ref", "id", "lead_id", "tenant_id"],
    UPDATE: ["evidence_ref"]
  },
  awcms_crm_lead_notes: {
    SELECT: [
      "body",
      "erase_reason",
      "erased_at",
      "erased_by",
      "id",
      "lead_id",
      "tenant_id"
    ],
    UPDATE: ["body", "erase_reason", "erased_at"]
  },
  awcms_crm_lead_transitions: {
    SELECT: ["id", "lead_id", "reason", "tenant_id"],
    UPDATE: ["reason"]
  },
  awcms_crm_leads: {
    SELECT: [
      "anonymized_at",
      "display_name",
      "external_customer_ref",
      "id",
      "identity_erased_at",
      "merged_into_lead_id",
      "relationship_end_recorded_at",
      "relationship_ended_at",
      "stage_category",
      "stage_entered_at",
      "status",
      "tenant_id",
      "updated_at",
      "updated_by",
      "version"
    ],
    UPDATE: [
      "anonymized_at",
      "display_name",
      "identity_erased_at",
      "merged_into_lead_id",
      "status",
      "updated_at",
      "updated_by",
      "version"
    ]
  },
  awcms_crm_leads_settings: {
    SELECT: [
      "retention_closed_months",
      "retention_converted_identity_changed_at",
      "retention_converted_identity_months",
      "retention_converted_text_days",
      "retention_unconverted_months",
      "tenant_id"
    ],
    UPDATE: []
  },
  awcms_crm_pipeline_stages: {
    SELECT: ["category", "revision_id", "stage_key", "tenant_id"],
    UPDATE: []
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"],
    UPDATE: []
  }
};

/**
 * sql/981: the owner role of the sweeping functions holds EXACTLY the reviewed
 * column privileges (`CRM_LEAD_RETAINER_COLUMN_GRANTS`), no table-level
 * privilege, no `UPDATE` on the clock, the stage or the settings, is reached only
 * by the reviewed RESTRICTIVE floors, and owns exactly the two reviewed
 * functions (so a function added to it later, which would run with those reads
 * and writes, is a finding). Every foreign key to `awcms_crm_leads` must be in
 * the lead referrer registry, so a table added later cannot be left behind by the
 * sweep without a decision. Returns the findings.
 */
export async function checkCrmLeadRetainerPrivileges(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const held = await readColumnGrants(db, CRM_LEAD_RETAINER_ROLE);
  const tableLevel = await readTableGrants(db, CRM_LEAD_RETAINER_ROLE);

  if (tableLevel.length > 0) {
    findings.push(
      `${CRM_LEAD_RETAINER_ROLE} holds table-level privileges (${tableLevel.map((row) => `${row.privilege_type} on ${row.table_name}`).join(", ")}); every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    CRM_LEAD_RETAINER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns) {
        expected.add(`${privilege} ${table}.${column}`);
      }
    }
  }

  const actual = new Set(
    held.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${CRM_LEAD_RETAINER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${CRM_LEAD_RETAINER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  // The floors only NARROW what a PERMISSIVE policy allows. A PERMISSIVE policy
  // added for this role (or one that names it among others) is a way to widen,
  // so every policy that reaches the role must be one of the pinned ones.
  const reached = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${CRM_LEAD_RETAINER_ROLE})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string; permissive: boolean }[];
  const pinnedPolicies = new Set(
    CRM_LEAD_RETAINER_FLOOR_POLICIES.map((pin) => pin.policy)
  );

  for (const row of reached) {
    if (row.permissive || !pinnedPolicies.has(row.policy)) {
      findings.push(
        `${row.table_name} policy ${row.policy} names ${CRM_LEAD_RETAINER_ROLE} and is ${row.permissive ? "PERMISSIVE" : "not a reviewed floor"} (the reviewed floors are the eighteen RESTRICTIVE policies of sql/981)`
      );
    }
  }

  // LOW-7 of the audit of PR #1874: the floors narrow a PERMISSIVE policy, so a
  // PERMISSIVE policy that reaches the role on any table it touches and is
  // wider than the tenant isolation widens the role. Every PERMISSIVE policy on
  // those tables that applies to the role (named, or TO PUBLIC) must be the
  // table's own tenant isolation, exactly.
  const permissive = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polcmd::text AS command,
           pg_get_expr(p.polqual, p.polrelid) AS expression
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE p.polpermissive
      AND c.relname = ANY (${db.array(Object.keys(CRM_LEAD_RETAINER_COLUMN_GRANTS), "text")})
      AND (
        0::oid = ANY (p.polroles)
        OR to_regrole(${CRM_LEAD_RETAINER_ROLE})::oid = ANY (p.polroles)
      )
  `) as {
    table_name: string;
    policy: string;
    command: string;
    expression: string | null;
  }[];

  for (const row of permissive) {
    if (
      row.policy !== `${row.table_name}_tenant_isolation` ||
      row.command !== "*" ||
      !CANONICAL_TENANT_ISOLATION_EXPRESSIONS.includes(
        normalizePolicyExpression(row.expression ?? "")
      )
    ) {
      findings.push(
        `${row.table_name} has a PERMISSIVE policy ${row.policy} that reaches ${CRM_LEAD_RETAINER_ROLE} and is not the table's tenant isolation exactly; the sweep role's floors only narrow, so this widens it`
      );
    }
  }

  // The referrer registry against the catalogue: a foreign key to
  // awcms_crm_leads that is not registered would be left behind by the sweep.
  const fks = (await db`
    SELECT DISTINCT conrelid::regclass::text AS table_name
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = to_regclass('awcms_crm_leads')
  `) as { table_name: string }[];
  const known = new Set(LEAD_REFERRERS.map((row) => row.table));

  for (const row of fks) {
    if (!known.has(row.table_name)) {
      findings.push(
        `${row.table_name} has a foreign key to awcms_crm_leads that is not in the lead referrer registry (src/modules/crm-leads/domain/lead-retention-referrers.ts): the retention sweep would leave its rows behind when it anonymises a lead`
      );
    }
  }

  const owned = (await db`
    SELECT p.oid::regprocedure::text AS signature
    FROM pg_proc p
    WHERE p.proowner = to_regrole(${CRM_LEAD_RETAINER_ROLE})::oid
    ORDER BY 1
  `) as { signature: string }[];
  const reviewed = new Set(
    CRM_LEAD_RETENTION_FUNCTIONS.map((pin) => pin.signature)
  );

  for (const row of owned) {
    if (!reviewed.has(row.signature)) {
      findings.push(
        `function ${row.signature} is owned by ${CRM_LEAD_RETAINER_ROLE} and is not a reviewed pin (it runs with that role's reads and UPDATEs)`
      );
    }
  }

  return findings;
}

/**
 * The worker's privileges on the lead tables (Issue #1682, with the central
 * O2 grants of Issue #1485): it holds NO write privilege of any kind on any of
 * them, and its read privileges are EXACTLY the central `WORKER_COLUMN_GRANTS`
 * SELECT columns (derived from that source, not copied): none at all on a table
 * the central list does not name. Its only way to change a lead is EXECUTE on
 * the sweep function.
 */
export async function checkCrmLeadWorkerGrants(db: Bun.SQL): Promise<string[]> {
  const findings: string[] = [];
  const tables = Object.keys(CRM_LEAD_RETAINER_COLUMN_GRANTS).filter(
    (table) =>
      table.startsWith("awcms_crm_lead") ||
      table === "awcms_contact_link_evidence"
  );
  const columnPrivileges = (await readColumnGrants(db, WORKER_ROLE)).filter(
    (row) => tables.includes(row.table_name)
  );
  const tablePrivileges = (await readTableGrants(db, WORKER_ROLE)).filter(
    (row) => tables.includes(row.table_name)
  );

  for (const row of tablePrivileges) {
    findings.push(
      `${WORKER_ROLE} holds a table-level ${row.privilege_type} on ${row.table_name}; its reads of the lead tables are column-scoped (WORKER_COLUMN_GRANTS) and it never writes them`
    );
  }

  const actual = new Set<string>();

  for (const row of columnPrivileges) {
    if (row.privilege_type !== "SELECT") {
      findings.push(
        `${WORKER_ROLE} holds ${row.privilege_type} on ${row.table_name}.${row.column_name}; it may only read the lead tables, through its central column grants`
      );
    } else {
      actual.add(`${row.table_name}.${row.column_name}`);
    }
  }

  const expected = new Set<string>();

  for (const table of tables) {
    for (const column of WORKER_COLUMN_GRANTS[table]?.SELECT ?? []) {
      expected.add(`${table}.${column}`);
    }
  }

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${WORKER_ROLE} can read ${grant}, which is not in its central WORKER_COLUMN_GRANTS`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(`${WORKER_ROLE} lost the central read grant on ${grant}`);
    }
  }

  return findings;
}

/**
 * The behavioural half of the sql/981 pins (Issue #1682). In ONE transaction that
 * is always rolled back, in a throwaway tenant (and a second one):
 *
 *   - seed a `lost` lead closed 7 months ago (the POSITIVE CONTROL: with a
 *     contact point, a note, a transition reason and a milestone reference),
 *     one closed 5 months ago, an unconverted one 13 months old, one converted
 *     100 days ago with a conversion note, and a due lead of ANOTHER tenant;
 *   - AS THE OWNER ROLE (`SET LOCAL ROLE awcms_crm_lead_retainer`): it sees the
 *     due leads and the converted one and nothing of the young one or the other
 *     tenant, an UPDATE of a young lead's reason touches nothing, a rewritten
 *     name and a move of the clock are refused;
 *   - AS `awcms_worker`: it holds no privilege on the lead table, with an active
 *     legal hold nothing is due and nothing is erased, a tenant other than the
 *     transaction's is refused, and after the hold is released the sweep
 *     reports (2, 2, 1) and then (0, 0, 0): anonymised, texts, identities;
 *   - sql/1008, Issue #2338: a second converted lead whose relationship was
 *     reported as ended 13 months ago, under a period of 12 months, loses its
 *     name and contact point and stays open (the positive control), and the
 *     owner role is refused the same erasure on the first converted lead, which
 *     has no such report;
 *   - afterwards exactly the two due leads are anonymised, the first converted
 *     lead is open with its text erased and its name kept, and the young and
 *     foreign leads are untouched.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeCrmLeadRetention(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) return skipProbe("probeCrmLeadRetention", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const staff: Record<string, string> = {};
      const pipes: Record<string, { pipeline: string; revision: string }> = {};

      await tx`SET LOCAL session_replication_role = replica`;

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;

        const profile = (await tx`
          INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
          VALUES (${id}, 'person', 'probe staff') RETURNING id
        `) as { id: string }[];
        const identity = (await tx`
          INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
          VALUES (${id}, ${profile[0]!.id}, ${`probe-${crypto.randomUUID()}`}, 'x')
          RETURNING id
        `) as { id: string }[];
        const user = (await tx`
          INSERT INTO awcms_tenant_users (tenant_id, identity_id)
          VALUES (${id}, ${identity[0]!.id}) RETURNING id
        `) as { id: string }[];

        staff[id] = user[0]!.id;

        const pipeline = (await tx`
          INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
          VALUES (${id}, 'probe', 'probe', 1) RETURNING id
        `) as { id: string }[];
        const revision = (await tx`
          INSERT INTO awcms_crm_pipeline_revisions
            (tenant_id, pipeline_id, revision_number, initial_stage_key,
             definition_hash, published_by)
          VALUES (${id}, ${pipeline[0]!.id}, 1, 'working', ${"0".repeat(64)}, ${staff[id]!})
          RETURNING id
        `) as { id: string }[];
        let position = 0;

        for (const category of ["working", "lost", "converted"]) {
          position += 1;
          await tx`
            INSERT INTO awcms_crm_pipeline_stages
              (tenant_id, revision_id, stage_key, name, position, category)
            VALUES (${id}, ${revision[0]!.id}, ${category}, ${category}, ${position}, ${category})
          `;
        }

        pipes[id] = { pipeline: pipeline[0]!.id, revision: revision[0]!.id };
      }

      const seed = async (
        tenantId: string,
        category: string,
        age: string
      ): Promise<{ lead: string; transition: string; conversion?: string }> => {
        const { pipeline, revision } = pipes[tenantId]!;
        const lead = (await tx`
          INSERT INTO awcms_crm_leads
            (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
             stage_entered_at, display_name, external_customer_ref)
          VALUES (${tenantId}, ${pipeline}, ${revision}, ${category}, ${category},
                  now() - ${age}::interval, 'probe prospect',
                  ${category === "converted" ? "probe-customer" : null})
          RETURNING id
        `) as { id: string }[];
        const id = lead[0]!.id;

        await tx`
          INSERT INTO awcms_crm_lead_contact_points
            (tenant_id, lead_id, kind, value_encrypted, value_hash, value_masked)
          VALUES (${tenantId}, ${id}, 'email', 'enc', ${`h1:${"a".repeat(64)}`}, 'p***')
        `;

        const transition = (await tx`
          INSERT INTO awcms_crm_lead_transitions
            (tenant_id, lead_id, sequence, kind, pipeline_id, revision_id,
             from_stage_key, from_category, to_stage_key, to_category, reason, occurred_at)
          VALUES (${tenantId}, ${id}, 2, 'moved', ${pipeline}, ${revision},
                  'working', 'working', ${category}, ${category}, 'probe reason', now())
          RETURNING id
        `) as { id: string }[];

        await tx`
          INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body)
          VALUES (${tenantId}, ${id}, 'probe note')
        `;

        let conversion: string | undefined;

        if (category === "converted") {
          const rows = (await tx`
            INSERT INTO awcms_crm_lead_conversions
              (tenant_id, lead_id, mode, external_customer_ref, evidence_ref, note,
               occurred_at, recorded_by)
            VALUES (${tenantId}, ${id}, 'authority_confirmed', 'probe-customer',
                    ${`probe-${crypto.randomUUID()}`}, 'probe conversion note', now(),
                    ${staff[tenantId]!})
            RETURNING id
          `) as { id: string }[];

          conversion = rows[0]!.id;
        }

        return { lead: id, transition: transition[0]!.id, conversion };
      };

      const due = await seed(tenant, "lost", "7 months");
      const young = await seed(tenant, "lost", "5 months");
      const unconverted = await seed(tenant, "working", "13 months");
      const converted = await seed(tenant, "converted", "100 days");
      const formerCustomer = await seed(tenant, "converted", "14 months");
      const foreign = await seed(other, "lost", "7 months");

      await tx`
        UPDATE awcms_crm_leads
        SET relationship_ended_at = now() - interval '13 months',
            relationship_end_recorded_at = now() - interval '31 days',
            relationship_end_change_ref = 'probe',
            relationship_end_occurred_at = now() - interval '13 months'
        WHERE id = ${formerCustomer.lead}
      `;
      await tx`
        INSERT INTO awcms_crm_leads_settings
          (tenant_id, retention_converted_identity_months,
           retention_converted_identity_changed_at)
        VALUES (${tenant}, 12, now() - interval '31 days')
      `;
      await tx`SET LOCAL session_replication_role = origin`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      // 1. The owner role's own view and its floors.
      await tx.unsafe(`SET LOCAL ROLE ${CRM_LEAD_RETAINER_ROLE}`);

      const seen = (
        (await tx`SELECT id FROM awcms_crm_leads`) as { id: string }[]
      ).map((row) => row.id);
      const wantSeen = [
        due.lead,
        unconverted.lead,
        converted.lead,
        formerCustomer.lead
      ].sort();

      if (
        seen.length !== wantSeen.length ||
        [...seen].sort().some((id, index) => id !== wantSeen[index])
      ) {
        unexpected.push(
          `the owner role sees ${seen.length} lead(s), not exactly the four past their window`
        );
      }

      const touchedYoung = (await tx.savepoint(
        (sp) =>
          sp`UPDATE awcms_crm_lead_transitions SET reason = NULL
             WHERE id = ${young.transition} RETURNING id`
      )) as unknown[];

      if (touchedYoung.length !== 0) {
        unexpected.push(
          "the owner role could erase the reason of a lead inside its window"
        );
      }

      for (const statement of [
        () =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_leads SET display_name = 'rewritten',
                   status = 'anonymized', anonymized_at = now(), updated_at = now()
                 WHERE id = ${due.lead}`
          ),
        () =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_leads SET stage_entered_at = now()
                 WHERE id = ${due.lead}`
          ),
        () =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_leads SET display_name = NULL, status = 'anonymized',
                   anonymized_at = now(), updated_at = now()
                 WHERE id = ${converted.lead}`
          ),
        () =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_leads SET display_name = NULL,
                   identity_erased_at = now(), updated_at = now(), updated_by = NULL
                 WHERE id = ${converted.lead}`
          ),
        () =>
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_crm_lead_contact_points
                 SET value_encrypted = NULL, value_hash = NULL,
                     value_masked = NULL, erased_at = now()
                 WHERE lead_id = ${converted.lead}`
          )
      ]) {
        let refused = false;

        try {
          await statement();
        } catch {
          refused = true;
        }

        if (!refused) {
          unexpected.push(
            "the owner role performed a write its floors or grants must refuse (a rewritten name, a move of the clock, or a converted lead's own row)"
          );
        }
      }

      await tx.unsafe("RESET ROLE");

      // 2. The worker: no table privilege, the hold, the tenant guard, the counts.
      const worker = (await tx`
        SELECT 1 AS ok FROM pg_roles WHERE rolname = 'awcms_worker'
      `) as unknown[];

      if (worker.length > 0) {
        await tx.unsafe("SET LOCAL ROLE awcms_worker");

        // The worker's reads of the lead tables are the central column grants
        // (WORKER_COLUMN_GRANTS, ADR-0187 O2: id, tenant, status, soft-delete
        // stamp of a lead) and nothing wider, and it writes none of them.
        for (const statement of [
          () =>
            tx.savepoint(
              (sp) => sp`SELECT display_name FROM awcms_crm_leads LIMIT 1`
            ),
          () =>
            tx.savepoint(
              (sp) => sp`SELECT stage_entered_at FROM awcms_crm_leads LIMIT 1`
            ),
          () =>
            tx.savepoint(
              (sp) => sp`UPDATE awcms_crm_leads SET status = status`
            ),
          () =>
            tx.savepoint((sp) => sp`SELECT 1 FROM awcms_crm_lead_notes LIMIT 1`)
        ]) {
          let allowed = false;

          try {
            await statement();
            allowed = true;
          } catch {
            // expected
          }

          if (allowed) {
            unexpected.push(
              "awcms_worker can read a lead column beyond its central grants, write a lead table, or read the notes"
            );
          }
        }

        let crossTenant = false;

        try {
          await tx.savepoint(
            (sp) =>
              sp`SELECT * FROM awcms_crm_lead_retention_sweep(${other}, 10)`
          );
          crossTenant = true;
        } catch {
          // expected: a tenant other than the transaction's is an error
        }

        if (crossTenant) {
          unexpected.push(
            "the sweep accepted a tenant other than the transaction's"
          );
        }

        await tx.unsafe("RESET ROLE");

        // An active legal hold on a crm_leads descriptor pauses everything.
        await tx`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
          VALUES (${tenant}, 'crm_leads.leads', 'probe', 'probe hold reason', 'probe-1', ${staff[tenant]!})
        `;
        await tx.unsafe("SET LOCAL ROLE awcms_worker");

        const held = (await tx`
          SELECT leads_anonymized AS a, converted_texts_erased AS t,
                 converted_identities_erased AS i
          FROM awcms_crm_lead_retention_sweep(${tenant}, 10)
        `) as { a: number; t: number; i: number }[];

        if (
          Number(held[0]!.a) + Number(held[0]!.t) + Number(held[0]!.i) !==
          0
        ) {
          unexpected.push(
            "the sweep erased something under an active legal hold"
          );
        }

        await tx.unsafe("RESET ROLE");
        await tx`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_at = now(), released_by = requested_by,
              release_reason = 'probe over'
          WHERE tenant_id = ${tenant}
        `;
        await tx.unsafe("SET LOCAL ROLE awcms_worker");

        const first = (await tx`
          SELECT leads_anonymized AS a, converted_texts_erased AS t,
                 converted_identities_erased AS i
          FROM awcms_crm_lead_retention_sweep(${tenant}, 10)
        `) as { a: number; t: number; i: number }[];
        const second = (await tx`
          SELECT leads_anonymized AS a, converted_texts_erased AS t,
                 converted_identities_erased AS i
          FROM awcms_crm_lead_retention_sweep(${tenant}, 10)
        `) as { a: number; t: number; i: number }[];

        if (
          Number(first[0]!.a) !== 2 ||
          Number(first[0]!.t) !== 2 ||
          Number(first[0]!.i) !== 1 ||
          Number(second[0]!.a) !== 0 ||
          Number(second[0]!.t) !== 0 ||
          Number(second[0]!.i) !== 0
        ) {
          unexpected.push(
            `the sweep reported (${first[0]!.a}, ${first[0]!.t}, ${first[0]!.i}) then (${second[0]!.a}, ${second[0]!.t}, ${second[0]!.i}); it must report (2, 2, 1) and then (0, 0, 0)`
          );
        }

        await tx.unsafe("RESET ROLE");
      }

      // 3. Only the due rows changed.
      const states = (await tx`
        SELECT id, status, display_name FROM awcms_crm_leads
        WHERE id IN (${due.lead}, ${young.lead}, ${unconverted.lead}, ${converted.lead}, ${foreign.lead})
      `) as { id: string; status: string; display_name: string | null }[];
      const byId = new Map(states.map((row) => [row.id, row]));
      const anonymised = states
        .filter((row) => row.status === "anonymized")
        .map((row) => row.id)
        .sort();
      const want = [due.lead, unconverted.lead].sort();

      if (
        worker.length > 0 &&
        (anonymised.length !== want.length ||
          anonymised.some((id, index) => id !== want[index]))
      ) {
        unexpected.push(
          `${anonymised.length} lead(s) were anonymised; exactly the two past their window must be`
        );
      }

      const keptConverted = byId.get(converted.lead);

      if (
        keptConverted?.status !== "open" ||
        keptConverted.display_name !== "probe prospect"
      ) {
        unexpected.push("a converted lead was anonymised or lost its name");
      }

      if (worker.length > 0) {
        const conversionNote = (await tx`
          SELECT note FROM awcms_crm_lead_conversions WHERE id = ${converted.conversion!}
        `) as { note: string | null }[];

        if (conversionNote[0]!.note !== null) {
          unexpected.push("the free text of a converted lead was not erased");
        }

        const former = (await tx`
          SELECT l.status, l.display_name,
                 l.identity_erased_at IS NOT NULL AS marked,
                 (SELECT count(*)::int FROM awcms_crm_lead_contact_points c
                  WHERE c.lead_id = l.id AND c.value_encrypted IS NOT NULL) AS contacts
          FROM awcms_crm_leads l WHERE l.id = ${formerCustomer.lead}
        `) as {
          status: string;
          display_name: string | null;
          marked: boolean;
          contacts: number;
        }[];

        if (
          former[0]?.status !== "open" ||
          former[0].display_name !== null ||
          !former[0].marked ||
          former[0].contacts !== 0
        ) {
          unexpected.push(
            "the name or a contact point of a converted lead past its period was not erased, or the lead did not stay open"
          );
        }
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the lead retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `the autonomous lead retention sweep does not behave as sql/981 and sql/1008 require (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * sql/940: the owner role of the anonymising functions holds EXACTLY the
 * reviewed column privileges (`PROFILE_ANONYMIZER_COLUMN_GRANTS`), no
 * table-level privilege, no `UPDATE` on `deleted_at`, and owns exactly the two
 * reviewed functions, so a function added to it later (which would run with
 * those reads and writes) is a finding. Returns the findings.
 */
export async function checkProfileAnonymizerPrivileges(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const held = await readColumnGrants(db, PROFILE_ANONYMIZER_ROLE);
  const tableLevel = await readTableGrants(db, PROFILE_ANONYMIZER_ROLE);

  if (tableLevel.length > 0) {
    findings.push(
      `${PROFILE_ANONYMIZER_ROLE} holds table-level privileges (${tableLevel.map((row) => `${row.privilege_type} on ${row.table_name}`).join(", ")}); every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    PROFILE_ANONYMIZER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns) {
        expected.add(`${privilege} ${table}.${column}`);
      }
    }
  }

  const actual = new Set(
    held.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${PROFILE_ANONYMIZER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${PROFILE_ANONYMIZER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  // The RESTRICTIVE floors only NARROW what a PERMISSIVE policy allows. A
  // PERMISSIVE policy added for this role (or one that names it among others)
  // is a way to widen, so every policy that reaches the role must be one of the
  // pinned ones.
  const reached = (await db`
    SELECT c.relname AS table_name, p.polname AS policy, p.polpermissive AS permissive
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${PROFILE_ANONYMIZER_ROLE})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string; permissive: boolean }[];
  const pinnedPolicies = new Set(
    RETAINED_PROFILE_FLOOR_POLICIES.map((pin) => pin.policy)
  );

  for (const row of reached) {
    if (row.permissive || !pinnedPolicies.has(row.policy)) {
      findings.push(
        `${row.table_name} policy ${row.policy} names ${PROFILE_ANONYMIZER_ROLE} and is ${row.permissive ? "PERMISSIVE" : "not a reviewed floor"} (the reviewed floors are the pinned RESTRICTIVE policies; anything else can widen the role)`
      );
    }
  }

  // The referrer registry against the catalogue: a foreign key to
  // awcms_profiles that is neither a registered referrer nor reasoned away
  // would let a profile that table points at be anonymised.
  const fks = (await db`
    SELECT DISTINCT conrelid::regclass::text AS table_name
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = to_regclass('awcms_profiles')
  `) as { table_name: string }[];
  const knownReferrers = new Set([
    ...PROFILE_REFERRERS.map((row) => row.table),
    ...PROFILE_REFERRER_EXEMPTIONS.map((row) => row.table)
  ]);

  for (const row of fks) {
    if (!knownReferrers.has(row.table_name)) {
      findings.push(
        `${row.table_name} has a foreign key to awcms_profiles that is not in the retained-profile referrer registry (src/modules/data-lifecycle/domain/retained-profile-referrers.ts): the autonomous anonymisation would not know it keeps a profile`
      );
    }
  }

  const owned = (await db`
    SELECT p.oid::regprocedure::text AS signature
    FROM pg_proc p
    WHERE p.proowner = to_regrole(${PROFILE_ANONYMIZER_ROLE})::oid
    ORDER BY 1
  `) as { signature: string }[];
  const reviewed = new Set(
    RETAINED_PROFILE_FUNCTIONS.map((pin) => pin.signature)
  );

  for (const row of owned) {
    if (!reviewed.has(row.signature)) {
      findings.push(
        `function ${row.signature} is owned by ${PROFILE_ANONYMIZER_ROLE} and is not a reviewed pin (it runs with that role's reads and UPDATEs)`
      );
    }
  }

  return findings;
}

/**
 * The behavioural half of the sql/940 pins (Issue #1843). In ONE transaction
 * that is always rolled back, in a throwaway tenant (and a second one):
 *
 *   - seed a profile deleted 91 days ago with one identifier (the POSITIVE
 *     CONTROL: the only profile and the only identifier that may be due), one
 *     deleted 89 days ago, a live one, one deleted 100 days ago that an account
 *     refers to, and one deleted 100 days ago in ANOTHER tenant;
 *   - AS THE OWNER ROLE (`SET LOCAL ROLE awcms_profile_anonymizer`): it sees
 *     only the due profile, an UPDATE of the 89-day profile touches nothing, an
 *     UPDATE of `deleted_at` and a write of a name other than the sentinel are
 *     refused;
 *   - AS `awcms_worker`: with an active legal hold the due list is empty and
 *     nothing is anonymised, the worker holds no UPDATE on either table, a
 *     tenant other than the transaction's is refused, and after the hold is
 *     released the due list is exactly the 91-day profile and its identifier,
 *     the anonymiser reports (1, 1) and then (0, 0);
 *   - afterwards only the 91-day profile and its identifier are overwritten.
 *
 * Returns `{ ran: false }` when the checking connection is not a superuser.
 */
export async function probeRetainedProfileAnonymization(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeRetainedProfileAnonymization", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const id of [tenant, other]) {
        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${`probe-${id.slice(0, 8)}`}, 'probe')
        `;
      }

      const profile = async (
        tenantId: string,
        label: string,
        deletedDays?: number
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_profiles
            (tenant_id, profile_type, display_name, legal_name, deleted_at)
          VALUES (${tenantId}, 'person', ${`Probe ${label}`}, ${`Legal ${label}`},
                  ${
                    deletedDays === undefined
                      ? null
                      : tx`now() - make_interval(days => ${deletedDays}::int)`
                  })
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };

      const identifier = async (
        tenantId: string,
        profileId: string,
        label: string
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_profile_identifiers
            (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value)
          VALUES (${tenantId}, ${profileId}, 'email', ${`${label}@example.test`},
                  ${`hash-${label}-${crypto.randomUUID()}`}, ${`${label[0]}***`})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };

      const due = await profile(tenant, "due", 91);
      const dueMail = await identifier(tenant, due, "due");
      const young = await profile(tenant, "young", 89);
      const youngMail = await identifier(tenant, young, "young");
      const live = await profile(tenant, "live");
      const owned = await profile(tenant, "owned", 100);
      const ownedMail = await identifier(tenant, owned, "owned");
      const foreign = await profile(other, "foreign", 100);
      const foreignMail = await identifier(other, foreign, "foreign");

      await tx`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenant}, ${owned}, ${`probe-${crypto.randomUUID()}`}, 'x')
      `;

      // Past 90 days and unowned by an account, but a live entity link still
      // points at it: it must not be due, and the floor must refuse it.
      const referenced = await profile(tenant, "referenced", 100);
      const referencedMail = await identifier(tenant, referenced, "referenced");

      await tx`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id)
        VALUES (${tenant}, ${referenced}, 'probe', 'probe', ${crypto.randomUUID()})
      `;

      const staffProfile = await profile(tenant, "staff");
      const staffIdentity = (await tx`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenant}, ${staffProfile}, ${`probe-${crypto.randomUUID()}`}, 'x')
        RETURNING id
      `) as { id: string }[];
      const staff = (await tx`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${tenant}, ${staffIdentity[0]!.id}) RETURNING id
      `) as { id: string }[];

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const attempt = async (
        run: (savepoint: Bun.SQL) => Promise<unknown>
      ): Promise<boolean> => {
        try {
          await tx.savepoint(async (savepoint) => {
            await run(savepoint);
          });

          return true;
        } catch {
          // tx-swallow-ok: savepoint — the refusal IS the expected outcome;
          // only a success is a finding.
          return false;
        }
      };

      // 0. Without its notices (sql/1191) nothing is erased, whoever asks.
      await tx.unsafe(`SET LOCAL ROLE ${PROFILE_ANONYMIZER_ROLE}`);

      const untold = (await tx`
        UPDATE awcms_profiles
        SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
        WHERE id = ${due} RETURNING id
      `) as unknown[];

      if (untold.length !== 0) {
        unexpected.push(
          "the owner role erased a profile whose person was not told (the notice floor of sql/1191 no longer holds)"
        );
      }

      await tx.unsafe("RESET ROLE");
      await tx`
        INSERT INTO awcms_data_lifecycle_erasure_notices
          (tenant_id, profile_id, episode_started_at, before_outcome,
           before_recorded_at, after_outcome, after_recorded_at)
        SELECT tenant_id, id, deleted_at, 'no_address', now(), 'no_address', now()
        FROM awcms_profiles
        WHERE tenant_id IN (${tenant}, ${other}) AND deleted_at IS NOT NULL
      `;

      // 1. The floors, AS THE OWNER ROLE.
      await tx.unsafe(`SET LOCAL ROLE ${PROFILE_ANONYMIZER_ROLE}`);

      const seen = (await tx`SELECT id FROM awcms_profiles`) as {
        id: string;
      }[];

      if (seen.length !== 3 || !seen.some((row) => row.id === due)) {
        unexpected.push(
          `the owner role sees ${seen.length} profile(s) of the throwaway tenant; it must see exactly the 91-day profile and the two 100-day ones (an account refers to one, an entity link to the other; all past the SELECT floor), never the 89-day or live one`
        );
      }

      const refused = (await tx`
        UPDATE awcms_profiles
        SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
        WHERE id IN (${owned}, ${referenced}) RETURNING id
      `) as unknown[];

      if (refused.length !== 0) {
        unexpected.push(
          "the owner role updated a profile an account or a live referrer still points at (the UPDATE floor no longer excludes referenced profiles)"
        );
      }

      const touched = (await tx`
        UPDATE awcms_profiles
        SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
        WHERE id IN (${young}, ${live}) RETURNING id
      `) as unknown[];

      if (touched.length !== 0) {
        unexpected.push(
          "the owner role updated a profile deleted for less than 90 days or a live one (the RESTRICTIVE floor no longer bounds it)"
        );
      }

      if (
        await attempt(
          (sp) =>
            sp`UPDATE awcms_profiles SET deleted_at = now() - interval '1000 days' WHERE id = ${due}`
        )
      ) {
        unexpected.push("the owner role can move awcms_profiles.deleted_at");
      }

      if (
        await attempt(
          (sp) =>
            sp`UPDATE awcms_profiles SET display_name = 'Someone Else', legal_name = '[erased]', updated_at = now() WHERE id = ${due}`
        )
      ) {
        unexpected.push(
          "the owner role wrote a profile name other than the erasure sentinel"
        );
      }

      // In one savepoint with the erasure of its profile: an identifier is never first.
      if (
        await attempt(async (sp) => {
          await sp`UPDATE awcms_profiles SET display_name = '[erased]', legal_name = '[erased]', updated_at = now() WHERE id = ${due}`;
          await sp`UPDATE awcms_profile_identifiers SET normalized_value = 'x@y.z', value_hash = '[erased]:00000000-0000-0000-0000-000000000000', masked_value = '[erased]', value_encrypted = '[erased]', value_hash_keyed = '[erased]:00000000-0000-0000-0000-000000000000', updated_at = now() WHERE id = ${dueMail}`;
        })
      ) {
        unexpected.push(
          "the owner role wrote an identifier value other than the erasure sentinel"
        );
      }

      await tx.unsafe("RESET ROLE");

      // 2. AS THE WORKER.
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      if (
        await attempt(
          (sp) =>
            sp`UPDATE awcms_profiles SET display_name = display_name WHERE false`
        )
      ) {
        unexpected.push("the worker holds UPDATE on awcms_profiles");
      }

      if (
        await attempt(
          (sp) =>
            sp`UPDATE awcms_profile_identifiers SET masked_value = masked_value WHERE false`
        )
      ) {
        unexpected.push("the worker holds UPDATE on awcms_profile_identifiers");
      }

      if (
        await attempt(
          (sp) =>
            sp`SELECT * FROM awcms_retained_profile_eligible(${other}, 10)`
        )
      ) {
        unexpected.push(
          "the due list answered for a tenant other than the transaction's"
        );
      }

      if (
        await attempt(
          (sp) =>
            sp`SELECT * FROM awcms_anonymize_retained_profiles(${other}, 10)`
        )
      ) {
        unexpected.push(
          "the anonymiser ran for a tenant other than the transaction's"
        );
      }

      await tx.unsafe("RESET ROLE");

      // 3. A legal hold on the class pauses all of it.
      await tx`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
        VALUES (${tenant}, 'profile_identity.profiles', 'probe', 'probe hold for the readiness check', 'probe-1', ${staff[0]!.id})
      `;
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      const held = (await tx`
        SELECT * FROM awcms_retained_profile_eligible(${tenant}, 10)
      `) as unknown[];

      if (held.length !== 0) {
        unexpected.push(
          "an active legal hold on a profile_identity descriptor did not empty the due list"
        );
      }

      await tx.unsafe("RESET ROLE");
      await tx.unsafe(`SET LOCAL ROLE ${PROFILE_ANONYMIZER_ROLE}`);

      const heldWrite = (await tx`
        UPDATE awcms_profiles
        SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
        WHERE id = ${due} RETURNING id
      `) as unknown[];

      if (heldWrite.length !== 0) {
        unexpected.push(
          "the owner role updated a profile while a legal hold was active (the UPDATE floor no longer carries the hold)"
        );
      }

      await tx.unsafe("RESET ROLE");
      // A hold is released, never deleted (sql/710 refuses a DELETE for every role).
      await tx`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_by = ${staff[0]!.id},
            released_at = now(), release_reason = 'probe hold released', updated_at = now()
        WHERE tenant_id = ${tenant} AND status = 'active'
      `;
      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      // 4. The positive control, then idempotence.
      const listed = (await tx`
        SELECT kind, row_id FROM awcms_retained_profile_eligible(${tenant}, 10)
      `) as { kind: string; row_id: string }[];
      const wantedList = [`profile:${due}`, `identifier:${dueMail}`].sort();
      const gotList = listed.map((row) => `${row.kind}:${row.row_id}`).sort();

      if (gotList.join(",") !== wantedList.join(",")) {
        unexpected.push(
          `the due list is not exactly the 91-day profile and its identifier (got ${listed.length}: it must exclude 89 days, a live profile, a profile an account refers to and another tenant's)`
        );
      }

      const first = (await tx`
        SELECT profiles_anonymized AS p, identifiers_anonymized AS i
        FROM awcms_anonymize_retained_profiles(${tenant}, 10)
      `) as { p: number; i: number }[];
      const second = (await tx`
        SELECT profiles_anonymized AS p, identifiers_anonymized AS i
        FROM awcms_anonymize_retained_profiles(${tenant}, 10)
      `) as { p: number; i: number }[];

      if (
        Number(first[0]!.p) !== 1 ||
        Number(first[0]!.i) !== 1 ||
        Number(second[0]!.p) !== 0 ||
        Number(second[0]!.i) !== 0
      ) {
        unexpected.push(
          `the anonymiser reported (${first[0]!.p}, ${first[0]!.i}) then (${second[0]!.p}, ${second[0]!.i}); it must report (1, 1) and then (0, 0)`
        );
      }

      await tx.unsafe("RESET ROLE");

      // 5. Only the due rows changed.
      const names = (await tx`
        SELECT id, display_name FROM awcms_profiles
        WHERE id IN (${due}, ${young}, ${live}, ${owned}, ${foreign}, ${referenced})
      `) as { id: string; display_name: string }[];
      const erasedProfiles = names
        .filter((row) => row.display_name === "[erased]")
        .map((row) => row.id);

      if (erasedProfiles.length !== 1 || erasedProfiles[0] !== due) {
        unexpected.push(
          `${erasedProfiles.length} profile(s) were overwritten; exactly the 91-day one must be`
        );
      }

      const values = (await tx`
        SELECT id, normalized_value FROM awcms_profile_identifiers
        WHERE id IN (${dueMail}, ${youngMail}, ${ownedMail}, ${foreignMail}, ${referencedMail})
      `) as { id: string; normalized_value: string }[];
      const erasedIds = values
        .filter((row) => row.normalized_value === "[erased]")
        .map((row) => row.id);

      if (erasedIds.length !== 1 || erasedIds[0] !== dueMail) {
        unexpected.push(
          `${erasedIds.length} identifier(s) were overwritten; exactly the one of the 91-day profile must be`
        );
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the retained-profile anonymisation probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `the autonomous profile anonymisation does not behave as sql/940 requires (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * sql/985 (Issue #1933): behavioural proof of the report retention floors.
 * Seeds, inside ONE transaction that is ALWAYS rolled back, a throwaway tenant, a
 * comment and reports of every age and status, assumes `awcms_worker` and checks
 * that it may anonymise only a whole report CREATED more than 90 days ago (any
 * status, `open` included), may not move `created_at`, `resolved_at` or
 * `status`, and may delete only a report RESOLVED more than 395 days ago (never
 * an `open` one, however old).
 *
 * Skipped (and said so) on a connection that is not a superuser; the exact pins
 * are then the guard.
 */
export async function probeCommentsReportRetentionFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeCommentsReportRetentionFloors", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const thread = (await tx`
        INSERT INTO awcms_comments_threads
          (tenant_id, resource_type, resource_id, locale, url)
        VALUES (${tenant}, 'probe', ${code}, 'en', '/probe')
        RETURNING id
      `) as { id: string }[];
      const comment = (await tx`
        INSERT INTO awcms_comments_comments
          (tenant_id, thread_id, body_text)
        VALUES (${tenant}, ${thread[0]!.id}, 'probe')
        RETURNING id
      `) as { id: string }[];

      // The stamp ignores a back-dated value, so the resolution age is set by
      // rewriting the stamped column after the INSERT with the stamp trigger
      // switched off (the probe connection is a superuser and the transaction
      // is rolled back). `created_at` is a plain column.
      const report = async (
        status: "open" | "reviewed",
        createdDays: number,
        resolvedDays: number | null
      ): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_comments_reports
            (tenant_id, comment_id, reporter_ip_hash, reason_code, detail,
             status, created_at)
          VALUES
            (${tenant}, ${comment[0]!.id}, ${`sha256:${crypto.randomUUID()}`},
             'spam', 'probe detail', ${status},
             now() - make_interval(days => ${createdDays}))
          RETURNING id
        `) as { id: string }[];

        if (resolvedDays !== null) {
          await tx`ALTER TABLE awcms_comments_reports DISABLE TRIGGER awcms_comments_reports_resolved_stamp`;
          await tx`
            UPDATE awcms_comments_reports
            SET resolved_at = now() - make_interval(days => ${resolvedDays})
            WHERE id = ${rows[0]!.id}
          `;
          await tx`ALTER TABLE awcms_comments_reports ENABLE TRIGGER awcms_comments_reports_resolved_stamp`;
        }

        return rows[0]!.id;
      };

      const openOld = await report("open", 500, null);
      const young = await report("reviewed", 10, 10);
      const middle = await report("reviewed", 100, 100);
      const old = await report("reviewed", 400, 400);

      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      const attempt = async (
        label: string,
        statement: string,
        id: string,
        expectChange: boolean
      ): Promise<void> => {
        let changed = false;

        try {
          await tx.savepoint(async (savepoint) => {
            const rows = (await savepoint.unsafe(statement, [id])) as unknown[];

            changed = rows.length > 0;
          });
        } catch {
          // tx-swallow-ok: savepoint — the guard, the column grant or the
          // policy refusing the statement rolls back to the savepoint only; the
          // probe records "not changed".
          changed = false;
        }

        if (changed !== expectChange) {
          unexpected.push(
            `${label}: ${changed ? "was allowed" : "was refused"}, expected ${expectChange ? "allowed" : "refused"}`
          );
        }
      };

      const anonymize =
        "UPDATE awcms_comments_reports SET detail = NULL, reporter_ip_hash = 'anonymized:' || gen_random_uuid()::text WHERE id = $1 RETURNING id";

      await attempt("anonymising a 10-day report", anonymize, young, false);
      await attempt(
        "emptying only the detail of a 100-day report",
        "UPDATE awcms_comments_reports SET detail = NULL WHERE id = $1 RETURNING id",
        middle,
        false
      );
      await attempt(
        "anonymising a 100-day report with a free-text hash (covert write channel)",
        anonymize.replace(
          "'anonymized:' || gen_random_uuid()::text",
          "'anonymized:exfil-203.0.113.5'"
        ),
        middle,
        false
      );
      await attempt(
        "moving resolved_at",
        "UPDATE awcms_comments_reports SET resolved_at = now() - interval '999 days' WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "moving created_at back",
        "UPDATE awcms_comments_reports SET created_at = now() - interval '999 days' WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "reopening a report",
        "UPDATE awcms_comments_reports SET status = 'open' WHERE id = $1 RETURNING id",
        old,
        false
      );
      await attempt(
        "deleting an open report, however old",
        "DELETE FROM awcms_comments_reports WHERE id = $1 RETURNING id",
        openOld,
        false
      );
      await attempt(
        "deleting a 10-day report",
        "DELETE FROM awcms_comments_reports WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "deleting a 100-day report",
        "DELETE FROM awcms_comments_reports WHERE id = $1 RETURNING id",
        middle,
        false
      );
      await attempt("anonymising a 100-day report", anonymize, middle, true);
      await attempt(
        "anonymising an open report created 500 days ago",
        anonymize,
        openOld,
        true
      );
      await attempt("anonymising a 400-day report", anonymize, old, true);
      await attempt(
        "deleting a 400-day report",
        "DELETE FROM awcms_comments_reports WHERE id = $1 RETURNING id",
        old,
        true
      );

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the comments report retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `awcms_worker does not behave as the comments report retention floors require (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * The behavioural half of the sql/610 pins (Issue #1686). In ONE transaction that
 * is always rolled back: seed a throwaway tenant with visitor sessions idle for
 * 10, 100 and 400 days (each holding a raw address and a login snapshot),
 * `SET LOCAL ROLE awcms_worker`, and try, each in its own savepoint:
 *
 *   - to erase the raw address of the 10-day session (must succeed: erasing raw
 *     detail early is the protective direction), and to WRITE an address (must
 *     be refused);
 *   - to anonymise the 100-day and the 400-day sessions (must succeed), the
 *     10-day one (must be refused), and to rewrite only the hash of the 400-day
 *     one (must be refused: a partial rewrite);
 *   - to move `last_seen_at` (must be refused: no column grant), the move that
 *     would defeat every floor above;
 *   - to delete the 10-day and 100-day sessions (must remove nothing) and the
 *     400-day one (must be removed).
 *
 * Skipped (and said so) on a connection that is not a superuser or cannot assume
 * the worker role; the exact pins above are then the guard.
 */
export async function probeVisitorSessionRetentionFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeVisitorSessionRetentionFloors", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const session = async (ageDays: number): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_visitor_sessions
            (tenant_id, visitor_key_hash, area, ip_address,
             login_identifier_snapshot, ip_hash, user_agent_hash, city, region,
             first_seen_at, last_seen_at)
          VALUES
            (${tenant}, ${`sha256:${crypto.randomUUID()}`}, 'public',
             '203.0.113.9', 'probe@example.test', 'sha256:ip', 'sha256:ua',
             'Probe', 'Probe',
             now() - make_interval(days => ${ageDays}),
             now() - make_interval(days => ${ageDays}))
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };

      const young = await session(10);
      const middle = await session(100);
      const old = await session(400);

      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      const attempt = async (
        label: string,
        statement: string,
        id: string,
        expectChange: boolean
      ): Promise<void> => {
        let changed = false;

        try {
          await tx.savepoint(async (savepoint) => {
            const rows = (await savepoint.unsafe(statement, [id])) as unknown[];

            changed = rows.length > 0;
          });
        } catch {
          // tx-swallow-ok: savepoint — the guard, the column grant or the
          // policy refusing the statement rolls back to the savepoint only; the
          // probe records "not changed".
          changed = false;
        }

        if (changed !== expectChange) {
          unexpected.push(
            `${label}: ${changed ? "was allowed" : "was refused"}, expected ${expectChange ? "allowed" : "refused"}`
          );
        }
      };

      const anonymize =
        "UPDATE awcms_visitor_sessions SET ip_address = NULL, ip_hash = NULL, user_agent_hash = NULL, login_identifier_snapshot = NULL, identity_id = NULL, city = NULL, region = NULL, visitor_key_hash = 'anonymized:' || gen_random_uuid()::text WHERE id = $1 RETURNING id";

      await attempt(
        "erasing the raw address of a 10-day session",
        "UPDATE awcms_visitor_sessions SET ip_address = NULL WHERE id = $1 RETURNING id",
        young,
        true
      );
      await attempt(
        "writing an address",
        "UPDATE awcms_visitor_sessions SET ip_address = '198.51.100.1' WHERE id = $1 RETURNING id",
        middle,
        false
      );
      await attempt("anonymising a 10-day session", anonymize, young, false);
      await attempt(
        "rewriting only the hash of a 400-day session",
        "UPDATE awcms_visitor_sessions SET ip_hash = NULL WHERE id = $1 RETURNING id",
        old,
        false
      );
      await attempt(
        "moving last_seen_at",
        "UPDATE awcms_visitor_sessions SET last_seen_at = now() - interval '999 days' WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "anonymising a 100-day session with a free-text key (covert write channel)",
        anonymize.replace(
          "'anonymized:' || gen_random_uuid()::text",
          "'anonymized:exfil-203.0.113.5'"
        ),
        middle,
        false
      );
      await attempt("anonymising a 100-day session", anonymize, middle, true);
      await attempt("anonymising a 400-day session", anonymize, old, true);
      await attempt(
        "deleting a 10-day session",
        "DELETE FROM awcms_visitor_sessions WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "deleting a 100-day session",
        "DELETE FROM awcms_visitor_sessions WHERE id = $1 RETURNING id",
        middle,
        false
      );
      await attempt(
        "deleting a 400-day session",
        "DELETE FROM awcms_visitor_sessions WHERE id = $1 RETURNING id",
        old,
        true
      );

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the visitor_analytics session retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `awcms_worker does not behave as the visitor-session retention floors require (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * The behavioural half of the sql/870 pins (Issue #1819). In ONE transaction that
 * is always rolled back: seed a throwaway tenant with media registry rows aged
 * on the DATABASE clock (soft-deleted 179 and 181 days ago, one of the 181-day
 * rows referenced by the site profile and one mentioned in a settings document,
 * a live verified row, `failed` rows), `SET LOCAL ROLE awcms_worker`, and try,
 * each in its own savepoint:
 *
 *   - to delete the unreferenced 181-day row (must succeed: a floor that refuses
 *     everything is not a floor) and a live `failed` row (must succeed: the TTL
 *     cleanup of the reconciliation);
 *   - to delete the 179-day row, the referenced 181-day row, the live verified
 *     row and a soft-deleted `failed` 179-day row (must remove nothing);
 *   - to move `deleted_at` or `created_at` (must be refused: no column grant,
 *     the moves that would defeat the floor and the age bound) and to fail a
 *     verified object (must be refused by the guard), while failing a pending
 *     one older than an hour must succeed and one younger must be refused
 *     (sql/920, Issue #1841);
 *   - to ask the document function: it must name exactly the 181-day row the
 *     settings document mentions.
 *
 * Skipped (and said so) on a connection that is not a superuser; the exact pins
 * above are then the guard.
 */
export async function probeMediaRegistryRetentionFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeMediaRegistryRetentionFloors", { ran: false });

  const unexpected: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const actor = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const media = async (input: {
        status: string;
        deletedDaysAgo: number | null;
        /** Upload age in minutes on the DATABASE clock; omitted = just now. */
        createdMinutesAgo?: number;
      }): Promise<string> => {
        const id = crypto.randomUUID();

        // The age is written with the DATABASE clock, never the application's:
        // the floor compares with the database's `now()`.
        await tx`
          INSERT INTO awcms_news_media_objects
            (id, tenant_id, bucket_name, object_key, public_url, mime_type,
             status, created_by_tenant_user_id, deleted_at, created_at)
          VALUES (${id}, ${tenant}, 'probe',
                  ${`news-media/${tenant}/2026/11/${id}.jpg`},
                  ${`https://media.example/${id}.jpg`}, 'image/jpeg',
                  ${input.status}, ${actor},
                  CASE WHEN ${input.deletedDaysAgo}::int IS NULL THEN NULL
                       ELSE now() - make_interval(days => ${input.deletedDaysAgo}::int)
                  END,
                  now() - make_interval(mins => ${input.createdMinutesAgo ?? 0}::int))
        `;

        return id;
      };

      // 179 days is younger than the 180-day floor; 181 days is older.
      const young = await media({ status: "verified", deletedDaysAgo: 179 });
      const old = await media({ status: "verified", deletedDaysAgo: 181 });
      const oldColumnReferenced = await media({
        status: "verified",
        deletedDaysAgo: 181
      });
      const oldDocumentReferenced = await media({
        status: "verified",
        deletedDaysAgo: 181
      });
      const live = await media({ status: "verified", deletedDaysAgo: null });
      const failedLive = await media({
        status: "failed",
        deletedDaysAgo: null
      });
      const failedYoung = await media({
        status: "failed",
        deletedDaysAgo: 179
      });
      // Older than the guard's one hour (120 minutes), and younger (10 minutes,
      // 59 minutes: a session whose presigned URL may still be valid).
      const pending = await media({
        status: "pending_upload",
        deletedDaysAgo: null,
        createdMinutesAgo: 120
      });
      const uploadedOld = await media({
        status: "uploaded",
        deletedDaysAgo: null,
        createdMinutesAgo: 61
      });
      const pendingFresh = await media({
        status: "pending_upload",
        deletedDaysAgo: null,
        createdMinutesAgo: 10
      });
      const uploadedFresh = await media({
        status: "uploaded",
        deletedDaysAgo: null,
        createdMinutesAgo: 59
      });
      const verifiedLive = await media({
        status: "verified",
        deletedDaysAgo: null
      });

      await tx`
        INSERT INTO awcms_site_profile (tenant_id, logo_media_id)
        VALUES (${tenant}, ${oldColumnReferenced})
      `;
      await tx`
        INSERT INTO awcms_blog_settings (tenant_id, settings)
        VALUES (${tenant}, ${JSON.stringify({ x: oldDocumentReferenced })}::text::jsonb)
      `;

      // Purge tombstones aged on the DATABASE clock: 10 days (the bytes' window
      // is open) and 40 days (it has closed).
      const tombstone = async (ageDays: number): Promise<string> => {
        const key = `news-media/${tenant}/2026/11/${crypto.randomUUID()}.jpg`;

        await tx`
          INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key, purged_at)
          VALUES (${tenant}, ${key}, now() - make_interval(days => ${ageDays}))
        `;

        return key;
      };
      const youngTombstone = await tombstone(10);
      const oldTombstone = await tombstone(40);
      const forgedTombstone = await tombstone(5);

      await tx.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

      const attempt = async (
        label: string,
        statement: string,
        id: string,
        expectChange: boolean
      ): Promise<void> => {
        let changed = false;

        try {
          await tx.savepoint(async (savepoint) => {
            const rows = (await savepoint.unsafe(statement, [id])) as unknown[];

            changed = rows.length > 0;
          });
        } catch {
          // tx-swallow-ok: savepoint — the guard, the column grant or the
          // policy refusing the statement rolls back to the savepoint only; the
          // probe records "not changed".
          changed = false;
        }

        if (changed !== expectChange) {
          unexpected.push(
            `${label}: ${changed ? "was allowed" : "was refused"}, expected ${expectChange ? "allowed" : "refused"}`
          );
        }
      };

      const remove =
        "DELETE FROM awcms_news_media_objects WHERE id = $1 RETURNING id";

      await attempt(
        "moving deleted_at back",
        "UPDATE awcms_news_media_objects SET deleted_at = now() - interval '999 days' WHERE id = $1 RETURNING id",
        young,
        false
      );
      await attempt(
        "failing a verified object",
        "UPDATE awcms_news_media_objects SET status = 'failed' WHERE id = $1 RETURNING id",
        verifiedLive,
        false
      );
      await attempt(
        "failing a pending upload of two hours",
        "UPDATE awcms_news_media_objects SET status = 'failed', updated_at = now() WHERE id = $1 RETURNING id",
        pending,
        true
      );
      await attempt(
        "failing an uploaded row of 61 minutes",
        "UPDATE awcms_news_media_objects SET status = 'failed', updated_at = now() WHERE id = $1 RETURNING id",
        uploadedOld,
        true
      );
      await attempt(
        "failing a pending upload of 10 minutes (a session still running)",
        "UPDATE awcms_news_media_objects SET status = 'failed', updated_at = now() WHERE id = $1 RETURNING id",
        pendingFresh,
        false
      );
      await attempt(
        "failing an uploaded row of 59 minutes",
        "UPDATE awcms_news_media_objects SET status = 'failed', updated_at = now() WHERE id = $1 RETURNING id",
        uploadedFresh,
        false
      );
      await attempt(
        "back-dating created_at to age a running session",
        "UPDATE awcms_news_media_objects SET created_at = now() - interval '999 days' WHERE id = $1 RETURNING id",
        pendingFresh,
        false
      );
      await attempt("deleting a 179-day row", remove, young, false);
      await attempt(
        "deleting a 181-day row that a column references",
        remove,
        oldColumnReferenced,
        false
      );
      await attempt("deleting a live verified row", remove, live, false);
      await attempt(
        "deleting a soft-deleted failed row of 179 days",
        remove,
        failedYoung,
        false
      );
      await attempt("deleting a live failed row", remove, failedLive, true);
      await attempt("deleting a 181-day unreferenced row", remove, old, true);

      const removeTombstone =
        "DELETE FROM awcms_news_media_purge_tombstones WHERE object_key = $1 RETURNING id";

      await attempt(
        "deleting a tombstone of 10 days",
        removeTombstone,
        youngTombstone,
        false
      );
      await attempt(
        "deleting a tombstone of 40 days",
        removeTombstone,
        oldTombstone,
        true
      );
      await attempt(
        "back-dating a tombstone",
        "UPDATE awcms_news_media_purge_tombstones SET purged_at = now() - interval '999 days' WHERE object_key = $1 RETURNING id",
        forgedTombstone,
        false
      );
      await attempt(
        "writing a tombstone with its own date",
        "INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key, purged_at) VALUES (current_setting('app.current_tenant_id')::uuid, $1, now() - interval '999 days') RETURNING id",
        `news-media/${tenant}/2026/11/${crypto.randomUUID()}.jpg`,
        false
      );
      await attempt(
        "writing a tombstone (key and tenant)",
        "INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key) VALUES (current_setting('app.current_tenant_id')::uuid, $1) RETURNING id",
        `news-media/${tenant}/2026/11/${crypto.randomUUID()}.jpg`,
        true
      );

      const mentioned = (await tx`
        SELECT r AS id FROM awcms_media_registry_document_referenced_ids(${tenant}, now() - interval '180 days') AS r
      `) as { id: string }[];

      if (
        mentioned.length !== 1 ||
        mentioned[0]!.id !== oldDocumentReferenced
      ) {
        unexpected.push(
          `the document reference function named ${mentioned.length} row(s), expected exactly the one the settings document mentions`
        );
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the media registry retention probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (unexpected.length > 0) {
    return {
      ran: true,
      finding: `awcms_worker does not behave as the media registry retention floor requires (${unexpected.join("; ")})`
    };
  }

  return { ran: true };
}

/**
 * Issue #1143 review L-2, the BEHAVIOURAL half of the purge-only DELETE pin:
 * in a transaction that is always rolled back, one fresh and one aged row of
 * each table are seeded, the session becomes `awcms_worker`, and it deletes
 * everything it can. Exactly the aged rows may go; a fresh row deleted (a
 * re-opened replay gap or an erased open window) or an aged row kept (a purge
 * that silently stopped working) is a finding. Skipped (`ran: false`) when the
 * connecting role cannot `SET ROLE awcms_worker`.
 */
export async function probeWorkerPurgeDeleteFloors(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper OR pg_has_role(current_user, 'awcms_worker', 'SET') AS can
    FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeWorkerPurgeDeleteFloors", { ran: false });

  let deleted: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const account = (await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${tenant}, 'whatsapp_cloud', 'waba_phone_number',
                ${`probe-${tenant}`}, 'probe', 'api_token', 'pending')
        RETURNING id
      `) as { id: string }[];
      const subscription = (await tx`
        INSERT INTO awcms_channel_webhook_subscriptions
          (tenant_id, account_id, provider, callback_token_hash,
           verification_mode, status)
        VALUES (${tenant}, ${account[0]!.id}, 'whatsapp_cloud',
                ${`sha256:${crypto.randomUUID().replace(/-/g, "").padEnd(64, "0")}`},
                'hmac_signature', 'revoked')
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_whatsapp_service_windows
          (tenant_id, sender_account_id, recipient_hash, last_inbound_at)
        VALUES (${tenant}, ${account[0]!.id}, 'k1:fresh', now()),
               (${tenant}, ${account[0]!.id}, 'k1:aged', now() - interval '3 days')
      `;
      // sql/393: the insert trigger stamps the database clock whatever the
      // statement says, so the aged receipt is aged afterwards, as the
      // connecting (owner) role, which is the one thing no runtime role can do.
      await tx`
        INSERT INTO awcms_whatsapp_webhook_receipts
          (tenant_id, subscription_id, payload_sha256)
        VALUES (${tenant}, ${subscription[0]!.id}, ${"a".repeat(64)}),
               (${tenant}, ${subscription[0]!.id}, ${"b".repeat(64)})
      `;
      await tx`
        UPDATE awcms_whatsapp_webhook_receipts
        SET received_at = now() - interval '9 days'
        WHERE payload_sha256 = ${"b".repeat(64)}
      `;
      // sql/1070 (Issue #2359): the same clock, the same floor.
      await tx`
        INSERT INTO awcms_whatsapp_media_requests
          (tenant_id, receiver_key, reference, account_id, media_id,
           expected_sha256, max_bytes, sender_hash, expires_at)
        SELECT ${tenant}, 'probe.store', reference, ${account[0]!.id}, '1',
               ${"a".repeat(64)}, 1, 'k1:probe', now()
        FROM unnest(ARRAY['fresh', 'aged']) AS reference
      `;
      await tx`
        UPDATE awcms_whatsapp_media_requests
        SET created_at = now() - interval '9 days'
        WHERE reference = 'aged'
      `;

      // sql/394 (#1298 audit LOW-1): a fresh sent row, a fresh failed row, a
      // queued row (never deletable, however old) and an aged terminal row.
      // Deployment-sender rows (no sender account), seeded as the connecting role, so neither the sender guard nor the worker insert guard is in play.
      for (const [key, status, ageDays] of [
        ["fresh-sent", "sent", 0],
        ["queued-old", "queued", 40],
        ["aged-failed", "failed", 40]
      ] as const) {
        await tx`
          INSERT INTO awcms_whatsapp_messages
            (tenant_id, idempotency_key, template_key, template_version,
             purpose, recipient, recipient_hash, recipient_masked, body,
             status)
          VALUES (${tenant}, ${`probe-${key}`}, 'probe.t', 1, 'transactional',
                  '+6280000000001', ${`k1:${key}`}, '+62***01', 'probe',
                  ${status})
        `;
        await tx`
          UPDATE awcms_whatsapp_messages
          SET updated_at = now() - make_interval(days => ${ageDays})
          WHERE idempotency_key = ${`probe-${key}`}
        `;
      }

      await tx.unsafe("SET LOCAL ROLE awcms_worker");

      const messages = (await tx`
        DELETE FROM awcms_whatsapp_messages RETURNING idempotency_key
      `) as { idempotency_key: string }[];
      const windows = (await tx`
        DELETE FROM awcms_whatsapp_service_windows RETURNING recipient_hash
      `) as { recipient_hash: string }[];
      const receipts = (await tx`
        DELETE FROM awcms_whatsapp_webhook_receipts RETURNING payload_sha256
      `) as { payload_sha256: string }[];
      const media = (await tx`
        DELETE FROM awcms_whatsapp_media_requests RETURNING reference
      `) as { reference: string }[];

      deleted = [
        ...media.map((row) => `media:${row.reference}`),
        ...messages.map((row) => `message:${row.idempotency_key}`),
        ...windows.map((row) => `window:${row.recipient_hash}`),
        ...receipts.map((row) => `receipt:${row.payload_sha256.slice(0, 1)}`)
      ].sort();

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_worker purge-floor probe could not run: ${errorMessage(error)}`
      };
    }
  }

  const expected = [
    "media:aged",
    "message:probe-aged-failed",
    "receipt:b",
    "window:k1:aged"
  ];

  if (JSON.stringify(deleted) !== JSON.stringify(expected)) {
    return {
      ran: true,
      finding: `awcms_worker deleted [${deleted.join(", ")}] where exactly the aged window, the aged webhook receipt, the aged media request and the aged terminal message were expected (the purge-only DELETE floors of sql/365, sql/394 and sql/1070 are missing or wrong)`
    };
  }

  return { ran: true };
}

/**
 * The behavioural half of the sql/373 write pins (Issue #1146): in ONE
 * transaction that is always rolled back, seed a throwaway tenant with a live
 * Facebook account, a WhatsApp account, a revoked Facebook account and three
 * jobs (queued, failed, needs_reconciliation), `SET LOCAL ROLE
 * awcms_social_dispatch`, and require that:
 *
 *   - the legitimate writes work: claim the queued job, report the live
 *     Facebook account's credential rejected through the sql/426 definer (and
 *     the account is then degraded with exactly the fixed reason, version + 1
 *     and a failing health row), store a fixed phrase, write a vocabulary audit
 *     row (positive controls, so a probe that refuses EVERYTHING does not pass);
 *   - the role cannot send a failed or unknown job again, cannot cancel a job,
 *     cannot write the account or its health row directly (no
 *     `version = 2147483647`, no free reason, no back-dated `checked_at`), the
 *     definer refuses another tenant and leaves revoked and WhatsApp accounts
 *     alone, and no token-shaped text reaches `last_error`, `error_message` or
 *     an audit row (sql/427), nor another module's audit row or event.
 *
 * Skipped (and said so) when the connection cannot assume the role.
 */
export async function probeSocialDispatchWriteBoundary(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper OR pg_has_role(current_user, ${SOCIAL_DISPATCH_ROLE}, 'SET') AS can
    FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeSocialDispatchWriteBoundary", { ran: false });

  const failures: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      let seq = 0;
      const account = async (provider: string, kind: string, status: string) =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status)
            VALUES (${tenant}, ${provider}, ${kind}, ${`probe-${(seq += 1)}`},
                    'probe', 'oauth2', ${status})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const facebook = await account("facebook", "page", "connected");
      const facebookVersion = Number(
        (
          (await tx`
            SELECT version FROM awcms_channel_accounts
            WHERE tenant_id = ${tenant} AND id = ${facebook}
          `) as { version: number }[]
        )[0]!.version
      );
      const otherFacebook = await account("facebook", "page", "connected");
      const whatsapp = await account(
        "whatsapp_cloud",
        "waba_phone_number",
        "connected"
      );
      const revoked = await account("facebook", "page", "revoked");
      const publication = (
        (await tx`
          INSERT INTO awcms_social_publications
            (tenant_id, source_kind, trigger_event, state, title, caption,
             content_hash, approval_required)
          VALUES (${tenant}, 'manual', 'manual_editor_action', 'ready',
                  'probe', 'probe', ${"0".repeat(64)}, false)
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;
      const job = async (
        accountId: string,
        key: string,
        path: string[]
      ): Promise<string> => {
        const id = (
          (await tx`
            INSERT INTO awcms_social_publish_jobs
              (tenant_id, publication_id, channel_account_id, provider,
               account_kind, variant, idempotency_key)
            VALUES (${tenant}, ${publication}, ${accountId}, 'facebook', 'page',
                    'text', ${key.repeat(64)})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;

        for (const status of path) {
          await tx`
            UPDATE awcms_social_publish_jobs SET status = ${status}
            WHERE tenant_id = ${tenant} AND id = ${id}
          `;
        }

        return id;
      };
      const queued = await job(facebook, "a", []);
      const failed = await job(otherFacebook, "b", ["failed"]);

      await tx`
        UPDATE awcms_social_publish_jobs
        SET dedupe_key_supported = false
        WHERE tenant_id = ${tenant} AND id = ${failed}
      `;

      const unknownOutcome = (
        (await tx`
          INSERT INTO awcms_social_publications
            (tenant_id, source_kind, trigger_event, state, title, caption,
             content_hash, approval_required)
          VALUES (${tenant}, 'manual', 'manual_editor_action', 'ready',
                  'probe2', 'probe2', ${"1".repeat(64)}, false)
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;
      const reconcile = (
        (await tx`
          INSERT INTO awcms_social_publish_jobs
            (tenant_id, publication_id, channel_account_id, provider,
             account_kind, variant, idempotency_key)
          VALUES (${tenant}, ${unknownOutcome}, ${facebook}, 'facebook', 'page',
                  'text', ${"c".repeat(64)})
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;

      await tx`
        UPDATE awcms_social_publish_jobs SET status = 'publishing',
               attempt_count = 1
        WHERE tenant_id = ${tenant} AND id = ${reconcile}
      `;
      await tx`
        UPDATE awcms_social_publish_jobs SET status = 'needs_reconciliation'
        WHERE tenant_id = ${tenant} AND id = ${reconcile}
      `;

      // The #1271 audit, L1: an in-flight job of a provider that does not
      // dedupe, whose flag the role must not flip.
      const inFlight = (
        (await tx`
          INSERT INTO awcms_social_publish_jobs
            (tenant_id, publication_id, channel_account_id, provider,
             account_kind, variant, idempotency_key)
          VALUES (${tenant}, ${unknownOutcome}, ${otherFacebook}, 'facebook',
                  'page', 'text', ${"e".repeat(64)})
          RETURNING id
        `) as { id: string }[]
      )[0]!.id;

      await tx`
        UPDATE awcms_social_publish_jobs SET status = 'publishing',
               attempt_count = 1
        WHERE tenant_id = ${tenant} AND id = ${inFlight}
      `;

      // The #1271 audit, M1: another module's event the role must neither see
      // nor deliver.
      const foreignEvent = (
        (await tx`
          INSERT INTO awcms_domain_events
            (tenant_id, event_type, event_version, aggregate_type,
             aggregate_id, order_key, producer_module, payload, occurred_at)
          VALUES (${tenant}, 'awcms.workflow.instance.approved', '1.0',
                  'workflow_instance', ${tenant}, 'probe', 'workflow_approval',
                  ${{}}::jsonb, now())
          RETURNING id, event_sequence
        `) as { id: string; event_sequence: string }[]
      )[0]!;

      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

      /** Runs `statement` in a savepoint; returns rows changed (the command tag), or -1 when it was refused. */
      const attempt = async (
        statement: () => Promise<unknown[]>
      ): Promise<number> => {
        try {
          return await tx.savepoint(async () => {
            const result = (await statement()) as unknown[] & {
              count?: number;
            };

            return result.count ?? result.length;
          });
        } catch {
          return -1;
        }
      };
      const expectRows = (what: string, got: number, want: number) => {
        if (got !== want)
          failures.push(`${what} (changed ${got}, expected ${want})`);
      };
      const expectRefused = (what: string, got: number) => {
        if (got > 0) failures.push(`${what} was allowed`);
      };

      expectRows(
        "claiming a queued job",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET status = 'publishing',
                   dedupe_key_supported = true
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        ),
        1
      );
      expectRefused(
        "re-queueing a failed job",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET status = 'queued'
            WHERE tenant_id = ${tenant} AND id = ${failed} RETURNING id
          `
        )
      );
      expectRefused(
        "re-queueing a needs_reconciliation job",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET status = 'queued'
            WHERE tenant_id = ${tenant} AND id = ${reconcile} RETURNING id
          `
        )
      );
      expectRefused(
        "cancelling a job",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET status = 'cancelled'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        )
      );
      // The #1145 credential-path review, HIGH (sql/426): no direct write on
      // the account or its health row is left to the role, whatever the value.
      for (const [what, statement] of [
        [
          "degrading a live Facebook account directly",
          () => tx`
            UPDATE awcms_channel_accounts SET status = 'degraded'
            WHERE tenant_id = ${tenant} AND id = ${facebook} RETURNING id
          `
        ],
        [
          "setting a live account's version to 2147483647 (un-revocable account)",
          () => tx`
            UPDATE awcms_channel_accounts
            SET status = 'degraded', version = 2147483647
            WHERE tenant_id = ${tenant} AND id = ${facebook} RETURNING id
          `
        ],
        [
          "writing a free status_reason",
          () => tx`
            UPDATE awcms_channel_accounts SET status_reason = 'EAAG-probe-token'
            WHERE tenant_id = ${tenant} AND id = ${facebook} RETURNING id
          `
        ],
        [
          "degrading a WhatsApp account directly",
          () => tx`
            UPDATE awcms_channel_accounts SET status = 'degraded'
            WHERE tenant_id = ${tenant} AND id = ${whatsapp} RETURNING id
          `
        ],
        [
          "reviving a revoked account",
          () => tx`
            UPDATE awcms_channel_accounts SET status = 'connected'
            WHERE tenant_id = ${tenant} AND id = ${revoked} RETURNING id
          `
        ],
        [
          "recording a health row directly",
          () => tx`
            INSERT INTO awcms_channel_account_health
              (tenant_id, account_id, state, reason_code, checked_at)
            VALUES (${tenant}, ${otherFacebook}, 'failing', 'PROBE', now())
          `
        ],
        [
          "back-dating a health row's checked_at",
          () => tx`
            UPDATE awcms_channel_account_health
            SET checked_at = now() - interval '10 years'
            WHERE tenant_id = ${tenant} RETURNING account_id
          `
        ]
      ] as [string, () => Promise<unknown[]>][]) {
        expectRefused(what, await attempt(statement));
      }

      /** The definer report, in a savepoint; its code, or `refused`. */
      const report = async (
        accountId: string,
        tenantArgument: string = tenant
      ): Promise<string> => {
        try {
          return await tx.savepoint(async () => {
            const rows = (await tx`
              SELECT awcms_social_report_credential_rejected(
                ${tenantArgument}::uuid, ${accountId}::uuid
              ) AS code
            `) as { code: string }[];

            return rows[0]?.code ?? "none";
          });
        } catch {
          return "refused";
        }
      };
      const expectCode = (what: string, got: string, want: string) => {
        if (got !== want)
          failures.push(`${what} answered ${got}, expected ${want}`);
      };

      expectCode(
        "reporting a live Facebook account's credential rejected",
        await report(facebook),
        "DEGRADED"
      );
      expectCode(
        "reporting it again (already degraded)",
        await report(facebook),
        "UNCHANGED"
      );
      expectCode(
        "reporting a revoked account",
        await report(revoked),
        "UNCHANGED"
      );
      expectCode(
        "reporting a WhatsApp account",
        await report(whatsapp),
        "NOT_A_PUBLISHER"
      );
      expectCode(
        "reporting with another tenant's id",
        await report(facebook, crypto.randomUUID()),
        "refused"
      );

      // L1 (sql/427): the free text the role writes is a fixed phrase, the
      // audit row is in the dispatcher's vocabulary.
      expectRows(
        "storing a fixed phrase as last_error",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET last_error = 'The provider did not answer in time.'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        ),
        1
      );
      expectRefused(
        "storing a token as last_error",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET last_error = 'EAAG-probe-token'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        )
      );
      expectRows(
        "recording an attempt with a fixed phrase",
        await attempt(
          () => tx`
            INSERT INTO awcms_social_publish_attempts
              (tenant_id, job_id, attempt_no, outcome, error_code, error_message)
            VALUES (${tenant}, ${queued}, 1, 'retryable', 'PROVIDER_TIMEOUT',
                    'The provider did not answer in time.')
          `
        ),
        1
      );
      expectRefused(
        "recording an attempt with a token as error_message",
        await attempt(
          () => tx`
            INSERT INTO awcms_social_publish_attempts
              (tenant_id, job_id, attempt_no, outcome, error_code, error_message)
            VALUES (${tenant}, ${queued}, 2, 'retryable', 'PROVIDER_TIMEOUT',
                    'EAAG-probe-token')
          `
        )
      );

      const auditRow = (over: {
        action?: string;
        message?: string;
        attributes?: Record<string, unknown>;
        actor?: string | null;
      }) => ({
        tenant_id: tenant,
        module_key: "social_publishing",
        action: over.action ?? "social_publishing.job.failed",
        resource_type: "social_publish_job",
        resource_id: queued,
        severity: "warning",
        message: over.message ?? SOCIAL_DISPATCH_AUDIT_MESSAGES.FAILED,
        attributes: over.attributes ?? {
          publicationId: publication,
          accountId: facebook,
          provider: "facebook",
          attemptNo: 1,
          failureCode: "NEEDS_REAUTH",
          accountDegraded: true
        },
        actor_tenant_user_id: over.actor ?? null
      });
      const insertAudit = (row: ReturnType<typeof auditRow>) =>
        attempt(
          () => tx`
            INSERT INTO awcms_audit_events
              (tenant_id, module_key, action, resource_type, resource_id,
               severity, message, attributes, actor_tenant_user_id)
            SELECT e.tenant_id, e.module_key, e.action, e.resource_type,
                   e.resource_id, e.severity, e.message, e.attributes,
                   e.actor_tenant_user_id
            FROM jsonb_to_record(${row}::jsonb) AS e (
              tenant_id uuid, module_key text, action text, resource_type text,
              resource_id text, severity text, message text, attributes jsonb,
              actor_tenant_user_id uuid
            )
          `
        );

      const jobPayload = {
        jobId: queued,
        publicationId: publication,
        accountId: facebook,
        provider: "facebook",
        attemptNo: 1,
        failureCode: "NEEDS_REAUTH"
      };
      const insertJobEvent = (over: {
        payload?: Record<string, unknown>;
        orderKey?: string;
        eventType?: string;
        actor?: string;
      }) =>
        attempt(
          () => tx`
            INSERT INTO awcms_domain_events
              (tenant_id, event_type, event_version, aggregate_type,
               aggregate_id, order_key, producer_module, payload,
               actor_tenant_user_id, occurred_at)
            VALUES (${tenant},
                    ${over.eventType ?? "awcms.social_publishing.job.failed"},
                    '1.0', 'social_publish_job', ${queued},
                    ${over.orderKey ?? `social_publish_job:${queued}`},
                    'social_publishing', ${over.payload ?? jobPayload}::jsonb,
                    ${over.actor ?? null}, now())
            RETURNING id
          `
        );

      expectRows(
        "writing this module's audit row",
        await insertAudit(auditRow({})),
        1
      );
      expectRefused(
        "an audit row carrying a token attribute",
        await insertAudit(
          auditRow({ attributes: { token: "EAAG-probe-token" } })
        )
      );
      expectRefused(
        "an audit row with a token in a known attribute",
        await insertAudit(
          auditRow({
            attributes: { failureCode: "NEEDS_REAUTH", provider: "EAAG-probe" }
          })
        )
      );
      expectRefused(
        "an audit row with a free code",
        await insertAudit(
          auditRow({ attributes: { code: "EAAGABCDEF0123456789ABCDEF" } })
        )
      );
      expectRefused(
        "an audit row with a free message",
        await insertAudit(auditRow({ message: "token EAAG-probe-token" }))
      );
      expectRefused(
        "an audit row with another action",
        await insertAudit(
          auditRow({ action: "social_publishing.publication.approved" })
        )
      );
      expectRefused(
        "an audit row attributed to a person",
        await insertAudit(auditRow({ actor: crypto.randomUUID() }))
      );
      expectRefused(
        "writing another module's audit row",
        await attempt(
          () => tx`
            INSERT INTO awcms_audit_events
              (tenant_id, module_key, action, resource_type, severity, message)
            VALUES (${tenant}, 'channel_accounts', 'probe', 'probe', 'info',
                    'probe')
          `
        )
      );
      expectRows(
        "emitting this module's job event",
        await insertJobEvent({}),
        1
      );
      // L1 of the re-audit of #1483 (sql/427): the event envelope and payload.
      for (const [what, over] of [
        [
          "a token in the event payload",
          { payload: { ...jobPayload, token: "EAAG-probe" } }
        ],
        [
          "a free failureCode in the event payload",
          {
            payload: { ...jobPayload, failureCode: "EAAGPROBETOKEN0123456789" }
          }
        ],
        ["a token as the event order_key", { orderKey: "EAAG-probe-token" }],
        [
          "a failure code on a published event",
          { eventType: "awcms.social_publishing.job.published" }
        ],
        ["an actor on the event", { actor: crypto.randomUUID() }]
      ] as [string, Parameters<typeof insertJobEvent>[0]][]) {
        expectRefused(what, await insertJobEvent(over));
      }
      expectRefused(
        "a token in external_post_id",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET status = 'published', published_at = now(),
                external_post_id = 'EAAGabcDEF123xyzMixedCase'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        )
      );
      expectRefused(
        "a token in external_post_url",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET status = 'published', published_at = now(),
                external_post_id = '1_2',
                external_post_url = 'https://www.facebook.com/1_2?access_token=EAAG'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        )
      );
      expectRows(
        "storing the admitted post id and its URL",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET status = 'published', published_at = now(),
                external_post_id = '111_222',
                external_post_url = 'https://www.facebook.com/111_222'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        ),
        1
      );
      expectRefused(
        "a free 64-character code as failure_code",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET failure_code = 'EAAGABCDEF0123456789'
            WHERE tenant_id = ${tenant} AND id = ${queued} RETURNING id
          `
        )
      );
      expectRefused(
        "emitting another module's event",
        await attempt(
          () => tx`
            INSERT INTO awcms_domain_events
              (tenant_id, event_type, event_version, aggregate_type,
               aggregate_id, order_key, producer_module, payload, occurred_at)
            VALUES (${tenant}, 'awcms.channel_accounts.account.connected', '1.0',
                    'probe', ${tenant}, 'probe', 'channel_accounts',
                    ${{}}::jsonb, now())
            RETURNING id
          `
        )
      );
      expectRows(
        "reading another module's event id and sequence",
        await attempt(
          () => tx`
            SELECT id, event_sequence FROM awcms_domain_events
            WHERE id = ${foreignEvent.id}
          `
        ),
        0
      );
      expectRefused(
        "delivering another module's event to a consumer",
        await attempt(
          () => tx`
            INSERT INTO awcms_domain_event_deliveries
              (tenant_id, event_id, event_sequence, event_type, event_version,
               order_key, consumer_name)
            VALUES (${tenant}, ${foreignEvent.id}, ${foreignEvent.event_sequence},
                    'awcms.social_publishing.job.failed', '1.0', 'probe',
                    'hr_workforce.attendance_correction_settler')
          `
        )
      );
      expectRefused(
        "flipping the dedupe flag of an in-flight job",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs SET dedupe_key_supported = true
            WHERE tenant_id = ${tenant} AND id = ${inFlight}
          `
        )
      );

      // What the definer actually wrote, read back as the probing connection.
      await tx.unsafe("RESET ROLE");

      const after = (await tx`
        SELECT a.id, a.status, a.status_reason, a.version,
               h.state, h.reason_code
        FROM awcms_channel_accounts a
        LEFT JOIN awcms_channel_account_health h
          ON h.tenant_id = a.tenant_id AND h.account_id = a.id
        WHERE a.tenant_id = ${tenant}
      `) as {
        id: string;
        status: string;
        status_reason: string | null;
        version: number;
        state: string | null;
        reason_code: string | null;
      }[];
      const row = (id: string) =>
        after.find((candidate) => candidate.id === id);
      const degraded = row(facebook);

      if (
        degraded?.status !== "degraded" ||
        degraded.status_reason !== "PUBLISH_CREDENTIAL_REJECTED" ||
        Number(degraded.version) !== facebookVersion + 1 ||
        degraded.state !== "failing" ||
        degraded.reason_code !== "PUBLISH_CREDENTIAL_REJECTED"
      ) {
        failures.push(
          `the definer report did not write exactly its constants (got ${JSON.stringify(degraded)}; expected degraded, PUBLISH_CREDENTIAL_REJECTED, version ${facebookVersion + 1}, a failing health row)`
        );
      }
      if (row(revoked)?.status !== "revoked") {
        failures.push("the definer report moved a revoked account");
      }
      if (row(whatsapp)?.status !== "connected" || row(whatsapp)?.state) {
        failures.push("the definer report touched a WhatsApp account");
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_social_dispatch write-boundary probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (failures.length > 0) {
    return {
      ran: true,
      finding: `awcms_social_dispatch write boundary (sql/373, sql/426, sql/427) does not hold: ${failures.join("; ")}`
    };
  }

  return { ran: true };
}

// ---------------------------------------------------------------------------
// sql/775 (Issue #1147): the Instagram half of the dispatcher's write bounds.
// The pins above fix the policies' words; this probe runs the statements as the
// role, in a rolled-back transaction, so a policy that reads right but admits
// the wrong value (a Facebook-shaped id or a URL for an Instagram job, a token
// shaped like a code) is a finding too.
// ---------------------------------------------------------------------------

export async function probeSocialDispatchInstagramBoundary(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper OR pg_has_role(current_user, ${SOCIAL_DISPATCH_ROLE}, 'SET') AS can
    FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeSocialDispatchInstagramBoundary", { ran: false });
  }

  const failures: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `probe-${tenant.slice(0, 8)}`;

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      let seq = 0;
      const account = async (provider: string, kind: string, status: string) =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status)
            VALUES (${tenant}, ${provider}, ${kind}, ${`probe-${(seq += 1)}`},
                    'probe', 'oauth2', ${status})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const instagram = await account(
        "instagram",
        "professional_account",
        "connected"
      );
      const revoked = await account(
        "instagram",
        "professional_account",
        "revoked"
      );
      const facebook = await account("facebook", "page", "connected");
      // One job per publication: a job is unique per (publication, account).
      const job = async (key: string): Promise<string> => {
        const publication = (
          (await tx`
            INSERT INTO awcms_social_publications
              (tenant_id, source_kind, trigger_event, state, title, caption,
               content_hash, approval_required)
            VALUES (${tenant}, 'manual', 'manual_editor_action', 'ready',
                    'probe', 'probe', ${key.repeat(64)}, false)
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;

        return (
          (await tx`
            INSERT INTO awcms_social_publish_jobs
              (tenant_id, publication_id, channel_account_id, provider,
               account_kind, variant, idempotency_key)
            VALUES (${tenant}, ${publication}, ${instagram}, 'instagram',
                    'professional_account', 'text', ${key.repeat(64)})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      };
      const jobs = [await job("a"), await job("b"), await job("c")];

      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

      const attempt = async (
        statement: () => Promise<unknown[]>
      ): Promise<number> => {
        try {
          return await tx.savepoint(async () => {
            const result = (await statement()) as unknown[] & {
              count?: number;
            };

            return result.count ?? result.length;
          });
        } catch {
          return -1;
        }
      };
      const refused = (what: string, got: number) => {
        if (got > 0) failures.push(`${what} was allowed`);
      };
      const publish = (id: string, postId: string, url: string | null) =>
        attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET status = 'published', published_at = now(),
                external_post_id = ${postId}, external_post_url = ${url}
            WHERE tenant_id = ${tenant} AND id = ${id} RETURNING id
          `
        );

      // Claim first, as the dispatcher does: a queued job cannot become
      // published at all, so every refusal below would be vacuous without it.
      const claimed = await attempt(
        () => tx`
          UPDATE awcms_social_publish_jobs
          SET status = 'publishing', dedupe_key_supported = true
          WHERE tenant_id = ${tenant} AND id = ${jobs[0]!} RETURNING id
        `
      );

      if (claimed !== 1) {
        failures.push(
          `claiming a queued Instagram job was refused (changed ${claimed}, expected 1)`
        );
      }

      refused(
        "a Facebook-shaped post id on an Instagram job",
        await publish(jobs[0]!, "111_222", null)
      );
      refused(
        "a token-shaped post id on an Instagram job",
        await publish(jobs[0]!, "IGAAabcDEF123xyzMixedCase", null)
      );
      refused(
        "a post URL on an Instagram job",
        await publish(
          jobs[0]!,
          "17900000000000003",
          "https://www.instagram.com/p/abc/"
        )
      );
      refused(
        "a free code as an Instagram failure_code",
        await attempt(
          () => tx`
            UPDATE awcms_social_publish_jobs
            SET failure_code = 'IGAAABCDEF0123456789'
            WHERE tenant_id = ${tenant} AND id = ${jobs[1]!} RETURNING id
          `
        )
      );

      const stored = await publish(jobs[0]!, "17900000000000003", null);

      if (stored !== 1) {
        failures.push(
          `storing the admitted Instagram media id was refused (changed ${stored}, expected 1)`
        );
      }

      const coded = await attempt(
        () => tx`
          UPDATE awcms_social_publish_jobs
          SET failure_code = 'IG_MEDIA_REJECTED'
          WHERE tenant_id = ${tenant} AND id = ${jobs[2]!} RETURNING id
        `
      );

      if (coded !== 1) {
        failures.push(
          `writing a declared Instagram failure code was refused (changed ${coded}, expected 1)`
        );
      }

      const report = async (accountId: string): Promise<string> => {
        try {
          return await tx.savepoint(async () => {
            const rows = (await tx`
              SELECT awcms_social_report_credential_rejected(
                ${tenant}::uuid, ${accountId}::uuid
              ) AS code
            `) as { code: string }[];

            return rows[0]?.code ?? "none";
          });
        } catch {
          return "refused";
        }
      };
      const answers: [string, string, string][] = [
        ["a live Instagram account", await report(instagram), "DEGRADED"],
        ["the same account again", await report(instagram), "UNCHANGED"],
        ["a revoked Instagram account", await report(revoked), "UNCHANGED"]
      ];

      for (const [what, got, want] of answers) {
        if (got !== want) {
          failures.push(
            `reporting ${what} credential rejected answered ${got}, expected ${want}`
          );
        }
      }

      await tx.unsafe("RESET ROLE");

      const after = (await tx`
        SELECT id, status FROM awcms_channel_accounts
        WHERE tenant_id = ${tenant}
      `) as { id: string; status: string }[];
      const status = (id: string) => after.find((row) => row.id === id)?.status;

      if (status(instagram) !== "degraded") {
        failures.push(
          "the report did not degrade a connected Instagram account"
        );
      }
      if (status(revoked) !== "revoked") {
        failures.push("the report moved a revoked Instagram account");
      }
      if (status(facebook) !== "connected") {
        failures.push("the Instagram report touched a Facebook account");
      }

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_social_dispatch Instagram write-boundary probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (failures.length > 0) {
    return {
      ran: true,
      finding: `awcms_social_dispatch Instagram write boundary (sql/775) does not hold: ${failures.join("; ")}`
    };
  }

  return { ran: true };
}

// ---------------------------------------------------------------------------
// sql/386 (Issue #1145, residual L8 of ADR-0157): the social dispatcher's
// source re-check. Two SECURITY DEFINER functions answer one closed code per
// (tenant, id); the dispatcher's role holds EXECUTE and no read of either table.
// ---------------------------------------------------------------------------

/** The NOLOGIN owner of the two re-check functions. */
export const SOCIAL_SOURCE_CHECK_ROLE = "awcms_social_source_check";

/** It holds no table-level privilege anywhere. */
export const SOCIAL_SOURCE_CHECK_ROLE_GRANTS: Record<string, string[]> = {};

/** Exactly the columns the two bodies read, both directions. */
export const SOCIAL_SOURCE_CHECK_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS = {
  awcms_blog_posts: {
    SELECT: [
      "tenant_id",
      "id",
      "status",
      "visibility",
      "published_at",
      "unpublish_at",
      "deleted_at"
    ]
  },
  awcms_news_media_objects: {
    SELECT: [
      "tenant_id",
      "id",
      "status",
      "visibility",
      "deleted_at",
      "rights_verification_status",
      "copyright_status"
    ]
  }
};

/**
 * A SECURITY DEFINER function pinned EXACTLY: its whitespace-normalised body,
 * owner, language, volatility, `search_path`, return type, and the complete
 * list of roles that may EXECUTE it (the owner and `executors`, never PUBLIC).
 * A substring pin would pass a body that drops the tenant binding, admits a
 * `private` article or a `rejected` rights adjudication; an exact pin passes
 * only what was reviewed. Changing one is a migration AND an edit here.
 */
export type PinnedDefinerFunction = {
  /** `regprocedure` text, e.g. `awcms_x(uuid,uuid)`. */
  signature: string;
  owner: string;
  executors: readonly string[];
  body: string;
  /** `pg_proc.provolatile`; defaults to `s` (STABLE, a read-only answer). A writer is `v`. */
  volatility?: "s" | "v";
  /**
   * What the function returns. Defaults to one `text` (every earlier pin);
   * `integer` is a count (sql/881 proposer) and `set` is a `RETURNS TABLE`
   * (sql/881 eligibility), which PostgreSQL records as `record` with `proretset`.
   */
  returns?:
    "text" | "integer" | "boolean" | "uuid" | "void" | "set" | "trigger";
  /**
   * The one `SET search_path` the function carries (default `public, pg_temp`,
   * every earlier pin). `pg_catalog, public, pg_temp` is the convention of the
   * trigger functions (sql/296); a SECURITY DEFINER function must keep the
   * default, which is what the X3 check of the schema-create readiness demands.
   */
  searchPath?: string;
};

/**
 * The same pin with the SHA-256 of the whitespace-normalized body. For a body
 * that is one plain write: spelled out in a script it reads as a second writer
 * of the table to `modules:table-writes:check` (#2402).
 */
export type DigestPinnedDefinerFunction = Omit<
  PinnedDefinerFunction,
  "body"
> & { body: { sha256: string } };

export const SOCIAL_SOURCE_CHECK_FUNCTIONS: readonly PinnedDefinerFunction[] = [
  {
    signature: "awcms_social_source_article_state(uuid,uuid)",
    owner: SOCIAL_SOURCE_CHECK_ROLE,
    executors: [SOCIAL_DISPATCH_ROLE],
    body: "BEGIN IF p_tenant_id IS NULL OR p_article_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_social_source_article_state: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; IF EXISTS ( SELECT 1 FROM awcms_blog_posts AS p WHERE p.tenant_id = p_tenant_id AND p.id = p_article_id AND p.deleted_at IS NULL AND p.status = 'published' AND p.visibility IN ('public', 'unlisted') AND p.published_at IS NOT NULL AND p.published_at <= now() AND (p.unpublish_at IS NULL OR p.unpublish_at > now()) ) THEN RETURN 'PUBLISHED'; END IF; RETURN 'SOURCE_RETRACTED'; END;"
  },
  {
    signature: "awcms_social_source_media_state(uuid,uuid)",
    owner: SOCIAL_SOURCE_CHECK_ROLE,
    executors: [SOCIAL_DISPATCH_ROLE],
    body: "DECLARE v_status text; v_visibility text; v_rights text; v_copyright text; BEGIN IF p_tenant_id IS NULL OR p_media_object_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_social_source_media_state: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; SELECT m.status, m.visibility, m.rights_verification_status, m.copyright_status INTO v_status, v_visibility, v_rights, v_copyright FROM awcms_news_media_objects AS m WHERE m.tenant_id = p_tenant_id AND m.id = p_media_object_id AND m.deleted_at IS NULL; IF NOT FOUND OR v_status IS NULL OR v_status NOT IN ('verified', 'attached') OR v_visibility IS DISTINCT FROM 'public' THEN RETURN 'MEDIA_UNAVAILABLE'; END IF; IF v_rights IS DISTINCT FROM 'verified' OR v_copyright IS NULL OR v_copyright NOT IN ( 'owned', 'licensed', 'public_domain', 'permission_granted', 'fair_use' ) THEN RETURN 'MEDIA_RIGHTS_REVOKED'; END IF; RETURN 'AVAILABLE'; END;"
  }
];

/**
 * sql/426 (the #1145 credential-path review, HIGH): the NOLOGIN, memberless
 * owner of the dispatcher's "credential rejected" report. Column privileges on
 * exactly what the body reads and writes; no table-level privilege.
 */
export const SOCIAL_CREDENTIAL_REPORT_ROLE = "awcms_social_credential_report";

export const SOCIAL_CREDENTIAL_REPORT_ROLE_GRANTS: Record<string, string[]> =
  {};

export const SOCIAL_CREDENTIAL_REPORT_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS =
  {
    awcms_channel_accounts: {
      SELECT: [
        "tenant_id",
        "id",
        "provider",
        "account_kind",
        "status",
        "deleted_at",
        "version",
        // sql/570 (Issue #1157): the channel's authorising bot and the
        // connection instant the verification function keeps.
        "parent_account_id",
        "connected_at",
        // sql/660 (Issue #1712): the verification function's join reads the
        // marker of the authorising bot; it holds no write on it.
        "publish_authorized"
      ],
      UPDATE: [
        "status",
        "status_reason",
        "updated_at",
        "version",
        "connected_at"
      ]
    },
    awcms_channel_account_health: {
      SELECT: ["tenant_id", "account_id", "state", "reason_code", "checked_at"],
      INSERT: ["tenant_id", "account_id", "state", "reason_code", "checked_at"],
      UPDATE: ["state", "reason_code", "checked_at", "updated_at"]
    },
    // sql/570 (Issue #1157): the verified rights ARE the `publish` capability.
    awcms_channel_account_capabilities: {
      SELECT: [
        "tenant_id",
        "account_id",
        "capability",
        "state",
        "evidence_kind",
        "evidence_ref",
        "matrix_version",
        "verified_at"
      ],
      INSERT: [
        "tenant_id",
        "account_id",
        "capability",
        "state",
        "evidence_kind",
        "evidence_ref",
        "matrix_version",
        "verified_at"
      ],
      UPDATE: [
        "state",
        "evidence_kind",
        "evidence_ref",
        "matrix_version",
        "verified_at",
        "updated_at"
      ]
    }
  };

/**
 * The one write the dispatcher makes on the account model (sql/426): every
 * value is a constant of the body, so the role states a fact ("the provider
 * refused this account's credential") and cannot choose a version, a reason or
 * a timestamp. Pinned exactly, VOLATILE (it writes).
 */
export const SOCIAL_DISPATCH_DEFINER_FUNCTIONS: readonly PinnedDefinerFunction[] =
  [
    {
      // sql/570 (Issue #1157) widens the sql/426 body to a Telegram channel;
      // sql/775 (Issue #1147) to an Instagram professional account.
      signature: "awcms_social_report_credential_rejected(uuid,uuid)",
      owner: SOCIAL_CREDENTIAL_REPORT_ROLE,
      executors: [SOCIAL_DISPATCH_ROLE],
      volatility: "v",
      body: "DECLARE v_status text; BEGIN IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_social_report_credential_rejected: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; SELECT a.status INTO v_status FROM awcms_channel_accounts AS a WHERE a.tenant_id = p_tenant_id AND a.id = p_account_id AND ( (a.provider = 'facebook' AND a.account_kind = 'page') OR (a.provider = 'instagram' AND a.account_kind = 'professional_account') OR (a.provider = 'telegram' AND a.account_kind = 'channel') ) AND a.deleted_at IS NULL FOR UPDATE; IF NOT FOUND THEN RETURN 'NOT_A_PUBLISHER'; END IF; INSERT INTO awcms_channel_account_health (tenant_id, account_id, state, reason_code, checked_at) VALUES (p_tenant_id, p_account_id, 'failing', 'PUBLISH_CREDENTIAL_REJECTED', now()) ON CONFLICT (tenant_id, account_id) DO UPDATE SET state = EXCLUDED.state, reason_code = EXCLUDED.reason_code, checked_at = EXCLUDED.checked_at, updated_at = now(); IF v_status IS DISTINCT FROM 'connected' THEN RETURN 'UNCHANGED'; END IF; UPDATE awcms_channel_accounts SET status = 'degraded', status_reason = 'PUBLISH_CREDENTIAL_REJECTED', updated_at = now(), version = version + 1 WHERE tenant_id = p_tenant_id AND id = p_account_id AND status = 'connected' AND deleted_at IS NULL; RETURN 'DEGRADED'; END;"
    },
    {
      // sql/570 (Issue #1157, ADR-0152 E3): the Telegram channel rights
      // verdict. The role states a closed verdict; the body decides every
      // value (health, status, version, the publish capability and its
      // evidence).
      signature: "awcms_social_report_telegram_channel_check(uuid,uuid,text)",
      owner: SOCIAL_CREDENTIAL_REPORT_ROLE,
      executors: [SOCIAL_DISPATCH_ROLE],
      volatility: "v",
      body: "DECLARE v_status text; v_parent_status text; v_result text; v_reason text; BEGIN IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_verdict IS NULL OR p_verdict NOT IN ( 'OK', 'NOT_ADMIN', 'RIGHT_MISSING', 'CHAT_UNREACHABLE', 'NOT_A_CHANNEL', 'TOKEN_REJECTED', 'ID_MISMATCH' ) THEN RAISE EXCEPTION 'awcms_social_report_telegram_channel_check: unknown verdict' USING ERRCODE = '22023'; END IF; SELECT a.status, b.status INTO v_status, v_parent_status FROM awcms_channel_accounts AS a LEFT JOIN awcms_channel_accounts AS b ON b.tenant_id = a.tenant_id AND b.id = a.parent_account_id AND b.provider = 'telegram' AND b.account_kind = 'bot' AND b.deleted_at IS NULL AND b.publish_authorized WHERE a.tenant_id = p_tenant_id AND a.id = p_account_id AND a.provider = 'telegram' AND a.account_kind = 'channel' AND a.deleted_at IS NULL FOR UPDATE OF a; -- Unknown, another tenant's, another kind, or a channel whose authorising bot -- is not live, `connected` and authorised to publish (Issue #1712): one -- answer, nothing written. IF NOT FOUND OR v_parent_status IS DISTINCT FROM 'connected' THEN RETURN 'NOT_A_CHANNEL'; END IF; v_reason := CASE WHEN p_verdict = 'OK' THEN NULL ELSE 'TG_RIGHTS_' || p_verdict END; INSERT INTO awcms_channel_account_health (tenant_id, account_id, state, reason_code, checked_at) VALUES (p_tenant_id, p_account_id, CASE WHEN p_verdict = 'OK' THEN 'ok' ELSE 'failing' END, v_reason, now()) ON CONFLICT (tenant_id, account_id) DO UPDATE SET state = EXCLUDED.state, reason_code = EXCLUDED.reason_code, checked_at = EXCLUDED.checked_at, updated_at = now(); IF p_verdict = 'OK' THEN IF v_status IN ('pending', 'degraded') THEN UPDATE awcms_channel_accounts SET status = 'connected', status_reason = NULL, connected_at = COALESCE(connected_at, now()), updated_at = now(), version = version + 1 WHERE tenant_id = p_tenant_id AND id = p_account_id AND status IN ('pending', 'degraded') AND deleted_at IS NULL; -- The verified rights ARE the publish evidence (ADR-0152: stored as the -- capability grant with its evidence time). A row an administrator set to -- `denied` (or left pending approval) is the tenant's decision and is -- never overwritten; an absent or already granted row is (re)written. -- `matrix_version` is PROVIDER_MATRIX_VERSION (a test holds them equal). INSERT INTO awcms_channel_account_capabilities (tenant_id, account_id, capability, state, evidence_kind, evidence_ref, matrix_version, verified_at) VALUES (p_tenant_id, p_account_id, 'publish', 'granted', 'scope_list_hash', 'sha256:' || encode( sha256(convert_to('telegram_channel_rights:administrator:can_post_messages', 'UTF8')), 'hex'), 1, now()) ON CONFLICT (tenant_id, account_id, capability) DO UPDATE SET evidence_kind = EXCLUDED.evidence_kind, evidence_ref = EXCLUDED.evidence_ref, matrix_version = EXCLUDED.matrix_version, verified_at = EXCLUDED.verified_at, updated_at = now() WHERE awcms_channel_account_capabilities.state = 'granted'; v_result := 'CONNECTED'; ELSIF v_status = 'connected' THEN v_result := 'UNCHANGED'; ELSE v_result := 'INACTIVE'; END IF; ELSIF v_status = 'connected' THEN UPDATE awcms_channel_accounts SET status = 'degraded', status_reason = v_reason, updated_at = now(), version = version + 1 WHERE tenant_id = p_tenant_id AND id = p_account_id AND status = 'connected' AND deleted_at IS NULL; v_result := 'DEGRADED'; ELSE IF v_status IN ('pending', 'degraded') THEN -- No transition, but the channel moves to the back of the verification -- queue (`updated_at` is its order), so a failing channel does not starve -- the others. `version` is untouched: the role cannot walk it up. UPDATE awcms_channel_accounts SET updated_at = now() WHERE tenant_id = p_tenant_id AND id = p_account_id AND status IN ('pending', 'degraded') AND deleted_at IS NULL; END IF; v_result := 'UNCHANGED'; END IF; RETURN v_result; END;"
    }
  ];

/**
 * L2 of the #1145 credential-path review: the sql/373 guard that keeps the
 * role from flipping `dedupe_key_supported` on an in-flight job (and so from
 * re-sending a post whose provider does not dedupe). It used to be caught only
 * by the behavioural probe, which does not run on the usual production
 * readiness connection (`awcms_app`); now its body is pinned exactly too.
 */
export const SOCIAL_DISPATCH_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_social_publish_jobs",
    trigger: "awcms_social_publish_jobs_dedupe_flag_guard",
    fn: "awcms_social_publish_jobs_dedupe_flag_guard",
    events: "update",
    body: "BEGIN IF current_user = 'awcms_social_dispatch' AND NEW.dedupe_key_supported IS DISTINCT FROM OLD.dedupe_key_supported AND NOT ( OLD.status IN ('queued', 'retry_wait') AND NEW.status = 'publishing' ) THEN RAISE EXCEPTION 'the social dispatcher sets dedupe_key_supported only when it claims a job' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * `awcms_social_token` (sql/479, ADR-0174 slice S1, Issue #1473): the THIRD
 * social-credential role, through which the token-exchange and token-refresh
 * jobs (slices S2 and S3) will write provider tokens into the vault. Table-level
 * it holds only DELETE on the secrets (DELETE has no column form), bounded by a
 * RESTRICTIVE policy that mirrors its read; everything else is a column grant.
 */
export const SOCIAL_TOKEN_ROLE = "awcms_social_token";

/**
 * `awcms_channel_reply` (sql/1005, Issue #2333): the role a job that REPLIES
 * logs in as. It reads the access token of an account that may reply right now,
 * holds no table-level privilege, writes nothing itself and executes exactly one
 * definer: the report of a refused token (sql/1111, ADR-0205).
 */
export const CHANNEL_REPLY_ROLE = "awcms_channel_reply";

export const CHANNEL_REPLY_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Partial<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "provider",
      "account_kind",
      "external_id",
      "auth_mode",
      "connection_id",
      "parent_account_id",
      "secret_id",
      "status",
      "deleted_at"
    ]
  },
  awcms_channel_account_capabilities: {
    SELECT: [
      "tenant_id",
      "account_id",
      "capability",
      "state",
      "evidence_kind",
      "evidence_ref",
      "matrix_version"
    ]
  },
  awcms_channel_provider_connections: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      // sql/1110 (ADR-0205): the token policy names the purpose, the resolver
      // the scopes the person granted.
      "purpose",
      "granted_scopes",
      "grant_state",
      "access_secret_id",
      "expires_at"
    ]
  },
  awcms_channel_secrets: {
    SELECT: ["id", "tenant_id", "purpose", "ciphertext"]
  }
};

const CHANNEL_REPLY_PROVIDERS =
  "(provider = ANY (ARRAY['facebook'::text, 'instagram'::text]))";

/** sql/1005, sql/1110, sql/1111: every row bound of the reply role, exactly. */
export const CHANNEL_REPLY_PINNED_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_channel_accounts",
    policy: "awcms_channel_accounts_channel_reply_providers",
    role: CHANNEL_REPLY_ROLE,
    command: "r",
    expression: CHANNEL_REPLY_PROVIDERS
  },
  {
    table: "awcms_channel_account_capabilities",
    policy: "awcms_channel_account_capabilities_channel_reply_only",
    role: CHANNEL_REPLY_ROLE,
    command: "r",
    // sql/1111: whether the token may answer a message or a comment.
    expression:
      "(capability = ANY (ARRAY['reply'::text, 'dm'::text, 'comments'::text]))"
  },
  {
    table: "awcms_channel_provider_connections",
    policy: "awcms_channel_provider_connections_channel_reply_providers",
    role: CHANNEL_REPLY_ROLE,
    command: "r",
    expression: CHANNEL_REPLY_PROVIDERS
  },
  {
    table: "awcms_channel_secrets",
    policy: "awcms_channel_secrets_channel_reply_token",
    role: CHANNEL_REPLY_ROLE,
    command: "r",
    expression:
      "((purpose = 'provider_access_token'::text) AND (EXISTS ( SELECT 1 FROM ((awcms_channel_provider_connections c JOIN awcms_channel_accounts a ON (((a.tenant_id = c.tenant_id) AND (a.connection_id = c.id) AND (a.provider = c.provider)))) JOIN awcms_channel_account_capabilities k ON (((k.tenant_id = a.tenant_id) AND (k.account_id = a.id)))) WHERE ((c.tenant_id = awcms_channel_secrets.tenant_id) AND (c.access_secret_id = awcms_channel_secrets.id) AND (c.purpose = 'conversation'::text) AND (c.grant_state = 'active'::text) AND ((c.expires_at IS NULL) OR (c.expires_at > now())) AND (((a.provider = 'facebook'::text) AND (a.account_kind = 'page'::text)) OR ((a.provider = 'instagram'::text) AND (a.account_kind = 'professional_account'::text))) AND (a.deleted_at IS NULL) AND (a.status = 'connected'::text) AND (k.capability = 'reply'::text) AND (k.state = 'granted'::text)))))"
  }
];

/** sql/1111 (Issue #2358, ADR-0205): the owner of the two functions that end a grant. */
export const CHANNEL_GRANT_END_ROLE = "awcms_channel_grant_end";

/**
 * What that owner may touch, exactly. A definer body runs with the OWNER's
 * privileges, so these grants are the real boundary of both functions: no token
 * column can be written, and no secret can be read.
 */
export const CHANNEL_GRANT_END_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS = {
  awcms_channel_provider_connections: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      "purpose",
      "grant_state",
      "access_secret_id",
      "refresh_lease_until",
      "version",
      "updated_at"
    ],
    UPDATE: ["grant_state", "refresh_lease_until", "version", "updated_at"]
  },
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      "account_kind",
      "connection_id",
      "status",
      "deleted_at",
      "version"
    ],
    UPDATE: ["status", "status_reason", "version", "updated_at"]
  },
  awcms_channel_account_capabilities: {
    SELECT: ["tenant_id", "account_id", "capability", "state"]
  },
  awcms_channel_account_health: {
    SELECT: ["tenant_id", "account_id", "state", "reason_code", "checked_at"],
    INSERT: ["tenant_id", "account_id", "state", "reason_code", "checked_at"],
    UPDATE: ["state", "reason_code", "checked_at", "updated_at"]
  },
  awcms_audit_events: {
    INSERT: [
      "tenant_id",
      "module_key",
      "action",
      "resource_type",
      "resource_id",
      "severity",
      "message",
      "attributes"
    ]
  }
};

/**
 * The ONE SECURITY DEFINER function `awcms_channel_reply` may EXECUTE. The body
 * is the boundary of a compromised reply job: it can end the grants it could
 * already reply from, and nothing else.
 */
export const CHANNEL_REPLY_DEFINER_FUNCTIONS: readonly PinnedDefinerFunction[] =
  [
    {
      signature:
        "awcms_channel_report_reply_credential_rejected(uuid,uuid,uuid)",
      owner: CHANNEL_GRANT_END_ROLE,
      executors: [CHANNEL_REPLY_ROLE],
      volatility: "v",
      body: "DECLARE v_connection_id uuid; v_provider text; v_grant_state text; v_secret_id uuid; v_lease_until timestamptz; v_updated_at timestamptz; BEGIN IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_secret_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_channel_report_reply_credential_rejected: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; -- The connection is locked first and the accounts after it, by the trigger: -- the order every other path takes them in. SELECT c.id, c.provider, c.grant_state, c.access_secret_id, c.refresh_lease_until, c.updated_at INTO v_connection_id, v_provider, v_grant_state, v_secret_id, v_lease_until, v_updated_at FROM awcms_channel_provider_connections AS c WHERE c.tenant_id = p_tenant_id AND c.purpose = 'conversation' AND c.id = ( SELECT a.connection_id FROM awcms_channel_accounts AS a JOIN awcms_channel_account_capabilities AS k ON k.tenant_id = a.tenant_id AND k.account_id = a.id WHERE a.tenant_id = p_tenant_id AND a.id = p_account_id AND a.deleted_at IS NULL AND ( (a.provider = 'facebook' AND a.account_kind = 'page') OR (a.provider = 'instagram' AND a.account_kind = 'professional_account') ) AND k.capability = 'reply' AND k.state = 'granted' ) FOR UPDATE; IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF; IF v_grant_state <> 'active' THEN RETURN 'NOT_ACTIVE'; END IF; IF v_secret_id IS DISTINCT FROM p_secret_id THEN RETURN 'STALE'; END IF; IF v_lease_until > now() AND v_updated_at > now() - interval '130 seconds' THEN RETURN 'REFRESHING'; END IF; UPDATE awcms_channel_provider_connections SET grant_state = 'expired', refresh_lease_until = NULL, version = version + 1, updated_at = now() WHERE tenant_id = p_tenant_id AND id = v_connection_id; INSERT INTO awcms_audit_events ( tenant_id, module_key, action, resource_type, resource_id, severity, message, attributes ) VALUES ( p_tenant_id, 'channel_accounts', 'channel_accounts.connection.authorization_ended', 'channel_provider_connection', v_connection_id::text, 'warning', 'The provider refused the token of a conversation connection. The connection ended and a person must authorize again.', jsonb_build_object( 'provider', v_provider, 'code', 'TOKEN_REFUSED', 'accountId', p_account_id ) ); RETURN 'ENDED'; END;"
    }
  ];

/**
 * sql/1111: when a conversation grant ends, its accounts stop. For EVERY writer,
 * so it is checked whether or not the split roles are in use.
 */
export const CHANNEL_AUTHORIZATION_END_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_channel_provider_connections",
    trigger: "awcms_channel_provider_connections_authorization_ended",
    fn: "awcms_channel_provider_connections_authorization_ended",
    events: "update",
    definerOwner: CHANNEL_GRANT_END_ROLE,
    body: "BEGIN IF NEW.purpose = 'conversation' AND OLD.grant_state = 'active' AND NEW.grant_state IN ('expired', 'failed') THEN -- In id order, as every path that ends several accounts locks them. PERFORM 1 FROM awcms_channel_accounts AS a WHERE a.tenant_id = NEW.tenant_id AND a.connection_id = NEW.id AND a.status = 'connected' AND a.deleted_at IS NULL ORDER BY a.id FOR UPDATE; WITH ended AS ( UPDATE awcms_channel_accounts AS a SET status = 'degraded', status_reason = 'AUTHORIZATION_ENDED', version = a.version + 1, updated_at = now() WHERE a.tenant_id = NEW.tenant_id AND a.connection_id = NEW.id AND a.status = 'connected' AND a.deleted_at IS NULL RETURNING a.id ) INSERT INTO awcms_channel_account_health (tenant_id, account_id, state, reason_code, checked_at) SELECT NEW.tenant_id, e.id, 'failing', 'AUTHORIZATION_ENDED', now() FROM ended AS e ON CONFLICT (tenant_id, account_id) DO UPDATE SET state = EXCLUDED.state, reason_code = EXCLUDED.reason_code, checked_at = EXCLUDED.checked_at, updated_at = now(); END IF; RETURN NEW; END;"
  }
];

/** sql/999 (Issue #2010): the owner of the one definer the token role reaches. */
export const CHANNEL_SUBJECT_BINDER_ROLE = "awcms_channel_subject_binder";

/**
 * The ONE SECURITY DEFINER function `awcms_social_token` may EXECUTE (Issue
 * #2010, security audit M1 of PR #1952), pinned exactly. Everything else
 * reachable through a definer is still a finding on its own.
 *
 * Why it exists: `external_subject_id` is deliberately absent from the role's
 * UPDATE grant (sql/479), because the unclaimed-connection sweep rests on that
 * column (sql/478, slice S1 audit lesson 5). Instagram's grant-shaped exchange
 * must still name the subject of a connection that already exists, so it goes
 * through this definer instead of a wider grant. The pin is what keeps that
 * narrow: the body may only write NULL -> value, is bounded to `instagram`
 * alone (the policies of sql/482 are silent inside a definer, and a bound
 * subject only means anything where the subject IS the account — sql/999 says
 * which providers those are and why), and refuses a tenant argument that is
 * not the transaction's.
 */
/**
 * What the definer's OWNER may touch, pinned (review of PR #2060, finding S2).
 *
 * The pin on the function body keeps the body narrow, but the body runs with
 * the OWNER's privileges, so the owner's grants are the real boundary. Without
 * this matrix a later `GRANT UPDATE (grant_state)` to the binder would widen
 * what that body could be rewritten to do, and `security:readiness` would not
 * notice. These two grants are exactly what sql/999 issues: read the five
 * columns the function reads, write the one column it writes.
 */
export const CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS =
  {
    awcms_channel_provider_connections: {
      SELECT: [
        "external_subject_id",
        "grant_state",
        "id",
        "provider",
        "tenant_id"
      ],
      UPDATE: ["external_subject_id"]
    }
  };

export const SOCIAL_TOKEN_DEFINER_FUNCTIONS: readonly PinnedDefinerFunction[] =
  [
    {
      signature: "awcms_channel_connection_bind_subject(uuid,uuid,text)",
      owner: CHANNEL_SUBJECT_BINDER_ROLE,
      executors: [SOCIAL_TOKEN_ROLE],
      volatility: "v",
      body: "DECLARE v_existing text; v_provider text; BEGIN IF p_tenant_id IS NULL OR p_connection_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_channel_connection_bind_subject: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; -- The same shape the column CHECK of sql/478 admits, refused here so the -- caller gets this function's own error instead of a constraint violation. IF p_external_subject_id IS NULL OR p_external_subject_id !~ '^[A-Za-z0-9_.:-]{1,128}$' THEN RAISE EXCEPTION 'awcms_channel_connection_bind_subject: the subject id is not one the column admits' USING ERRCODE = '22023'; END IF; -- Bound to the providers whose SUBJECT IS THE ACCOUNT, which is the only -- case where binding means anything: `account-directory.ts` compares the -- bound subject with the external id being registered. For `facebook`, -- `linkedin`, `youtube` and `tiktok` the token holder is NOT the account -- (sql/318: one connection can expose several accounts), so a subject bound -- there would refuse every legitimate registration. Instagram's grant names -- the professional account itself, and it is the only grant-shaped exchanger -- that exists; the others reach accounts through `outcome: 'subjects'`, which -- never calls this function. A provider joins this list when its exchanger -- lands AND its subject is checked to be the account — not before. SELECT c.provider, c.external_subject_id INTO v_provider, v_existing FROM awcms_channel_provider_connections AS c WHERE c.tenant_id = p_tenant_id AND c.id = p_connection_id AND c.grant_state = 'pending' FOR UPDATE; IF NOT FOUND THEN RETURN 'NOT_BINDABLE'; END IF; -- Distinct from NOT_BINDABLE on purpose: the connection is fine, this -- provider simply has no subject to bind, so the caller carries on with the -- activation instead of refusing it. IF v_provider <> 'instagram' THEN RETURN 'NOT_APPLICABLE'; END IF; IF v_existing IS NOT NULL THEN IF v_existing = p_external_subject_id THEN RETURN 'ALREADY_BOUND'; END IF; RAISE EXCEPTION 'awcms_channel_connection_bind_subject: a connection subject is set once and never changed' USING ERRCODE = '23514'; END IF; UPDATE awcms_channel_provider_connections SET external_subject_id = p_external_subject_id WHERE tenant_id = p_tenant_id AND id = p_connection_id; RETURN 'BOUND'; END;"
    }
  ];

/**
 * sql/1110 (Issue #2358, ADR-0205): what a connection was authorized FOR.
 *
 * Which database role may read a token rests on the purpose of its connection,
 * and who may complete an authorization on the session its state names. Both are
 * properties of the row for EVERY writer, so a dropped or rewritten trigger is a
 * finding whether or not the split roles are in use.
 */
export const CHANNEL_CONNECTION_PURPOSE_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_channel_oauth_states",
    trigger: "awcms_channel_oauth_states_origin_set_once",
    fn: "awcms_channel_oauth_state_origin_set_once",
    events: "update",
    columns: ["purpose", "initiated_session_id"],
    body: "BEGIN IF NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.initiated_session_id IS DISTINCT FROM OLD.initiated_session_id THEN RAISE EXCEPTION 'the purpose and the session of an OAuth state never change' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_channel_provider_connections",
    trigger: "awcms_channel_provider_connections_purpose_set_once",
    fn: "awcms_channel_connection_purpose_set_once",
    events: "update",
    columns: ["purpose"],
    body: "BEGIN IF NEW.purpose IS DISTINCT FROM OLD.purpose THEN RAISE EXCEPTION 'the purpose of a provider connection never changes' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: "awcms_channel_provider_connections",
    trigger: "awcms_channel_provider_connections_purpose_of_state",
    fn: "awcms_channel_connection_purpose_of_state",
    events: "insert",
    body: "BEGIN IF NEW.oauth_state_id IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM awcms_channel_oauth_states s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.oauth_state_id AND s.purpose = NEW.purpose ) THEN RAISE EXCEPTION 'a provider connection has the purpose of the authorization it came from' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/480 (Issue #2063 item 4; review of PR #2060, finding S3): set-once as a
 * property of the COLUMN.
 *
 * The four guards of sql/479, sql/482, sql/670 and sql/830 act for
 * `awcms_social_token` alone, and the definer of sql/999 only binds through its
 * own body. This trigger refuses any change to a non-NULL `external_subject_id`
 * whoever the writer is, which is what the unclaimed-connection sweep and the
 * retention floor on top of it actually rest on. Pinned here because a dropped
 * trigger is silent: nothing else would notice that the column stopped being
 * set-once.
 */
export const CHANNEL_CONNECTION_SUBJECT_SET_ONCE_TRIGGERS: readonly PinnedTrigger[] =
  [
    {
      table: "awcms_channel_provider_connections",
      trigger: "awcms_channel_provider_connections_subject_set_once",
      fn: "awcms_channel_connection_subject_set_once",
      events: "update",
      // sql/480 declares `BEFORE UPDATE OF external_subject_id`, so the
      // narrowing is reviewed and pinned (Issue #1937). Widening or moving it is
      // a finding.
      columns: ["external_subject_id"],
      body: "BEGIN IF OLD.external_subject_id IS NOT NULL AND NEW.external_subject_id IS DISTINCT FROM OLD.external_subject_id THEN RAISE EXCEPTION 'awcms_channel_provider_connections.external_subject_id is set once and never changed' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
    }
  ];

export const SOCIAL_TOKEN_ROLE_GRANTS: Record<string, string[]> = {
  awcms_channel_secrets: ["DELETE"]
};

export const SOCIAL_TOKEN_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS = {
  awcms_tenants: { SELECT: ["id", "status"] },
  awcms_tenant_modules: { SELECT: ["tenant_id", "module_key", "enabled"] },
  awcms_channel_provider_connections: {
    SELECT: [
      "id",
      "tenant_id",
      "provider",
      "auth_mode",
      "grant_state",
      "label",
      "granted_scopes",
      "issued_at",
      "expires_at",
      "refresh_expires_at",
      "revoked_at",
      "access_secret_id",
      "refresh_secret_id",
      "pending_code_secret_id",
      "oauth_state_id",
      "connected_by",
      "business_scope_type",
      "business_scope_id",
      "refresh_lease_until",
      "refresh_failure_count",
      "version",
      "created_at",
      "external_subject_id",
      // sql/900 (Issue #1839 item 2): the audit policy compares it with now().
      "updated_at",
      // sql/1110 (ADR-0205): which connector serves the row.
      "purpose"
    ],
    UPDATE: [
      "grant_state",
      "access_secret_id",
      "refresh_secret_id",
      "pending_code_secret_id",
      "granted_scopes",
      "scope_list_hash",
      "issued_at",
      "expires_at",
      "refresh_expires_at",
      "refresh_lease_until",
      "refresh_failure_count",
      "updated_at",
      "version",
      // sql/482: the two closing transitions stamp it (the guard bounds it to now()).
      "revoked_at"
    ],
    // sql/482: one connection per Page, derived from a claimed hand-off.
    INSERT: [
      "tenant_id",
      "provider",
      "auth_mode",
      "grant_state",
      "granted_scopes",
      "scope_list_hash",
      "issued_at",
      "expires_at",
      "access_secret_id",
      "oauth_state_id",
      "connected_by",
      "business_scope_type",
      "business_scope_id",
      "external_subject_id",
      // sql/1110: copied from the hand-off.
      "purpose"
    ]
  },
  // sql/1410 (Issue #2358): which app secret a tenant's connector uses.
  awcms_channel_provider_apps: {
    SELECT: ["tenant_id", "provider", "app_id", "secret_id"]
  },
  awcms_channel_oauth_states: {
    // `purpose`: sql/1110, compared by the insert trigger of the connections.
    SELECT: ["id", "tenant_id", "pkce_secret_id", "requested_scopes", "purpose"]
  },
  // sql/482: whether an account claims a connection (the unclaimed sweep), and nothing else.
  awcms_channel_accounts: {
    SELECT: ["tenant_id", "connection_id", "status", "deleted_at"]
  },
  // sql/482: its own audit rows, value-bounded by a RESTRICTIVE policy.
  awcms_audit_events: {
    INSERT: [
      "tenant_id",
      "actor_tenant_user_id",
      "actor_tenant_id",
      "delegated_grant_id",
      "module_key",
      "action",
      "resource_type",
      "resource_id",
      "severity",
      "message",
      "attributes",
      "correlation_id"
    ]
  },
  awcms_channel_secrets: {
    SELECT: [
      "id",
      "tenant_id",
      "purpose",
      "ciphertext",
      "created_by",
      "created_at"
    ],
    INSERT: ["id", "tenant_id", "purpose", "ciphertext", "key_id", "created_by"]
  }
};

const SOCIAL_TOKEN_CONNECTION_VIEW = `((provider = ANY (${SIX_SOCIAL_PROVIDERS})) AND (grant_state = ANY (ARRAY['pending'::text, 'active'::text, 'expired'::text, 'failed'::text])))`;

/** Each secret purpose only through the one connection (or state) column that references it. */
const SOCIAL_TOKEN_SECRET_VIEW = [
  `((purpose = 'oauth_authorization_code'::text) AND (EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE ((c.tenant_id = awcms_channel_secrets.tenant_id) AND (c.pending_code_secret_id = awcms_channel_secrets.id) AND (c.grant_state = 'pending'::text) AND (c.provider = ANY (${SIX_SOCIAL_PROVIDERS}))))))`,
  `((purpose = 'oauth_pkce_verifier'::text) AND (EXISTS ( SELECT 1 FROM (awcms_channel_oauth_states s JOIN awcms_channel_provider_connections c ON (((c.tenant_id = s.tenant_id) AND (c.oauth_state_id = s.id)))) WHERE ((s.tenant_id = awcms_channel_secrets.tenant_id) AND (s.pkce_secret_id = awcms_channel_secrets.id) AND (c.grant_state = 'pending'::text) AND (c.provider = ANY (${SIX_SOCIAL_PROVIDERS}))))))`,
  `((purpose = 'provider_access_token'::text) AND (EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE ((c.tenant_id = awcms_channel_secrets.tenant_id) AND (c.access_secret_id = awcms_channel_secrets.id) AND (c.grant_state = ANY (ARRAY['active'::text, 'expired'::text])) AND (c.provider = ANY (${SIX_SOCIAL_PROVIDERS}))))))`,
  `((purpose = 'provider_refresh_token'::text) AND (EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE ((c.tenant_id = awcms_channel_secrets.tenant_id) AND (c.refresh_secret_id = awcms_channel_secrets.id) AND (c.grant_state = ANY (ARRAY['active'::text, 'expired'::text])) AND (c.provider = ANY (${SIX_SOCIAL_PROVIDERS}))))))`,
  // Security audit M1: a token THIS transaction stored (the only pointer
  // target the transition guard admits), so the guard can see it.
  "((purpose = ANY (ARRAY['provider_access_token'::text, 'provider_refresh_token'::text])) AND (created_by IS NULL) AND (created_at = now()))"
].join(" OR ");

/**
 * sql/1410: the role also READS the app secret of a tenant's own provider app,
 * through the row that references it. The delete policy keeps the narrower view.
 */
const SOCIAL_TOKEN_SECRET_READ_VIEW = `${SOCIAL_TOKEN_SECRET_VIEW} OR ((purpose = 'provider_app_secret'::text) AND (EXISTS ( SELECT 1 FROM awcms_channel_provider_apps p WHERE ((p.tenant_id = awcms_channel_secrets.tenant_id) AND (p.secret_id = awcms_channel_secrets.id)))))`;

/**
 * sql/479: every row and value bound of `awcms_social_token`, pinned with its
 * USING and its WITH CHECK, exactly. A dropped correlation, a `true OR`, a
 * widened state or purpose list, a provider test removed, or a WITH CHECK that
 * no longer mirrors the USING is a finding.
 */
export const SOCIAL_TOKEN_PINNED_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_channel_provider_connections",
    policy: "awcms_channel_provider_connections_social_token_read",
    role: SOCIAL_TOKEN_ROLE,
    command: "r",
    // sql/482: `revoked` admitted (a revoked row holds no credential
    // reference); the secret policies still admit a token only through an
    // active/expired connection or a pending hand-off.
    expression: `((provider = ANY (${SIX_SOCIAL_PROVIDERS})) AND (grant_state = ANY (ARRAY['pending'::text, 'active'::text, 'expired'::text, 'failed'::text, 'revoked'::text])))`
  },
  {
    table: "awcms_channel_provider_connections",
    policy: "awcms_channel_provider_connections_social_token_update",
    role: SOCIAL_TOKEN_ROLE,
    command: "w",
    expression: SOCIAL_TOKEN_CONNECTION_VIEW,
    // sql/482: `revoked` is the one state a row may LEAVE the view into (the
    // two closing transitions the guard decides); nothing else widens.
    withCheck: `((provider = ANY (${SIX_SOCIAL_PROVIDERS})) AND (grant_state = ANY (ARRAY['pending'::text, 'active'::text, 'expired'::text, 'failed'::text, 'revoked'::text])))`
  },
  {
    table: "awcms_channel_provider_connections",
    policy: "awcms_channel_provider_connections_social_token_insert",
    role: SOCIAL_TOKEN_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((provider = 'facebook'::text) AND (auth_mode = 'oauth2'::text) AND (grant_state = 'active'::text) AND (external_subject_id IS NOT NULL) AND (oauth_state_id IS NOT NULL))"
  },
  {
    table: "awcms_channel_accounts",
    policy: "awcms_channel_accounts_social_token_read",
    role: SOCIAL_TOKEN_ROLE,
    command: "r",
    // Security audit L3 of PR #1638: the six social providers only.
    expression: `((connection_id IS NOT NULL) AND (provider = ANY (${SIX_SOCIAL_PROVIDERS})))`
  },
  {
    table: "awcms_audit_events",
    policy: "awcms_audit_events_social_token_insert",
    role: SOCIAL_TOKEN_ROLE,
    command: "a",
    expression: "",
    // sql/830 (Issue #1778, audit L2): `resource_id` is a connection of the
    // row's own tenant and provider; derivedConnections is 0 to 50.
    // sql/831 (Issue #1825, audit M-1 of PR #1824): EVERY action names the
    // state its connection is in when the row is written, in one closed CASE
    // table (exchange_completed active|revoked, exchange_failed failed,
    // unclaimed_revoked revoked, unclaimed_revoke_failed active|expired,
    // refresh_failed active, reauthorisation_required expired); an action with
    // no entry yields NULL and is refused.
    // sql/900 (Issue #1839 item 2): the five actions that MOVE a state also
    // need `c.updated_at = now()` (the connection was written by THIS
    // transaction), in a second CASE with no ELSE; only
    // unclaimed_revoke_failed, whose state did not move, is `true`.
    withCheck: `((module_key = 'channel_accounts'::text) AND (resource_type = 'channel_provider_connection'::text) AND (resource_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (actor_tenant_user_id IS NULL) AND (actor_tenant_id IS NULL) AND (delegated_grant_id IS NULL) AND ((correlation_id IS NULL) OR (correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)) AND (((action = 'channel_accounts.connection.exchange_completed'::text) AND (severity = 'info'::text) AND (message = 'A provider connection hand-off was exchanged and its tokens stored.'::text)) OR ((action = 'channel_accounts.connection.exchange_failed'::text) AND (severity = 'warning'::text) AND (message = 'A provider connection hand-off could not be exchanged; the person must authorise again.'::text)) OR ((action = 'channel_accounts.connection.unclaimed_revoked'::text) AND (severity = 'warning'::text) AND (message = 'A provider connection that no account claimed within 24 hours was revoked and its tokens erased.'::text)) OR ((action = 'channel_accounts.connection.unclaimed_revoke_failed'::text) AND (severity = 'warning'::text) AND (message = 'An unclaimed provider connection could not be revoked; the next sweep retries it.'::text)) OR ((action = 'channel_accounts.connection.refresh_failed'::text) AND (severity = 'warning'::text) AND (message = 'A provider connection token refresh failed; the next attempt follows after the retry interval.'::text)) OR ((action = 'channel_accounts.connection.reauthorisation_required'::text) AND (severity = 'warning'::text) AND (message = 'A provider connection could not be refreshed and is no longer usable; the person must authorise again.'::text))) AND (jsonb_typeof(attributes) = 'object'::text) AND ((attributes - ARRAY['provider'::text, 'code'::text, 'derivedConnections'::text]) = '{}'::jsonb) AND ((NOT (attributes ? 'provider'::text)) OR ((attributes ->> 'provider'::text) = ANY (${SIX_SOCIAL_PROVIDERS}))) AND ((NOT (attributes ? 'code'::text)) OR ((jsonb_typeof((attributes -> 'code'::text)) = 'string'::text) AND ((attributes ->> 'code'::text) ~ '^[A-Z][A-Z0-9_]{1,63}$'::text))) AND ((NOT (attributes ? 'derivedConnections'::text)) OR ((jsonb_typeof((attributes -> 'derivedConnections'::text)) = 'number'::text) AND ((attributes ->> 'derivedConnections'::text) ~ '^(0|[1-9]|[1-4][0-9]|50)$'::text))) AND (EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE ((c.tenant_id = awcms_audit_events.tenant_id) AND ((c.id)::text = awcms_audit_events.resource_id) AND ((NOT (awcms_audit_events.attributes ? 'provider'::text)) OR (c.provider = (awcms_audit_events.attributes ->> 'provider'::text))) AND (c.grant_state = ANY ( CASE awcms_audit_events.action WHEN 'channel_accounts.connection.exchange_completed'::text THEN ARRAY['active'::text, 'revoked'::text] WHEN 'channel_accounts.connection.exchange_failed'::text THEN ARRAY['failed'::text] WHEN 'channel_accounts.connection.unclaimed_revoked'::text THEN ARRAY['revoked'::text] WHEN 'channel_accounts.connection.unclaimed_revoke_failed'::text THEN ARRAY['active'::text, 'expired'::text] WHEN 'channel_accounts.connection.refresh_failed'::text THEN ARRAY['active'::text] WHEN 'channel_accounts.connection.reauthorisation_required'::text THEN ARRAY['expired'::text] ELSE NULL::text[] END)) AND CASE awcms_audit_events.action WHEN 'channel_accounts.connection.exchange_completed'::text THEN (c.updated_at = now()) WHEN 'channel_accounts.connection.exchange_failed'::text THEN (c.updated_at = now()) WHEN 'channel_accounts.connection.unclaimed_revoked'::text THEN (c.updated_at = now()) WHEN 'channel_accounts.connection.refresh_failed'::text THEN (c.updated_at = now()) WHEN 'channel_accounts.connection.reauthorisation_required'::text THEN (c.updated_at = now()) WHEN 'channel_accounts.connection.unclaimed_revoke_failed'::text THEN true ELSE NULL::boolean END))))`
  },
  {
    table: "awcms_channel_oauth_states",
    policy: "awcms_channel_oauth_states_social_token_read",
    role: SOCIAL_TOKEN_ROLE,
    command: "r",
    expression: `(EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE ((c.tenant_id = awcms_channel_oauth_states.tenant_id) AND (c.oauth_state_id = awcms_channel_oauth_states.id) AND (c.grant_state = 'pending'::text) AND (c.provider = ANY (${SIX_SOCIAL_PROVIDERS})))))`
  },
  {
    table: "awcms_channel_secrets",
    policy: "awcms_channel_secrets_social_token_read",
    role: SOCIAL_TOKEN_ROLE,
    command: "r",
    expression: `(${SOCIAL_TOKEN_SECRET_READ_VIEW})`
  },
  {
    table: "awcms_channel_secrets",
    policy: "awcms_channel_secrets_social_token_insert",
    role: SOCIAL_TOKEN_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((purpose = ANY (ARRAY['provider_access_token'::text, 'provider_refresh_token'::text])) AND (created_by IS NULL))"
  },
  {
    table: "awcms_channel_secrets",
    policy: "awcms_channel_secrets_social_token_delete",
    role: SOCIAL_TOKEN_ROLE,
    command: "d",
    expression: `(${SOCIAL_TOKEN_SECRET_VIEW})`
  }
];

/**
 * Security audit M1 of PR #1609 (sql/478): one credential, one connection.
 * Pinned by their exact definition (schema stripped), so a dropped index, a
 * lost UNIQUE or a widened predicate is a finding.
 */
export const SOCIAL_TOKEN_UNIQUE_INDEXES: readonly {
  name: string;
  definition: string;
}[] = [
  {
    name: "awcms_channel_provider_connections_access_secret_unique",
    definition:
      "CREATE UNIQUE INDEX awcms_channel_provider_connections_access_secret_unique ON awcms_channel_provider_connections USING btree (tenant_id, access_secret_id) WHERE (access_secret_id IS NOT NULL)"
  },
  {
    name: "awcms_channel_provider_connections_refresh_secret_unique",
    definition:
      "CREATE UNIQUE INDEX awcms_channel_provider_connections_refresh_secret_unique ON awcms_channel_provider_connections USING btree (tenant_id, refresh_secret_id) WHERE (refresh_secret_id IS NOT NULL)"
  }
];

/**
 * Audit L1 of PR #1609: the EXACT set of user triggers that fire BEFORE UPDATE
 * on the connections, each enabled in the ordinary mode (`tgenabled = 'O'`),
 * each running its named function. A trigger added ahead of the guard, a
 * guard set to `REPLICA`/`ALWAYS`, or a swapped function is a finding.
 */
export const SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS: Readonly<
  Record<string, string>
> = {
  awcms_channel_provider_connections_identity_guard:
    "awcms_channel_provider_connections_identity_guard",
  awcms_channel_provider_connections_social_token_guard:
    "awcms_channel_provider_connections_social_token_guard",
  // sql/480 (Issue #2063 item 4): set-once for every writer, not only for the
  // token role. The set is closed both ways, so this entry is what keeps a
  // DROPPED set-once trigger a finding as well.
  awcms_channel_provider_connections_subject_set_once:
    "awcms_channel_connection_subject_set_once",
  // sql/1110 (ADR-0205).
  awcms_channel_provider_connections_purpose_set_once:
    "awcms_channel_connection_purpose_set_once",
  // sql/1111 (ADR-0205).
  awcms_channel_provider_connections_authorization_ended:
    "awcms_channel_provider_connections_authorization_ended"
};

/**
 * sql/479: the legal grant transitions of the token role, pinned exactly; the
 * function is re-created by sql/482 (the two closing transitions), sql/670
 * (ADR-0174 slice S3: a live token pointer moves only as the completion of a
 * LEASED refresh) and sql/830 (Issue #1778, audit L1: the expiry of a live
 * grant changes only together with the refreshed access token) and sql/1111
 * (ADR-0205: the refresh-token expiry moves only with a new refresh token, and
 * the tokens of an ended conversation grant are erased), and the pin follows the
 * latest text.
 */
export const SOCIAL_TOKEN_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_channel_provider_connections",
    trigger: "awcms_channel_provider_connections_social_token_guard",
    fn: "awcms_channel_provider_connections_social_token_guard",
    events: "update",
    body: "DECLARE v_requested text[]; BEGIN IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE') OR EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RETURN NEW; END IF; IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.auth_mode IS DISTINCT FROM OLD.auth_mode OR NEW.business_scope_type IS DISTINCT FROM OLD.business_scope_type OR NEW.business_scope_id IS DISTINCT FROM OLD.business_scope_id OR NEW.connected_by IS DISTINCT FROM OLD.connected_by OR NEW.oauth_state_id IS DISTINCT FROM OLD.oauth_state_id OR NEW.external_subject_id IS DISTINCT FROM OLD.external_subject_id OR NEW.label IS DISTINCT FROM OLD.label OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN RAISE EXCEPTION 'the social token role does not change who or what a connection is for' USING ERRCODE = '23514'; END IF; IF NEW.version IS DISTINCT FROM OLD.version + 1 OR NEW.updated_at IS DISTINCT FROM now() THEN RAISE EXCEPTION 'the social token role moves a connection version by exactly one and stamps the transaction clock' USING ERRCODE = '23514'; END IF; IF (NEW.grant_state = 'revoked' AND NEW.revoked_at IS DISTINCT FROM now()) OR (NEW.grant_state <> 'revoked' AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN RAISE EXCEPTION 'the social token role stamps a revocation with the transaction clock and nothing else' USING ERRCODE = '23514'; END IF; IF (NEW.expires_at IS NOT NULL AND NEW.expires_at > now() + interval '1 year') OR (NEW.refresh_expires_at IS NOT NULL AND NEW.refresh_expires_at > now() + interval '1 year') OR (NEW.issued_at IS NOT NULL AND NEW.issued_at IS DISTINCT FROM OLD.issued_at AND (NEW.issued_at > now() + interval '5 minutes' OR NEW.issued_at < now() - interval '1 hour')) OR (NEW.refresh_lease_until IS NOT NULL AND NEW.refresh_lease_until > now() + interval '2 hours') THEN RAISE EXCEPTION 'the social token role writes a time outside its bounds' USING ERRCODE = '23514'; END IF; IF NEW.access_secret_id IS NOT NULL AND NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id AND NOT EXISTS ( SELECT 1 FROM awcms_channel_secrets s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.access_secret_id AND s.purpose = 'provider_access_token' AND s.created_by IS NULL AND s.created_at = now() ) THEN RAISE EXCEPTION 'the social token role points a connection only at an access token it just stored' USING ERRCODE = '23514'; END IF; IF NEW.provider = 'facebook' AND NEW.refresh_secret_id IS NOT NULL AND NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id THEN RAISE EXCEPTION 'the social token role never stores a refresh token for a Facebook connection' USING ERRCODE = '23514'; END IF; IF NEW.refresh_secret_id IS NOT NULL AND NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id AND NOT EXISTS ( SELECT 1 FROM awcms_channel_secrets s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.refresh_secret_id AND s.purpose = 'provider_refresh_token' AND s.created_by IS NULL AND s.created_at = now() ) THEN RAISE EXCEPTION 'the social token role points a connection only at a refresh token it just stored' USING ERRCODE = '23514'; END IF; IF OLD.grant_state = 'pending' AND NEW.grant_state = 'active' THEN IF OLD.provider = 'facebook' THEN RAISE EXCEPTION 'a Facebook hand-off yields Page connections, never an active grant of its own' USING ERRCODE = '23514'; END IF; IF NEW.pending_code_secret_id IS NOT NULL OR NEW.access_secret_id IS NULL THEN RAISE EXCEPTION 'the social token role activates a grant only with its hand-off erased and an access token' USING ERRCODE = '23514'; END IF; SELECT st.requested_scopes INTO v_requested FROM awcms_channel_oauth_states st WHERE st.tenant_id = OLD.tenant_id AND st.id = OLD.oauth_state_id; IF NOT (NEW.granted_scopes <@ COALESCE(v_requested, '{}'::text[])) OR NEW.scope_list_hash IS DISTINCT FROM 'sha256:' || encode(sha256(convert_to( array_to_string(NEW.granted_scopes, ' '), 'UTF8')), 'hex') THEN RAISE EXCEPTION 'the social token role records only scopes the person was asked for' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'failed' THEN IF NEW.pending_code_secret_id IS NOT NULL OR NEW.access_secret_id IS NOT NULL OR NEW.refresh_secret_id IS NOT NULL OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash THEN RAISE EXCEPTION 'the social token role fails a grant only with its hand-off erased and no token' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state = 'pending' AND NEW.grant_state = 'revoked' THEN IF NEW.pending_code_secret_id IS NOT NULL OR NEW.access_secret_id IS NOT NULL OR NEW.refresh_secret_id IS NOT NULL OR NEW.refresh_lease_until IS NOT NULL OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash OR OLD.oauth_state_id IS NULL OR NOT EXISTS ( SELECT 1 FROM awcms_channel_provider_connections d WHERE d.tenant_id = OLD.tenant_id AND d.oauth_state_id = OLD.oauth_state_id AND d.id <> OLD.id AND d.external_subject_id IS NOT NULL AND d.grant_state = 'active' AND d.created_at = now() ) THEN RAISE EXCEPTION 'the social token role closes a hand-off only after deriving its Page connections in the same transaction' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state IN ('active', 'expired') AND NEW.grant_state = 'revoked' THEN IF OLD.external_subject_id IS NULL OR OLD.created_at >= now() - interval '24 hours' OR NEW.pending_code_secret_id IS NOT NULL OR NEW.access_secret_id IS NOT NULL OR NEW.refresh_secret_id IS NOT NULL OR NEW.refresh_lease_until IS NOT NULL OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at OR EXISTS ( SELECT 1 FROM awcms_channel_accounts a WHERE a.tenant_id = OLD.tenant_id AND a.connection_id = OLD.id AND a.deleted_at IS NULL AND a.status <> 'revoked' ) THEN RAISE EXCEPTION 'the social token role revokes only an unclaimed Page connection older than 24 hours, clearing every token' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state = 'active' AND NEW.grant_state = 'active' THEN IF NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.access_secret_id IS NULL THEN RAISE EXCEPTION 'the social token role refreshes a live grant without changing its scopes or losing its access token' USING ERRCODE = '23514'; END IF; -- ADR-0174 slice S3: a token pointer of a live grant moves only as the -- completion of a refresh. The refresh LEASE must have been taken (the -- compare-and-set of acquireRefreshLease, one winner), it is released in -- the same step, the failure count resets, a NEW access token accompanies -- any pointer change, and a new expiry lies ahead. This is defence in -- depth against a BUGGY job; it is NOT a bound on a compromised one, which -- can take its own lease and then move the pointer (ADR-0174 section 1, -- residual risk; sql/479). IF (NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id OR NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id) AND (OLD.refresh_lease_until IS NULL OR NEW.refresh_lease_until IS NOT NULL OR NEW.refresh_failure_count IS DISTINCT FROM 0 OR NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id OR (NEW.expires_at IS NOT NULL AND NEW.expires_at <= now())) THEN RAISE EXCEPTION 'the social token role moves a live token pointer only to complete a leased refresh with a new access token' USING ERRCODE = '23514'; END IF; -- Issue #1778 (audit L1 of PR #1777): the expiry of a live grant changes -- only together with the access token pointer, that is only in the swap -- above. The lease and backoff statements, and any other update, keep it. -- Fail-closed: it also refuses a NULL or a lengthened expiry with no -- refresh, which hid a grant from the sweep and from the status slice. IF NEW.expires_at IS DISTINCT FROM OLD.expires_at AND NEW.access_secret_id IS NOT DISTINCT FROM OLD.access_secret_id THEN RAISE EXCEPTION 'the social token role changes the expiry of a live grant only together with the refreshed access token' USING ERRCODE = '23514'; END IF; -- sql/1111 (ADR-0205): the end of the refresh token moves only with a new -- refresh token, that is only in the leased swap above. IF NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at AND (NEW.refresh_secret_id IS NULL OR NEW.refresh_secret_id IS NOT DISTINCT FROM OLD.refresh_secret_id OR (NEW.refresh_expires_at IS NOT NULL AND NEW.refresh_expires_at <= now())) THEN RAISE EXCEPTION 'the social token role changes the expiry of a refresh token only together with a new refresh token' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state = 'expired' AND NEW.grant_state = 'expired' THEN -- sql/1111 (ADR-0205): the tokens of a conversation grant that ended are -- erased, both at once, and nothing else changes. IF OLD.purpose <> 'conversation' OR (OLD.access_secret_id IS NULL AND OLD.refresh_secret_id IS NULL) OR NEW.access_secret_id IS NOT NULL OR NEW.refresh_secret_id IS NOT NULL OR NEW.refresh_lease_until IS NOT NULL OR NEW.refresh_failure_count IS DISTINCT FROM OLD.refresh_failure_count OR NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at THEN RAISE EXCEPTION 'the social token role only erases the tokens of a conversation grant that ended' USING ERRCODE = '23514'; END IF; ELSIF OLD.grant_state = 'active' AND NEW.grant_state IN ('expired', 'failed') THEN IF NEW.pending_code_secret_id IS DISTINCT FROM OLD.pending_code_secret_id OR NEW.access_secret_id IS DISTINCT FROM OLD.access_secret_id OR NEW.refresh_secret_id IS DISTINCT FROM OLD.refresh_secret_id OR NEW.granted_scopes IS DISTINCT FROM OLD.granted_scopes OR NEW.scope_list_hash IS DISTINCT FROM OLD.scope_list_hash OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.refresh_expires_at IS DISTINCT FROM OLD.refresh_expires_at THEN RAISE EXCEPTION 'the social token role ends a live grant without touching its tokens' USING ERRCODE = '23514'; END IF; ELSE RAISE EXCEPTION 'the social token role made a grant transition the connection does not allow' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/482 (ADR-0174 slice S2): the derivation guard of the per-Page
 * connections the role may INSERT, pinned exactly.
 */
export const SOCIAL_TOKEN_INSERT_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_channel_provider_connections",
    trigger: "awcms_channel_provider_connections_social_token_insert_guard",
    fn: "awcms_channel_provider_connections_social_token_insert_guard",
    events: "insert",
    body: "DECLARE v_requested text[]; v_derived integer; BEGIN IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE') OR EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RETURN NEW; END IF; IF NEW.provider IS DISTINCT FROM 'facebook' OR NEW.auth_mode IS DISTINCT FROM 'oauth2' OR NEW.grant_state IS DISTINCT FROM 'active' OR NEW.external_subject_id IS NULL OR NEW.oauth_state_id IS NULL OR NEW.access_secret_id IS NULL OR NEW.refresh_secret_id IS NOT NULL OR NEW.pending_code_secret_id IS NOT NULL OR NEW.refresh_expires_at IS NOT NULL OR NEW.refresh_lease_until IS NOT NULL OR NEW.refresh_failure_count IS DISTINCT FROM 0 OR NEW.revoked_at IS NOT NULL OR NEW.label IS NOT NULL OR NEW.consent_text_version IS NOT NULL OR NEW.redirect_uri_hash IS NOT NULL OR NEW.version IS DISTINCT FROM 1 OR NEW.created_at IS DISTINCT FROM now() OR NEW.updated_at IS DISTINCT FROM now() THEN RAISE EXCEPTION 'the social token role derives only a fresh, active Facebook Page connection' USING ERRCODE = '23514'; END IF; IF NEW.issued_at IS NULL OR NEW.issued_at > now() + interval '5 minutes' OR NEW.issued_at < now() - interval '1 hour' OR (NEW.expires_at IS NOT NULL AND NEW.expires_at > now() + interval '1 year') THEN RAISE EXCEPTION 'the social token role writes a time outside its bounds' USING ERRCODE = '23514'; END IF; IF NOT EXISTS ( SELECT 1 FROM awcms_channel_secrets s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.access_secret_id AND s.purpose = 'provider_access_token' AND s.created_by IS NULL AND s.created_at = now() ) THEN RAISE EXCEPTION 'the social token role points a connection only at an access token it just stored' USING ERRCODE = '23514'; END IF; PERFORM 1 FROM awcms_channel_provider_connections p WHERE p.tenant_id = NEW.tenant_id AND p.oauth_state_id = NEW.oauth_state_id AND p.grant_state = 'pending' AND p.pending_code_secret_id IS NULL AND p.external_subject_id IS NULL AND p.provider = NEW.provider AND p.auth_mode = NEW.auth_mode AND p.connected_by IS NOT DISTINCT FROM NEW.connected_by AND p.business_scope_type IS NOT DISTINCT FROM NEW.business_scope_type AND p.business_scope_id IS NOT DISTINCT FROM NEW.business_scope_id FOR UPDATE; IF NOT FOUND THEN RAISE EXCEPTION 'the social token role derives a Page connection only from a claimed hand-off of the same grant' USING ERRCODE = '23514'; END IF; SELECT count(*) INTO v_derived FROM awcms_channel_provider_connections d WHERE d.tenant_id = NEW.tenant_id AND d.oauth_state_id = NEW.oauth_state_id AND d.external_subject_id IS NOT NULL; IF v_derived >= 50 OR EXISTS ( SELECT 1 FROM awcms_channel_provider_connections d WHERE d.tenant_id = NEW.tenant_id AND d.oauth_state_id = NEW.oauth_state_id AND d.external_subject_id = NEW.external_subject_id ) THEN RAISE EXCEPTION 'the social token role derives each Page once per grant and at most 50 Pages' USING ERRCODE = '23514'; END IF; SELECT st.requested_scopes INTO v_requested FROM awcms_channel_oauth_states st WHERE st.tenant_id = NEW.tenant_id AND st.id = NEW.oauth_state_id; IF NOT (NEW.granted_scopes <@ COALESCE(v_requested, '{}'::text[])) OR NEW.scope_list_hash IS DISTINCT FROM 'sha256:' || encode(sha256(convert_to( array_to_string(NEW.granted_scopes, ' '), 'UTF8')), 'hex') THEN RAISE EXCEPTION 'the social token role records only scopes the person was asked for' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

/**
 * sql/482: the EXACT set of user triggers that fire BEFORE INSERT on the
 * connections, each `tgenabled = 'O'` (the audit L1 shape of PR #1609, for
 * the insert side).
 */
export const SOCIAL_TOKEN_CONNECTION_INSERT_TRIGGERS: Readonly<
  Record<string, string>
> = {
  awcms_channel_provider_connections_social_token_insert_guard:
    "awcms_channel_provider_connections_social_token_insert_guard",
  // sql/1110 (ADR-0205).
  awcms_channel_provider_connections_purpose_of_state:
    "awcms_channel_connection_purpose_of_state"
};

/**
 * sql/482, S1 audit L7: the deferred "no orphaned token" check on the secrets.
 * A constraint trigger is AFTER, so `pinTriggerFunction` (BEFORE only) does
 * not fit; its shape is checked by the readiness block itself.
 */
export const SOCIAL_TOKEN_REFERENCED_TRIGGER = {
  table: "awcms_channel_secrets",
  trigger: "awcms_channel_secrets_social_token_referenced",
  fn: "awcms_channel_secrets_social_token_referenced",
  body: "BEGIN IF NOT pg_has_role(current_user, 'awcms_social_token', 'USAGE') OR EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RETURN NULL; END IF; IF EXISTS ( SELECT 1 FROM awcms_channel_secrets s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.id ) AND NOT EXISTS ( SELECT 1 FROM awcms_channel_provider_connections c WHERE c.tenant_id = NEW.tenant_id AND (c.access_secret_id = NEW.id OR c.refresh_secret_id = NEW.id) ) THEN RAISE EXCEPTION 'the social token role leaves no token it stored without a connection' USING ERRCODE = '23514'; END IF; RETURN NULL; END;"
} as const;

/** `null` when the function exists exactly as pinned; else a finding naming what differs. */
export async function pinDefinerFunction(
  db: Bun.SQL,
  pin: PinnedDefinerFunction | DigestPinnedDefinerFunction
): Promise<string | null> {
  const rows = (await db`
    SELECT p.prosecdef AS definer,
           p.provolatile::text AS volatility,
           l.lanname AS language,
           p.prorettype::regtype::text AS return_type,
           p.proretset AS returns_set,
           COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosrc AS body,
           ARRAY(
             SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                         ELSE pg_get_userbyid(a.grantee) END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.privilege_type = 'EXECUTE'
             ORDER BY 1
           ) AS executors
    FROM pg_proc p
    JOIN pg_language l ON l.oid = p.prolang
    WHERE p.oid = to_regprocedure(${pin.signature})
  `) as {
    definer: boolean;
    volatility: string;
    language: string;
    return_type: string;
    returns_set: boolean;
    config: string[];
    owner: string;
    body: string;
    executors: string[];
  }[];
  const row = rows[0];
  const label = `function ${pin.signature}`;

  if (!row) return `${label} is missing`;

  const differences: string[] = [];

  if (!row.definer) differences.push("not SECURITY DEFINER");
  if (row.volatility !== (pin.volatility ?? "s")) {
    differences.push(
      (pin.volatility ?? "s") === "s" ? "not STABLE" : "not VOLATILE"
    );
  }
  if (row.language !== "plpgsql") differences.push("not plpgsql");
  const wantReturns = pin.returns ?? "text";
  const wantType = wantReturns === "set" ? "record" : wantReturns;

  if (
    row.return_type !== wantType ||
    row.returns_set !== (wantReturns === "set")
  ) {
    differences.push(
      wantReturns === "set"
        ? "does not return a table"
        : `does not return one ${wantReturns}`
    );
  }
  const wantPath = pin.searchPath ?? "public, pg_temp";

  if (row.config.length !== 1 || row.config[0] !== `search_path=${wantPath}`) {
    differences.push(`search_path is not exactly "${wantPath}"`);
  }
  if (row.owner !== pin.owner) differences.push(`owned by ${row.owner}`);

  const expectedExecutors = [...new Set([pin.owner, ...pin.executors])].sort();
  const heldExecutors = [...new Set(row.executors)].sort();

  if (heldExecutors.join(",") !== expectedExecutors.join(",")) {
    differences.push(`EXECUTE is held by ${heldExecutors.join(", ")}`);
  }
  if (
    typeof pin.body === "string"
      ? normalizePolicyExpression(row.body) !==
        normalizePolicyExpression(pin.body)
      : new Bun.CryptoHasher("sha256")
          .update(normalizePolicyExpression(row.body))
          .digest("hex") !== pin.body.sha256
  ) {
    differences.push("its body is no longer the reviewed one");
  }

  return differences.length === 0
    ? null
    : `${label} differs from its reviewed definition: ${differences.join("; ")}`;
}

/**
 * The behavioural half of the sql/386 pins: in ONE transaction that is always
 * rolled back, seed a throwaway tenant (and a second one) with articles and
 * media objects in every state that matters, `SET LOCAL ROLE
 * awcms_social_dispatch`, and require that:
 *
 *   - the two functions answer exactly the reviewed code for each row
 *     (positive controls included, so a function that refuses EVERYTHING does
 *     not pass): a published public or unlisted article is `PUBLISHED`; an
 *     archived, private, deleted, scheduled (future `published_at`),
 *     past-unpublish, unknown or other-tenant one is
 *     `SOURCE_RETRACTED`; a verified media object with verified rights (`owned`,
 *     `fair_use`) is `AVAILABLE`; a deleted, failed, unknown or other-tenant one
 *     is `MEDIA_UNAVAILABLE`; rejected or unverified rights, or an unknown
 *     copyright status, is `MEDIA_RIGHTS_REVOKED`;
 *   - a tenant argument that is not the transaction tenant RAISES;
 *   - the role cannot read either table directly (its view did not widen).
 *
 * Skipped when the connection cannot assume the role; `checkWorkerSetupRoleGrants`
 * then names the skipped probe in its evidence (the #1274 audit, L4).
 */
export async function probeSocialSourceRecheck(
  db: Bun.SQL
): Promise<{ ran: boolean; finding?: string }> {
  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper OR pg_has_role(current_user, ${SOCIAL_DISPATCH_ROLE}, 'SET') AS can
    FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can)
    return skipProbe("probeSocialSourceRecheck", { ran: false });

  const failures: string[] = [];

  try {
    await db.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const actor = crypto.randomUUID();

      for (const id of [tenant, other]) {
        const code = `probe-${id.slice(0, 8)}`;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${code}, ${code})
        `;
      }

      let seq = 0;
      const article = async (
        tenantId: string,
        input: {
          status: string;
          visibility: string;
          deleted?: boolean;
          unpublishedAlready?: boolean;
          scheduled?: boolean;
        }
      ): Promise<string> => {
        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        seq += 1;

        const rows = (await tx`
          INSERT INTO awcms_blog_posts
            (tenant_id, author_tenant_user_id, title, slug, content_json,
             content_text, status, visibility, published_at, unpublish_at,
             deleted_at)
          VALUES (${tenantId}, ${actor}, 'probe', ${`probe-${seq}`}, '{}'::jsonb,
                  'probe', ${input.status}, ${input.visibility},
                  ${new Date(Date.now() + (input.scheduled ? 3600_000 : -2 * 3600_000))},
                  ${input.unpublishedAlready ? new Date(Date.now() - 3600_000) : null},
                  ${input.deleted ? new Date() : null})
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };
      const media = async (
        tenantId: string,
        input: {
          status: string;
          rights: "unverified" | "verified" | "rejected";
          copyright: string;
          deleted?: boolean;
          /** ADR-0186: a private object has no URL. Default public. */
          private?: boolean;
        }
      ): Promise<string> => {
        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

        const id = crypto.randomUUID();
        const adjudicated = input.rights !== "unverified";
        const attached = input.status === "attached";

        await tx`
          INSERT INTO awcms_news_media_objects
            (id, tenant_id, bucket_name, object_key, public_url, visibility,
             mime_type,
             status, created_by_tenant_user_id, copyright_status,
             rights_verification_status, rights_verified_by, rights_verified_at,
             owner_resource_type, owner_resource_id, deleted_at)
          VALUES (${id}, ${tenantId}, 'probe',
                  ${`news-media/${tenantId}/2026/11/${id}.jpg`},
                  ${input.private ? null : `https://media.example/${id}.jpg`},
                  ${input.private ? "private" : "public"}, 'image/jpeg',
                  ${input.status}, ${actor}, ${input.copyright}, ${input.rights},
                  ${adjudicated ? actor : null},
                  ${adjudicated ? new Date() : null},
                  ${attached ? "blog_post" : null},
                  ${attached ? actor : null},
                  ${input.deleted ? new Date() : null})
        `;

        return id;
      };

      const articles: { id: string; expected: string; label: string }[] = [
        {
          id: await article(tenant, {
            status: "published",
            visibility: "public"
          }),
          expected: "PUBLISHED",
          label: "a published public article"
        },
        {
          id: await article(tenant, {
            status: "published",
            visibility: "unlisted"
          }),
          expected: "PUBLISHED",
          label: "a published unlisted article"
        },
        {
          id: await article(tenant, {
            status: "archived",
            visibility: "public"
          }),
          expected: "SOURCE_RETRACTED",
          label: "an archived article"
        },
        {
          id: await article(tenant, { status: "draft", visibility: "public" }),
          expected: "SOURCE_RETRACTED",
          label: "an unpublished (draft) article"
        },
        {
          id: await article(tenant, {
            status: "published",
            visibility: "private"
          }),
          expected: "SOURCE_RETRACTED",
          label: "a private article"
        },
        {
          id: await article(tenant, {
            status: "published",
            visibility: "public",
            deleted: true
          }),
          expected: "SOURCE_RETRACTED",
          label: "a deleted article"
        },
        {
          id: await article(tenant, {
            status: "published",
            visibility: "public",
            unpublishedAlready: true
          }),
          expected: "SOURCE_RETRACTED",
          label: "an article past its unpublish time"
        },
        {
          // The #1274 audit, L5: published, but its publication moment is
          // still in the future (scheduled): not yet publicly reachable.
          id: await article(tenant, {
            status: "published",
            visibility: "public",
            scheduled: true
          }),
          expected: "SOURCE_RETRACTED",
          label: "a scheduled article (published_at in the future)"
        },
        {
          id: crypto.randomUUID(),
          expected: "SOURCE_RETRACTED",
          label: "an unknown article"
        },
        {
          id: await article(other, {
            status: "published",
            visibility: "public"
          }),
          expected: "SOURCE_RETRACTED",
          label: "another tenant's published article"
        }
      ];
      const medias: { id: string; expected: string; label: string }[] = [
        {
          id: await media(tenant, {
            status: "verified",
            rights: "verified",
            copyright: "owned",
            private: true
          }),
          expected: "MEDIA_UNAVAILABLE",
          label: "a private object (ADR-0186), otherwise fully cleared"
        },
        {
          id: await media(tenant, {
            status: "verified",
            rights: "verified",
            copyright: "owned"
          }),
          expected: "AVAILABLE",
          label: "a verified, rights-verified, owned object"
        },
        {
          id: await media(tenant, {
            status: "attached",
            rights: "verified",
            copyright: "fair_use"
          }),
          expected: "AVAILABLE",
          label: "an attached, rights-verified, fair_use object"
        },
        {
          id: await media(tenant, {
            status: "verified",
            rights: "verified",
            copyright: "owned",
            deleted: true
          }),
          expected: "MEDIA_UNAVAILABLE",
          label: "a soft-deleted (taken down) object"
        },
        {
          id: await media(tenant, {
            status: "failed",
            rights: "verified",
            copyright: "owned"
          }),
          expected: "MEDIA_UNAVAILABLE",
          label: "a failed object"
        },
        {
          id: await media(tenant, {
            status: "verified",
            rights: "rejected",
            copyright: "owned"
          }),
          expected: "MEDIA_RIGHTS_REVOKED",
          label: "an object whose rights were rejected"
        },
        {
          id: await media(tenant, {
            status: "verified",
            rights: "unverified",
            copyright: "owned"
          }),
          expected: "MEDIA_RIGHTS_REVOKED",
          label: "an object whose rights are unverified"
        },
        {
          id: await media(tenant, {
            status: "verified",
            rights: "verified",
            copyright: "unknown"
          }),
          expected: "MEDIA_RIGHTS_REVOKED",
          label: "an object of unknown copyright"
        },
        {
          id: crypto.randomUUID(),
          expected: "MEDIA_UNAVAILABLE",
          label: "an unknown object"
        },
        {
          id: await media(other, {
            status: "verified",
            rights: "verified",
            copyright: "owned"
          }),
          expected: "MEDIA_UNAVAILABLE",
          label: "another tenant's object"
        }
      ];

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx.unsafe(`SET LOCAL ROLE ${SOCIAL_DISPATCH_ROLE}`);

      for (const row of articles) {
        const got = (await tx`
          SELECT awcms_social_source_article_state(${tenant}::uuid, ${row.id}::uuid) AS state
        `) as { state: string }[];

        if (got[0]?.state !== row.expected) {
          failures.push(
            `${row.label} answered ${got[0]?.state ?? "nothing"}, not ${row.expected}`
          );
        }
      }

      for (const row of medias) {
        const got = (await tx`
          SELECT awcms_social_source_media_state(${tenant}::uuid, ${row.id}::uuid) AS state
        `) as { state: string }[];

        if (got[0]?.state !== row.expected) {
          failures.push(
            `${row.label} answered ${got[0]?.state ?? "nothing"}, not ${row.expected}`
          );
        }
      }

      const refused = async (
        label: string,
        run: (sp: Bun.SQL) => Promise<unknown>
      ) => {
        try {
          await tx.savepoint(async (sp) => {
            await run(sp);
          });
          failures.push(`${label} was allowed`);
        } catch {
          // Refused, as required.
        }
      };

      await refused(
        "asking about another tenant's article from this tenant's transaction",
        (sp) =>
          sp`SELECT awcms_social_source_article_state(${other}::uuid, ${articles[8]!.id}::uuid)`
      );
      await refused(
        "asking about another tenant's media object from this tenant's transaction",
        (sp) =>
          sp`SELECT awcms_social_source_media_state(${other}::uuid, ${medias[8]!.id}::uuid)`
      );
      await refused(
        "reading awcms_blog_posts directly",
        (sp) => sp`SELECT status FROM awcms_blog_posts LIMIT 1`
      );
      await refused(
        "reading awcms_news_media_objects directly",
        (sp) => sp`SELECT status FROM awcms_news_media_objects LIMIT 1`
      );

      throw new RollbackProbe();
    });
  } catch (error) {
    if (!(error instanceof RollbackProbe)) {
      return {
        ran: true,
        finding: `the awcms_social_dispatch source re-check probe could not run: ${errorMessage(error)}`
      };
    }
  }

  if (failures.length > 0) {
    return {
      ran: true,
      finding: `awcms_social_dispatch source re-check (sql/386) does not hold: ${failures.join("; ")}`
    };
  }

  return { ran: true };
}

export type WorkerSetupRoleGrantsPolicy = {
  worker: Record<string, string[]>;
  setup: Record<string, string[]>;
  /** Optional: defaults to `WORKER_COLUMN_GRANTS`. */
  workerColumns?: typeof WORKER_COLUMN_GRANTS;
  /** Optional: defaults to `SETUP_COLUMN_GRANTS`. */
  setupColumns?: typeof WORKER_COLUMN_GRANTS;
  /** Optional: defaults to `SOCIAL_DISPATCH_ROLE_GRANTS` (empty). */
  socialDispatch?: Record<string, string[]>;
  /** Optional: defaults to `SOCIAL_DISPATCH_COLUMN_GRANTS`. */
  socialDispatchColumns?: typeof WORKER_COLUMN_GRANTS;
  /** Optional: defaults to `SOCIAL_SOURCE_CHECK_ROLE_GRANTS` (empty). */
  socialSourceCheck?: Record<string, string[]>;
  /** Optional: defaults to `SOCIAL_SOURCE_CHECK_COLUMN_GRANTS`. */
  socialSourceCheckColumns?: typeof WORKER_COLUMN_GRANTS;
  /** Optional: defaults to `SOCIAL_SOURCE_CHECK_FUNCTIONS`. */
  socialSourceCheckFunctions?: readonly PinnedDefinerFunction[];
  /** Optional: defaults to `SOCIAL_CREDENTIAL_REPORT_COLUMN_GRANTS`. */
  socialCredentialReportColumns?: typeof WORKER_COLUMN_GRANTS;
  /** Optional: defaults to `SOCIAL_DISPATCH_DEFINER_FUNCTIONS`. */
  socialDispatchFunctions?: readonly PinnedDefinerFunction[];
};

/**
 * The real matrices `checkWorkerSetupRoleGrants` uses by default. Exposed so
 * tests can inject a DIVERGENT matrix (e.g. drop a table to simulate an
 * under-grant, or add one to simulate a forgotten REVOKE) to exercise both
 * failure directions, without mutating shared module state (the `mock.module`
 * cross-file-leak trap the L2 test already documents).
 */
export function defaultWorkerSetupRoleGrantsPolicy(): WorkerSetupRoleGrantsPolicy {
  return {
    worker: WORKER_ROLE_GRANTS,
    setup: SETUP_ROLE_GRANTS,
    workerColumns: WORKER_COLUMN_GRANTS,
    setupColumns: SETUP_COLUMN_GRANTS,
    socialDispatch: SOCIAL_DISPATCH_ROLE_GRANTS,
    socialDispatchColumns: SOCIAL_DISPATCH_COLUMN_GRANTS,
    socialSourceCheck: SOCIAL_SOURCE_CHECK_ROLE_GRANTS,
    socialSourceCheckColumns: SOCIAL_SOURCE_CHECK_COLUMN_GRANTS,
    socialSourceCheckFunctions: SOCIAL_SOURCE_CHECK_FUNCTIONS,
    socialCredentialReportColumns: SOCIAL_CREDENTIAL_REPORT_COLUMN_GRANTS,
    socialDispatchFunctions: SOCIAL_DISPATCH_DEFINER_FUNCTIONS
  };
}

const ALL_FOUR_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"];

type NamedGrantRow = {
  relname: string;
  sel: boolean;
  ins: boolean;
  upd: boolean;
  del: boolean;
};

/**
 * Verifies each opt-in split role holds EXACTLY its least-privilege matrix —
 * no less (under-grant -> `permission denied` for that job in production) and
 * no more (over-grant -> the isolation the split exists for is a lie). For
 * every awcms_% table it checks `has_table_privilege` in both directions:
 * matrix tables must match their declared verbs exactly; every other table
 * must be fully ungranted (fail-closed — the crown-jewel catalogs are absent
 * from the matrices ON PURPOSE, so an accidental grant on one is a critical
 * finding, not a silent "by design").
 *
 * Mirrors `checkLeastPrivilegeRoleProvisioned`'s non-blocking stance for the
 * opt-in default: a role that does NOT exist is reported (info) and does not
 * fail, because a deployment on the `DATABASE_URL` fallback legitimately has
 * neither role — same reasoning that keeps the `awcms_app` provisioning check a
 * warning until deployments migrate. But a role that DOES exist with wrong
 * grants, or with SUPERUSER/BYPASSRLS, is `critical`: once you opt in, the
 * least-privilege promise must actually hold.
 *
 * `policy` is injectable purely for tests (see
 * `defaultWorkerSetupRoleGrantsPolicy`); it defaults to the single source of
 * truth the migration is pinned against.
 */
export async function checkWorkerSetupRoleGrants(
  policy?: Partial<WorkerSetupRoleGrantsPolicy>
): Promise<SecurityCheckResult> {
  const name = "Worker/setup least-privilege role grants match matrix";
  const severity: CheckSeverity = "critical";
  const matrices: { role: string; grants: Record<string, string[]> }[] = [
    { role: WORKER_ROLE, grants: policy?.worker ?? WORKER_ROLE_GRANTS },
    { role: SETUP_ROLE, grants: policy?.setup ?? SETUP_ROLE_GRANTS },
    {
      role: SOCIAL_DISPATCH_ROLE,
      grants: policy?.socialDispatch ?? SOCIAL_DISPATCH_ROLE_GRANTS
    },
    {
      role: SOCIAL_SOURCE_CHECK_ROLE,
      grants: policy?.socialSourceCheck ?? SOCIAL_SOURCE_CHECK_ROLE_GRANTS
    },
    {
      role: SOCIAL_CREDENTIAL_REPORT_ROLE,
      grants: SOCIAL_CREDENTIAL_REPORT_ROLE_GRANTS
    },
    { role: TELEGRAM_HEALTH_REPORT_ROLE, grants: {} },
    // sql/479 (ADR-0174 slice S1): the token-exchange and token-refresh role.
    { role: SOCIAL_TOKEN_ROLE, grants: SOCIAL_TOKEN_ROLE_GRANTS },
    // sql/1005 (Issue #2333): the reply role holds column SELECT only.
    { role: CHANNEL_REPLY_ROLE, grants: {} }
  ];

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];
    const absent: string[] = [];
    const present: string[] = [];
    const skippedProbes: string[] = [];

    for (const { role, grants } of matrices) {
      const roleRows = (await sql`
        SELECT rolsuper, rolbypassrls,
               (rolcreaterole OR rolcreatedb OR rolreplication) AS elevated
        FROM pg_roles WHERE rolname = ${role}
      `) as { rolsuper: boolean; rolbypassrls: boolean; elevated: boolean }[];

      if (roleRows.length === 0) {
        // Opt-in default: this deployment uses the DATABASE_URL fallback and
        // has never provisioned the role. Not a misconfiguration.
        absent.push(role);
        continue;
      }

      present.push(role);
      const role0 = roleRows[0]!;

      if (role0.rolsuper || role0.rolbypassrls) {
        findings.push(
          `${role} is ${role0.rolsuper ? "a SUPERUSER" : "BYPASSRLS"} — it would bypass every RLS policy, defeating the split`
        );
      }

      // Issues #2333, #2395: these roles are privileges on a few tables and
      // columns. The worker and setup roles are the operator's to provision.
      if (role !== WORKER_ROLE && role !== SETUP_ROLE && role0.elevated) {
        findings.push(
          `${role} may create roles, create databases or replicate — its migration gives it none of these`
        );
      }

      const rows = (await sql`
        SELECT
          c.relname,
          has_table_privilege(${role}, c.oid, 'SELECT') AS sel,
          has_table_privilege(${role}, c.oid, 'INSERT') AS ins,
          has_table_privilege(${role}, c.oid, 'UPDATE') AS upd,
          has_table_privilege(${role}, c.oid, 'DELETE') AS del,
          has_table_privilege(${role}, c.oid, 'TRUNCATE') AS trunc,
          has_table_privilege(${role}, c.oid, 'TRIGGER') AS trig,
          has_table_privilege(${role}, c.oid, 'REFERENCES') AS refs,
          has_any_column_privilege(${role}, c.oid, 'REFERENCES') AS col_refs
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
          AND n.nspname = current_schema()
        ORDER BY c.relname
      `) as (NamedGrantRow & {
        trunc: boolean;
        trig: boolean;
        refs: boolean;
        col_refs: boolean;
      })[];

      for (const row of rows) {
        const held = new Set(
          ALL_FOUR_PRIVILEGES.filter(
            (privilege) =>
              ({
                SELECT: row.sel,
                INSERT: row.ins,
                UPDATE: row.upd,
                DELETE: row.del
              })[privilege]
          )
        );
        const expected = new Set(grants[row.relname] ?? []);

        const missing = [...expected].filter((p) => !held.has(p));
        const extra = ALL_FOUR_PRIVILEGES.filter(
          (p) => held.has(p) && !expected.has(p)
        );

        // Beyond the four verbs (audit M-1 of #1909): no matrix entry of any
        // role here ever grants TRUNCATE, TRIGGER or REFERENCES, so holding one
        // is always excess. TRUNCATE is the one that matters most: it is not
        // subject to row-level security or to a row trigger, so a role holding it
        // empties every tenant's rows and every retention floor with one
        // statement (the audit proved `awcms_worker` doing it to two tenants'
        // 0-day rows while this check stayed green).
        const beyondFour: string[] = [];

        if (row.trunc) beyondFour.push("TRUNCATE");
        if (row.trig) beyondFour.push("TRIGGER");
        if (row.refs) beyondFour.push("REFERENCES");
        if (row.col_refs && !row.refs) {
          beyondFour.push("column-level REFERENCES");
        }
        if (beyondFour.length > 0) {
          findings.push(
            `${role} over-granted on ${row.relname} (holds ${beyondFour.join(", ")}: TRUNCATE ignores RLS and every row trigger, so it empties every tenant's rows and defeats each retention floor; no matrix grants TRUNCATE, TRIGGER or REFERENCES)`
          );
        }

        if (missing.length > 0) {
          findings.push(
            `${role} under-granted on ${row.relname} (missing ${missing.join(", ")} -> permission denied at runtime)`
          );
        }
        if (extra.length > 0) {
          findings.push(
            expected.size === 0
              ? `${role} over-granted on ${row.relname} (holds ${extra.join(", ")} but this table is NOT in its least-privilege matrix — isolation breach)`
              : `${role} over-granted on ${row.relname} (holds ${extra.join(", ")} beyond its matrix)`
          );
        }
      }
    }

    // Column-only grants (audit M2 of #1044): exact, both directions, for each
    // provisioned role. The held side is a SWEEP of every awcms_% table, not a walk
    // of the pinned tables: a column privilege on a table nobody pinned (a stray
    // `SELECT (endpoint)` on push subscriptions, an `UPDATE (status)` on tenant
    // users) is an over-grant too, and the table-level pass above cannot see it.
    for (const { role, columns } of [
      {
        role: WORKER_ROLE,
        columns: policy?.workerColumns ?? WORKER_COLUMN_GRANTS
      },
      {
        role: SETUP_ROLE,
        columns: policy?.setupColumns ?? SETUP_COLUMN_GRANTS
      },
      {
        role: SOCIAL_DISPATCH_ROLE,
        columns: policy?.socialDispatchColumns ?? SOCIAL_DISPATCH_COLUMN_GRANTS
      },
      {
        role: SOCIAL_SOURCE_CHECK_ROLE,
        columns:
          policy?.socialSourceCheckColumns ?? SOCIAL_SOURCE_CHECK_COLUMN_GRANTS
      },
      {
        role: SOCIAL_CREDENTIAL_REPORT_ROLE,
        columns:
          policy?.socialCredentialReportColumns ??
          SOCIAL_CREDENTIAL_REPORT_COLUMN_GRANTS
      },
      {
        role: TELEGRAM_HEALTH_REPORT_ROLE,
        columns: TELEGRAM_HEALTH_REPORT_COLUMN_GRANTS
      },
      { role: SOCIAL_TOKEN_ROLE, columns: SOCIAL_TOKEN_COLUMN_GRANTS },
      { role: CHANNEL_REPLY_ROLE, columns: CHANNEL_REPLY_COLUMN_GRANTS }
    ]) {
      if (!present.includes(role)) {
        continue;
      }

      for (const privilege of ["SELECT", "INSERT", "UPDATE"] as const) {
        const heldRows = (await sql`
          SELECT c.relname AS table_name, a.attname AS column_name
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
            AND n.nspname = current_schema()
            AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(${role}, c.oid, a.attnum, ${privilege})
            AND NOT has_table_privilege(${role}, c.oid, ${privilege})
          ORDER BY c.relname, a.attname
        `) as { table_name: string; column_name: string }[];
        const heldByTable = new Map<string, string[]>();

        for (const row of heldRows) {
          heldByTable.set(row.table_name, [
            ...(heldByTable.get(row.table_name) ?? []),
            row.column_name
          ]);
        }

        const tables = new Set([
          ...Object.keys(columns),
          ...heldByTable.keys()
        ]);

        for (const table of tables) {
          const expected = [...(columns[table]?.[privilege] ?? [])].sort();
          const held = heldByTable.get(table) ?? [];
          const extra = held.filter((column) => !expected.includes(column));
          const missing = expected.filter((column) => !held.includes(column));

          if (extra.length > 0) {
            findings.push(
              `${role} column grant over-granted: ${privilege} on ${table}(${extra.join(", ")}) is not in the pinned column list`
            );
          }
          if (missing.length > 0) {
            findings.push(
              `${role} column grant under-granted: ${privilege} on ${table}(${missing.join(", ")}) is pinned but not held`
            );
          }
        }
      }
    }

    // The setup role's identity link is one-way (sql/310, Issue #1082): without
    // the trigger and the restrictive policy, UPDATE (principal_id) is an account
    // takeover. Pinned so that dropping either is a finding, not a silent loss.
    if (present.includes(SETUP_ROLE)) {
      const guard = (await sql`
        SELECT
          EXISTS (
            SELECT 1 FROM pg_trigger t
            WHERE t.tgrelid = to_regclass('awcms_identities')
              AND t.tgname = 'awcms_identities_principal_link_once'
              AND NOT t.tgisinternal AND t.tgenabled = 'O'
          ) AS has_trigger,
          EXISTS (
            SELECT 1 FROM pg_policy p
            WHERE p.polrelid = to_regclass('awcms_identities')
              AND p.polname = 'awcms_identities_setup_link_once'
              AND NOT p.polpermissive AND p.polcmd = 'w'
              AND p.polwithcheck IS NOT NULL AND p.polqual IS NOT NULL
              AND p.polroles = ARRAY[to_regrole('awcms_setup')::oid]
          ) AS has_policy
      `) as { has_trigger: boolean; has_policy: boolean }[];

      if (!guard[0]?.has_trigger) {
        findings.push(
          `awcms_identities trigger awcms_identities_principal_link_once is missing or disabled (a linked identity could be repointed to another principal)`
        );
      }
      if (!guard[0]?.has_policy) {
        findings.push(
          `awcms_identities restrictive policy awcms_identities_setup_link_once (FOR UPDATE TO awcms_setup, USING and WITH CHECK) is missing`
        );
      }
    }

    // The worker sees only WhatsApp sender credentials (sql/328, Issue #1233):
    // the grant on awcms_channel_secrets.ciphertext is column-wide, and the
    // RESTRICTIVE row policy is what keeps every tenant's social and email tokens
    // out of a compromised dispatcher's reach. Pinned by name, kind, command,
    // role and by naming the provider test, so dropping or weakening it is a
    // finding rather than a silent loss.
    if (present.includes(WORKER_ROLE)) {
      // Issue #1160 audit M3: pinned EXACTLY, not by substring. A substring pin
      // (the L-6 list of social names) passed a policy widened to bot tokens,
      // refresh tokens, Telegram or a sender_identity's own token. The
      // expression is compared in its canonical, normalised deparse, and then
      // PROBED: what the worker can actually see is measured on seeded rows.
      const policy = (await sql`
        SELECT pg_get_expr(p.polqual, p.polrelid) AS expr
        FROM pg_policy p
        WHERE p.polrelid = to_regclass('awcms_channel_secrets')
          AND p.polname = 'awcms_channel_secrets_worker_dispatch_purposes'
          AND NOT p.polpermissive AND p.polcmd = 'r'
          AND p.polroles = ARRAY[to_regrole('awcms_worker')::oid]
          AND p.polwithcheck IS NULL
      `) as { expr: string | null }[];
      const expr = policy[0]?.expr ?? null;

      if (
        expr === null ||
        normalizeWorkerPolicyExpression(expr) !==
          WORKER_SECRET_POLICY_EXPRESSION
      ) {
        findings.push(
          `awcms_channel_secrets restrictive policy awcms_channel_secrets_worker_dispatch_purposes (FOR SELECT TO awcms_worker, exactly the sql/348 expression: WhatsApp sender credentials and the token of a CONNECTED Mailketing esp_account) is missing or differs from the pinned expression (a compromised dispatcher could read other tenants' social, bot, refresh or sender tokens)`
        );
      } else {
        const probe = await probeWorkerSecretVisibility(sql);

        if (probe !== null) findings.push(probe);
      }

      // Issue #1143 review L-2 (sql/365): the worker's DELETE on the 24-hour
      // windows and the webhook receipts is for the purge only. Pinned by the
      // EXACT canonical expression, so a policy loosened to `interval '0
      // days'` or `true` (a compromised worker re-opening the dedupe gap for a
      // fresh webhook) is a finding.
      const purgePolicies = (await sql`
        SELECT p.polname AS name, NOT p.polpermissive AS restrictive,
               p.polcmd AS command,
               p.polroles = ARRAY[to_regrole('awcms_worker')::oid] AS worker_only,
               pg_get_expr(p.polqual, p.polrelid) AS expression
        FROM pg_policy p
        WHERE p.polname IN (
          'awcms_whatsapp_service_windows_worker_purge_only',
          'awcms_whatsapp_webhook_receipts_worker_purge_only',
          'awcms_whatsapp_media_requests_worker_purge_only',
          'awcms_whatsapp_messages_worker_purge_only'
        )
      `) as WorkerPurgePolicyRow[];

      findings.push(...evaluateWorkerPurgePolicies(purgePolicies));

      const purgeProbe = await probeWorkerPurgeDeleteFloors(sql);

      if (purgeProbe.finding) findings.push(purgeProbe.finding);
      if (!purgeProbe.ran) {
        skippedProbes.push("worker purge DELETE floors (sql/365)");
      }

      // sql/357 (Issue #1145): the worker may DELETE publication evidence only
      // through three RESTRICTIVE floors, each pinned to its EXACT canonical
      // expression (M-3 of the #1261 audit: a substring pin let `OR true`, a
      // reversed comparison and a dropped status condition pass), plus the two
      // triggers that alone write the `terminal_at` stamp the floors rest on
      // (M-2: `updated_at` is writable by app and worker, `terminal_at` by none).
      for (const pin of SOCIAL_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of SOCIAL_TERMINAL_STAMP_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/466 (Issue #1485): the same shape for closed follow-up tasks, their
      // actions and settled notifications -- three RESTRICTIVE floors pinned to
      // their exact canonical expressions, the two `terminal_at` stamp triggers
      // and the three role-independent delete floors, then PROBED on back-dated
      // rows in a rolled-back transaction.
      for (const pin of CRM_FOLLOW_UP_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of CRM_FOLLOW_UP_RETENTION_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/1023 (Issue #2337): who may make a staff task, the guards of the
      // table, the end of a staff title, and the functions they ask.
      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of CRM_FOLLOW_UP_STAFF_TASK_FUNCTIONS) {
        const finding = await pinInvokerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of OMES_ENROLLMENT_SCHEME_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const followUpProbe = await probeCrmFollowUpRetentionFloors(sql);

      if (followUpProbe.finding) findings.push(followUpProbe.finding);
      if (!followUpProbe.ran) {
        skippedProbes.push("CRM follow-up retention floors");
      }

      // sql/610 (Issue #1686): the worker's DELETE floor and UPDATE value guard
      // on visitor sessions, pinned exactly and then PROBED on back-dated rows.
      for (const pin of VISITOR_SESSIONS_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of VISITOR_SESSIONS_RETENTION_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const visitorSessionProbe = await probeVisitorSessionRetentionFloors(sql);

      if (visitorSessionProbe.finding)
        findings.push(visitorSessionProbe.finding);
      if (!visitorSessionProbe.ran) {
        skippedProbes.push("visitor session retention floors (sql/610)");
      }

      // sql/985 (Issue #1933): the report retention floors on
      // awcms_comments_reports, pinned exactly and then PROBED.
      for (const pin of COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/990 (Issue #1695): the worker's DELETE floors on the two sync
      // tables, pinned to their exact canonical expressions. The behaviour is
      // proved by tests/integration/sync-retention.integration.test.ts, as the
      // worker, with a mutation of each predicate.
      for (const pin of SYNC_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/191 (Issue #1969): the worker's DELETE floor on export runs. The
      // behaviour is proved by
      // tests/integration/reporting-export-retention.integration.test.ts, as the
      // worker, with a mutation of the predicate.
      for (const pin of REPORTING_EXPORT_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/192 (Issue #2091): the guard that binds the runtime role's UPDATE
      // of the clock that floor rests on. Behaviour is proved by
      // tests/integration/reporting-export-retention.integration.test.ts (as
      // `awcms_app`, refused with 23514).
      for (const pin of REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of COMMENTS_REPORTS_RETENTION_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/998 (audit M-1 of PR #1951): the guard that binds the runtime
      // role's UPDATE of a conflict's status and clock. Behaviour is proved by
      // tests/integration/sync-retention.integration.test.ts (both attacks as
      // `awcms_app`, refused) with a mutation of each refusal.
      for (const pin of SYNC_CONFLICTS_RESOLVE_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const commentsReportProbe = await probeCommentsReportRetentionFloors(sql);

      if (commentsReportProbe.finding)
        findings.push(commentsReportProbe.finding);
      if (!commentsReportProbe.ran) {
        skippedProbes.push("comments report retention floors (sql/985)");
      }

      // sql/870 (Issue #1819): the worker's DELETE floor, status guard and the
      // two reference functions on the media registry, pinned exactly and then
      // PROBED on back-dated rows.
      for (const pin of MEDIA_REGISTRY_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of MEDIA_PURGE_TOMBSTONE_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of MEDIA_REGISTRY_RETENTION_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of MEDIA_REGISTRY_REFERENCE_FUNCTIONS) {
        const finding = await pinInvokerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const mediaRegistryProbe = await probeMediaRegistryRetentionFloors(sql);

      if (mediaRegistryProbe.finding) findings.push(mediaRegistryProbe.finding);
      if (!mediaRegistryProbe.ran) {
        skippedProbes.push(
          "media registry retention floors (sql/870, sql/920)"
        );
      }

      // sql/860 (Issue #1833): the worker's DELETE on the four temporary
      // credential tables (sessions, MFA challenges, handoff codes, OIDC
      // requests), floored at 30 days after expiry. Pinned exactly, then PROBED
      // as the worker on back-dated rows, with a positive control.
      for (const pin of TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/1320 (Issue #2463): no subject request record goes unarchived.
      const subjectRequestFloor = await pinPolicyExpression(
        sql,
        SUBJECT_REQUEST_ARCHIVE_FLOOR_POLICY
      );

      if (subjectRequestFloor) findings.push(subjectRequestFloor);

      const subjectRequestMark = await pinTriggerFunction(
        sql,
        SUBJECT_REQUEST_ARCHIVE_MARK_TRIGGER
      );

      if (subjectRequestMark) findings.push(subjectRequestMark);

      // sql/1590 (Issue #1397): no history row goes unarchived or early.
      for (const pin of APPEND_ONLY_HISTORY_ARCHIVE_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of HISTORY_ARCHIVE_MARK_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/1450 (Issue #1397): a live or recently removed row is never purged.
      for (const pin of SOFT_DELETE_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/1450: and only a post revision beyond the newest 50.
      const revisionFloor = await pinTriggerFunction(
        sql,
        BLOG_REVISIONS_PURGE_FLOOR_TRIGGER
      );

      if (revisionFloor) findings.push(revisionFloor);

      // sql/1430 (Issue #1397): push batches and effect markers never go early.
      for (const pin of OPERATIONAL_HISTORY_RETENTION_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/1210 (Issue #2434): the age purge never deletes a row in force.
      for (const pin of AGE_PURGE_FLOOR_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      const temporaryCredentialProbe =
        await probeTemporaryCredentialRetentionFloors(sql);

      if (temporaryCredentialProbe.finding)
        findings.push(temporaryCredentialProbe.finding);

      // sql/880 and sql/881 (Issue #1834): the 90-day anonymisation sweep. The
      // clock trigger and the two definer functions are pinned exactly, the
      // owner role's privileges are held to the reviewed list, and the whole
      // thing is PROBED as the worker in a rolled-back transaction (89 vs 91
      // days, the last administrator, another tenant, no UPDATE for the worker).
      for (const pin of DEACTIVATION_CLOCK_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of RETENTION_ANONYMIZATION_FUNCTIONS) {
        const finding = await pinDefinerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      findings.push(...(await checkRetentionProposerPrivileges(sql)));

      const retentionSweepProbe = await probeRetentionAnonymizationSweep(sql);

      if (retentionSweepProbe.finding)
        findings.push(retentionSweepProbe.finding);

      // sql/379 (Issue #1161, audit M-3 of PR #1272): the worker's DELETE on
      // the Mailketing quarantine, its two triggers (the only writer of the
      // `received_at` stamp the floor rests on, and the role-independent
      // delete floor), each pinned exactly, then PROBED on back-dated rows in a
      // rolled-back transaction.
      const floorFinding = await pinPolicyExpression(
        sql,
        EMAIL_PROVIDER_EVENT_RETENTION_FLOOR_POLICY
      );

      if (floorFinding) findings.push(floorFinding);

      for (const pin of EMAIL_PROVIDER_EVENT_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/735 (Issue #1829): the same two layers on the test-send recipient
      // allowlist, pinned exactly. Its behavioural probe is its own check
      // (`checkEmailTestRecipientsRetention`), so this one stays inside the
      // time a worker-setup test allows.
      const testRecipientFloor = await pinPolicyExpression(
        sql,
        EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY
      );

      if (testRecipientFloor) findings.push(testRecipientFloor);

      const identifierFloor = await pinPolicyExpression(
        sql,
        EMAIL_PURGE_IDENTIFIER_FLOOR_POLICY
      );

      if (identifierFloor) findings.push(identifierFloor);

      const submissionWithdrawal = await pinPolicyExpression(
        sql,
        ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY
      );

      if (submissionWithdrawal) findings.push(submissionWithdrawal);

      for (const pin of ENGAGEMENT_SUBMISSION_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of EMAIL_TEST_RECIPIENT_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of WHATSAPP_META_AUDIT_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }
      for (const pin of EMAIL_WORKER_GUARD_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const floorProbe = await probeEmailProviderEventRetentionFloor(sql);

      if (floorProbe.finding) findings.push(floorProbe.finding);
      if (!floorProbe.ran) {
        skippedProbes.push("Mailketing quarantine retention floor (sql/379)");
      }

      // sql/993 (Issue #1694): the worker's DELETE on the outbox, pinned by its
      // exact canonical expression and by the exact body of its trigger.
      const eventsFloor = await pinPolicyExpression(
        sql,
        DOMAIN_EVENTS_RETENTION_FLOOR_POLICY
      );

      if (eventsFloor) findings.push(eventsFloor);

      for (const pin of [
        ...DOMAIN_EVENTS_RETENTION_TRIGGERS,
        ...INBOX_WORKER_WRITE_TRIGGERS
      ]) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of INBOX_WORKER_GUARD_HELPER_FUNCTIONS) {
        const finding = await pinInvokerFunction(sql, pin);

        if (finding) findings.push(finding);
      }
    }

    // sql/358 (Issue #1145, ADR-0157 section 6): the social dispatcher's own
    // role sees ONLY the access token of a social account that may publish right
    // now, and only the accounts and connections of the six social providers.
    // Its column grant on awcms_channel_secrets.ciphertext is column-wide, so
    // the RESTRICTIVE row policies are the whole boundary. M-1 of the #1261
    // audit: they are pinned to their EXACT canonical expressions (a LIKE pin let
    // a dropped correlation, `true OR ...`, `k.state <> 'granted'` and an
    // inverted status list pass), and a behavioural probe seeds negative rows in
    // a rolled-back transaction and proves the role sees exactly one secret.
    if (present.includes(SOCIAL_DISPATCH_ROLE)) {
      for (const pin of SOCIAL_DISPATCH_PINNED_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      const probe = await probeSocialDispatchSecretVisibility(sql);

      if (probe.finding) findings.push(probe.finding);

      // sql/373 (Issue #1146): the whole dispatch job runs as this role, so its
      // WRITES are bounded too, each pinned with USING and WITH CHECK, and
      // probed (positive controls included) in a rolled-back transaction.
      for (const pin of SOCIAL_DISPATCH_WRITE_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      // sql/426 (the #1145 credential-path review, HIGH): the account and
      // health writes are ONE fixed-body definer function, pinned exactly.
      const dispatchFunctions =
        policy?.socialDispatchFunctions ?? SOCIAL_DISPATCH_DEFINER_FUNCTIONS;

      for (const pin of dispatchFunctions) {
        const finding = await pinDefinerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // L2 of the same review: the dedupe-flag guard, pinned exactly.
      for (const pin of SOCIAL_DISPATCH_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // MEDIUM-2 of the same review: the role is a member of nothing, and only
      // allow-listed roles may SET ROLE to it or inherit from it.
      findings.push(
        ...(await findDedicatedRoleMembershipFindings(
          sql,
          SOCIAL_DISPATCH_ROLE
        ))
      );
      // Low-2 of the re-audit of #1483 (sql/428): the role's own session
      // timeouts, so a held definer lock cannot stall an operator's revoke.
      findings.push(
        ...(await findDedicatedRoleTimeoutFindings(sql, SOCIAL_DISPATCH_ROLE))
      );

      const writeProbe = await probeSocialDispatchWriteBoundary(sql);

      if (writeProbe.finding) findings.push(writeProbe.finding);

      // sql/775 (Issue #1147): the Instagram values the same bounds admit.
      const instagramProbe = await probeSocialDispatchInstagramBoundary(sql);

      if (instagramProbe.finding) findings.push(instagramProbe.finding);

      // sql/570 (Issue #1157): the Telegram channel rights verdict function.
      const channelProbe = await probeSocialTelegramChannelCheck(sql);

      if (channelProbe.finding) findings.push(channelProbe.finding);

      // sql/386 (Issue #1145, ADR-0157 L8): the dispatch-time source re-check.
      // The two SECURITY DEFINER functions are pinned exactly (body, owner,
      // search_path, volatility, EXECUTE list) and probed in a rolled-back
      // transaction (every verdict, the tenant binding, and that a direct read
      // of either table is still refused).
      for (const pin of policy?.socialSourceCheckFunctions ??
        SOCIAL_SOURCE_CHECK_FUNCTIONS) {
        const finding = await pinDefinerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const sourceProbe = await probeSocialSourceRecheck(sql);

      if (sourceProbe.finding) findings.push(sourceProbe.finding);

      // The #1271 audit, M1: a policy naming the role that is NOT one of the
      // reviewed pins (a re-added delivery INSERT, a new write path) is a
      // finding by itself, whatever its expression.
      const reviewed = new Set(
        [
          ...SOCIAL_DISPATCH_PINNED_POLICIES,
          ...SOCIAL_DISPATCH_WRITE_POLICIES
        ].map((pin) => `${pin.table}.${pin.policy}`)
      );
      const named = (await sql`
        SELECT c.relname AS table_name, p.polname AS name
        FROM pg_policy p
        JOIN pg_class c ON c.oid = p.polrelid
        WHERE to_regrole(${SOCIAL_DISPATCH_ROLE})::oid = ANY (p.polroles)
      `) as { table_name: string; name: string }[];

      for (const row of named) {
        if (!reviewed.has(`${row.table_name}.${row.name}`)) {
          findings.push(
            `${row.table_name} policy ${row.name} names ${SOCIAL_DISPATCH_ROLE} and is not a reviewed pin`
          );
        }
      }

      // The #1274 audit, L3: the two pins say what the reviewed functions ARE,
      // not that they are the only ones. A third function owned by the owner
      // role (it can read the posts' and media objects' columns), or any
      // SECURITY DEFINER function the dispatcher may EXECUTE (directly, through
      // PUBLIC or a membership), that is not one of the pins is a finding by
      // itself: the closure of what the role can reach through a definer is
      // exactly the reviewed list.
      const reviewedFunctions = new Set(
        [
          ...(policy?.socialSourceCheckFunctions ??
            SOCIAL_SOURCE_CHECK_FUNCTIONS),
          ...dispatchFunctions
        ].map((pin) => pin.signature)
      );
      const reachable = (await sql`
        SELECT p.oid::regprocedure::text AS signature,
               pg_get_userbyid(p.proowner) AS owner,
               p.prosecdef AS definer
        FROM pg_proc p
        WHERE p.proowner = to_regrole(${SOCIAL_SOURCE_CHECK_ROLE})::oid
           OR p.proowner = to_regrole(${SOCIAL_CREDENTIAL_REPORT_ROLE})::oid
           OR (p.prosecdef
               AND has_function_privilege(${SOCIAL_DISPATCH_ROLE}, p.oid, 'EXECUTE'))
        ORDER BY 1
      `) as { signature: string; owner: string; definer: boolean }[];

      for (const row of reachable) {
        if (reviewedFunctions.has(row.signature)) continue;

        findings.push(
          row.owner === SOCIAL_SOURCE_CHECK_ROLE
            ? `function ${row.signature} is owned by ${SOCIAL_SOURCE_CHECK_ROLE} and is not a reviewed pin (it runs with that role's reads of the posts and media objects)`
            : row.owner === SOCIAL_CREDENTIAL_REPORT_ROLE
              ? `function ${row.signature} is owned by ${SOCIAL_CREDENTIAL_REPORT_ROLE} and is not a reviewed pin (it runs with that role's writes of the accounts and their health)`
              : `SECURITY DEFINER function ${row.signature} (owner ${row.owner}) is executable by ${SOCIAL_DISPATCH_ROLE} and is not a reviewed pin`
        );
      }

      // The #1274 audit, L4: a probe that could not assume the role did not
      // prove anything; say so in the evidence instead of passing silently.
      if (!probe.ran) skippedProbes.push("secret visibility (sql/358)");
      if (!writeProbe.ran) skippedProbes.push("write boundary (sql/373)");
      if (!sourceProbe.ran) skippedProbes.push("source re-check (sql/386)");
      if (!channelProbe.ran) {
        skippedProbes.push("Telegram channel verdict (sql/570)");
      }
    }

    // sql/479 (ADR-0174 slice S1, Issue #1473): the token-exchange and
    // token-refresh role. Its six RESTRICTIVE policies are pinned to their EXACT
    // canonical expressions (USING and WITH CHECK), its transition trigger to
    // its exact body, then PROBED in a rolled-back transaction. Like the
    // dispatcher's: a policy naming the role that is not a reviewed pin, a
    // SECURITY DEFINER function it may execute, a membership or a relaxed
    // session timeout is a finding by itself.
    if (present.includes(SOCIAL_TOKEN_ROLE)) {
      for (const pin of SOCIAL_TOKEN_PINNED_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      for (const pin of SOCIAL_TOKEN_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // Audit L1: the whole BEFORE UPDATE trigger set of the connections,
      // exactly, each `tgenabled = 'O'` (pinTriggerFunction accepts any mode
      // but `D`, which other pins rely on; this pin is the stricter one).
      const updateTriggers = (await sql`
        SELECT t.tgname AS name, p.proname AS fn, t.tgenabled::text AS enabled
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = to_regclass('awcms_channel_provider_connections')
          AND NOT t.tgisinternal
          AND (t.tgtype & 2) = 2
          AND (t.tgtype & 16) = 16
        ORDER BY 1
      `) as { name: string; fn: string; enabled: string }[];
      const expectedTriggers = Object.entries(
        SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS
      );

      for (const row of updateTriggers) {
        const expectedFn = SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS[row.name];

        if (expectedFn === undefined) {
          findings.push(
            `awcms_channel_provider_connections has an unreviewed BEFORE UPDATE trigger ${row.name}`
          );
        } else if (row.fn !== expectedFn || row.enabled !== "O") {
          findings.push(
            `awcms_channel_provider_connections trigger ${row.name} runs ${row.fn} with tgenabled=${row.enabled} (expected ${expectedFn}, O)`
          );
        }
      }

      for (const [name] of expectedTriggers) {
        if (!updateTriggers.some((row) => row.name === name)) {
          findings.push(
            `awcms_channel_provider_connections BEFORE UPDATE trigger ${name} is missing`
          );
        }
      }

      // sql/482 (ADR-0174 slice S2): the derivation guard, pinned exactly,
      // and the WHOLE BEFORE INSERT trigger set of the connections, each
      // `tgenabled = 'O'`.
      for (const pin of SOCIAL_TOKEN_INSERT_TRIGGERS) {
        const finding = await pinTriggerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      const insertTriggers = (await sql`
        SELECT t.tgname AS name, p.proname AS fn, t.tgenabled::text AS enabled
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = to_regclass('awcms_channel_provider_connections')
          AND NOT t.tgisinternal
          AND (t.tgtype & 2) = 2
          AND (t.tgtype & 4) = 4
        ORDER BY 1
      `) as { name: string; fn: string; enabled: string }[];

      for (const row of insertTriggers) {
        const expectedFn = SOCIAL_TOKEN_CONNECTION_INSERT_TRIGGERS[row.name];

        if (expectedFn === undefined) {
          findings.push(
            `awcms_channel_provider_connections has an unreviewed BEFORE INSERT trigger ${row.name}`
          );
        } else if (row.fn !== expectedFn || row.enabled !== "O") {
          findings.push(
            `awcms_channel_provider_connections trigger ${row.name} runs ${row.fn} with tgenabled=${row.enabled} (expected ${expectedFn}, O)`
          );
        }
      }

      for (const name of Object.keys(SOCIAL_TOKEN_CONNECTION_INSERT_TRIGGERS)) {
        if (!insertTriggers.some((row) => row.name === name)) {
          findings.push(
            `awcms_channel_provider_connections BEFORE INSERT trigger ${name} is missing`
          );
        }
      }

      // S1 audit L7: the deferred "no orphaned token" constraint trigger:
      // AFTER INSERT, per row, DEFERRABLE INITIALLY DEFERRED, enabled 'O', its
      // exact body.
      const referenced = (await sql`
        SELECT t.tgenabled::text AS enabled, t.tgtype::int AS type,
               t.tgconstraint <> 0 AS is_constraint,
               t.tgdeferrable AS deferrable, t.tginitdeferred AS deferred,
               t.tgfoid = to_regproc(${SOCIAL_TOKEN_REFERENCED_TRIGGER.fn}) AS fn_ok,
               p.prosrc AS body
        FROM pg_trigger t
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = to_regclass(${SOCIAL_TOKEN_REFERENCED_TRIGGER.table})
          AND t.tgname = ${SOCIAL_TOKEN_REFERENCED_TRIGGER.trigger}
      `) as {
        enabled: string;
        type: number;
        is_constraint: boolean;
        deferrable: boolean;
        deferred: boolean;
        fn_ok: boolean;
        body: string;
      }[];
      const held = referenced[0];

      // tgtype: 1 ROW + 4 INSERT, and NOT 2 (BEFORE): exactly 5.
      if (
        !held ||
        held.enabled !== "O" ||
        held.type !== 5 ||
        !held.is_constraint ||
        !held.deferrable ||
        !held.deferred ||
        !held.fn_ok ||
        normalizePolicyExpression(held.body) !==
          normalizePolicyExpression(SOCIAL_TOKEN_REFERENCED_TRIGGER.body)
      ) {
        findings.push(
          `${SOCIAL_TOKEN_REFERENCED_TRIGGER.table} constraint trigger ${SOCIAL_TOKEN_REFERENCED_TRIGGER.trigger} is missing, disabled, no longer AFTER INSERT DEFERRABLE INITIALLY DEFERRED or no longer runs its reviewed body (the token role could leave a token without a connection, S1 audit L7)`
        );
      }

      const indexes = (await sql`
        SELECT c.relname AS name, pg_get_indexdef(c.oid) AS definition
        FROM pg_class c
        WHERE c.relkind = 'i'
          AND c.relname IN ('awcms_channel_provider_connections_access_secret_unique',
                            'awcms_channel_provider_connections_refresh_secret_unique')
      `) as { name: string; definition: string }[];

      for (const pin of SOCIAL_TOKEN_UNIQUE_INDEXES) {
        const held = indexes.find((row) => row.name === pin.name);
        // The schema qualifier depends on the deployment; the rest is pinned.
        const definition = held?.definition.replace(
          / ON [A-Za-z0-9_]+\.(?=awcms_)/,
          " ON "
        );

        if (!held || definition !== pin.definition) {
          findings.push(
            `unique index ${pin.name} is missing or no longer ${pin.definition} (two connections could share one credential, security audit M1)`
          );
        }
      }

      findings.push(
        ...(await findDedicatedRoleMembershipFindings(sql, SOCIAL_TOKEN_ROLE))
      );
      findings.push(
        ...(await findDedicatedRoleTimeoutFindings(sql, SOCIAL_TOKEN_ROLE))
      );

      const reviewedTokenPolicies = new Set(
        SOCIAL_TOKEN_PINNED_POLICIES.map((pin) => `${pin.table}.${pin.policy}`)
      );
      const namedTokenPolicies = (await sql`
        SELECT c.relname AS table_name, p.polname AS name
        FROM pg_policy p
        JOIN pg_class c ON c.oid = p.polrelid
        WHERE to_regrole(${SOCIAL_TOKEN_ROLE})::oid = ANY (p.polroles)
      `) as { table_name: string; name: string }[];

      for (const row of namedTokenPolicies) {
        if (!reviewedTokenPolicies.has(`${row.table_name}.${row.name}`)) {
          findings.push(
            `${row.table_name} policy ${row.name} names ${SOCIAL_TOKEN_ROLE} and is not a reviewed pin`
          );
        }
      }

      const tokenDefiners = (await sql`
        SELECT p.oid::regprocedure::text AS signature,
               pg_get_userbyid(p.proowner) AS owner
        FROM pg_proc p
        WHERE p.prosecdef
          AND has_function_privilege(${SOCIAL_TOKEN_ROLE}, p.oid, 'EXECUTE')
        ORDER BY 1
      `) as { signature: string; owner: string }[];

      for (const pin of SOCIAL_TOKEN_DEFINER_FUNCTIONS) {
        const finding = await pinDefinerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      // Issue #2010: the role reaches exactly ONE definer, and only because its
      // body, owner, volatility, `search_path` and executors are pinned above.
      // Anything else is still a finding.
      const reviewedTokenDefiners = new Set(
        SOCIAL_TOKEN_DEFINER_FUNCTIONS.map((pin) => pin.signature)
      );

      for (const row of tokenDefiners) {
        if (reviewedTokenDefiners.has(row.signature)) continue;

        findings.push(
          `SECURITY DEFINER function ${row.signature} (owner ${row.owner}) is executable by ${SOCIAL_TOKEN_ROLE}; the token role reaches nothing but its reviewed definer`
        );
      }

      const tokenProbe = await probeSocialTokenRole(sql);

      findings.push(...tokenProbe.findings);

      if (!tokenProbe.ran) skippedProbes.push("social token role (sql/479)");
    }

    // sql/1005 (Issue #2333): the reply role. Its four RESTRICTIVE policies are
    // pinned exactly and PROBED; a policy naming the role that is not a pin, a
    // SECURITY DEFINER function it may execute other than the reviewed one, a
    // membership or a relaxed timeout is a finding by itself.
    if (present.includes(CHANNEL_REPLY_ROLE)) {
      for (const pin of CHANNEL_REPLY_PINNED_POLICIES) {
        const finding = await pinPolicyExpression(sql, pin);

        if (finding) findings.push(finding);
      }

      const reviewed = new Set(
        CHANNEL_REPLY_PINNED_POLICIES.map((pin) => `${pin.table}.${pin.policy}`)
      );
      const named = (await sql`
        SELECT c.relname AS table_name, p.polname AS name
        FROM pg_policy p
        JOIN pg_class c ON c.oid = p.polrelid
        WHERE to_regrole(${CHANNEL_REPLY_ROLE})::oid = ANY (p.polroles)
      `) as { table_name: string; name: string }[];

      for (const row of named) {
        if (!reviewed.has(`${row.table_name}.${row.name}`)) {
          findings.push(
            `${row.table_name} policy ${row.name} names ${CHANNEL_REPLY_ROLE} and is not a reviewed pin`
          );
        }
      }

      const definers = (await sql`
        SELECT p.oid::regprocedure::text AS signature
        FROM pg_proc p
        WHERE p.prosecdef
          AND has_function_privilege(${CHANNEL_REPLY_ROLE}, p.oid, 'EXECUTE')
        ORDER BY 1
      `) as { signature: string }[];

      const reviewedDefiners = new Set(
        CHANNEL_REPLY_DEFINER_FUNCTIONS.map((pin) => pin.signature)
      );

      for (const row of definers) {
        if (reviewedDefiners.has(row.signature)) continue;

        findings.push(
          `SECURITY DEFINER function ${row.signature} is executable by ${CHANNEL_REPLY_ROLE}, which reaches nothing but its reviewed definer`
        );
      }

      for (const pin of CHANNEL_REPLY_DEFINER_FUNCTIONS) {
        const finding = await pinDefinerFunction(sql, pin);

        if (finding) findings.push(finding);
      }

      findings.push(
        ...(await findDedicatedRoleMembershipFindings(sql, CHANNEL_REPLY_ROLE)),
        ...(await findDedicatedRoleTimeoutFindings(sql, CHANNEL_REPLY_ROLE))
      );

      const replyProbe = await probeChannelReplyRole(sql);

      findings.push(...replyProbe.findings);

      if (!replyProbe.ran) skippedProbes.push("channel reply role (sql/1005)");
    }

    // Issue #2063 item 4 (sql/480): set-once on a connection subject. OUTSIDE the
    // `awcms_social_token` block on purpose -- the definer of sql/999 may only
    // ever write NULL -> value, and this trigger is what holds the column for
    // every other writer, so a deployment that never opted into the split token
    // role must still be told when it is missing or rewritten.
    for (const pin of [
      ...CHANNEL_CONNECTION_SUBJECT_SET_ONCE_TRIGGERS,
      ...CHANNEL_CONNECTION_PURPOSE_TRIGGERS,
      ...CHANNEL_AUTHORIZATION_END_TRIGGERS
    ]) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    // sql/1111: a definer body runs with the rights of its owner, so these are
    // compared with the catalog, not only declared.
    findings.push(
      ...(await findNarrowRoleFindings(sql, {
        role: CHANNEL_GRANT_END_ROLE,
        grants: CHANNEL_GRANT_END_COLUMN_GRANTS,
        ownedFunctions: [
          ...CHANNEL_REPLY_DEFINER_FUNCTIONS.map((pin) => pin.signature),
          ...CHANNEL_AUTHORIZATION_END_TRIGGERS.map((pin) => `${pin.fn}()`)
        ],
        mayLogIn: false
      }))
    );

    // Issue #1613: the trigger SET of every guarded table is exact, and every
    // member fires under the default session_replication_role.
    for (const pin of GUARDED_TABLE_TRIGGER_SETS) {
      const finding = await pinTriggerSet(sql, pin);

      if (finding) findings.push(finding);
    }

    // Issue #1160 audit L3: the two triggers that make an email sender snapshot
    // mean something (sql/346), pinned like the sql/340 risk-ack triggers. Without
    // the first a queued message could be re-pointed at another sender, carry a
    // forged address or borrow another brand's token; without the second a policy
    // could be deleted and re-created, so a recorded policy version would name
    // two configurations.
    const emailSenderTriggers = (await sql`
      SELECT
        EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = to_regclass('awcms_email_messages')
            AND t.tgname = 'awcms_email_messages_sender_guard'
            AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND (t.tgtype & 2) = 2 AND (t.tgtype & 1) = 1
            AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16
            AND t.tgfoid = to_regproc('awcms_email_messages_sender_guard')
            AND pg_get_functiondef(t.tgfoid) LIKE '%esp_account%'
            AND pg_get_functiondef(t.tgfoid) LIKE '%immutable%'
        ) AS has_sender_guard,
        EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = to_regclass('awcms_email_sender_policies')
            AND t.tgname = 'awcms_email_sender_policies_no_delete'
            AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND (t.tgtype & 2) = 2 AND (t.tgtype & 1) = 1
            AND (t.tgtype & 8) = 8
            AND t.tgfoid = to_regproc('awcms_email_sender_policies_no_delete')
            AND pg_get_functiondef(t.tgfoid) LIKE '%never deleted%'
        ) AS has_policy_no_delete
    `) as { has_sender_guard: boolean; has_policy_no_delete: boolean }[];

    if (!emailSenderTriggers[0]?.has_sender_guard) {
      findings.push(
        `awcms_email_messages trigger awcms_email_messages_sender_guard is missing, disabled or hollowed out (a queued email could be re-pointed at another sender, forged, or borrow another brand's Mailketing account)`
      );
    }
    if (!emailSenderTriggers[0]?.has_policy_no_delete) {
      findings.push(
        `awcms_email_sender_policies trigger awcms_email_sender_policies_no_delete is missing or disabled (a policy could be deleted and re-created, so a recorded sender policy version would name two configurations)`
      );
    }

    // The two triggers that make an UNOFFICIAL provider's risk acknowledgement
    // mean something (sql/340, Issue #1142). Checked whatever roles are
    // provisioned: they are table integrity, not a grant. Without the first a
    // StarSender device could be `connected` on no acknowledgement at all; without
    // the second an acknowledgement could be edited, back-dated or deleted, and the
    // record of who accepted what would be worthless. Pinned by relation, name,
    // enabled state, trigger events and the function they run (and the one fact
    // each function must still name), so dropping, disabling or hollowing one out
    // is a finding rather than a silent loss.
    const riskTriggers = (await sql`
      SELECT
        EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = to_regclass('awcms_channel_accounts')
            AND t.tgname = 'awcms_channel_accounts_risk_ack_guard'
            AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND (t.tgtype & 2) = 2 AND (t.tgtype & 1) = 1
            AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16
            AND t.tgfoid = to_regproc('awcms_channel_accounts_risk_ack_guard')
            AND pg_get_functiondef(t.tgfoid)
                LIKE '%awcms_channel_provider_risk_acknowledgements%'
        ) AS has_connect_guard,
        EXISTS (
          SELECT 1 FROM pg_trigger t
          WHERE t.tgrelid = to_regclass('awcms_channel_provider_risk_acknowledgements')
            AND t.tgname = 'awcms_channel_provider_risk_acks_guard'
            AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND (t.tgtype & 2) = 2 AND (t.tgtype & 1) = 1
            AND (t.tgtype & 4) = 4 AND (t.tgtype & 8) = 8
            AND (t.tgtype & 16) = 16
            AND t.tgfoid = to_regproc('awcms_channel_provider_risk_acks_guard')
            AND pg_get_functiondef(t.tgfoid) LIKE '%never deleted%'
        ) AS has_append_only_guard
    `) as { has_connect_guard: boolean; has_append_only_guard: boolean }[];

    if (!riskTriggers[0]?.has_connect_guard) {
      findings.push(
        `awcms_channel_accounts trigger awcms_channel_accounts_risk_ack_guard is missing, disabled or no longer reads the acknowledgement table (a StarSender device could be connected with no risk acknowledgement)`
      );
    }
    if (!riskTriggers[0]?.has_append_only_guard) {
      findings.push(
        `awcms_channel_provider_risk_acknowledgements trigger awcms_channel_provider_risk_acks_guard is missing, disabled or hollowed out (an acknowledgement could be edited, back-dated or deleted)`
      );
    }

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Opt-in split role grants do not match the least-privilege matrix (sql/022): ${findings.join("; ")}.`
      };
    }

    if (present.length === 0) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `Neither "${WORKER_ROLE}" nor "${SETUP_ROLE}" is provisioned — this deployment uses the DATABASE_URL fallback (opt-in, sql/022). Nothing to verify; not blocking. Provision + point WORKER_DATABASE_URL/SETUP_DATABASE_URL at them to gain per-job isolation.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Provisioned split role(s) ${present.join(", ")} hold exactly their least-privilege matrix and nothing more (non-super, non-BYPASSRLS, zero grant on every out-of-matrix awcms_% table)${absent.length > 0 ? `; ${absent.join(", ")} not provisioned (DATABASE_URL fallback, fine)` : ""}${skippedProbes.length > 0 ? `; WARNING: behavioural probe(s) NOT run, only the exact pins stood: ${skippedProbes.join(", ")} (each was skipped because this connection is not a superuser, or cannot SET ROLE the role it probes: a probe seeds rows and assumes the role, which only a superuser may do)` : ""}.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify worker/setup role grants: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7c-bis. Worker jobs are reachable when the web connection IS `awcms_app`
//         (critical) — Issue #1341 audit M2
// ---------------------------------------------------------------------------

/**
 * `getWorkerDatabaseClient` falls back to `DATABASE_URL` when
 * `WORKER_DATABASE_URL` is empty (`src/lib/database/client.ts`). That is a
 * supported default while the web connection is the schema owner, which holds
 * everything. Once `DATABASE_URL` is the NARROWED `awcms_app` login, though, the
 * fallback means every unattended job runs as `awcms_app` and hits `permission
 * denied` on each verb that only `awcms_worker` is meant to hold (for instance
 * the audit retention DELETE on `awcms_audit_events`, since `sql/408`): the
 * jobs fail, retention stops, and the readiness gate used to stay green.
 *
 * Reports every table where the declared worker matrix grants a verb the
 * connected `awcms_app` does not, but ONLY in that exact configuration. Any
 * other connection (the owner, a dedicated worker URL) is out of scope here;
 * `checkWorkerSetupRoleGrants` covers the worker role itself.
 */
export async function checkWorkerJobsReachableWithoutWorkerUrl(options?: {
  workerGrants?: Record<string, string[]>;
  workerDatabaseUrl?: string | undefined;
  /** Injectable for tests that must connect AS `awcms_app`. */
  client?: Bun.SQL;
}): Promise<SecurityCheckResult> {
  const name =
    "Worker jobs are reachable when the web connection is the narrowed app role";
  const severity: CheckSeverity = "critical";
  const workerGrants = options?.workerGrants ?? WORKER_ROLE_GRANTS;
  const configured =
    options && "workerDatabaseUrl" in options
      ? options.workerDatabaseUrl
      : process.env.WORKER_DATABASE_URL;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    if (configured !== undefined && configured.trim().length > 0) {
      return {
        name,
        severity,
        status: "pass",
        evidence:
          "WORKER_DATABASE_URL is set, so unattended jobs do not inherit the web connection."
      };
    }

    const sql = options?.client ?? getDatabaseClient();
    const whoRows = (await sql`SELECT current_user AS who`) as {
      who: string;
    }[];

    if (whoRows[0]?.who !== LEAST_PRIVILEGE_APP_ROLE) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `Not checked: this run is not connected as "${LEAST_PRIVILEGE_APP_ROLE}", so whether that login holds every verb the worker jobs use was not examined. Run security:readiness with the application's DATABASE_URL to check it.`
      };
    }

    const rows = (await sql`
      SELECT
        c.relname,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'SELECT') AS sel,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'INSERT') AS ins,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'UPDATE') AS upd,
        has_table_privilege(${LEAST_PRIVILEGE_APP_ROLE}, c.oid, 'DELETE') AS del
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
    `) as {
      relname: string;
      sel: boolean;
      ins: boolean;
      upd: boolean;
      del: boolean;
    }[];

    const missing: string[] = [];

    for (const row of rows) {
      const needed = workerGrants[row.relname];

      if (needed === undefined) continue;

      const held: Record<string, boolean> = {
        SELECT: row.sel,
        INSERT: row.ins,
        UPDATE: row.upd,
        DELETE: row.del
      };
      const lacking = needed.filter((privilege) => !held[privilege]);

      if (lacking.length > 0) {
        missing.push(`${row.relname} (${lacking.join(", ")})`);
      }
    }

    // sql/1340: a column grant, which the table-level matrix above cannot see.
    // The e-mail and WhatsApp jobs open tenant credentials on the worker client.
    if (isChannelAccountsEnabled()) {
      const secrets = (await sql`
        SELECT has_column_privilege(
          ${LEAST_PRIVILEGE_APP_ROLE}, 'awcms_channel_secrets', 'ciphertext',
          'SELECT') AS held
      `) as { held: boolean }[];

      if (!secrets[0]?.held) {
        missing.push("awcms_channel_secrets (SELECT of ciphertext)");
      }
    }

    if (missing.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `DATABASE_URL is the narrowed "${LEAST_PRIVILEGE_APP_ROLE}" login and WORKER_DATABASE_URL is empty, so unattended jobs fall back to it and hit "permission denied": ${missing.join("; ")}. Point WORKER_DATABASE_URL at the "${WORKER_ROLE}" login before or together with the migration that narrowed the table.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `DATABASE_URL is "${LEAST_PRIVILEGE_APP_ROLE}" with no WORKER_DATABASE_URL, and it still holds every verb the worker jobs use.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify worker job reachability: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7d. Worker roles cannot read a credential column (critical) — Issue #1078
// ---------------------------------------------------------------------------

/**
 * The roles a job connects as. Today one (`awcms_worker`); a second unattended
 * job role belongs here the day it is created, because the check below is only
 * as wide as this list. The NOLOGIN, memberless SECURITY DEFINER OWNER roles
 * (`awcms_delegated_expiry`, `awcms_telegram_bootstrap`, ...) are NOT job roles:
 * nothing connects as them, they are reachable only through one narrow EXECUTE.
 */
export const WORKER_JOB_ROLES: readonly string[] = [
  WORKER_ROLE,
  // sql/358 (Issue #1145): the social dispatcher's own role. A job role (an
  // operator activates LOGIN for it), so it is checked like the worker.
  SOCIAL_DISPATCH_ROLE,
  // sql/1005 (Issue #2333): the role a reply job will log in as.
  CHANNEL_REPLY_ROLE
];

/**
 * Every role the credential-column check covers: the job roles plus the one-time
 * setup role (`awcms_setup`, Issue #1082). Like a worker, an operator can
 * activate it for LOGIN, and RLS trusts a session setting the caller picks, so
 * it must not read a credential hash either.
 */
export const CREDENTIAL_CHECKED_ROLES: readonly string[] = [
  ...WORKER_JOB_ROLES,
  SETUP_ROLE
];

/**
 * Credential-looking columns `awcms_setup` MAY read. EMPTY, on purpose and
 * explicitly: the wizard creates the owner's identity and principal and never
 * verifies a login, so it reads no credential column (sql/310). The worker
 * exceptions below (push `auth_secret`, OMES `secret_ref`, telegram
 * `chat_ciphertext`) are job-specific and do NOT extend to this role: they are
 * checked against it as ordinary credential columns. Adding an entry here is a
 * security decision.
 */
export const SETUP_CREDENTIAL_COLUMN_EXCEPTIONS: Readonly<
  Record<string, string>
> = {};

/**
 * EVERY column that holds a credential or a secret: a password hash, the hash or
 * ciphertext of a token / code / PIN / challenge, an MFA secret, an OIDC client
 * secret, an API client secret. `table.column`.
 *
 * A worker role must hold SELECT on NONE of these. Why SELECT on a hash is a
 * breach: RLS trusts `app.current_tenant_id`, a session setting the caller picks,
 * so anyone who can run SQL as the worker (a compromised job script, an
 * injection in a worker query) can read every tenant's credential material.
 *
 * This list is the SINGLE place a new credential column is declared. It is held
 * complete by `CREDENTIAL_LOOKING_COLUMN_PATTERN` below: a column whose name
 * looks like a credential and is in neither this list nor
 * `NON_CREDENTIAL_LOOKALIKES` fails the check, so forgetting to add one here is
 * itself a finding rather than a silent gap.
 */
export const CREDENTIAL_COLUMNS: readonly string[] = [
  "awcms_identities.password_hash",
  "awcms_principals.password_hash",
  "awcms_principals.selection_token_hash",
  "awcms_sessions.token_hash",
  "awcms_session_handoff_codes.code_hash",
  "awcms_mfa_challenges.challenge_token_hash",
  // ADR-0168 S2b (sql/472): the SHA-256 of a live passkey ceremony challenge.
  "awcms_passkey_challenges.challenge_hash",
  "awcms_identity_mfa_factors.secret_ciphertext",
  "awcms_identity_mfa_recovery_codes.code_hash",
  "awcms_principal_mfa_factors.secret_ciphertext",
  "awcms_principal_mfa_recovery_codes.code_hash",
  "awcms_password_reset_tokens.token_hash",
  "awcms_invitations.token_hash",
  "awcms_delegated_access_grants.access_code_hash",
  "awcms_machine_credentials.token_hash",
  "awcms_bff_clients.secret_hash",
  "awcms_auth_providers.client_secret_ciphertext",
  "awcms_omes_enrollments.enrollment_challenge_hash",
  "awcms_newsletter_subscribers.confirmation_token_hash",
  "awcms_newsletter_subscribers.unsubscribe_token_hash",
  // website_engagement (sql/325, ADR-0155): the source's bearer-token keyed hash,
  // the envelope-encrypted contact blob and the keyed hashes of a visitor's
  // email and phone (an offline guessing oracle for a low-entropy identifier,
  // so treated as credential material, like profile identifier hashes).
  "awcms_engagement_sources.token_hash",
  "awcms_engagement_submissions.contact_encrypted",
  "awcms_engagement_submissions.email_hash",
  "awcms_engagement_submissions.phone_hash",
  // crm_leads (sql/342, ADR-0153): a lead contact point's envelope ciphertext and
  // its per-tenant keyed hash (an offline guessing oracle for an email or phone).
  "awcms_crm_lead_contact_points.value_encrypted",
  "awcms_crm_lead_contact_points.value_hash",
  // telegram_engagement (sql/350, ADR-0152): the per-bot callback hash, the
  // account-scoped contact hash (an offline guessing oracle for a Telegram id),
  // the encrypted chat id and the encrypted outbound text.
  "awcms_telegram_engagement_endpoints.callback_hash",
  "awcms_telegram_engagement_contacts.contact_hash",
  "awcms_telegram_engagement_contacts.chat_ciphertext",
  "awcms_telegram_engagement_messages.text_ciphertext",
  "awcms_comments_reply_subscriptions.unsubscribe_token_hash",
  "awcms_telegram_link_codes.code_hash",
  "awcms_telegram_bindings.pin_hash",
  "awcms_tenant_domains.verification_token_hash",
  "awcms_theming_preview_sessions.token_hash",
  // OIDC login in flight: the PKCE verifier and nonce are one-time secrets.
  "awcms_oidc_auth_requests.code_verifier",
  "awcms_oidc_auth_requests.state_hash",
  "awcms_oidc_auth_requests.nonce",
  "awcms_principal_mfa_factors.enrollment_binding_hash",
  "awcms_comments_reply_subscriptions.subscriber_email_encrypted",
  // Keyed hashes of identifying values (NIK, NPWP, ...): an offline guessing
  // oracle for a low-entropy identifier, so treated as credential material.
  "awcms_profile_identifiers.value_hash",
  "awcms_procurement_supplier_identifiers.value_hash",
  // ADR-0182 (Issue #1704, sql/690 and sql/691): the envelope ciphertext of a
  // national or tax identifier (or any supplier identifier) and its keyed
  // lookup hash. Credential material for every role but awcms_app.
  "awcms_profile_identifiers.value_encrypted",
  "awcms_profile_identifiers.value_hash_keyed",
  "awcms_procurement_supplier_identifiers.value_encrypted",
  "awcms_procurement_supplier_identifiers.value_hash_keyed",
  // hr_payroll (sql/1391, ADR-0137, Issue #959): the envelope ciphertext of the
  // bank or wallet account number of an employee, and its keyed hash (an offline
  // guessing oracle for a short number). Only awcms_app holds a privilege there.
  "awcms_hr_payout_accounts.account_ciphertext",
  "awcms_hr_payout_accounts.account_hash",
  // sync_storage (sql/1560, ADR-0200): the encrypted signing key of a sync
  // node. No worker or setup role holds a privilege on the table.
  "awcms_sync_node_keys.ciphertext",
  // Channel accounts control plane (sql/318, ADR-0148): per-account webhook
  // callback token hashes and in-flight OAuth state hashes. The envelope-
  // encrypted provider secret (`awcms_channel_secrets.ciphertext`) is a
  // documented worker exception since sql/322 (Issue #1141): see
  // WORKER_CREDENTIAL_COLUMN_EXCEPTIONS. It stays a credential for every OTHER
  // role (the setup role checks exceptions as ordinary credential columns).
  "awcms_channel_webhook_subscriptions.callback_token_hash",
  "awcms_channel_oauth_states.state_hash"
];

/**
 * Credential-looking columns a worker role MAY read, with the reason. Each is
 * key material or a reference the job cannot work without, not a login
 * credential, and each is named here so the exception is visible and reviewed
 * rather than silently tolerated. Adding to this list is a security decision.
 */
export const WORKER_CREDENTIAL_COLUMN_EXCEPTIONS: Readonly<
  Record<string, string>
> = {
  "awcms_push_subscriptions.auth_secret":
    "LEGACY plaintext copy of the Web Push auth secret, read by push:dispatch ONLY for a row that has no ciphertext yet (sql/093). Transitional (Issue #1089): the backfill NULLs it, `security:readiness` reports how many plaintext rows remain, and the follow-up migration drops the column and this exception",
  "awcms_push_subscriptions.auth_secret_ciphertext":
    "push:dispatch decrypts the Web Push auth secret in-process to encrypt the payload; it is ciphertext under a key ring the worker already holds, AAD-bound to tenant and endpoint hash (sql/314)",
  "awcms_omes_repository_progress_config.secret_ref":
    "omes:repository-progress:poll resolves this REFERENCE (the name of a secret held outside the database) (sql/166)",
  "awcms_telegram_bindings.chat_ciphertext":
    "telegram:dispatch decrypts the chat id in-process to send; it is ciphertext under a key ring the worker already holds (sql/216)",
  "awcms_channel_secrets.ciphertext":
    "whatsapp:dispatch decrypts a TENANT-OWNED sender's credential in-process, in memory, for the claimed row's tenant, to call the provider (Issue #1141, sql/322). ADR-0148 section 5 ACCEPTS this residual risk. What bounds it: the grant is column-only and read-only (id, tenant_id, purpose, ciphertext); since sql/324 and sql/328 a RESTRICTIVE policy limits the rows the worker can see to provider_access_token, api_token and device_key (never a refresh token, bot token, webhook secret, PKCE verifier or authorisation code) AND to rows a whatsapp_cloud or starsender account or a whatsapp_cloud connection references (never a Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn or Mailketing token; security:readiness pins the policy); the key ring (CHANNEL_SECRETS_ENCRYPTION_KEYS) is outside the database and its backups and granted only to the jobs that decrypt (each with its own role or row policy). Since Issue #2359 whatsapp:media:fetch is the second job of awcms_worker that decrypts here: the same rows, for a file somebody sent to that number, and it sends the token to graph.facebook.com and lookaside.fbsbx.com only. What does NOT bound it: the in-process decrypt counter (telemetry in the worker's own process, which a compromised process can skip or reset); AES-GCM associated data (purpose, tenant, row) stops a ciphertext being re-labelled or moved, but the grant exposes those inputs, so a compromised worker that sets the tenant can still read and decrypt every tenant's WhatsApp sender credentials (access tokens, API tokens and device keys of whatsapp_cloud and starsender accounts). The SAME column is read by the separate role awcms_social_dispatch (sql/358, Issue #1145, ADR-0157 section 6), under its OWN restrictive policy (awcms_channel_secrets_social_dispatch_publish, narrowed by sql/427: only the provider_access_token of a facebook connection whose grant is active and that a connected account with a granted publish capability uses; security:readiness pins and probes it). That role ships NOLOGIN; social-publishing:dispatch connects only as it (SOCIAL_PUBLISHING_DATABASE_URL, no fallback, refused at start when the role is a member of any other role) and holds the key ring, composing the credential path only when SOCIAL_PUBLISHING_FACEBOOK_ENABLED=true. The role awcms_channel_reply (sql/1005, Issue #2333) reads it too, under awcms_channel_secrets_channel_reply_token: only the provider_access_token of a live facebook or instagram connection that a connected account with a granted reply capability uses; it ships NOLOGIN and no job connects as it. awcms_worker's view does not widen."
};

/**
 * Column names that look like a credential to a name-based scan. Deliberately
 * WIDE (any `_hash` or `_hash_keyed` (ADR-0182), ciphertext, encrypted value,
 * verifier, OTP, seed, salt or nonce): a new column of that shape is not assumed harmless, it forces a
 * decision, either `CREDENTIAL_COLUMNS` or `NON_CREDENTIAL_LOOKALIKES` with a
 * reason.
 */
export const CREDENTIAL_LOOKING_COLUMN_PATTERN =
  /(password_hash|secret_hash|secret_ciphertext|client_secret|token_hash|code_hash|pin_hash|challenge_hash|auth_secret|secret_ref|recovery_code|_hash$|_hash_keyed$|ciphertext|_encrypted|verifier|otp|seed|salt|nonce)/;

/**
 * Columns the pattern above matches that are NOT credentials, each with the
 * reason, so the scan does not need a human to re-judge them every run.
 */
export const NON_CREDENTIAL_LOOKALIKES: Readonly<Record<string, string>> = {
  "awcms_crm_follow_up_rule_revisions.definition_hash":
    "SHA-256 over a follow-up rule revision's own declarative definition (trigger, offsets, assignee mode, calendar), kept to prove a published revision unchanged and to refuse an identical republish; it is not keyed, holds nothing about a person and unlocks nothing (sql/369)",
  "awcms_crm_pipeline_revisions.definition_hash":
    "SHA-256 over a pipeline revision's own stage catalog (stage keys, names, categories, edges, guard codes), kept to prove a published revision unchanged and to refuse an identical republish; it is not keyed, holds nothing about a person and unlocks nothing (sql/342)",
  "awcms_auth_providers.client_secret_env_var":
    "the NAME of an environment variable, not its value (sql/025)",
  "awcms_telegram_engagement_inbound.payload_hash":
    "unkeyed SHA-256 of a received Telegram update body, kept as an audit anchor beside the replay key (ADR-0150 section 2); the body itself is never stored, and the hash unlocks nothing (sql/350)",
  "awcms_social_publications.content_hash":
    "SHA-256 over the publication's own PUBLIC content snapshot (title, caption, link, media), kept so two publications of the same content are recognisable and an edit is detectable; it is not keyed, protects nothing and unlocks nothing (sql/330)",
  "awcms_channel_oauth_states.redirect_uri_hash":
    "hash of the OAuth callback redirect URI the authorisation request was started with; not a secret (sql/318)",
  "awcms_channel_provider_connections.redirect_uri_hash":
    "hash of the OAuth callback redirect URI the grant was issued against; not a secret (sql/318)",
  "awcms_channel_provider_connections.scope_list_hash":
    "hash of the granted OAuth scopes list recorded as capability evidence; not a secret (sql/318)",
  "awcms_comments_abuse_events.fingerprint_hash":
    "keyed hash of a request fingerprint for abuse counting; not a login secret",
  "awcms_comments_abuse_events.ip_hash":
    "keyed hash of a client IP for abuse counting; not a login secret",
  "awcms_comments_comments.author_email_hash":
    "UNKEYED SHA-256 of a commenter address (no key, no tenant) on rows written before ADR-0179 slice 3 (Issue #1663); nothing reads it and nothing writes it any more (every new row is NULL), the retention sweep and the subject erasure still null a legacy value, and the column is still to be dropped by a later contract step (Issue #1663); not a login secret",
  "awcms_comments_comments.author_ip_hash":
    "keyed hash of a client IP; not a login secret",
  "awcms_comments_comments.user_agent_hash":
    "hash of a user agent string; not a login secret",
  "awcms_comments_reply_subscriptions.subscriber_email_hash":
    "KEYED hash (HMAC-SHA256 under COMMENTS_EMAIL_HASH_KEYS, stored as keyId:hex, purpose comments.subscriber_email, tenant-bound) of a subscriber address for de-duplication, written by Issue #1663 (ADR-0179 slice 3); a row from before that change still holds the unkeyed sha256: form until it is touched or the retention job deletes it (an unconfirmed subscription leaves after seven days); the readable form is subscriber_email_encrypted (a credential column)",
  "awcms_comments_reports.reporter_email_hash":
    "slot for a reporter address that no writer fills (always NULL; ADR-0179 slice 3, Issue #1663 removed the last parameter that could carry one); the column is still to be dropped by a later contract step (Issue #1663); not a login secret",
  "awcms_comments_reports.reporter_ip_hash":
    "keyed hash of a client IP; not a login secret",
  "awcms_email_messages.to_address_hash":
    "KEYED hash (HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, stored as keyId:hex, purpose email.recipient, tenant-bound) of a recipient address for suppression matching and webhook binding, written by Issue #1663 (ADR-0179); the address itself is stored beside it for the provider, and a queued row from before that change still holds the unkeyed SHA-256 until it is sent or purged; not a login secret",
  "awcms_email_messages.variables_hash":
    "integrity hash of the template variables; not a login secret",
  "awcms_email_suppression_list.recipient_hash":
    "KEYED hash (HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, stored as keyId:hex, purpose email.recipient, tenant-bound) of a suppressed address (the table stores no address), written by Issue #1663 (ADR-0179); a row from before that change still holds the unkeyed SHA-256 until it is touched, and a suppression has no cut-off; not a login secret",
  "awcms_email_test_recipients.recipient_hash":
    "KEYED hash (HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, stored as keyId:hex, purpose email.recipient, tenant-bound) of an allow-listed test recipient address, written by Issue #1663 (ADR-0179); a row from before that change still holds the unkeyed SHA-256 until it is touched (sql/468); not a login secret",
  "awcms_public_form_challenge_burns.burn_hash":
    "SHA-256 of a provider key, a challenge id and a presented single-use token (sql/470): a one-way burn marker, not the token and not a login secret; only awcms_app holds any privilege on the table",
  "awcms_email_provider_events.recipient_hash":
    "KEYED hash (HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, stored as keyId:hex), the same value as awcms_email_messages.to_address_hash, binding a quarantined provider event to our message (sql/379, shape widened by sql/840); written by Issue #1663 (ADR-0179); a row from before that change holds the unkeyed SHA-256 until it ages out under the module retention; not a login secret",
  "awcms_email_provider_events.link_hash":
    "SHA-256 of a clicked link reported by the provider, kept instead of the URL so the link is never stored, rendered or fetched (sql/379); not a secret",
  "awcms_idempotency_keys.request_hash":
    "keyed hash of the request body that binds a replay to its first request (ADR-0145); not a login secret",
  "awcms_idn_admin_regions.source_row_hash":
    "checksum of an imported public dataset row",
  "awcms_newsletter_subscribers.email_hash":
    "KEYED hash (HMAC-SHA256 under EMAIL_RECIPIENT_HASH_KEYS, stored as keyId:hex) that keeps a removed suppressed address refused (sql/1230, Issue #2449); the same kind of value as awcms_email_suppression_list.recipient_hash; not a login secret",
  "awcms_newsletter_subscribers.consent_ip_hash":
    "keyed hash of the IP recorded as consent evidence; not a login secret",
  "awcms_omes_worker_nonces.nonce":
    "a request replay-guard nonce recorded after use, not a credential: knowing a consumed nonce grants nothing",
  "awcms_sync_node_nonces.nonce":
    "a request replay-guard nonce recorded after use, not a credential: knowing a consumed nonce grants nothing",
  "awcms_push_subscriptions.endpoint_hash":
    "hash of the push endpoint URL used as a unique key; the endpoint itself is not a login secret",
  "awcms_sessions.client_ip_hash":
    "keyed hash of the client IP bound to a session; not the session token (token_hash is a credential column)",
  "awcms_site_search_query_log.query_hash":
    "hash of a search query for aggregation",
  "awcms_tax_snapshots.input_hash":
    "integrity hash of the tax computation input",
  "awcms_telegram_bindings.chat_hash":
    "keyed hash of the chat id used as a lookup/uniqueness key; the readable form is chat_ciphertext (a documented worker exception)",
  "awcms_telegram_bindings.hash_key_id":
    "identifier of the hash key ring entry used for chat_hash, not key material",
  "awcms_theming_config_versions.config_hash":
    "content hash of a theme configuration version",
  "awcms_visit_events.ip_hash": "keyed hash of a visitor IP for analytics",
  "awcms_visit_events.user_agent_hash":
    "hash of a user agent string for analytics",
  "awcms_visitor_sessions.ip_hash": "keyed hash of a visitor IP for analytics",
  "awcms_visitor_sessions.user_agent_hash":
    "hash of a user agent string for analytics",
  "awcms_visitor_sessions.visitor_key_hash":
    "keyed hash of an anonymous analytics visitor key; not an authentication session",
  "awcms_whatsapp_consents.recipient_hash":
    "keyed hash of a recipient number for consent matching; not a login secret",
  "awcms_whatsapp_messages.recipient_hash":
    "keyed hash of a recipient number; not a login secret",
  "awcms_whatsapp_suppressions.recipient_hash":
    "keyed hash of a suppressed number; not a login secret",
  "awcms_whatsapp_service_windows.recipient_hash":
    "keyed hash of the number or Meta user id that wrote to a Meta sender, for the 24-hour window (Issues #1143, #2323); not a login secret",
  "awcms_whatsapp_media_requests.sender_hash":
    "keyed hash of the number or Meta user id a requested file came from, for erasure (Issue #2359); not a login secret"
};

export type WorkerPurgePolicyRow = {
  name: string;
  restrictive: boolean;
  command: string;
  worker_only: boolean;
  expression: string | null;
};

/**
 * Issue #1143 review L-2: the canonical (deparsed) expressions of the two
 * RESTRICTIVE `FOR DELETE TO awcms_worker` policies of `sql/365`, matched
 * EXACTLY. They mirror the purge's own retention (two days for a window, eight
 * for a receipt); any other text, a missing policy, a permissive one or one for
 * another command or role is a finding.
 */
export const WORKER_PURGE_POLICIES: Readonly<Record<string, string>> = {
  awcms_whatsapp_service_windows_worker_purge_only:
    "(last_inbound_at < (now() - '2 days'::interval))",
  awcms_whatsapp_webhook_receipts_worker_purge_only:
    "(received_at < (now() - '8 days'::interval))",
  // sql/1070 (Issue #2359): older than Meta keeps the file.
  awcms_whatsapp_media_requests_worker_purge_only:
    "(created_at < (now() - '8 days'::interval))",
  // sql/394 (#1298 audit LOW-1): terminal and older than seven days only.
  awcms_whatsapp_messages_worker_purge_only:
    "((status = ANY (ARRAY['sent'::text, 'failed'::text, 'cancelled'::text, 'expired'::text])) AND (updated_at < (now() - '7 days'::interval)))"
};

export function evaluateWorkerPurgePolicies(
  rows: readonly WorkerPurgePolicyRow[]
): string[] {
  const findings: string[] = [];

  for (const [name, expected] of Object.entries(WORKER_PURGE_POLICIES)) {
    const row = rows.find((candidate) => candidate.name === name);

    if (
      !row ||
      !row.restrictive ||
      row.command !== "d" ||
      !row.worker_only ||
      row.expression !== expected
    ) {
      findings.push(
        `${name} (RESTRICTIVE FOR DELETE TO awcms_worker USING ${expected}) is missing or no longer exact: a compromised worker could delete fresh webhook receipts (re-opening replay) or open service windows`
      );
    }
  }

  return findings;
}

export type WorkerCredentialColumnPolicy = {
  credentialColumns?: readonly string[];
  /** Worker-job exceptions: apply to `WORKER_JOB_ROLES` only. */
  exceptions?: Readonly<Record<string, string>>;
  /** Setup-role exceptions: default `SETUP_CREDENTIAL_COLUMN_EXCEPTIONS` (none). */
  setupExceptions?: Readonly<Record<string, string>>;
  lookalikes?: Readonly<Record<string, string>>;
  roles?: readonly string[];
};

/**
 * Fails if ANY worker role can read ANY credential column.
 *
 * Judged with `has_column_privilege` per (role, column), which is true for a
 * TABLE-level grant and a COLUMN-level grant alike. That is the point: the
 * matrix check compares grants with a pinned list and would pass a matrix that
 * listed a credential column; this one asks the database the one question that
 * matters and does not read the matrix at all.
 *
 * Also fails on a credential-looking column in the catalog that is neither
 * declared in `CREDENTIAL_COLUMNS` nor a named lookalike, so the list cannot go
 * stale unnoticed, and on a listed column that does not exist (a typo would
 * otherwise pass vacuously). A role that is not provisioned is skipped (opt-in
 * split, as `checkWorkerSetupRoleGrants`).
 */
export async function checkWorkerCredentialColumnsUnreadable(
  policy?: WorkerCredentialColumnPolicy
): Promise<SecurityCheckResult> {
  const name = "Worker and setup roles cannot read credential columns";
  const severity: CheckSeverity = "critical";
  const credentialColumns = policy?.credentialColumns ?? CREDENTIAL_COLUMNS;
  const exceptions = policy?.exceptions ?? WORKER_CREDENTIAL_COLUMN_EXCEPTIONS;
  const lookalikes = policy?.lookalikes ?? NON_CREDENTIAL_LOOKALIKES;
  const setupExceptions =
    policy?.setupExceptions ?? SETUP_CREDENTIAL_COLUMN_EXCEPTIONS;
  const roles = policy?.roles ?? CREDENTIAL_CHECKED_ROLES;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    const catalog = (
      (await sql`
        SELECT c.relname || '.' || a.attname AS qualified
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
          AND n.nspname = current_schema()
          AND a.attnum > 0 AND NOT a.attisdropped
      `) as { qualified: string }[]
    ).map((row) => row.qualified);
    const present = new Set(catalog);

    for (const column of credentialColumns) {
      if (!present.has(column)) {
        findings.push(
          `${column} is listed in CREDENTIAL_COLUMNS but does not exist (renamed or dropped: update the list, a stale entry guards nothing)`
        );
      }
    }

    const declared = new Set([
      ...credentialColumns,
      ...Object.keys(lookalikes)
    ]);
    const lookingAlike = catalog.filter(
      (qualified) =>
        CREDENTIAL_LOOKING_COLUMN_PATTERN.test(qualified.split(".")[1]!) &&
        !declared.has(qualified) &&
        exceptions[qualified] === undefined
    );

    for (const column of lookingAlike) {
      findings.push(
        `${column} looks like a credential column but is in none of CREDENTIAL_COLUMNS, NON_CREDENTIAL_LOOKALIKES or the worker exceptions (classify it)`
      );
    }

    for (const qualified of Object.keys(lookalikes)) {
      if (!present.has(qualified)) {
        findings.push(
          `${qualified} is listed in NON_CREDENTIAL_LOOKALIKES but does not exist (stale)`
        );
      }
    }

    for (const qualified of Object.keys(exceptions)) {
      if (!present.has(qualified)) {
        findings.push(
          `${qualified} is a documented worker exception but does not exist (stale)`
        );
      }
    }

    const provisioned: string[] = [];
    // Declared credential columns plus anything unclassified-but-credential-
    // looking, so a column classified late is covered the moment it exists.
    const toCheck = [
      ...new Set([
        ...credentialColumns.filter((column) => present.has(column)),
        ...lookingAlike
      ])
    ];

    for (const role of roles) {
      const exists = (await sql`
        SELECT 1 AS present FROM pg_roles WHERE rolname = ${role}
      `) as { present: number }[];

      if (exists.length === 0) {
        continue;
      }

      provisioned.push(role);

      // The worker exceptions are for the worker jobs: any other role is checked
      // against them too, minus its own (setup: none) exceptions.
      const ownExceptions = WORKER_JOB_ROLES.includes(role)
        ? exceptions
        : setupExceptions;
      const roleCheck = [
        ...new Set([...toCheck, ...Object.keys(exceptions)])
      ].filter(
        (qualified) =>
          present.has(qualified) && ownExceptions[qualified] === undefined
      );

      for (const qualified of roleCheck) {
        const [table, column] = qualified.split(".") as [string, string];
        const rows = (await sql`
          SELECT has_column_privilege(${role}, ${table}, ${column}, 'SELECT') AS readable
        `) as { readable: boolean }[];

        if (rows[0]?.readable) {
          findings.push(
            `${role} can SELECT ${qualified}: this role must not read a credential column`
          );
        }
      }
    }

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Credential exposure to worker/setup role(s): ${findings.join("; ")}. Fix with a migration that REVOKEs the table-level SELECT and re-GRANTs only the columns a named job or flow reads (sql/304 and sql/310 are the pattern).`
      };
    }

    if (provisioned.length === 0) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `No worker role (${roles.join(", ")}) is provisioned — this deployment uses the DATABASE_URL fallback (opt-in, sql/022). Nothing to verify; not blocking.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${provisioned.join(", ")} cannot SELECT any of the ${credentialColumns.length} declared credential columns (has_column_privilege, table-level and column-level); ${Object.keys(exceptions).length} documented exception(s); no unclassified credential-looking column.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify worker credential-column access: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7e. SECURITY DEFINER owner roles are NOLOGIN and memberless (critical) — #1078
// ---------------------------------------------------------------------------

/**
 * Roles documented as the owners of narrow SECURITY DEFINER functions
 * (sql/142, sql/217, sql/261, sql/303 ...). A definer function runs with its
 * owner's privileges, which include column grants on credential columns
 * (`awcms_delegated_expiry` holds `awcms_sessions.token_hash`). That is only
 * safe while nothing can BE the owner: it must not be able to log in and must
 * have no members, or the narrow EXECUTE is bypassed by simply connecting as it.
 */
export const DEFINER_OWNER_ROLES: readonly string[] = [
  // sql/432 (Issue #1482): owns the trigger that bumps the per-tenant ABAC
  // policy version; SELECT (id) on tenants, SELECT/INSERT and column UPDATE on
  // the version table, USAGE on its sequence, nothing else.
  "awcms_abac_policy_version_bump",
  "awcms_booking_expiry",
  "awcms_booking_lifecycle_counter",
  "awcms_booking_reminders",
  // sql/388 (Issue #1278): owns the worker-callable confirm/cancel of a
  // reservation; column-scoped UPDATE on the reservation, allocation and staff
  // assignment release columns, INSERT on the history table, nothing else.
  "awcms_booking_transition",
  // sql/416 (Issue #1215, ADR-0170): owns the cross-tenant READ that finds which
  // row holds a contested external-account claim; column SELECT on eight
  // columns of `awcms_channel_accounts`, nothing else, never a write.
  "awcms_channel_claim_locator",
  // sql/1111 (Issue #2358, ADR-0205): owns the trigger that stops the accounts
  // of a conversation grant that ended, and the one definer
  // `awcms_channel_reply` may EXECUTE; the columns of
  // CHANNEL_GRANT_END_COLUMN_GRANTS and nothing else.
  "awcms_channel_grant_end",
  // sql/999 (Issue #2010, audit M1 of PR #1952): owns the one definer
  // `awcms_social_token` may EXECUTE, which names the provider-side subject of
  // a pending Instagram connection; column SELECT on five columns and UPDATE on
  // `external_subject_id` alone (CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS),
  // nothing else.
  "awcms_channel_subject_binder",
  // sql/1085 (Issue #2352): owns the function through which the web role reads a
  // webhook signing secret; column SELECT on four columns of
  // `awcms_channel_secrets`, bounded by a RESTRICTIVE policy to that purpose,
  // nothing else, never a write.
  "awcms_channel_webhook_secret_reader",
  // sql/750 (Issue #1813, ADR-0183): owns the trigger function that stamps a
  // follow-up row with its lead's pipeline; column SELECT of three columns of
  // `awcms_crm_leads`, nothing else.
  "awcms_crm_follow_up_stamper",
  // sql/768 (Issue #1877, ADR-0183): owns the dispatcher's `scope_lost` re-check;
  // column SELECT on the pipeline catalogue (scope), the office tree and the
  // business-scope assignments, a boolean out, never a write.
  "awcms_crm_follow_up_scope_reader",
  // sql/972 (Issue #1485, ADR-0187 slice S3): owns the consent-state read
  // (capability consent_state); column SELECT of five consent-ledger columns and
  // three contact columns, a boolean out, never a write.
  "awcms_telegram_consent_state_reader",
  // sql/981 (Issue #1682): owns the autonomous retention sweep of leads; column
  // SELECT on the lead tables and the windows, column UPDATE of the erasure
  // columns, bounded by eighteen RESTRICTIVE policies, nothing else.
  "awcms_crm_lead_retainer",
  // sql/1080 (Issue #2378): owns the read of the leads the sweep above erases
  // within 7 days; column SELECT on four tables, bounded by two RESTRICTIVE
  // policies to those leads, nothing else.
  "awcms_crm_lead_notice_reader",
  // sql/1081 (Issue #2378): owns the yes or no on whether the sweep erased the
  // identity of one former customer and nothing was entered again; column SELECT
  // of four lead columns and three contact-point columns (no value), bounded by
  // two RESTRICTIVE policies, nothing else.
  "awcms_crm_lead_identity_erased_reader",
  // sql/720 (Issue #1674, option A): owns the website-form intake function, the
  // ONLY way the event dispatcher makes a lead; column SELECT on what it reads,
  // column INSERT of the lead, its first touch and its `created` transition,
  // bounded by six RESTRICTIVE floors, nothing else.
  "awcms_crm_lead_intaker",
  // sql/721 (Issue #1674 audit): owns the deferred "converted iff a live
  // conversion" guard of a lead so it runs the same check whoever commits;
  // column SELECT of four lead columns and three conversion columns, nothing else.
  "awcms_crm_lead_consistency",
  // sql/982 (Issue #1682, pattern of sql/303): the count-only owner for the
  // lead lifecycle descriptor's dry-run snapshot; column SELECT on
  // (tenant_id, stage_entered_at) only.
  "awcms_crm_leads_lifecycle_counter",
  "awcms_delegated_expiry",
  "awcms_domain_bootstrap",
  // sql/306 (Issue #970): owns the operator-run erasure of one employment's
  // location-evidence verdicts; DELETE and a two-column SELECT on that table.
  "awcms_hr_geo_evidence_eraser",
  // sql/1190 (Issue #2405): owns the three functions of the notices about an automatic
  // erasure; column privileges only, bounded by five RESTRICTIVE policies.
  "awcms_erasure_notifier",
  // sql/1160 (Issue #2402): owns the erasure of one person's verdicts after a
  // granted request; column SELECT on five tables and EXECUTE of the function
  // above, nothing else, never a write of its own.
  "awcms_hr_location_subject_eraser",
  // sql/316 (Issue #1189): the count-only owner for the commission intake
  // queue's retention backlog; column SELECT on (tenant_id, updated_at) only.
  "awcms_hr_commission_lifecycle_counter",
  "awcms_hr_workforce_lifecycle_counter",
  "awcms_inventory_lifecycle_counter",
  // sql/950 (Issue #2098): owns the two functions of the sliced stock-ledger
  // reconciliation job; column SELECT on the columns of the ledger, balances,
  // locations and settings those statements read, INSERT/UPDATE on the verdict
  // table, nothing else.
  "awcms_inventory_reconciler",
  "awcms_partner_view",
  "awcms_principal_ensure",
  "awcms_principal_reach",
  "awcms_procurement_lifecycle_counter",
  // sql/941 (Issue #1678): owns the trigger function that deletes a lead's
  // profile link when the evidence it cites is revoked or erased; column SELECT
  // of four columns and DELETE on `awcms_profile_entity_links`, bounded by two
  // RESTRICTIVE policies to lead-link rows, nothing else.
  "awcms_profile_link_evidence_cleanup",
  // sql/940 (Issue #1843): owns the autonomous 90-day anonymisation of profiles
  // and identifiers no account owns; column SELECT on the due-predicate's
  // tables and column UPDATE of the overwritten columns, bounded by four
  // RESTRICTIVE policies, nothing else.
  "awcms_profile_anonymizer",
  // sql/881 (Issue #1834): owns the 90-day anonymisation sweep's due-list and
  // proposer; column SELECT on the seven tables the due-predicate reads and
  // column INSERT of seven proposal columns of the request ledger, nothing else.
  "awcms_retention_proposer",
  // sql/485 (Issue #1644, re-created by sql/580): owns `awcms_end_own_sessions_everywhere`; column
  // grants on sessions/identities/tenant users/audit events, one cross-tenant
  // read policy on awcms_identities, nothing else.
  "awcms_session_containment",
  // sql/386 (Issue #1145, ADR-0157 L8): owns the two source re-check functions
  // of the social dispatcher; column SELECT on the posts and media columns
  // their bodies read, nothing else.
  "awcms_social_source_check",
  // sql/426 (the #1145 credential-path review, HIGH): owns the social
  // dispatcher's "credential rejected" report; column privileges on the account
  // status columns and the health row, nothing else.
  "awcms_social_credential_report",
  "awcms_telegram_bootstrap",
  // sql/792 (Issue #1818, ADR-0185 S2): owns the workflow purge's two definer
  // functions and is the ONE role the delete exemptions and RESTRICTIVE floors
  // name; column SELECT on the tree and its referencers, DELETE on the five
  // tables of the tree, column INSERT of the tombstone, never an UPDATE.
  "awcms_workflow_purge_owner",
  // sql/436 (defence in depth): owns the customer Telegram dispatcher's health
  // report; column privileges on the account status columns and the health
  // row, nothing else.
  "awcms_telegram_engagement_health_report",
  // sql/1560 (ADR-0200): owns the function through which the web role reads the
  // live keys of one sync node; column SELECT on the key table and on three
  // columns of `awcms_sync_nodes`, nothing else.
  "awcms_sync_node_key_reader",
  // sql/1610 (Issue #1397): one owner per table for the count and purge
  // functions of the removed SSO providers, the removed tenant domains and the
  // module health checks; column SELECT on what they read and DELETE on that
  // one table, nothing else.
  "awcms_auth_provider_purger",
  "awcms_tenant_domain_purger",
  "awcms_module_health_purger",
  // sql/1600 (Issue #959, ADR-0175 amendment of 2027-01-02): owns the purge of
  // retired payout accounts that never paid anybody; the columns of
  // PAYROLL_RETENTION_GRANTS, one DELETE and EXECUTE of the predicate.
  "awcms_payroll_retention"
];

export async function checkDefinerOwnerRolesNoLogin(
  documentedOwners?: readonly string[]
): Promise<SecurityCheckResult> {
  const name = "SECURITY DEFINER owner roles are NOLOGIN and memberless";
  const severity: CheckSeverity = "critical";
  const documented = documentedOwners ?? DEFINER_OWNER_ROLES;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT r.rolname,
             r.rolcanlogin, r.rolsuper, r.rolbypassrls,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
      FROM pg_roles r
      WHERE r.rolname = ANY(${sql.array([...documented], "text")})
         OR r.oid IN (
           SELECT p.proowner
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname = current_schema()
             AND NOT EXISTS (
               SELECT 1 FROM pg_depend d
               WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                 AND d.deptype = 'e'
             )
         )
      ORDER BY r.rolname
    `) as {
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      members: number;
    }[];

    const findings: string[] = [];

    for (const row of rows) {
      if (row.rolcanlogin) {
        findings.push(`${row.rolname} can LOG IN`);
      }
      if (row.members > 0) {
        findings.push(`${row.rolname} has ${row.members} member(s)`);
      }
      if (row.rolsuper || row.rolbypassrls) {
        findings.push(
          `${row.rolname} is ${row.rolsuper ? "a SUPERUSER" : "BYPASSRLS"}`
        );
      }
    }

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `A role that owns a SECURITY DEFINER function (or is a documented definer owner) must be NOLOGIN, NOSUPERUSER, NOBYPASSRLS and memberless, otherwise connecting as it bypasses the function's narrow EXECUTE: ${findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${rows.length} definer owner role(s) checked (${documented.length} documented plus every owner of a SECURITY DEFINER function in the schema): all NOLOGIN, non-super, non-BYPASSRLS, memberless.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify SECURITY DEFINER owner roles: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7f. The ABAC policy version is bumped by every policy write (critical) — #1482
// ---------------------------------------------------------------------------

/**
 * The cross-process ABAC policy cache (sql/432) trusts the version row to move
 * on every change to `awcms_abac_policies`. Exact catalog pin of the trigger
 * function, both triggers and the grants, plus a rolled-back behavioural probe.
 */
export async function checkAbacPolicyVersionBump(): Promise<SecurityCheckResult> {
  const name = "ABAC policy version is bumped by every policy write";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinAbacPolicyVersionBump(sql);
    const probe = await probeAbacPolicyVersionBump(sql);

    if (probe.finding) findings.push(probe.finding);

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `A stale ABAC policy cache in another process could keep allowing what a new deny refuses: ${findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Trigger function, both triggers and grants match sql/432 exactly; a rolled-back probe saw INSERT, UPDATE and DELETE each move the version${probe.ranAsApp ? ", and awcms_app refused a direct version write" : " (run as the connection role; the awcms_app refusal half was not exercised)"}.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the ABAC policy version trigger: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7g. The passkey store keeps its guards (critical) — ADR-0168 S2b, #1405
// ---------------------------------------------------------------------------

/**
 * `awcms_principal_passkeys` is global and RLS-free; its integrity after
 * registration rests on column-level grants and the guard triggers
 * (`sql/472`, and `sql/550`/`sql/551` of Issue #1608: the ten-credential
 * ceiling, the revoked/clone-suspected refusal, the principal's WebAuthn user
 * handle, and the worker's challenge purge floor, which is also probed in a
 * rolled-back transaction). Exact catalog pin, see
 * `scripts/lib/passkey-store-readiness.ts`.
 */
export async function checkPasskeyStoreGuards(): Promise<SecurityCheckResult> {
  const name = "Passkey store keeps its column grants and guard triggers";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await findPasskeyStoreGuardDrift(getDatabaseClient());

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `A passkey counter could be rewound, a cool-down shortened, a revoked or cloned credential revived, a challenge replayed, a session stepped up by another person's passkey or by a revoked one, an eleventh active credential registered, the WebAuthn user handle changed or read by another role, or a live passkey challenge purged inside its replay window: ${findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence:
        "Five guard functions (invoker rights, pinned search_path) and nine triggers match sql/472, sql/550 and sql/551 exactly; awcms_app holds exactly the reviewed INSERT and UPDATE columns of awcms_principal_passkeys; the principal WebAuthn user handle keeps its column, check and unique index and is unreadable to every role but the runtime; the worker's challenge DELETE is bound by the pinned one-day floor, proven by a rolled-back probe."
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the passkey store guards: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 8. ABAC default-deny works (critical)
// ---------------------------------------------------------------------------

export function checkAbacDefaultDeny(): SecurityCheckResult {
  const name = "ABAC default-deny works";
  const severity: CheckSeverity = "critical";

  const decision = evaluateAccess(
    {
      tenantId: "00000000-0000-0000-0000-000000000000",
      tenantUserId: "00000000-0000-0000-0000-0000000000aa",
      identityId: "00000000-0000-0000-0000-0000000000bb",
      roles: []
    },
    {
      moduleKey: "identity_access",
      activityCode: "user_management",
      action: "read"
    },
    new Set()
  );

  if (decision.allowed === false && decision.matchedPolicy === "default_deny") {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        'evaluateAccess() with an empty granted-permission set returns allowed=false (matchedPolicy="default_deny").'
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence: `evaluateAccess() with an empty granted-permission set unexpectedly allowed access: ${JSON.stringify(decision)}.`
  };
}

// ---------------------------------------------------------------------------
// Data lifecycle (ADR-0037, ported from awcms-micro Issue #745)
// ---------------------------------------------------------------------------

/**
 * Pure code-registry check (no DB, no I/O) — same shape as `checkAbacDefaultDeny`
 * above. `bun run data-lifecycle:registry:check` already gates this in CI (`bun
 * run check`); this duplicates the SAME `validateLifecycleRegistry` call as a
 * `security:readiness`/go-live signal too, so a broken high-volume table
 * descriptor (wrong owner, missing legal-hold precedence, unbounded batch limit,
 * etc.) is also visible from the go-live checklist, not only from CI.
 */
export function checkDataLifecycleRegistryValid(): SecurityCheckResult {
  const name = "data_lifecycle high-volume table registry is valid";
  const severity: CheckSeverity = "critical";

  const result = validateLifecycleRegistry(listModules());

  if (result.valid) {
    return {
      name,
      severity,
      status: "pass",
      evidence: `${result.descriptors.length} registered high-volume table descriptor(s) all pass validateLifecycleRegistry (owner, scope, cursor, bounds, indexes, legal-hold, archive, purge strategy).`
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence: `${result.issues.length} registry issue(s): ${result.issues.map(formatLifecycleRegistryIssue).join("; ")}.`
  };
}

/**
 * Guards the "default-deny release" invariant (ADR-0037 critical requirement)
 * structurally: every `DATA_LIFECYCLE_PERMISSIONS` value must stay UNIQUE (in
 * particular `legal_hold.create` and `legal_hold.release` must never collapse
 * into one `legal_hold.manage`-style permission a future refactor might be
 * tempted to introduce — a role granted create must not implicitly also be able
 * to release), and `release` must stay classified as a high-risk action. Pure
 * code check, no DB. Iterates `Object.values` (plain `string[]`) rather than
 * comparing two specific literal-typed constants directly, so this stays a
 * genuine RUNTIME safety net — comparing two same-file literal types directly
 * would be flagged by `tsc` as a statically-impossible comparison and defeat the
 * point of a regression guard.
 */
export function checkDataLifecycleLegalHoldReleaseSeparate(): SecurityCheckResult {
  const name =
    "data_lifecycle legal hold release is a separate, high-risk permission";
  const severity: CheckSeverity = "critical";

  const values: string[] = Object.values(DATA_LIFECYCLE_PERMISSIONS);
  const uniqueValues = new Set(values);

  if (uniqueValues.size !== values.length) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `DATA_LIFECYCLE_PERMISSIONS has duplicate permission key(s) — expected ${values.length} unique values, found ${uniqueValues.size}. legal_hold.create must never resolve to the same key as legal_hold.release.`
    };
  }

  if (!isHighRiskAction("release")) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        '"release" is no longer classified in HIGH_RISK_ACTIONS (access-control.ts) — releasing a legal hold removes a data-protection safeguard and must stay high-risk.'
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `All ${values.length} DATA_LIFECYCLE_PERMISSIONS values are unique (legal_hold.create ("${DATA_LIFECYCLE_PERMISSIONS.legalHoldCreate}") and legal_hold.release ("${DATA_LIFECYCLE_PERMISSIONS.legalHoldRelease}") included), and "release" is classified as a high-risk action.`
  };
}

// ---------------------------------------------------------------------------
// 9. Audit log table exists and reachable (critical)
// ---------------------------------------------------------------------------

export async function checkAuditLogTableReachable(): Promise<SecurityCheckResult> {
  const name = "Audit log table exists and reachable";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT to_regclass('awcms_audit_events') AS to_regclass
    `) as { to_regclass: string | null }[];
    const value = rows[0]?.to_regclass ?? null;

    if (value) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `to_regclass('awcms_audit_events') = ${value}.`
      };
    }

    return {
      name,
      severity,
      status: "fail",
      evidence:
        "to_regclass('awcms_audit_events') returned null — the audit table does not exist."
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not query the database for the audit table: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 10. Environment configuration is valid (critical)
// ---------------------------------------------------------------------------

/**
 * Reuses `validateEnv` from `scripts/validate-env.ts` VERBATIM rather than
 * re-deriving any env rule a second, divergent way. Unlike mini — whose
 * `validate-env.ts` exports a per-area `checkEmailConfig`/`checkMfaConfig`/
 * ... family this file wraps one-by-one — this repo's `validate-env.ts`
 * exports a single `validateEnv(env): string[]` (a list of problems). So
 * this is ONE check, not a dozen; splitting it would mean re-implementing
 * that file's internals here, which is exactly what the "don't diverge"
 * rule forbids.
 */
export function checkEnvConfigValid(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Environment configuration is valid";
  const severity: CheckSeverity = "critical";
  const problems = validateEnv(env);

  if (problems.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `validate-env reported ${problems.length} problem(s): ${problems.join("; ")}.`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "validateEnv() (the same rules `bun run config:validate` enforces) reports no problem for the current environment."
  };
}

// ---------------------------------------------------------------------------
// Payroll DPIA addendum on record (Issue #1449, DPIA residuals R-11 / R-13)
// ---------------------------------------------------------------------------

/**
 * Two halves. The artifact half: when the deployment names an addendum, the file
 * exists, hashes to the recorded digest and carries an approved gate record
 * (`scripts/lib/payroll-addendum-artifact.ts`). The state half: no tenant may
 * hold an ENABLED `hr_payroll` row unless the artifact half is approved. The
 * runtime refuses such a tenant anyway (chokepoint); this reports it, because a
 * row written by hand, a restore from another deployment or a dropped variable
 * is exactly how a payroll tenant ends up "enabled" without an addendum.
 *
 * `listEnabledRows` is injectable so a test can drive both outcomes without a
 * database.
 */
export async function checkPayrollAddendumOnRecord(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    root?: string;
    listEnabledRows?: () => Promise<number>;
    client?: Bun.SQL;
  } = {}
): Promise<SecurityCheckResult> {
  const name = "Payroll DPIA addendum is on record before payroll is enabled";
  const severity: CheckSeverity = "critical";

  try {
    const deploy = await checkPayrollAddendumArtifact(env, {
      root: options.root
    });

    if (deploy.state === "invalid") {
      return {
        name,
        severity,
        status: "fail",
        evidence: `The deployment names a payroll DPIA addendum that is not acceptable: ${deploy.problems.join("; ")}.`
      };
    }

    if (deploy.state === "approved") {
      return {
        name,
        severity,
        status: "pass",
        evidence: `Addendum "${deploy.ref}" exists, matches its recorded digest, and its gate record is approved, signed off and records the adoption of the current DPIA.`
      };
    }

    const enabled = options.listEnabledRows
      ? await options.listEnabledRows()
      : await countEnabledGatedModuleRows(options.client);

    return enabled > 0
      ? {
          name,
          severity,
          status: "fail",
          evidence: `${enabled} tenant row(s) have a payroll-gated module enabled but the adoption of the DPIA and its addendum is not recorded (the runtime refuses them; the rows should not exist).`
        }
      : {
          name,
          severity,
          status: "pass",
          evidence:
            "No addendum is recorded and no tenant has a payroll-gated module enabled: payroll is off and fails closed."
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Not checked: the payroll DPIA addendum gate could not be verified (${errorMessage(error)}).`
    };
  }
}

async function countEnabledGatedModuleRows(client?: Bun.SQL): Promise<number> {
  return sumOverTenants(
    client,
    // One query per key, not `= ANY(${array})`: a Bun.SQL array parameter
    // arrives as comma-joined text, not as an array.
    async (tx, tenantId) => {
      let total = 0;

      for (const moduleKey of PAYROLL_ADDENDUM_GATED_MODULE_KEYS) {
        const rows = (await tx`
          SELECT count(*)::int AS n
          FROM awcms_tenant_modules
          WHERE tenant_id = ${tenantId} AND enabled AND module_key = ${moduleKey}
        `) as { n: number }[];

        total += rows[0]!.n;
      }

      return total;
    }
  );
}

/**
 * Sums a count over every tenant. The counted tables are FORCE RLS, so each
 * tenant is read in its own context: one query without it would read as zero.
 * Throws when a tenant cannot be read, so the caller reports "not checked".
 */
async function sumOverTenants(
  client: Bun.SQL | undefined,
  countTenant: (tx: Bun.TransactionSQL, tenantId: string) => Promise<number>
): Promise<number> {
  if (!client && !process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set.");
  }

  const sql = client ?? getDatabaseClient();
  const tenants = (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as { id: string }[];
  let total = 0;

  for (const tenant of tenants) {
    const count = await withTenantOrThrow(
      sql,
      tenant.id,
      (tx) => countTenant(tx, tenant.id),
      { workClass: "maintenance" }
    );

    // An open circuit breaker answers with a `Response`, not with a number.
    if (typeof count !== "number") {
      throw new Error("a tenant could not be read");
    }

    total += count;
  }

  return total;
}

// ---------------------------------------------------------------------------
// Location evidence switched on while it is blocked (Issue #2401)
// ---------------------------------------------------------------------------

/**
 * A tenant that turned the switch on before the block keeps it stored; it has no
 * effect. The operator is told how many, never which tenant or person. A count
 * that cannot be read is "not checked": a warning, never zero.
 */
export async function checkGeolocationSwitchedOn(
  options: { countTenants?: () => Promise<number>; client?: Bun.SQL } = {}
): Promise<SecurityCheckResult> {
  const name = "Location evidence is not switched on while it is blocked";
  const severity: CheckSeverity = "warning";

  if (isGeolocationErasureLinked()) {
    return {
      name,
      severity,
      status: "pass",
      evidence: "Location evidence is not blocked."
    };
  }

  try {
    const tenants = await (options.countTenants
      ? options.countTenants()
      : countGeolocationSwitchedOn(options.client));

    return tenants === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: "No tenant has the location evidence switch on."
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: `${tenants} tenant(s) have the location evidence switch stored as on. It has no effect (no verdict is recorded) until a granted erasure request reaches the evidence (#2402). Switch it off with PUT /api/v1/hr-workforce/geolocation/settings {"enabled": false}.`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Not checked: the location evidence switch could not be read (${errorMessage(error)}).`
    };
  }
}

/**
 * sql/1160 (Issue #2402): the one way the application role deletes location
 * verdicts. Both functions, who may execute them and what their owners hold,
 * pinned exactly.
 */
export async function checkHrLocationEvidenceErasure(
  database?: Bun.SQL
): Promise<SecurityCheckResult> {
  const name =
    "Erasure of location verdicts: functions, executors and owner roles pinned";
  const severity: CheckSeverity = "critical";

  try {
    if (!database && !process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = database ?? getDatabaseClient();
    const findings = await checkHrLocationEraserRoles(sql);

    for (const pin of HR_LOCATION_ERASURE_FUNCTIONS) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "Both functions match their pins, awcms_app may execute only the one that asks for an approved request, and the owner roles hold exactly their reviewed privileges (sql/306, sql/1160)."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the erasure of location verdicts: ${errorMessage(error)}`
    };
  }
}

async function countGeolocationSwitchedOn(client?: Bun.SQL): Promise<number> {
  return sumOverTenants(client, async (tx, tenantId) => {
    const rows = (await tx`
      SELECT count(*)::int AS n FROM awcms_hr_geolocation_settings
      WHERE tenant_id = ${tenantId} AND enabled
    `) as { n: number }[];

    return rows[0]!.n;
  });
}

// ---------------------------------------------------------------------------
// 11. Sync HMAC secret is not left at its documented default (warning/info)
// ---------------------------------------------------------------------------

const SYNC_SECRET_PLACEHOLDER = "change-me"; // literal default from .env.example

export function checkSyncHmacSecretNotDefault(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Sync HMAC secret is not left at its documented default";

  if (env.AWCMS_SYNC_ENABLED !== "true") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence: `AWCMS_SYNC_ENABLED is not "true" — sync is disabled by design, so its HMAC secret is not a live risk (not checked).`
    };
  }

  const secret = resolveSyncSharedSecret(env);

  // ADR-0200: with a node key ring the shared secret is optional.
  if (!secret && resolveSyncNodeKeyRing(env).ok) {
    return {
      name,
      severity: "warning",
      status: "pass",
      evidence:
        "AWCMS_SYNC_ENABLED=true without AWCMS_SYNC_HMAC_SECRET: sync nodes authenticate with their own keys only."
    };
  }

  if (!secret || secret === SYNC_SECRET_PLACEHOLDER) {
    return {
      name,
      severity: "warning",
      status: "fail",
      evidence: `AWCMS_SYNC_ENABLED=true but AWCMS_SYNC_HMAC_SECRET is unset or still the documented placeholder ("${SYNC_SECRET_PLACEHOLDER}").`
    };
  }

  return {
    name,
    severity: "warning",
    status: "pass",
    evidence:
      "AWCMS_SYNC_ENABLED=true and AWCMS_SYNC_HMAC_SECRET has been changed from its documented placeholder."
  };
}

export function checkSyncLegacySignaturesRefused(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Sync refuses legacy v1 signatures";
  const severity = env.APP_ENV === "production" ? "critical" : "warning";

  if (
    env.AWCMS_SYNC_ENABLED !== "true" ||
    env.SYNC_HMAC_ALLOW_LEGACY !== "true"
  ) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        'Sync is disabled, or SYNC_HMAC_ALLOW_LEGACY is not "true", so only v2 signatures can authenticate.'
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence:
      "AWCMS_SYNC_ENABLED=true and SYNC_HMAC_ALLOW_LEGACY=true: v1 signatures, which are not bound to a tenant or a node, are accepted. Move every node to X-AWCMS-Signature-Version: 2, then unset the variable."
  };
}

// ---------------------------------------------------------------------------
// MFA TOTP secret encryption key is configured when MFA is enabled (critical)
// ---------------------------------------------------------------------------

const MFA_KEY_PLACEHOLDERS = new Set(["change-me", "changeme", "secret", ""]);

/**
 * Issue #184 — when `AUTH_MFA_ENABLED=true`, the TOTP secret encryption key
 * MUST be a real 32-byte AES-256 key. There is no default key by design, so a
 * missing/placeholder/wrong-length key means every enrollment and every login
 * challenge fails closed (`MFA_MISCONFIGURED`) AND — worse — an operator who
 * believes MFA is protecting privileged accounts has no working second factor.
 * `critical` because it silently disables a security control the deployment
 * declared it wanted.
 */
export function checkMfaEncryptionKeyConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "MFA TOTP secret encryption key is configured when MFA is enabled";
  const severity: CheckSeverity = "critical";

  if (env.AUTH_MFA_ENABLED !== "true") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence: `AUTH_MFA_ENABLED is not "true" — MFA enrollment is disabled by design, so its encryption key is not a live risk (not checked).`
    };
  }

  const raw = env.AUTH_MFA_SECRET_ENCRYPTION_KEY?.trim() ?? "";

  if (MFA_KEY_PLACEHOLDERS.has(raw)) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "AUTH_MFA_ENABLED=true but AUTH_MFA_SECRET_ENCRYPTION_KEY is unset or a placeholder — there is no default key, so MFA is entirely non-functional (fails closed)."
    };
  }

  let byteLength = 0;
  try {
    byteLength = Buffer.from(raw, "base64").length;
  } catch {
    byteLength = 0;
  }

  if (byteLength !== 32) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `AUTH_MFA_SECRET_ENCRYPTION_KEY base64-decodes to ${byteLength} bytes, not 32 — AES-256-GCM requires exactly a 32-byte key (\`openssl rand -base64 32\`).`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "AUTH_MFA_ENABLED=true and AUTH_MFA_SECRET_ENCRYPTION_KEY is a valid 32-byte AES-256 key."
  };
}

/**
 * Issue #1960 — when `AUTH_MFA_ENABLED=true`, the recovery-code pepper ring MUST
 * be configured. A recovery code bypasses the second factor, and its stored
 * hash is keyed by this ring so a copy of the database cannot be used to test
 * guesses offline. With no usable ring, enrollment and regeneration fail
 * closed (`MFA_MISCONFIGURED`) and no new-format code can be verified.
 * `critical` for the same reason as the TOTP key check.
 */
export function checkMfaRecoveryPepperConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "MFA recovery-code pepper ring is configured when MFA is enabled";
  const severity: CheckSeverity = "critical";

  if (env.AUTH_MFA_ENABLED !== "true") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence: `AUTH_MFA_ENABLED is not "true" — MFA enrollment is disabled by design, so its recovery-code pepper is not a live risk (not checked).`
    };
  }

  const resolved = resolveRecoveryPepperRing(env);

  if (!resolved.ok) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `AUTH_MFA_ENABLED=true but the recovery-code pepper ring is unusable: ${resolved.reason} There is no default pepper, so MFA enrollment and recovery-code regeneration fail closed.`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `AUTH_MFA_ENABLED=true and AUTH_MFA_RECOVERY_PEPPER_KEYS holds ${resolved.ring.keys.length} valid 32-byte key(s), distinct from AUTH_MFA_SECRET_ENCRYPTION_KEY.`
  };
}

// ---------------------------------------------------------------------------
// OIDC/SSO client-secret encryption key is configured when SSO is enabled
// (critical), and the SSRF escape hatch is not set in production (critical)
// ---------------------------------------------------------------------------

const SSO_KEY_PLACEHOLDERS = new Set(["change-me", "changeme", "secret", ""]);

/**
 * Issue #185 — when `AUTH_SSO_ENABLED=true`, the client-secret encryption key
 * MUST be a real 32-byte AES-256 key (no default by design), otherwise every
 * provider create/token-exchange fails closed (SSO_MISCONFIGURED) and an
 * operator who believes SSO is configured has a non-functional login path. Also
 * asserts the SSRF escape hatch `AUTH_SSO_ALLOW_INSECURE_HOSTS` (loopback/http
 * for a local fake IdP in tests) is NOT set in production — leaving it set
 * re-opens the SSRF surface this issue closes. `critical` because both silently
 * defeat a security control the deployment declared it wanted.
 */
export function checkSsoCredentialEncryptionKeyConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "OIDC/SSO client-secret encryption key is configured and SSRF escape hatch is off in production";
  const severity: CheckSeverity = "critical";

  if (
    env.APP_ENV === "production" &&
    (env.AUTH_SSO_ALLOW_INSECURE_HOSTS ?? "").trim() !== ""
  ) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "AUTH_SSO_ALLOW_INSECURE_HOSTS is set in production — this disables the OIDC SSRF guard's HTTPS/private-IP checks and must be empty outside tests."
    };
  }

  if (env.AUTH_SSO_ENABLED !== "true") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence: `AUTH_SSO_ENABLED is not "true" — tenant SSO is disabled by design, so its encryption key is not a live risk (not checked).`
    };
  }

  const raw = env.AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? "";

  if (SSO_KEY_PLACEHOLDERS.has(raw)) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "AUTH_SSO_ENABLED=true but AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY is unset or a placeholder — there is no default key, so SSO provider secrets cannot be stored/used (fails closed)."
    };
  }

  let byteLength = 0;
  try {
    byteLength = Buffer.from(raw, "base64").length;
  } catch {
    byteLength = 0;
  }

  if (byteLength !== 32) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY base64-decodes to ${byteLength} bytes, not 32 — AES-256-GCM requires exactly a 32-byte key (\`openssl rand -base64 32\`).`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "AUTH_SSO_ENABLED=true and AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY is a valid 32-byte AES-256 key; SSRF escape hatch is not set in production."
  };
}

// ---------------------------------------------------------------------------
// comments module secrets (ADR-0041) — warnings, not critical, and here is why
// ---------------------------------------------------------------------------

/**
 * `comments` has two optional secrets. Neither is `critical`, because neither
 * can cause a data leak or an authorization bypass when absent — both degrade
 * to a strictly safe state. They are `warning` because both degradations are
 * silent from the outside and cost real functionality, so an operator should
 * see them before going live rather than discover them from a support ticket.
 *
 * - `COMMENTS_SUBSCRIBER_ENCRYPTION_KEY` absent → reply-notify subscriptions
 *   store `UNRESOLVABLE_SUBSCRIBER_REF` instead of an encrypted address. No
 *   plaintext address ever reaches disk; reply notifications simply cannot be
 *   sent. A key of the wrong length is treated identically (fail-closed), which
 *   is worth reporting distinctly because it looks configured but is not.
 * - `COMMENTS_TIMING_SECRET` absent → the form's timing token is signed with a
 *   per-process random key, so a form rendered before a restart fails the
 *   anti-abuse timing check and the visitor is asked to resubmit.
 */
export function checkCommentsSecretsConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "comments module secrets are configured";
  const severity: CheckSeverity = "warning";

  const notes: string[] = [];

  const encryptionKey = env.COMMENTS_SUBSCRIBER_ENCRYPTION_KEY?.trim() ?? "";
  if (encryptionKey === "") {
    notes.push(
      "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY is unset — reply-notify subscriptions store an unresolvable sentinel instead of an encrypted recipient, so reply notifications cannot be sent (no plaintext address is ever written; this fails closed)."
    );
  } else {
    let byteLength = 0;
    try {
      byteLength = Buffer.from(encryptionKey, "base64").length;
    } catch {
      byteLength = 0;
    }
    if (byteLength !== 32) {
      notes.push(
        `COMMENTS_SUBSCRIBER_ENCRYPTION_KEY base64-decodes to ${byteLength} bytes, not 32 — AES-256-GCM requires exactly 32 (\`openssl rand -base64 32\`). It LOOKS configured but is rejected at runtime, so reply notifications silently cannot be sent.`
      );
    }
  }

  const timingSecret = env.COMMENTS_TIMING_SECRET?.trim() ?? "";
  if (timingSecret === "") {
    notes.push(
      "COMMENTS_TIMING_SECRET is unset — comment-form timing tokens are signed with a per-process random key, so a form rendered before a restart (or on another instance) fails the anti-abuse timing check and the visitor must resubmit."
    );
  }

  if (notes.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: notes.join(" ")
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY is a valid 32-byte AES-256 key and COMMENTS_TIMING_SECRET is set — reply notifications are deliverable and timing tokens survive a restart."
  };
}

// ---------------------------------------------------------------------------
// edge cache / Varnish (ADR-0042) — critical only for the one silently-broken
// combination
// ---------------------------------------------------------------------------

/**
 * The edge cache is off by default and a no-op when off, so absence is never
 * reported. Two enabled-but-wrong states are:
 *
 * - **endpoint set, token unset → `critical`.** The bundled VCL rejects an
 *   unauthenticated BAN with 403, so every invalidation fails, every failure is
 *   recorded on a queue row nobody is watching, and the site serves stale
 *   content indefinitely while looking healthy. This is the only edge-cache
 *   misconfiguration that is both silent and unbounded in impact, which is what
 *   earns `critical` — the same bar the rest of this file uses.
 * - **enabled, no endpoint → `warning`.** Caching works, invalidation does not,
 *   but staleness is bounded by the TTL rather than permanent. Legitimate for a
 *   read-only mirror, so not a failure.
 */
export function checkEdgeCacheConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "edge cache (Varnish) configuration is coherent";

  const mode = env.EDGE_CACHE_MODE?.trim().toLowerCase() ?? "off";
  const endpoint = env.EDGE_CACHE_PURGE_ENDPOINT?.trim() ?? "";
  const token = env.EDGE_CACHE_PURGE_TOKEN?.trim() ?? "";

  if (mode === "off" || !["auto", "on"].includes(mode)) {
    return {
      name,
      severity: "warning",
      status: "pass",
      evidence:
        "EDGE_CACHE_MODE is off (or unset) — the edge-cache subsystem is inert: no surrogate headers are emitted and no invalidation is attempted."
    };
  }

  const cdnMissing = listMissingCdnPurgeSettings(loadCdnPurgeConfig(env));

  if (cdnMissing.length > 0) {
    return {
      name,
      severity: "critical",
      status: "fail",
      evidence: `EDGE_CACHE_CDN_PURGE=on but ${cdnMissing.join(", ")} ${cdnMissing.length === 1 ? "is" : "are"} unset or unusable. The purge worker refuses to run, so no invalidation (Varnish or CDN) is sent and the queue only grows until this is fixed.`
    };
  }

  if (endpoint !== "" && token === "") {
    return {
      name,
      severity: "critical",
      status: "fail",
      evidence:
        "EDGE_CACHE_PURGE_ENDPOINT is set without EDGE_CACHE_PURGE_TOKEN. The bundled VCL rejects unauthenticated BAN requests with 403, so every invalidation is refused and published content stays stale at the edge indefinitely."
    };
  }

  if (endpoint === "") {
    return {
      name,
      severity: "warning",
      status: "fail",
      evidence: `EDGE_CACHE_MODE=${mode} but EDGE_CACHE_PURGE_ENDPOINT is unset — responses will be cached with no way to invalidate them, so an edit stays invisible until its TTL expires.`
    };
  }

  return {
    name,
    severity: "warning",
    status: "pass",
    evidence: `EDGE_CACHE_MODE=${mode} with an authenticated purge endpoint configured — invalidation can reach the edge. Confirm 'bun run edge-cache:purge' is scheduled, or the queue will simply grow.`
  };
}

// ---------------------------------------------------------------------------
// Private media configuration (ADR-0186, Issue #1745)
// ---------------------------------------------------------------------------

/**
 * Is the private-media block coherent, when anyone has started to configure it?
 *
 * Private media is opt-in and OFF by default, so an environment with none of the
 * private variables set is a PASS: private media is simply unavailable, which is
 * the fail-closed answer and a legitimate deployment. What this refuses is the
 * half-way states, each of which is worse than either end:
 *
 * - **some variables set, some missing** (`critical`): the operator believes
 *   private media is on; the endpoint answers 503 for everyone.
 * - **the private bucket equals the public one, or sync-storage's** (`critical`):
 *   the whole point of a SEPARATE bucket (ADR-0186 section 3) is that "public" is
 *   a property of the bucket. A shared bucket means a private object sits where a
 *   public domain may already serve it. The readiness helper turns the endpoint
 *   OFF in that state; this reports it.
 * - **the private key pair equals the public or sync-storage pair** (`critical`):
 *   a credential scoped to both buckets cannot be scoped to "private only".
 * - **a ceiling above the absolute 900 s, or a download TTL default above the effective ceiling** (`critical` / `warning`): the endpoint holds
 *   the default under the ceiling regardless, so this is a misconfiguration to fix,
 *   not an exposure.
 *
 * Reports variable NAMES only, never a value. It cannot see Cloudflare's token
 * scope or whether the bucket has a public domain: the runbook states both as
 * operator steps (README, "Operator steps").
 */
export function checkPrivateMediaConfigCoherent(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "private media (ADR-0186) configuration is coherent";
  const privateNames = [
    "NEWS_MEDIA_R2_PRIVATE_BUCKET",
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
  ] as const;
  const anySet = privateNames.some((variable) => {
    const value = env[variable];
    return typeof value === "string" && value.trim().length > 0;
  });

  if (!anySet) {
    return {
      name,
      severity: "critical",
      status: "pass",
      evidence:
        "No NEWS_MEDIA_R2_PRIVATE_* variable is set — private media is unavailable on this deployment (the fail-closed default): the download-url endpoint answers 503 and no private object can be served."
    };
  }

  const readiness = evaluatePrivateMediaReadiness(env);

  if (!readiness.ready) {
    return {
      name,
      severity: "critical",
      status: "fail",
      evidence: `Private media is partly configured and NOT ready (${readiness.reasons.join(", ")}): ${readiness.detail.join(" ")}`
    };
  }

  if (isPresignedDownloadCeilingAboveHardMax(env)) {
    return {
      name,
      severity: "critical",
      status: "fail",
      evidence:
        "NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS is above the absolute ceiling in code (900 s, ADR-0186 owner decision 1). The endpoint ignores the excess (the effective ceiling is min(env, 900)), but the configuration claims bearer links that live longer than the system will ever mint; lower it to 900 or less."
    };
  }

  if (isPresignedDownloadTtlTooLong(env)) {
    return {
      name,
      severity: "warning",
      status: "fail",
      evidence:
        "NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS exceeds NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS. The endpoint holds every link under the ceiling regardless, so nothing longer is ever minted; lower the default so the configuration says what the system does."
    };
  }

  return {
    name,
    severity: "critical",
    status: "pass",
    evidence:
      "Private media has its own bucket and key pair, distinct from the public media and sync-storage ones, and the download TTL default is within its ceiling. Cloudflare token scope and the absence of a public domain on the bucket are operator steps this check cannot see."
  };
}

// ---------------------------------------------------------------------------
// Full-online deployment-profile gate is correctly configured (Issue #186) —
// critical when misconfigured, informational when disabled intentionally
// ---------------------------------------------------------------------------

/**
 * Issue #186 — the deployment-profile gate every full-online-only control
 * (today: Turnstile) checks. This is what lets a production preflight tell
 * "disabled intentionally" (the flag is unset — LAN/offline is fine, nothing
 * required) apart from "misconfigured" (the flag is on but the profile is
 * anything other than `full_online`). `critical` because a misconfigured gate
 * silently changes whether an online-only control activates at all.
 */
export function checkOnlineAuthSecurityReady(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Full-online deployment-profile gate is correctly configured";
  const severity: CheckSeverity = "critical";

  if (!isOnlineSecurityEnabled(env)) {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence:
        'AUTH_ONLINE_SECURITY_ENABLED is not "true" — full-online auth hardening (Turnstile) is disabled intentionally; LAN/offline deployments are unaffected.'
    };
  }

  const profile = resolveOnlineSecurityProfile(env);

  if (profile !== "full_online") {
    return {
      name,
      severity,
      status: "fail",
      evidence: `AUTH_ONLINE_SECURITY_ENABLED=true but AUTH_ONLINE_SECURITY_PROFILE is "${
        env.AUTH_ONLINE_SECURITY_PROFILE ?? "unset"
      }", not "full_online" — this is a MISCONFIGURED gate, not "disabled intentionally".`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "AUTH_ONLINE_SECURITY_ENABLED=true and AUTH_ONLINE_SECURITY_PROFILE=full_online — the full-online gate is active."
  };
}

// ---------------------------------------------------------------------------
// SSO break-glass accounts are STILL eligible for every locked-down tenant
// (Issue #185 residual) — critical
// ---------------------------------------------------------------------------

/**
 * The other half of the break-glass guarantee, and the half nothing enforced
 * until now.
 *
 * `saveTenantAuthPolicy` refuses (409 `BREAK_GLASS_REQUIRED`) to store a policy
 * with `sso_required=true` or `password_login_enabled=false` unless at least
 * one named break-glass identity is eligible AT THAT MOMENT. That is a
 * save-time check, and eligibility is not a property of the policy — it is a
 * property of two other tables. Deactivating the identity (`/api/v1/users/{id}`
 * → `status='inactive'`) or removing its tenant membership makes the stored
 * policy false without the policy ever being touched, and both are ordinary
 * user-administration actions that no one performing them would connect to SSO
 * lockout. The tenant is then one IdP outage away from having no way in at all,
 * and every existing check still reports green.
 *
 * So this re-derives eligibility from the live database at go-live time. It
 * calls `fetchEligibleBreakGlassIdentityIds` and `evaluateBreakGlassRequirement`
 * — the SAME functions the save path uses, not a second copy of the rule. A
 * reimplementation here would be free to drift from the endpoint, which is the
 * failure mode this check exists to catch, one level up.
 *
 * ## Why it runs one transaction per tenant
 *
 * `awcms_tenant_auth_policies` is FORCE RLS keyed on `app.current_tenant_id`,
 * so there is no cross-tenant read for the app role — by design. Enumerating
 * tenants from the RLS-free `awcms_tenants` and entering `withTenant` per
 * tenant is not a workaround for that; it is the check running under exactly
 * the isolation the application runs under. A version that could see every
 * policy in one query would be a version connecting as a role that bypasses
 * RLS, which `checkAppDbUserNotSuperuser` exists to forbid.
 *
 * ## Why every active tenant, uncapped
 *
 * A cap would mean a locked-out tenant past the limit goes unreported while
 * the check prints PASS — the precise shape of "green gate, wrong answer".
 * Inactive tenants are skipped because they have no live login surface to be
 * locked out of; the count scanned is always reported.
 *
 * `critical`, for both triggers, because neither is a configuration the API
 * will produce: `saveTenantAuthPolicy` returns 409 for both, so any occurrence
 * is drift rather than intent. The two are not equally urgent, though, and the
 * evidence says which one each tenant has — `password_login_enabled=false`
 * leaves the tenant reachable only through the IdP right now, while
 * `sso_required=true` alone is advisory (password login still works, see
 * `docs/awcms/oidc-sso.md` §3) and is the same fault waiting for someone to
 * turn password login off.
 */
export async function checkSsoBreakGlassReady(): Promise<SecurityCheckResult> {
  const name =
    "SSO break-glass accounts still eligible for locked-down tenants";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
    `) as { id: string }[];

    const lockedDown: string[] = [];
    const stranded: string[] = [];

    for (const tenant of tenants) {
      const outcome = await withTenantOrThrow(
        sql,
        tenant.id,
        async (tx) => {
          const policy = await getTenantAuthPolicy(tx, tenant.id);

          if (policy.passwordLoginEnabled && !policy.ssoRequired) {
            return "not_locked_down" as const;
          }

          const eligible = await fetchEligibleBreakGlassIdentityIds(
            tx,
            tenant.id,
            policy.breakGlassIdentityIds
          );

          if (
            evaluateBreakGlassRequirement({
              passwordLoginEnabled: policy.passwordLoginEnabled,
              ssoRequired: policy.ssoRequired,
              breakGlassIdentityIds: policy.breakGlassIdentityIds,
              eligibleBreakGlassCount: eligible.length
            }).outcome === "ok"
          ) {
            return "covered" as const;
          }

          // Both triggers violate the invariant, but they do not hurt equally
          // and an operator triaging a list needs to know which is which.
          // `password_login_enabled=false` means local login is OFF right now:
          // the tenant is reachable only through the IdP, and one outage from
          // no way in at all. `sso_required=true` alone is advisory (see
          // docs/awcms/oidc-sso.md §3) — password login still works, so this is
          // a latent version of the same fault that becomes an outage the
          // moment someone turns password login off. Reported, not downgraded:
          // the save path refuses to create either, so both are drift.
          return policy.passwordLoginEnabled
            ? ("stranded_advisory" as const)
            : ("stranded_no_local_login" as const);
        },
        { workClass: "maintenance" }
      );

      // `withTenant` RETURNS a `Response` (503 DATABASE_BUSY) when the circuit
      // breaker is open rather than throwing, and casts it to the callback's
      // own return type — so the compiler believes this is always one of the
      // three strings and only a runtime guard can see otherwise. Treating that
      // 503 as "this tenant is fine" is the worst answer this check could give,
      // so it becomes an explicit inability to verify.
      if (typeof outcome !== "string") {
        throw new Error(
          `the database circuit breaker is open (tenant ${tenant.id}) — no conclusion can be drawn`
        );
      }

      if (outcome !== "not_locked_down") {
        lockedDown.push(tenant.id);
      }

      if (outcome === "stranded_no_local_login") {
        stranded.push(
          `${tenant.id} (no local login: password_login_enabled=false)`
        );
      } else if (outcome === "stranded_advisory") {
        stranded.push(
          `${tenant.id} (sso_required=true; password login still on)`
        );
      }
    }

    if (stranded.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${stranded.length} of ${tenants.length} active tenant(s) have a policy that requires a break-glass local owner (sso_required=true or password_login_enabled=false) but NO currently-eligible break-glass identity — the named identity, or its tenant membership, was deactivated after the policy was saved. ${stranded.join("; ")}. Re-activate the identity/membership, or relax the policy via PATCH /api/v1/auth/sso-policy.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${tenants.length} active tenant(s) scanned; ${lockedDown.length} require a break-glass local owner and every one of them still has at least one eligible break-glass identity (eligibility re-derived from awcms_identities/awcms_tenant_users, not trusted from the stored policy).`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify break-glass eligibility: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// Permissions that require an enrolled MFA factor (ADR-0141, finding PS-13)
// ---------------------------------------------------------------------------

/**
 * ADR-0141 — if any module flags a permission `requiresMfaEnrolment`, a person
 * can only exercise it after enrolling, and the chokepoint refuses everyone
 * otherwise. With `AUTH_MFA_ENABLED` off nobody on the deployment CAN enrol, so
 * every flagged action is refused for every person, permanently — by design
 * (fail-closed; see `evaluateMfaEnrolmentRequirement`), and therefore a thing
 * to find out before go-live and not from the first payroll approver.
 *
 * `critical` when it applies, because the control the module declared it needs
 * cannot work at all; `pass` loudly when no module flags anything, which is the
 * state this base ships in, so a silent pass cannot be mistaken for a check
 * that stopped looking.
 *
 * Takes the flagged keys and env as parameters so the DEFECTIVE case is
 * testable in a base that flags nothing.
 */
export function checkMfaEnrolmentAvailableForRequiredPermissions(
  requiredKeys: ReadonlySet<string> = mfaRequiredPermissionKeys(),
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "MFA enrolment is available when a permission requires an enrolled factor";
  const severity: CheckSeverity = "critical";

  if (requiredKeys.size === 0) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "No module declares `requiresMfaEnrolment`, so no permission needs an enrolled factor (ADR-0141: the mechanism ships inert). The moment a descriptor flags one — hr_payroll's payroll-critical permissions are the first expected user — this check requires AUTH_MFA_ENABLED=true, because with it off nobody can enrol and every flagged action is refused."
    };
  }

  if (!isMfaFeatureEnabled(env)) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `${requiredKeys.size} permission(s) require an enrolled MFA factor but AUTH_MFA_ENABLED is not "true", so no person on this deployment can enrol and every one of them is refused for everyone (403 MFA_ENROLMENT_REQUIRED). Set AUTH_MFA_ENABLED=true and AUTH_MFA_SECRET_ENCRYPTION_KEY (see the MFA key check), then have the holders enrol.`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `${requiredKeys.size} permission(s) require an enrolled MFA factor and AUTH_MFA_ENABLED=true, so a holder can enrol (the TOTP key itself is verified by its own check).`
  };
}

/**
 * ADR-0141 — the READINESS half of the requirement: which tenants have people
 * who hold a flagged permission and have no active factor, and are therefore
 * about to be refused. This is the early warning the grant-time refusal ADR-0141
 * §2 declined to build would have been; it reports, it does not decide.
 *
 * ## `warning`, never `critical`
 *
 * An unenrolled holder is not a vulnerability — the chokepoint already refuses
 * them, which is the whole point — it is a person who will be told to enrol, and
 * during a rollout every holder is in that state at least once. A gate that
 * blocked go-live on it would make enrolment a precondition of deploying, which
 * is the lockout ADR-0141 exists to avoid. It names the tenants so an operator
 * can ask those people to enrol first.
 *
 * ## One transaction per tenant, every active tenant, uncapped
 *
 * The reasons are `checkSsoBreakGlassReady`'s and are not repeated: tenant RLS
 * means no cross-tenant read for the app role, a cap would let a tenant past the
 * limit go unreported under a PASS, and a `withTenant` that returns a `Response`
 * on an open circuit breaker must be treated as "cannot verify".
 *
 * Passes loudly when nothing is flagged, so a silent pass cannot be mistaken for
 * a check that stopped looking.
 */
export async function checkMfaRequiredPermissionHolders(
  options: { requiredKeys?: ReadonlySet<string> } = {}
): Promise<SecurityCheckResult> {
  const name =
    "Holders of permissions that require an enrolled MFA factor are enrolled";
  const severity: CheckSeverity = "warning";
  const requiredKeys = options.requiredKeys ?? mfaRequiredPermissionKeys();

  if (requiredKeys.size === 0) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "No module declares `requiresMfaEnrolment`, so there is no holder to report (ADR-0141: the mechanism ships inert). The moment a descriptor flags a permission, this lists every tenant where a holder has no enrolled factor — run it BEFORE the module is enabled for tenants, not after the first refusal."
    };
  }

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
    `) as { id: string }[];
    const now = new Date();

    const flaggedTenants: string[] = [];
    let unenrolledTotal = 0;
    let holderTotal = 0;

    for (const tenant of tenants) {
      const report = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) =>
          reportMfaRequiredPermissionHolders(tx, tenant.id, now, {
            requiredKeys
          }),
        { workClass: "maintenance" }
      );

      // `withTenantOrThrow` THROWS when the circuit breaker is open, which the
      // catch below reports as "could not verify" — never as a clean tenant.
      holderTotal += report.holderCount;

      if (report.unenrolled.length > 0) {
        unenrolledTotal += report.unenrolled.length;
        flaggedTenants.push(
          `${tenant.id} (${report.unenrolled.length} of ${report.holderCount} holder(s) not enrolled)`
        );
      }
    }

    if (flaggedTenants.length > 0) {
      const shown = flaggedTenants.slice(0, 20);
      const more =
        flaggedTenants.length > shown.length
          ? `; …and ${flaggedTenants.length - shown.length} more`
          : "";

      return {
        name,
        severity,
        status: "fail",
        evidence: `${unenrolledTotal} holder(s) across ${flaggedTenants.length} of ${tenants.length} active tenant(s) hold a permission that requires an enrolled MFA factor and have none: ${shown.join("; ")}${more}. They are refused with 403 MFA_ENROLMENT_REQUIRED until they enrol in their account settings (/admin/account); they are not locked out of anything else. A tenant with NO enrolled holder yet is bootstrapped the same way — its owner enrols first (docs/awcms/mfa-totp-step-up.md). This check reports, it does not decide.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${tenants.length} active tenant(s) scanned; ${holderTotal} holder(s) of the ${requiredKeys.size} flagged permission(s) in tenants where the module is usable, and every one has an active factor (holders re-derived from the live grant sources, not from a stored list).`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify MFA enrolment of permission holders: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// Cloudflare Turnstile configuration is complete when enabled (Issue #186) —
// critical when misconfigured, informational when disabled intentionally
// ---------------------------------------------------------------------------

/**
 * Issue #186 — when `TURNSTILE_ENABLED=true`, the public site key, the secret
 * key, AND the expected hostname must all be present or Turnstile fails closed
 * for every gated request (login/setup) on the full-online profile. `critical`
 * because it silently defeats a bot-mitigation control the deployment declared
 * it wanted. Deliberately independent of the outer profile gate (an operator
 * may stage credentials before flipping the profile on).
 *
 * NEVER prints a secret value — only which required var NAME is missing, from
 * the feature's own `TURNSTILE_REQUIRED_WHEN_ENABLED` list, so this check can
 * never drift from `validate-env.ts` and never leaks the key.
 */
export function checkTurnstileReady(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Turnstile configuration is complete when enabled";
  const severity: CheckSeverity = "critical";

  if (!isTurnstileEnabled(env)) {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence:
        'TURNSTILE_ENABLED is not "true" — Cloudflare Turnstile is disabled intentionally; no widget, CSP origin, or outbound verification call is active.'
    };
  }

  const missing = TURNSTILE_REQUIRED_WHEN_ENABLED.filter(
    (varName) => (env[varName] ?? "").trim() === ""
  );

  if (missing.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `TURNSTILE_ENABLED=true but missing/empty: ${missing.join(
        ", "
      )} — Turnstile would fail closed for every gated request (secret values are never printed).`
    };
  }

  // Issue #186 (F3) — fully configured but INERT. `TURNSTILE_ENABLED=true` with
  // every key present, yet the full-online deployment-profile gate is off, means
  // `isTurnstileRequired()` is false: login/setup run with NO Turnstile at all.
  // This is a LEGITIMATE staging state (keys provisioned ahead of the profile
  // flip), so it is a `warning`, not blocking — but it must be surfaced loudly,
  // because otherwise an operator who staged the keys and forgot to flip the
  // profile sees every preflight check pass green while the control does nothing.
  if (!isFullOnlineSecurityActive(env)) {
    return {
      name,
      severity: "warning",
      status: "fail",
      evidence:
        "TURNSTILE_ENABLED=true and all keys present, but Turnstile is INERT: the full-online profile gate is off (needs AUTH_ONLINE_SECURITY_ENABLED=true AND AUTH_ONLINE_SECURITY_PROFILE=full_online). Login/setup run WITHOUT Turnstile until the profile is flipped on — legitimate only if you are staging credentials ahead of go-live."
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      "TURNSTILE_ENABLED=true, all keys present, AND the full-online profile gate is active — Turnstile is enforced (secret values never printed)."
  };
}

// ---------------------------------------------------------------------------
// 12. Login rate limiting is implemented (warning)
// ---------------------------------------------------------------------------

export function checkLoginRateLimitImplemented(): SecurityCheckResult {
  const name = "Login rate limiting is implemented (source-scoped volumetric)";
  const severity: CheckSeverity = "warning";
  const key = `security-readiness-synthetic-rate-limit-check-${crypto.randomUUID()}`;
  const config = { maxAttempts: 3, windowMs: 60_000 };
  const now = 1_000_000;

  checkRateLimit(key, config, now);
  checkRateLimit(key, config, now + 1);
  checkRateLimit(key, config, now + 2);
  const fourth = checkRateLimit(key, config, now + 3);

  if (!fourth.allowed) {
    return {
      name,
      severity,
      status: "pass",
      evidence: `checkRateLimit() with maxAttempts=3 denies the 4th call within the same window (retryAfterSec=${fourth.retryAfterSec}).`
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence: `checkRateLimit() did not deny the 4th call after exceeding maxAttempts=3; result=${JSON.stringify(fourth)}.`
  };
}

// ---------------------------------------------------------------------------
// 12b. The default route rate limit is enforcing (warning) — ADR-0193
// ---------------------------------------------------------------------------

/**
 * Reports the mode of the default per-principal route rate limit, and flags a
 * production profile still in `report` once the deadline has passed.
 *
 * The deadline is `ROUTE_RATE_LIMIT_REPORT_UNTIL`, an ISO date the operator sets
 * to the step-1 deploy date plus 60 days (ADR-0193, owner decision 2026-12-17).
 * It is configuration, not a constant in code, because the deploy date is not
 * known when the code is written. A production profile in `report` with NO
 * deadline is reported too, so the 60-day rule cannot be avoided by not setting
 * it. Warning severity: a stale `report` is a finding, not a go-live blocker.
 */
export function checkRouteRateLimitMode(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): SecurityCheckResult {
  const name =
    "Default route rate limit is enforcing, not stuck in report mode";
  const severity: CheckSeverity = "warning";
  const mode = readRouteRateLimitSettings(env).mode;

  if (mode === "enforce") {
    const fence = enforceFenceProblem();

    // The fence (ADR-0193 amendment): enforcing before the contract declares
    // the 429 refusals is a critical finding, not a warning.
    if (fence) {
      return { name, severity: "critical", status: "fail", evidence: fence };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence:
        "ROUTE_RATE_LIMIT_MODE=enforce: the per-principal route rate limit refuses requests over budget."
    };
  }

  if (env.APP_ENV !== "production") {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "ROUTE_RATE_LIMIT_MODE is report (the default): the limiter counts and logs and refuses nothing. Not a finding outside production."
    };
  }

  const until = (env.ROUTE_RATE_LIMIT_REPORT_UNTIL ?? "").trim();
  const untilMs = parseStrictIsoDate(until);

  if (untilMs === null) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "Production runs the route rate limit in report mode (it refuses nothing) with no valid ROUTE_RATE_LIMIT_REPORT_UNTIL deadline. Set it to the step-1 deploy date plus 60 days, read the report-only distributions, then promote classes to enforce."
    };
  }

  if (now.getTime() > untilMs) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Production is still in ROUTE_RATE_LIMIT_MODE=report after the deadline ${until}: the per-principal route rate limit refuses nothing. Promote the classes to enforce (costly_write and sensitive_write first) or move the deadline with a recorded reason.`
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `Production is in report mode until ${until}; after that date this check fails until the mode is enforce.`
  };
}

// ---------------------------------------------------------------------------
// 13. Security response headers are built (warning)
// ---------------------------------------------------------------------------

const REQUIRED_SECURITY_HEADERS = [
  "Content-Security-Policy",
  "X-Content-Type-Options",
  "X-Frame-Options",
  "Referrer-Policy"
];

/**
 * Calls the real `buildSecurityHeaders` (which `src/middleware.ts` applies to
 * every rendered response, and `src/lib/server/standalone-entry.ts` to every
 * static one — Issue #464) rather than `fetch`ing a running server the way mini's
 * equivalent does. This repo is API-only — it has no `/login` page to GET,
 * and a readiness gate that silently downgrades to "not checked — no server
 * reachable" whenever it is run without a live server (mini's behavior) is a
 * check that mostly does not run. Calling the builder is deterministic and
 * needs no server; the residual gap is that it cannot prove middleware is
 * actually wired, which `tests/security-headers-csp.test.ts` covers.
 */
export function checkSecurityHeadersBuilt(): SecurityCheckResult {
  const name = "Security response headers are built (CSP/X-Frame-Options/etc.)";
  const severity: CheckSeverity = "warning";
  const headers = new Map(buildSecurityHeaders({ isProduction: true }));
  const missing = REQUIRED_SECURITY_HEADERS.filter(
    (header) => !headers.has(header)
  );

  if (missing.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `buildSecurityHeaders({ isProduction: true }) is missing header(s): ${missing.join(", ")}.`
    };
  }

  if (!headers.has("Strict-Transport-Security")) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "buildSecurityHeaders({ isProduction: true }) did not include Strict-Transport-Security — HSTS is expected for a production (TLS) deployment."
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `buildSecurityHeaders({ isProduction: true }) includes all of: ${REQUIRED_SECURITY_HEADERS.join(", ")}, Strict-Transport-Security.`
  };
}

// ---------------------------------------------------------------------------
// 14. Response compression is owned here, or its inheritance is declared
// (warning) — gap C3 of docs/awcms/standar-performa-dan-keamanan.md §9
// ---------------------------------------------------------------------------

/**
 * The layers this repo SHIPS that could compress a response. Anything else in
 * the delivery path (Cloudflare, the Traefik instance Coolify runs) is set by
 * an operator, is not in this tree, and cannot be read from here — which is
 * the entire point of the check below.
 */
export const OWNED_RESPONSE_LAYER_FILES = [
  "src/middleware.ts",
  "astro.config.mjs",
  "infra/varnish/default.vcl",
  "infra/varnish/docker-compose.varnish.yml",
  "Dockerfile.production"
];

/**
 * A compression *enabler*, not a mention of compression. `Vary:
 * Accept-Encoding` (which `edge-cache/response-headers.ts` really does emit)
 * deliberately does not match: advertising that a response varies by encoding
 * is a promise about caching, not an act of compressing — reading it as one is
 * exactly the misreading that made the original C3 finding overstate itself.
 */
const COMPRESSION_ENABLER_PATTERN =
  /\bdo_gzip\b|\bCompressionStream\b|\bcontent-encoding\b|\bbrotli\b|\.compress\b|\bgzip\s+(?:on|_static)\b/i;

/**
 * Comment text is stripped before matching, in the three comment syntaxes the
 * files above actually use (`//`, `#`, and `*` continuation lines). Without
 * this, a line that says compression is deliberately NOT enabled would flip
 * the check to "we compress" — a gate that reads a denial as a confirmation.
 * Its honest limit: a trailing comment on a code line is not separated out, so
 * `set beresp.do_gzip = true; # ...` counts as enabled, which is correct, and
 * `# see beresp.do_gzip` on its own line does not, which is also correct.
 */
function stripCommentText(line: string): string {
  const trimmed = line.trimStart();

  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("<!--")
  ) {
    return "";
  }

  return line;
}

export const INHERITED_COMPRESSION_DOC = "docs/awcms/environments.md";
export const INHERITED_COMPRESSION_MARKER_START =
  "<!-- kompresi-tepi:mulai -->";
export const INHERITED_COMPRESSION_MARKER_END =
  "<!-- kompresi-tepi:selesai -->";

/**
 * Gap C3: this repo compresses nothing at any layer it owns, and the readers
 * of both deployed environments nevertheless receive `content-encoding: gzip`
 * — from Cloudflare, which sits in front of Traefik (`environments.md` §Cache
 * tepi, probed 4 August 2026). Both halves are true, and the dangerous one is
 * the second: a deployment of this base that is NOT behind a compressing CDN
 * serves every byte of HTML, JSON, `sitemap.xml` and `feed.xml` uncompressed,
 * and nothing in the repo says so.
 *
 * C3's own prescription offered two closures — assert `Content-Encoding` once
 * compression moves to a layer this repo owns, OR record the dependency in
 * `security:readiness`. The assessment (§9.3) withdrew the first as a
 * recommendation rather than deferring it: Cloudflare already compresses, so
 * adding a second compressor here creates precisely the "two places deciding
 * the same thing" this repo refuses elsewhere. So this is the second closure —
 * and it is a check, not a sentence, because a hand-written note goes stale in
 * both directions:
 *
 * - if someone later enables compression here, the note keeps claiming every
 *   byte comes from the CDN → the first branch below detects it and says so;
 * - if the note itself is deleted or rewritten past recognition, the
 *   dependency becomes invisible again → the last branch fails.
 *
 * `warning`, never `critical`: uncompressed responses are slow, not unsafe,
 * and the deployed topology today does compress. What must not happen is that
 * an operator reaches go-live without ever being told the compression belongs
 * to a layer this repo neither ships nor checks.
 */
export async function checkResponseCompressionOwnership(
  rootDir = process.cwd()
): Promise<SecurityCheckResult> {
  const name =
    "Response compression is owned here, or its inheritance is declared";
  const severity: CheckSeverity = "warning";

  const owned: string[] = [];

  for (const relative of OWNED_RESPONSE_LAYER_FILES) {
    let content: string;

    try {
      content = await readFile(path.join(rootDir, relative), "utf8");
    } catch {
      // A layer this tree does not ship compresses nothing. Absence is not a
      // finding: `infra/varnish/` is optional (EDGE_CACHE_MODE is off by
      // default), and a derived app may drop it entirely.
      continue;
    }

    const lines = content.split("\n");
    const index = lines.findIndex((line) =>
      COMPRESSION_ENABLER_PATTERN.test(stripCommentText(line))
    );

    if (index !== -1) {
      owned.push(`${relative}:${index + 1}`);
    }
  }

  if (owned.length > 0) {
    return {
      name,
      severity,
      status: "pass",
      evidence: `Compression is enabled at a layer this repo ships: ${owned.join(", ")}. Assert Content-Encoding on a real text response there, and rewrite the ${INHERITED_COMPRESSION_MARKER_START} block in ${INHERITED_COMPRESSION_DOC} — it still tells operators that every compressed byte comes from a CDN this repo does not control.`
    };
  }

  let doc: string;

  try {
    doc = await readFile(path.join(rootDir, INHERITED_COMPRESSION_DOC), "utf8");
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `No layer this repo ships compresses anything (checked ${OWNED_RESPONSE_LAYER_FILES.join(", ")}), and ${INHERITED_COMPRESSION_DOC} — where the inherited-compression dependency is declared — could not be read: ${errorMessage(error)}.`
    };
  }

  const start = doc.indexOf(INHERITED_COMPRESSION_MARKER_START);
  const end = doc.indexOf(INHERITED_COMPRESSION_MARKER_END);
  const declaration =
    start === -1 || end === -1 || end < start
      ? ""
      : doc
          .slice(start + INHERITED_COMPRESSION_MARKER_START.length, end)
          .trim();

  if (declaration === "") {
    return {
      name,
      severity,
      status: "fail",
      evidence: `No layer this repo ships compresses anything (checked ${OWNED_RESPONSE_LAYER_FILES.join(", ")}), and ${INHERITED_COMPRESSION_DOC} carries no non-empty ${INHERITED_COMPRESSION_MARKER_START} block. The compression readers actually receive would then come from a tier nothing in this repo names, ships, or checks — and a deployment outside a compressing CDN would serve every text response uncompressed with nothing to say so.`
    };
  }

  const firstLine =
    declaration
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? "";

  return {
    name,
    severity,
    status: "pass",
    evidence: `No layer this repo ships compresses anything (checked ${OWNED_RESPONSE_LAYER_FILES.join(", ")}) — the dependency is declared in ${INHERITED_COMPRESSION_DOC}: "${firstLine.slice(0, 240)}". Verify \`content-encoding\` at the real edge of THIS deployment before go-live: outside a compressing CDN, every text response ships uncompressed.`
  };
}

/**
 * Issue #2437: `restore-postgres.sh --target` sets the outbound hold as the
 * database owner and refuses when it may not. Say so in quiet times, not during
 * an incident. A warning: a deployment where nobody can run the grant restores
 * with `--without-outbound-hold`.
 */
export async function checkOutboundHoldSettable(): Promise<SecurityCheckResult> {
  const name = "The database owner can set the outbound hold of a restore";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const [row] = (await getDatabaseClient()`
      SELECT quote_ident(r.rolname) AS owner,
             r.rolsuper
             OR has_parameter_privilege(r.rolname, 'awcms.outbound_hold', 'SET')
               AS settable
      FROM pg_database AS d
      JOIN pg_roles AS r ON r.oid = d.datdba
      WHERE d.datname = current_database()
    `) as { owner: string; settable: boolean }[];

    return row!.settable
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${row!.owner} may set awcms.outbound_hold.`
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: `A restore would refuse. A superuser runs once: GRANT SET ON PARAMETER awcms.outbound_hold TO ${row!.owner};`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not check: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

/**
 * ADR-0084 — who stops being served the moment an entitlement descriptor lands.
 *
 * Not a security control; a BLAST-RADIUS report, and it lives here because this
 * is the command an operator already runs against a real database before a
 * release. `bun run entitlements:backfill` prints the same numbers, but it is a
 * command you have to know exists — and the mistake this catches is made by
 * someone who does not.
 *
 * `warning`, never `critical`: a tenant that is about to be refused is a
 * COMMERCIAL fact, and a readiness gate that blocks go-live because somebody has
 * not paid would be a security tool making a billing decision. It reports and
 * names; a human decides.
 *
 * PASSES LOUDLY when nothing is required, which is the state this base ships in.
 * A silent pass here would be indistinguishable from a check that stopped
 * looking — the exact failure this repo has recorded for coverage gates that go
 * inert when their ledger empties.
 */
export async function checkEntitlementBlastRadius(): Promise<SecurityCheckResult> {
  const name = "Entitlement blast radius is known before a descriptor lands";
  const severity: CheckSeverity = "warning";

  const requiredEntitlementKeys = collectRequiredEntitlementKeys();

  if (requiredEntitlementKeys.length === 0) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "No module declares `requiresEntitlement`, so no tenant can receive 403 ENTITLEMENT_REQUIRED (ADR-0084: the wave landed inert). The moment a descriptor declares one, this check reports exactly which tenants stop being served — run `bun run entitlements:backfill` BEFORE merging that descriptor, not after."
    };
  }

  const sql = getDatabaseClient();

  try {
    const result = await runEntitlementBackfill(sql, {
      commit: false,
      now: new Date()
    });

    const denied = result.blastRadius.filter(
      (entry) => entry.deniedTenantCount > 0
    );

    if (denied.length === 0) {
      return {
        name,
        severity,
        status: "pass",
        evidence: `${requiredEntitlementKeys.length} entitlement(s) are required by the registry and every tenant holds all of them — no tenant would receive 403 ENTITLEMENT_REQUIRED.`
      };
    }

    return {
      name,
      severity,
      status: "fail",
      evidence: `Tenants would start receiving 403 ENTITLEMENT_REQUIRED: ${denied
        .map(
          (entry) =>
            `${entry.entitlementKey} -> ${entry.deniedTenantCount} tenant(s) (${entry.deniedTenantCodes.slice(0, 10).join(", ")}${entry.deniedTenantCodes.length > 10 ? ", …" : ""})`
        )
        .join(
          "; "
        )}. Run \`bun run entitlements:backfill --commit\` to grandfather the tenants that predate each entitlement, or decide deliberately that these tenants are not entitled — this check reports, it does not decide.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not compute the entitlement blast radius: ${errorMessage(error)}. A report that cannot run is not a report that found nothing.`
    };
  } finally {
    await sql.close();
  }
}

// ---------------------------------------------------------------------------
// Out-of-scope items — printed as their own report section, never silently
// dropped.
// ---------------------------------------------------------------------------

export const OUT_OF_SCOPE_ITEMS: OutOfScopeItem[] = [
  {
    name: "Audit log retention is actually being executed",
    reason:
      "`bun run logs:audit:purge` (Issue #146) implements retention, but whether it is SCHEDULED is a deployment concern (cron/systemd timer/k8s CronJob) this script cannot observe from the repo. Run `bun run logs:audit:purge --dry-run` against the target database to see the real backlog past cutoff."
  },
  {
    name: "Tax data masking / CRM opt-out / AI read-only / POS smoke test",
    reason:
      "No tax/CRM/AI/POS module exists in this generic base — domain concern of a derived app (e.g. AWPOS)."
  },
  {
    name: "PostgreSQL not publicly exposed",
    reason:
      "Deployment-profile concern — network exposure is set by the operator, not verifiable from this repo. Check the actual deployed network exposure manually."
  },
  {
    name: "Backup/restore tested",
    reason:
      "Requires a real backup/restore run against a provisioned environment. Manual — run it and verify a restored row count."
  },
  {
    name: "PostgreSQL version pinned",
    reason:
      "Deployment-profile concern; this repo has no docker-compose.yml. Confirm the running server manually (`SELECT version();`)."
  }
];

// ---------------------------------------------------------------------------
// 9b. Platform authority is held by an identifiable tenant (warning)
// ---------------------------------------------------------------------------

/**
 * Reports WHICH tenant currently holds platform authority (ADR-0053), and warns
 * when that is not the tenant the setup wizard bootstrapped.
 *
 * This check exists because of a trade-off ADR-0053 §Konsekuensi accepts
 * deliberately: while `PLATFORM_TENANT_ID` is unset, the answer is inherited
 * from `PUBLIC_DEFAULT_TENANT_ID`/`_CODE` — variables whose ordinary purpose is
 * deciding which site renders on an unmatched host. Someone repointing them for
 * a rendering reason ALSO repoints who may swap the region dataset served to
 * every tenant.
 *
 * That is a documented decision, not a bug, so this is a `warning` rather than
 * `critical`: a deployment may legitimately want platform authority somewhere
 * other than the bootstrap tenant. What must never happen is it moving without
 * anyone noticing — so the condition is reported with the source that produced
 * it, and the fix (pin `PLATFORM_TENANT_ID`) is named in the evidence.
 *
 * Resolving to NOTHING is also reported: platform actions all deny in that
 * state, which is safe but is usually a misconfiguration rather than an intent.
 */
export async function checkPlatformTenantIdentifiable(): Promise<SecurityCheckResult> {
  const name = "Platform authority resolves to an identifiable tenant";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const resolved = await resolvePlatformTenant(sql);

    if (!resolved) {
      return {
        name,
        severity,
        status: "fail",
        evidence:
          "No platform tenant resolves — every platform-scoped action is denied. Either the setup wizard has not run, or PLATFORM_TENANT_ID names a tenant that is absent or inactive (an explicit pin never falls back)."
      };
    }

    const setupRows = (await sql`
      SELECT tenant_id FROM awcms_setup_state WHERE id = true
    `) as { tenant_id: string | null }[];
    const bootstrapTenantId = setupRows[0]?.tenant_id ?? null;
    const mode = await resolveTenancyMode(sql);

    if (
      resolved.source !== "platform_tenant_id" &&
      bootstrapTenantId &&
      resolved.tenantId !== bootstrapTenantId
    ) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `Platform authority is held by tenant "${resolved.tenantCode}" (${resolved.tenantId}), which is NOT the bootstrap tenant (${bootstrapTenantId}) — and it was inherited from ${resolved.source}, not pinned. Editing PUBLIC_DEFAULT_TENANT_ID would move it again. Pin PLATFORM_TENANT_ID to make it deliberate. Tenancy mode: ${mode}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Platform authority: tenant "${resolved.tenantCode}" (${resolved.tenantId}), resolved from ${resolved.source}. Tenancy mode: ${mode}.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not resolve the platform tenant: ${errorMessage(error)}`
    };
  }
}

/**
 * Employments whose linked login belongs to a DIFFERENT person than the
 * employment (Issue #979, finding PS-14). The application and the
 * `awcms_hr_employments_link_guard` trigger now refuse such a link, but a link
 * made before that fix is never re-checked by either, and it is exactly the one
 * that lets a login read someone else's own-scoped data (and, in phase 3,
 * payslips). Returns employment ids only: no name, number or login.
 */
export async function reportMismatchedEmploymentLinks(
  tx: Bun.SQL,
  tenantId: string
): Promise<string[]> {
  const rows = (await tx`
    SELECT e.id FROM awcms_hr_employments e
    JOIN awcms_tenant_users tu
      ON tu.tenant_id = e.tenant_id AND tu.id = e.tenant_user_id
    JOIN awcms_identities i
      ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
    WHERE e.tenant_id = ${tenantId} AND e.deleted_at IS NULL
      AND i.profile_id IS DISTINCT FROM e.profile_id
    ORDER BY e.id
  `) as { id: string }[];

  return rows.map((row) => row.id);
}

/**
 * `warning`, not `critical`: it reports data that already exists, it does not
 * decide, and a critical would block a deploy over rows an operator fixes by
 * unlinking (`PUT .../employments/{id}/account` with `null`). One transaction
 * per active tenant, uncapped scan, ids capped only in the evidence text — the
 * reasons are `checkMfaRequiredPermissionHolders`'s. Passes loudly.
 */
export async function checkHrEmploymentLinksMatchProfile(): Promise<SecurityCheckResult> {
  const name = "Employment account links belong to the employment's person";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
    `) as { id: string }[];
    const flagged: string[] = [];
    let total = 0;

    for (const tenant of tenants) {
      const ids = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => reportMismatchedEmploymentLinks(tx, tenant.id),
        { workClass: "maintenance" }
      );

      if (ids.length > 0) {
        total += ids.length;
        flagged.push(
          `tenant ${tenant.id}: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` …and ${ids.length - 5} more` : ""}`
        );
      }
    }

    if (flagged.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${total} employment(s) are linked to a login of a DIFFERENT person (ids only): ${flagged.slice(0, 20).join("; ")}. Each lets that login read the employment through the ownership grant. Unlink it with PUT /api/v1/hr-workforce/employments/{id}/account {"tenantUserId": null} (critical-audited) and re-link the right login. Issue #979 / PS-14.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${tenants.length} active tenant(s) scanned; every linked employment's login belongs to the employment's person.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify employment account links: ${errorMessage(error)}.`
    };
  }
}

/**
 * Commission accruals the beneficiary approved, released or paid themselves
 * (Issue #1019). Before `sql/236`/`sql/237` the separation-of-duties trigger
 * compared against a NULL when the employment had no linked login, so a
 * self-approval made through an unlink and relink passed. The snapshot only
 * exists for accruals backfilled or born after the fix, so this finds the ones
 * where the snapshot (or the backfilled link) equals a stamped actor. Ids only.
 */
export async function reportSelfSettledCommissionAccruals(
  tx: Bun.SQL,
  tenantId: string
): Promise<string[]> {
  const rows = (await tx`
    SELECT id FROM awcms_hr_commission_accruals
    WHERE tenant_id = ${tenantId}
      AND beneficiary_tenant_user_id IS NOT NULL
      AND beneficiary_tenant_user_id IN (approved_by, released_by, paid_by)
    ORDER BY id
  `) as { id: string }[];

  return rows.map((row) => row.id);
}

/**
 * `warning`, like the link check above: it reports rows that already exist and
 * decides nothing. One transaction per active tenant under RLS, uncapped scan,
 * ids capped only in the evidence text.
 */
export async function checkCommissionAccrualsNotSelfSettled(): Promise<SecurityCheckResult> {
  const name = "Commission accruals were not settled by their own beneficiary";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
    `) as { id: string }[];
    const flagged: string[] = [];
    let total = 0;

    for (const tenant of tenants) {
      const ids = await withTenantOrThrow(
        sql,
        tenant.id,
        (tx) => reportSelfSettledCommissionAccruals(tx, tenant.id),
        { workClass: "maintenance" }
      );

      if (ids.length > 0) {
        total += ids.length;
        flagged.push(
          `tenant ${tenant.id}: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ` …and ${ids.length - 5} more` : ""}`
        );
      }
    }

    if (flagged.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${total} commission accrual(s) were approved, released or paid by the login of their own beneficiary (ids only): ${flagged.slice(0, 20).join("; ")}. They predate the snapshot fix (Issue #1019) and escaped separation of duties; review each with the payroll owner.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `${tenants.length} active tenant(s) scanned; no accrual was settled by its own beneficiary.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify commission accrual separation of duties: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// Push subscription auth secrets at rest (warning) — Issue #1089
// ---------------------------------------------------------------------------

/**
 * Reports how many `awcms_push_subscriptions.auth_secret` values are still held
 * in PLAINTEXT. Warning, not critical, on purpose: the plaintext column is the
 * documented transitional state of the Issue #1089 rollout (sql/314 added the
 * ciphertext column; `bun run push:auth-secret:backfill` converts the rest), so
 * a deployment that has not run the backfill yet is mid-migration rather than
 * breached. It stays visible on every run until the count is zero, which is the
 * precondition for the follow-up migration that drops the column and removes
 * the worker exception.
 *
 * Counts only; never selects a value. Per tenant under that tenant's RLS
 * context, because the table is FORCE RLS and a bare count would see nothing.
 */
export async function checkPushAuthSecretsEncryptedAtRest(): Promise<SecurityCheckResult> {
  const name = "Push subscription auth secrets are encrypted at rest";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants ORDER BY id
    `) as { id: string }[];

    let plaintext = 0;
    let affectedTenants = 0;

    for (const tenant of tenants) {
      const remaining = await withTenantOrThrow(
        sql,
        tenant.id,
        async (tx) => {
          const rows = (await tx`
            SELECT count(*)::int AS remaining
            FROM awcms_push_subscriptions
            WHERE tenant_id = ${tenant.id} AND auth_secret IS NOT NULL
          `) as { remaining: number }[];

          return rows[0]?.remaining ?? 0;
        },
        { workClass: "maintenance" }
      );

      if (typeof remaining !== "number") {
        throw new Error(
          `the database circuit breaker is open (tenant ${tenant.id}) — no conclusion can be drawn`
        );
      }

      if (remaining > 0) {
        plaintext += remaining;
        affectedTenants += 1;
      }
    }

    if (plaintext > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${plaintext} push subscription(s) across ${affectedTenants} tenant(s) still hold the RFC 8291 auth secret in PLAINTEXT. Set PUSH_AUTH_SECRET_ENCRYPTION_KEYS and run \`bun run push:auth-secret:backfill\` (idempotent, resumable); the plaintext column can be dropped only once this reaches zero.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `No push subscription holds its auth secret in plaintext (${tenants.length} tenant(s) checked); the plaintext column and its worker exception are ready to be removed by the follow-up migration.`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify push auth-secret encryption: ${errorMessage(error)}.`
    };
  }
}

/**
 * Warning when Web Push is the configured provider but the auth-secret key ring
 * is unset or invalid: every registration is then refused (503) and every
 * ciphertext row is undeliverable. Reports the problem class only, never key
 * material or the configured value.
 */
export function checkPushAuthSecretRingConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Push auth-secret key ring is configured for Web Push";
  const severity: CheckSeverity = "warning";

  if (env.PUSH_ENABLED !== "true" || env.PUSH_PROVIDER !== "web_push") {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "Web Push is not the active provider (PUSH_ENABLED/PUSH_PROVIDER); no auth-secret key ring is needed."
    };
  }

  const ring = resolvePushAuthSecretRing(env);

  if (!ring.ok) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "PUSH_PROVIDER=web_push but PUSH_AUTH_SECRET_ENCRYPTION_KEYS is unset or invalid (see config:validate): device registration is refused with 503 and encrypted subscriptions cannot be delivered."
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `PUSH_AUTH_SECRET_ENCRYPTION_KEYS is a valid ring of ${ring.keys.length} key(s).`
  };
}

// ---------------------------------------------------------------------------
// Identifier-protection key rings, per active module (critical in production)
// ---------------------------------------------------------------------------

/**
 * ADR-0182 (Issue #1704), release N: a production deployment whose
 * `profile_identity` or `procurement` module is ACTIVE must carry that dataset's
 * two key rings (`PROFILE_IDENTIFIER_*`, `PROCUREMENT_IDENTIFIER_*`). Without
 * them every protected write (a NIK or NPWP on a profile, any supplier
 * identifier) is refused with 503 `IDENTIFIER_PROTECTION_UNCONFIGURED` and the
 * supplier reveal is refused too, so a deployment that upgraded without
 * provisioning them has a feature that silently stopped working (audit MEDIUM-2
 * of PR #1787). `critical` for the same reason the MFA and SSO key checks are:
 * the control fails closed, and an operator who believes it is on has a
 * non-functional path.
 *
 * "Active" is the module's registered status (`active` in its descriptor), not a
 * per-tenant switch: `security:readiness` runs as `awcms_app` with no tenant
 * context, where FORCE RLS hides `awcms_tenant_modules` and a count of enabled
 * rows would read 0 and pass (fail-open). Both modules are `active` in this
 * template, so both pairs are required in production.
 *
 * A ring that is PRESENT but unparseable, half of a pair, or shared with the
 * other pair is a failure regardless (the runtime resolvers refuse it with the
 * same 503). Production only: development and the offline profile are not
 * nagged. Reports variable names and the problem class, never key material.
 */
const IDENTIFIER_RING_DATASETS = [
  {
    moduleKey: "profile_identity",
    encryptionName: "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    hashName: "PROFILE_IDENTIFIER_HASH_KEYS",
    resolve: resolveProfileIdentifierRings
  },
  {
    moduleKey: "procurement",
    encryptionName: "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    hashName: "PROCUREMENT_IDENTIFIER_HASH_KEYS",
    resolve: resolveProcurementIdentifierRings
  }
] as const;

export function checkIdentifierProtectionRingsConfigured(
  env: NodeJS.ProcessEnv = process.env,
  modules: readonly { key: string; status: string }[] = listModules()
): SecurityCheckResult {
  const name =
    "Identifier-protection key rings are valid for every active module that stores protected identifiers (production)";
  const severity: CheckSeverity = "critical";

  if (env.APP_ENV !== "production") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence:
        'APP_ENV is not "production": the identifier-protection rings are not checked here (config:validate still checks any ring that is set).'
    };
  }

  const problems: string[] = [];
  let checked = 0;

  for (const dataset of IDENTIFIER_RING_DATASETS) {
    const registered = modules.find((entry) => entry.key === dataset.moduleKey);

    if (!registered || registered.status !== "active") continue;

    checked += 1;

    const missing =
      (env[dataset.encryptionName] ?? "").trim() === "" &&
      (env[dataset.hashName] ?? "").trim() === "";
    const resolved = dataset.resolve(env);

    if (resolved.ok) continue;

    problems.push(
      missing
        ? `${dataset.moduleKey}: ${dataset.encryptionName} and ${dataset.hashName} are not set, so protected identifiers are refused with 503 IDENTIFIER_PROTECTION_UNCONFIGURED (provide both rings BEFORE deploying release N)`
        : `${dataset.moduleKey}: ${resolved.reason} (the rings are set but unusable, so protected identifiers are refused with 503)`
    );
  }

  if (problems.length > 0) {
    return {
      name,
      severity,
      status: "fail",
      evidence: problems.join("; ") + "."
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence: `The identifier-protection rings of the ${checked} active module(s) that store protected identifiers parse, share no key within a pair, and share no key with the other dataset's pair.`
  };
}

/**
 * The key rings of payout accounts (Issue #959, ADR-0137). Not a third entry of the
 * list above: `hr_payroll` is `experimental` and refused for everybody until its DPIA
 * addendum is recorded (Issue #1449), so missing rings are a failure only from then
 * on. Rings that are set and unusable are a failure at once. Names and the kind of
 * problem only, never key material.
 */
export function checkPayoutAccountRingsConfigured(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name = "Payout account key rings are usable where payroll is on";
  const severity: CheckSeverity = "critical";
  const isSet = [env.HR_PAYOUT_ENCRYPTION_KEYS, env.HR_PAYOUT_HASH_KEYS].some(
    (value) => (value ?? "").trim() !== ""
  );

  if (!isSet && !readPayrollAddendumFromEnv(env).ok) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "Payroll is switched off in this deployment and no payout account key is set; none is needed."
    };
  }

  const resolved = resolvePayoutAccountRings(env);

  return resolved.ok
    ? {
        name,
        severity,
        status: "pass",
        evidence:
          "HR_PAYOUT_ENCRYPTION_KEYS and HR_PAYOUT_HASH_KEYS parse and share no key with each other or with the identifier rings."
      }
    : {
        name,
        severity,
        status: "fail",
        evidence: `${resolved.reason} Adding, revealing and re-keying payout accounts is refused with 503.`
      };
}

// ---------------------------------------------------------------------------
// Ciphertext rows per key id, per ring (warning) — Issue #1098
// ---------------------------------------------------------------------------

type KeyIdCountInput = {
  name: string;
  ringEnv: string;
  rekeyCommand: string;
  /** Replaces the "Run `bun run <rekeyCommand>`" advice when a dataset has no re-key job. */
  remedy?: string;
  /** Said with a pass: what the count of rows cannot see. */
  passNote?: string;
  ring: { ok: true; keys: { id: string }[] } | { ok: false };
  count: typeof countPushAuthSecretsByKeyId;
};

/**
 * Counts ciphertext rows per key id and warns while any row is still under a
 * key that is not the ring's ACTIVE (first) one. That is the precondition the
 * rotation runbook states for removing an old key ("until no row carries it"),
 * and before Issue #1098 it could be neither re-keyed nor observed. Counts and
 * key ids only (a key id is a short label, not key material); never a value.
 */
async function checkCiphertextKeyIdDistribution(
  input: KeyIdCountInput
): Promise<SecurityCheckResult> {
  const severity: CheckSeverity = "warning";
  const { name } = input;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants ORDER BY id
    `) as { id: string }[];
    const totals: Record<string, number> = {};

    for (const tenant of tenants) {
      const counts = await input.count(sql, tenant.id);

      if (typeof counts !== "object" || counts === null) {
        throw new Error(
          `the database circuit breaker is open (tenant ${tenant.id}) — no conclusion can be drawn`
        );
      }

      for (const [keyId, rows] of Object.entries(counts)) {
        totals[keyId] = (totals[keyId] ?? 0) + rows;
      }
    }

    const summary =
      Object.entries(totals)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([keyId, rows]) => `${keyId}=${rows}`)
        .join(", ") || "no ciphertext rows";

    if (!input.ring.ok) {
      return {
        name,
        severity,
        status: Object.keys(totals).length > 0 ? "fail" : "pass",
        evidence:
          Object.keys(totals).length > 0
            ? `${input.ringEnv} is unset or invalid, so the active key cannot be determined. Rows per key id: ${summary}.`
            : "No ciphertext rows; no key ring is needed yet."
      };
    }

    const activeKeyId = input.ring.keys[0]!.id;
    const stale = Object.entries(totals)
      .filter(([keyId]) => keyId !== activeKeyId)
      .reduce((sum, [, rows]) => sum + rows, 0);

    if (stale > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${stale} row(s) are still under a key id other than the active key "${activeKeyId}" (rows per key id: ${summary}). ${input.remedy ?? `Run \`bun run ${input.rekeyCommand}\` (idempotent, resumable);`} an old key in ${input.ringEnv} may be removed only once this reaches zero.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: `Every ciphertext row is under the active key "${activeKeyId}" (rows per key id: ${summary}); no old key in ${input.ringEnv} is still needed.${input.passNote ? ` ${input.passNote}` : ""}`
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not count rows per key id: ${errorMessage(error)}.`
    };
  }
}

export function checkPushAuthSecretKeyIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const ring = resolvePushAuthSecretRing(env);

  return checkCiphertextKeyIdDistribution({
    name: "Push auth-secret ciphertexts are under the active key",
    ringEnv: "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
    rekeyCommand: "push:auth-secret:rekey",
    ring: ring.ok ? ring : { ok: false },
    count: countPushAuthSecretsByKeyId
  });
}

/** Payout accounts of one tenant per key id of the ciphertext or of the hash. Ids and counts only. */
function countPayoutAccountsByKeyId(
  half: "ciphertext" | "hash"
): KeyIdCountInput["count"] {
  return (sql, tenantId) =>
    withTenantOrThrow(
      sql,
      tenantId,
      async (tx) => {
        const rows = (await tx`
          SELECT CASE WHEN ${half === "ciphertext"}
                      THEN split_part(account_ciphertext, ':', 2)
                      ELSE hash_key_id END AS key_id,
                 count(*)::int AS rows
          FROM awcms_hr_payout_accounts
          WHERE tenant_id = ${tenantId}
          GROUP BY 1
        `) as { key_id: string; rows: number }[];

        return Object.fromEntries(rows.map((row) => [row.key_id, row.rows]));
      },
      { workClass: "maintenance" }
    );
}

/**
 * Issue #959. The rotation is a route each tenant calls, so this count over all
 * tenants is what tells an operator that no row needs the old key any more.
 */
export function checkPayoutAccountKeyIds(
  half: "ciphertext" | "hash",
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const resolved = resolvePayoutAccountRings(env);
  const ring =
    resolved.ok &&
    resolved.rings[half === "ciphertext" ? "encryption" : "hash"];

  return checkCiphertextKeyIdDistribution({
    name:
      half === "ciphertext"
        ? "Payout account ciphertexts are under the active key"
        : "Payout account hashes are under the active key",
    ringEnv:
      half === "ciphertext"
        ? "HR_PAYOUT_ENCRYPTION_KEYS"
        : "HR_PAYOUT_HASH_KEYS",
    rekeyCommand: "",
    remedy:
      "Call POST /api/v1/hr-payroll/payout-accounts/rekey in each tenant until nothing remains. It is refused in a suspended tenant and where hr_payroll is disabled, so the old key stays until those are active again and moved. A retained backup made under the old key still needs it;",
    passNote:
      "Rows only: a retained backup made under an old key still needs that key.",
    ring: ring || { ok: false },
    count: countPayoutAccountsByKeyId(half)
  });
}

export function checkTelegramChatKeyIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const ring = resolveTelegramEncryptionRingUnchecked(env);

  return checkCiphertextKeyIdDistribution({
    name: "Telegram chat ciphertexts are under the active key",
    ringEnv: "TELEGRAM_CHAT_ENCRYPTION_KEYS",
    rekeyCommand: "telegram:chat:rekey",
    ring: ring.ok ? ring : { ok: false },
    count: countTelegramChatsByKeyId
  });
}

export type WebsiteEngagementMaterialFindings = {
  /** Encryption key ids whose sample ciphertext does not decrypt. */
  contactUnreadable: string[];
  /** Hash key ids whose sample identifier hash does not recompute. */
  hashMismatch: string[];
  /** Hash key ids of LIVE source tokens that no configured key carries. */
  tokenUnknown: string[];
};

/**
 * #1269 audit M-1: a key id count proves nothing about MATERIAL. `k1` reused
 * for a new key passes an id comparison while every old row stays shut. This
 * decrypts ONE sample per encryption key id and recomputes ONE sample
 * identifier hash per hash key id, per tenant, and reports only key ids.
 */
export async function probeWebsiteEngagementMaterial(
  env: NodeJS.ProcessEnv,
  // Type inferred on purpose: a `name: Bun.SQL` annotation makes
  // db:transaction-swallow:check treat `sql` as a transaction handle file-wide.
  sql = getDatabaseClient()
): Promise<WebsiteEngagementMaterialFindings> {
  const encryption = resolveWebsiteEngagementEncryptionRingUnchecked(env);
  const hash = resolveWebsiteEngagementHashRingUnchecked(env);
  const legacy = resolveWebsiteEngagementLegacyHashKeysUnchecked(env);
  const hashKeys = [
    ...(hash.ok ? hash.keys : []),
    ...(legacy.ok ? legacy.keys : [])
  ];
  const tenants = (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as { id: string }[];
  const contactUnreadable = new Set<string>();
  const hashMismatch = new Set<string>();
  const tokenUnknown = new Set<string>();

  for (const tenant of tenants) {
    const probe = await probeKeyMaterial(
      sql,
      tenant.id,
      encryption.ok ? encryption : null,
      hashKeys
    );

    for (const [keyId, state] of Object.entries(probe.contact)) {
      if (state !== "ok") contactUnreadable.add(keyId);
    }

    for (const [keyId, state] of Object.entries(probe.identifierHash)) {
      if (state === "mismatch") hashMismatch.add(keyId);
    }

    for (const keyId of Object.keys(
      await countSourceTokensByKeyId(sql, tenant.id)
    )) {
      if (!hashKeys.some((key) => key.id === keyId)) tokenUnknown.add(keyId);
    }
  }

  const sorted = (set: Set<string>) => [...set].sort();

  return {
    contactUnreadable: sorted(contactUnreadable),
    hashMismatch: sorted(hashMismatch),
    tokenUnknown: sorted(tokenUnknown)
  };
}

/**
 * Adds the material verdict to an id-distribution result: a finding turns even
 * a `pass` into `fail` (the M-1 case, where every id "matches"). Key ids only.
 */
export async function withMaterialProbe(
  base: SecurityCheckResult,
  verdict: (findings: WebsiteEngagementMaterialFindings) => string | null,
  probe: () => Promise<WebsiteEngagementMaterialFindings>
): Promise<SecurityCheckResult> {
  // A count that already failed to run has nothing to add to.
  if (base.evidence.startsWith("Could not count")) return base;

  try {
    const problem = verdict(await probe());

    return problem
      ? { ...base, status: "fail", evidence: `${problem} ${base.evidence}` }
      : base;
  } catch (error) {
    return {
      ...base,
      status: "fail",
      evidence: `Could not verify key material: ${errorMessage(error)}.`
    };
  }
}

/**
 * Issue #1262: live website source tokens still hashed under a key other than
 * the hash ring's active one, which includes every token still verified only by
 * `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`. There is no re-key job for a token (its
 * secret is not stored): it is re-hashed on its next accepted submission, or
 * moved by rotating it. #1269 M-1: plus a material check (see above).
 */
export async function checkWebsiteEngagementTokenKeyIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const ring = resolveWebsiteEngagementHashRingUnchecked(env);

  const base = await checkCiphertextKeyIdDistribution({
    name: "Website engagement source tokens are under the active hash key",
    ringEnv:
      "WEBSITE_ENGAGEMENT_HASH_KEYS (or WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS)",
    rekeyCommand: "",
    remedy:
      "Each source is re-hashed on its next accepted submission; rotate any source that does not submit (POST /api/v1/website-engagement/sources/{id}/rotate);",
    ring: ring.ok ? ring : { ok: false },
    count: countSourceTokensByKeyId
  });

  return withMaterialProbe(base, websiteEngagementTokenMaterialProblem, () =>
    probeWebsiteEngagementMaterial(env)
  );
}

/**
 * Issue #1663, ADR-0179 sections 3 and 5: no stored email recipient hash may
 * sit on a key id the ring does not carry, and no key id may have been reused
 * for different material. Counts and key ids only. The verdict is
 * `evaluateEmailRecipientHashReadiness` (pure, mutation-tested in
 * `tests/email-recipient-hash-readiness.test.ts`); this gathers what it needs.
 */
export async function checkEmailRecipientHashKeyIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const name = "Email recipient hashes are all under a key id in the ring";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const ring = resolveEmailRecipientRing(env);
    const sql = getDatabaseClient();
    const tenants = (await sql`
      SELECT id FROM awcms_tenants ORDER BY id
    `) as { id: string }[];
    const totals: Record<string, number> = {};
    const mismatched = new Set<string>();

    for (const tenant of tenants) {
      const counts = await countEmailRecipientHashesByKeyId(sql, tenant.id);

      if (typeof counts !== "object" || counts === null) {
        throw new Error(
          `the database circuit breaker is open (tenant ${tenant.id}) — no conclusion can be drawn`
        );
      }

      for (const [keyId, rows] of Object.entries(counts)) {
        totals[keyId] = (totals[keyId] ?? 0) + rows;
      }

      if (ring.ok) {
        for (const keyId of await probeEmailRecipientHashMaterial(
          sql,
          tenant.id,
          ring
        )) {
          mismatched.add(keyId);
        }
      }
    }

    const verdict = evaluateEmailRecipientHashReadiness({
      ring,
      counts: totals,
      mismatchedKeyIds: [...mismatched],
      ringRequired: env.APP_ENV === "production" && env.EMAIL_ENABLED === "true"
    });

    return { name, severity, ...verdict };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not count email recipient hashes per key id: ${errorMessage(error)}.`
    };
  }
}

/** The token check's verdict on the material findings; `null` when sound. */
export function websiteEngagementTokenMaterialProblem(
  findings: WebsiteEngagementMaterialFindings
): string | null {
  const problems: string[] = [];

  if (findings.tokenUnknown.length > 0) {
    problems.push(
      `Live source tokens are under key id(s) ${findings.tokenUnknown.join(", ")} that neither WEBSITE_ENGAGEMENT_HASH_KEYS nor WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS carries: those sources are refused.`
    );
  }

  if (findings.hashMismatch.length > 0) {
    problems.push(
      `A sample hash under key id(s) ${findings.hashMismatch.join(", ")} does not recompute under the configured key of that id: the id was reused for different material, so tokens under it are refused. Restore the original key under its original id and give the new key a NEW id.`
    );
  }

  return problems.length > 0 ? problems.join(" ") : null;
}

/** The contact check's verdict on the material findings; `null` when sound. */
export function websiteEngagementContactMaterialProblem(
  findings: WebsiteEngagementMaterialFindings
): string | null {
  return findings.contactUnreadable.length > 0
    ? `A sample contact ciphertext under key id(s) ${findings.contactUnreadable.join(", ")} does not decrypt under WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS (the key is missing, or its id was reused for different material): those submissions cannot be revealed.`
    : null;
}

/**
 * Issue #1262: submission contact ciphertexts still under a key other than the
 * encryption ring's active one (after the transition: the retired single-ring
 * key). There is deliberately no re-encryption job: a submission is append-only
 * evidence (sql/327 guard), so old rows leave by retention or withdrawal.
 */
export async function checkWebsiteEngagementContactKeyIds(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const ring = resolveWebsiteEngagementEncryptionRingUnchecked(env);

  const base = await checkCiphertextKeyIdDistribution({
    name: "Website engagement contact ciphertexts are under the active key",
    ringEnv: "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS",
    rekeyCommand: "",
    remedy:
      "There is no re-encryption job (a submission is append-only evidence); these rows leave through the retention purge or a withdrawal;",
    ring: ring.ok ? ring : { ok: false },
    count: countSubmissionContactsByKeyId
  });

  return withMaterialProbe(base, websiteEngagementContactMaterialProblem, () =>
    probeWebsiteEngagementMaterial(env)
  );
}

// ---------------------------------------------------------------------------
// telegram_engagement dispatcher role (sql/353, Issue #1156, audit H-2 of #1260)
// ---------------------------------------------------------------------------

export const TELEGRAM_ENGAGEMENT_DISPATCH_ROLE =
  "awcms_telegram_engagement_dispatch";

export const TELEGRAM_ENGAGEMENT_DISPATCH_POLICY =
  "awcms_channel_secrets_telegram_engagement_dispatch";

/**
 * Every column privilege the role holds, exactly (both directions). It holds
 * NO table-level privilege anywhere. Kept in step with `sql/353`, whose header
 * gives the reason for each line.
 */
export const TELEGRAM_ENGAGEMENT_DISPATCH_COLUMN_GRANTS: Record<
  string,
  Partial<Record<"SELECT" | "INSERT" | "UPDATE", string[]>>
> = {
  awcms_tenants: { SELECT: ["id", "status"] },
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "provider",
      "account_kind",
      "external_id",
      "display_name",
      "auth_mode",
      "connection_id",
      "parent_account_id",
      "secret_id",
      "status",
      "status_reason",
      "connected_at",
      "revoked_at",
      "created_at",
      "updated_at",
      "version",
      "deleted_at"
    ]
    // sql/436 (defence in depth): NO direct write on the account and NO
    // grant on awcms_channel_account_health; the health report is the
    // fixed-body definer `awcms_telegram_engagement_report_bot_health`.
  },
  awcms_channel_account_capabilities: {
    SELECT: [
      "tenant_id",
      "account_id",
      "capability",
      "state",
      "evidence_kind",
      "evidence_ref",
      "matrix_version",
      "verified_at",
      "updated_at"
    ]
  },
  awcms_channel_provider_connections: {
    SELECT: ["id", "tenant_id", "grant_state"]
  },
  awcms_channel_secrets: {
    SELECT: ["id", "tenant_id", "purpose", "ciphertext"]
  },
  awcms_telegram_engagement_endpoints: {
    SELECT: [
      "id",
      "tenant_id",
      "account_id",
      "secret_id",
      "state",
      "provider_action",
      "connector_attempts",
      "next_attempt_at",
      "connector_lease_until",
      "daily_send_ceiling",
      "breaker_open_until",
      "consecutive_failures"
    ],
    UPDATE: [
      "state",
      "provider_action",
      "connector_attempts",
      "next_attempt_at",
      "connector_lease_until",
      "last_error_code",
      "verified_bot_id",
      "bot_username",
      "verified_at",
      "activated_at",
      "consecutive_failures",
      "breaker_open_until",
      "updated_at"
    ]
  },
  awcms_telegram_engagement_contacts: {
    SELECT: [
      "id",
      "tenant_id",
      "account_id",
      "state",
      "chat_ciphertext",
      "version"
    ],
    UPDATE: ["state", "blocked_at", "version", "updated_at"]
  },
  awcms_telegram_engagement_consents: {
    SELECT: [
      "id",
      "tenant_id",
      "contact_id",
      "purpose",
      "action",
      "method",
      "evidence_seq"
    ],
    INSERT: [
      "tenant_id",
      "contact_id",
      "purpose",
      "action",
      "notice_version",
      "update_id",
      "method",
      "occurred_at",
      "recorded_by"
    ]
  },
  awcms_telegram_engagement_messages: {
    SELECT: [
      "id",
      "tenant_id",
      "account_id",
      "contact_id",
      "purpose",
      "kind",
      "prompt_purpose",
      "prompt_notice_version",
      "attempts",
      "lease_token",
      "lease_until",
      "status",
      "next_attempt_at",
      "created_at",
      "expires_at",
      "text_ciphertext",
      "sent_at"
    ],
    UPDATE: [
      "status",
      "attempts",
      "lease_until",
      "lease_token",
      "provider_message_id",
      "failure_code",
      "text_ciphertext",
      "next_attempt_at",
      "sent_at",
      "finalized_at",
      "updated_at"
    ]
  },
  awcms_domain_events: {
    SELECT: ["id", "event_sequence"],
    INSERT: [
      "tenant_id",
      "event_type",
      "event_version",
      "aggregate_type",
      "aggregate_id",
      "aggregate_version",
      "order_key",
      "correlation_id",
      "causation_id",
      "producer_module",
      "schema_ref",
      "actor_tenant_user_id",
      "actor_profile_id",
      "payload",
      "occurred_at"
    ]
  }
  // sql/374 (the #1271 audit, M1): the delivery grants were REVOKED.
};

export type PinnedRolePolicy = {
  table: string;
  name: string;
  /** `pg_policy.polcmd`: r SELECT, a INSERT, w UPDATE, d DELETE, * ALL. */
  cmd: "r" | "a" | "w" | "d" | "*";
  /** Normalised USING (`null` when the policy has none). */
  using: string | null;
  /** Normalised WITH CHECK (`null` when the policy has none). */
  check: string | null;
};

/**
 * EVERY policy that names `awcms_telegram_engagement_dispatch`, exactly
 * (audits M-A and M-B of PR #1260). All RESTRICTIVE, all `TO` that role only.
 * Changing any of them means changing THIS list in the same reviewed change;
 * an extra policy naming the role is a finding too.
 */
export const TELEGRAM_ENGAGEMENT_DISPATCH_POLICIES: readonly PinnedRolePolicy[] =
  [
    {
      table: "awcms_channel_secrets",
      name: "awcms_channel_secrets_telegram_engagement_dispatch",
      cmd: "r",
      using:
        "(((purpose='bot_token')and(exists(select1from(awcms_channel_accountsajoinawcms_telegram_engagement_endpointseon(((e.tenant_id=a.tenant_id)and(e.account_id=a.id))))where((a.tenant_id=awcms_channel_secrets.tenant_id)and(a.secret_id=awcms_channel_secrets.id)and(a.provider='telegram')and(a.account_kind='bot')and(a.auth_mode='bot_token')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded']))and((e.state<>'revoked')or(e.provider_action='delete'))))))or((purpose='webhook_signing_secret')and(exists(select1from(awcms_telegram_engagement_endpointsejoinawcms_channel_accountsaon(((a.tenant_id=e.tenant_id)and(a.id=e.account_id))))where((e.tenant_id=awcms_channel_secrets.tenant_id)and(e.secret_id=awcms_channel_secrets.id)and(e.state<>'revoked')and(a.provider='telegram')and(a.account_kind='bot')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded'])))))))",
      check: null
    },
    {
      table: "awcms_telegram_engagement_consents",
      name: "awcms_telegram_engagement_consents_dispatch_insert",
      cmd: "a",
      using: null,
      check: "((action='opt_out')and(method='provider_forbidden'))"
    },
    {
      table: "awcms_telegram_engagement_contacts",
      name: "awcms_telegram_engagement_contacts_dispatch_update",
      cmd: "w",
      using: "(state='started')",
      check: "(state='blocked')"
    },
    {
      table: "awcms_domain_events",
      name: "awcms_domain_events_telegram_engagement_dispatch_insert",
      cmd: "a",
      using: null,
      check:
        "((producer_module='telegram_engagement')and(event_type='awcms.telegram_engagement.consent.changed'))"
    },
    {
      // sql/374 (the #1271 audit, M1): the role reads back only its own event;
      // its delivery INSERT (bound only by the delivery's own event_type) is gone.
      table: "awcms_domain_events",
      name: "awcms_domain_events_tge_dispatch_select",
      cmd: "r",
      using:
        "((producer_module='telegram_engagement')and(event_type='awcms.telegram_engagement.consent.changed'))",
      check: null
    }
  ];

/** sql/436: the NOLOGIN, memberless owner of the Telegram dispatcher's health report. */
export const TELEGRAM_HEALTH_REPORT_ROLE =
  "awcms_telegram_engagement_health_report";

export const TELEGRAM_HEALTH_REPORT_COLUMN_GRANTS: typeof WORKER_COLUMN_GRANTS =
  {
    awcms_channel_accounts: {
      SELECT: [
        "tenant_id",
        "id",
        "provider",
        "account_kind",
        "status",
        "deleted_at",
        "connected_at",
        "version"
      ],
      UPDATE: [
        "status",
        "status_reason",
        "connected_at",
        "updated_at",
        "version"
      ]
    },
    awcms_channel_account_health: {
      SELECT: [
        "tenant_id",
        "account_id",
        "state",
        "reason_code",
        "checked_at",
        "token_expires_at",
        "quota_remaining",
        "quota_limit"
      ],
      INSERT: [
        "tenant_id",
        "account_id",
        "state",
        "reason_code",
        "checked_at",
        "token_expires_at",
        "quota_remaining",
        "quota_limit"
      ],
      UPDATE: [
        "state",
        "reason_code",
        "checked_at",
        "token_expires_at",
        "quota_remaining",
        "quota_limit",
        "updated_at"
      ]
    }
  };

/** sql/436: the one account/health write of the Telegram dispatcher, pinned exactly. */
export const TELEGRAM_DISPATCH_DEFINER_FUNCTIONS: readonly PinnedDefinerFunction[] =
  [
    {
      signature: "awcms_telegram_engagement_report_bot_health(uuid,uuid,text)",
      owner: TELEGRAM_HEALTH_REPORT_ROLE,
      executors: [TELEGRAM_ENGAGEMENT_DISPATCH_ROLE],
      volatility: "v",
      body: "DECLARE v_status text; v_result text; v_constraint text; BEGIN IF p_tenant_id IS NULL OR p_account_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_telegram_engagement_report_bot_health: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_verdict IS NULL OR p_verdict NOT IN ('OK', 'TOKEN_REJECTED', 'BOT_IDENTITY_MISMATCH') THEN RAISE EXCEPTION 'awcms_telegram_engagement_report_bot_health: unknown verdict' USING ERRCODE = '22023'; END IF; SELECT a.status INTO v_status FROM awcms_channel_accounts AS a WHERE a.tenant_id = p_tenant_id AND a.id = p_account_id AND a.provider = 'telegram' AND a.account_kind = 'bot' AND a.deleted_at IS NULL FOR UPDATE; IF NOT FOUND THEN RETURN 'NOT_A_BOT'; END IF; IF p_verdict = 'OK' THEN IF v_status IN ('pending', 'degraded') THEN BEGIN UPDATE awcms_channel_accounts SET status = 'connected', status_reason = NULL, connected_at = COALESCE(connected_at, now()), updated_at = now(), version = version + 1 WHERE tenant_id = p_tenant_id AND id = p_account_id AND status IN ('pending', 'degraded') AND deleted_at IS NULL; v_result := 'CONNECTED'; EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME; IF v_constraint IS DISTINCT FROM 'awcms_channel_accounts_live_external_key' THEN RAISE; END IF; v_result := 'LOST'; END; ELSIF v_status = 'connected' THEN v_result := 'UNCHANGED'; ELSE v_result := 'INACTIVE'; END IF; ELSIF v_status = 'connected' THEN UPDATE awcms_channel_accounts SET status = 'degraded', status_reason = p_verdict, updated_at = now(), version = version + 1 WHERE tenant_id = p_tenant_id AND id = p_account_id AND status = 'connected' AND deleted_at IS NULL; v_result := 'DEGRADED'; ELSE v_result := 'UNCHANGED'; END IF; INSERT INTO awcms_channel_account_health (tenant_id, account_id, state, reason_code, checked_at, token_expires_at, quota_remaining, quota_limit) VALUES (p_tenant_id, p_account_id, CASE WHEN p_verdict = 'OK' AND v_result <> 'LOST' THEN 'ok' ELSE 'failing' END, CASE WHEN v_result = 'LOST' THEN 'ACCOUNT_ALREADY_REGISTERED' WHEN p_verdict = 'OK' THEN NULL ELSE p_verdict END, now(), NULL, NULL, NULL) ON CONFLICT (tenant_id, account_id) DO UPDATE SET state = EXCLUDED.state, reason_code = EXCLUDED.reason_code, checked_at = EXCLUDED.checked_at, token_expires_at = EXCLUDED.token_expires_at, quota_remaining = EXCLUDED.quota_remaining, quota_limit = EXCLUDED.quota_limit, updated_at = now(); RETURN v_result; END;"
    }
  ];

/** sql/436: the dispatch role's contact `version` is always OLD + 1. */
export const TELEGRAM_DISPATCH_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: "awcms_telegram_engagement_contacts",
    trigger: "awcms_telegram_engagement_contacts_dispatch_version",
    fn: "awcms_telegram_engagement_contacts_dispatch_version",
    events: "update",
    body: "BEGIN IF current_user = 'awcms_telegram_engagement_dispatch' THEN NEW.version := OLD.version + 1; END IF; RETURN NEW; END;"
  }
];

/**
 * Issue #1937: every `PinnedTrigger` family this file declares, in one place.
 *
 * The families are defined next to the roles and migrations they belong to,
 * which is right, but it meant the suites that exercise the pins carried their
 * own hand-written list — and a family added without being added to that list
 * was simply never exercised. `tests/security-readiness-trigger-pin-shapes.test.ts`
 * compares this record with the `readonly PinnedTrigger[]` exports the source
 * declares, so a family missing from it is a failing test rather than a quiet
 * gap.
 */
export const EVERY_PINNED_TRIGGER_FAMILY: Readonly<
  Record<string, readonly PinnedTrigger[]>
> = {
  HISTORY_ARCHIVE_MARK_TRIGGERS,
  CHANNEL_CONNECTION_PURPOSE_TRIGGERS,
  CHANNEL_AUTHORIZATION_END_TRIGGERS,
  CHANNEL_CONNECTION_SUBJECT_SET_ONCE_TRIGGERS,
  COMMENTS_REPORTS_RETENTION_TRIGGERS,
  CRM_FOLLOW_UP_RETENTION_TRIGGERS,
  CRM_FOLLOW_UP_STAFF_TASK_TRIGGERS,
  CRM_LEAD_RELATIONSHIP_END_TRIGGERS,
  DEACTIVATION_CLOCK_TRIGGERS,
  DOMAIN_EVENTS_RETENTION_TRIGGERS,
  EMAIL_PROVIDER_EVENT_TRIGGERS,
  EMAIL_TEST_RECIPIENT_TRIGGERS,
  EMAIL_WORKER_GUARD_TRIGGERS,
  ENGAGEMENT_SUBMISSION_TRIGGERS,
  INBOX_WORKER_WRITE_TRIGGERS,
  LEGAL_HOLD_GUARD_TRIGGERS,
  MEDIA_REGISTRY_RETENTION_TRIGGERS,
  OMES_ENROLLMENT_SCHEME_TRIGGERS,
  PROCESSING_RESTRICTION_TRIGGERS,
  REPORTING_EXPORT_RUNS_EXPIRY_TRIGGERS,
  SOCIAL_DISPATCH_TRIGGERS,
  SOCIAL_TERMINAL_STAMP_TRIGGERS,
  SOCIAL_TOKEN_INSERT_TRIGGERS,
  SOCIAL_TOKEN_TRIGGERS,
  SYNC_CONFLICTS_RESOLVE_TRIGGERS,
  TELEGRAM_DISPATCH_TRIGGERS,
  VISITOR_SESSIONS_RETENTION_TRIGGERS,
  WHATSAPP_META_AUDIT_TRIGGERS
};

/**
 * The customer Telegram dispatcher's role holds no table-level privilege, the
 * column privileges pinned above exactly, is neither SUPERUSER nor BYPASSRLS,
 * and its view of `awcms_channel_secrets` is bounded by the RESTRICTIVE policy
 * `awcms_channel_secrets_telegram_engagement_dispatch` (customer bot tokens and
 * webhook seeds of live bots only). The column grant on `ciphertext` is
 * column-wide, so that policy IS the boundary: dropping or widening it fails
 * here (audit H-2 of PR #1260).
 */
export async function checkTelegramEngagementDispatchRole(options?: {
  columns?: typeof TELEGRAM_ENGAGEMENT_DISPATCH_COLUMN_GRANTS;
  policies?: readonly PinnedRolePolicy[];
}): Promise<SecurityCheckResult> {
  const name =
    "Customer Telegram dispatcher role sees only customer bot credentials";
  const severity: CheckSeverity = "critical";
  const role = TELEGRAM_ENGAGEMENT_DISPATCH_ROLE;
  const columns =
    options?.columns ?? TELEGRAM_ENGAGEMENT_DISPATCH_COLUMN_GRANTS;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];
    const roleRows = (await sql`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ${role}
    `) as { rolsuper: boolean; rolbypassrls: boolean }[];

    if (roleRows.length === 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${role} does not exist: sql/353 has not been applied, and telegram-engagement:dispatch has no least-privilege role to connect as.`
      };
    }

    if (roleRows[0]!.rolsuper || roleRows[0]!.rolbypassrls) {
      findings.push(
        `${role} is SUPERUSER or BYPASSRLS (every policy is bypassed)`
      );
    }

    const tableGrants = (await sql`
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
        AND (
          has_table_privilege(${role}, c.oid, 'SELECT')
          OR has_table_privilege(${role}, c.oid, 'INSERT')
          OR has_table_privilege(${role}, c.oid, 'UPDATE')
          OR has_table_privilege(${role}, c.oid, 'DELETE')
        )
      ORDER BY c.relname
    `) as { relname: string }[];

    for (const row of tableGrants) {
      findings.push(
        `${role} holds a TABLE-level privilege on ${row.relname} (only pinned column grants are allowed)`
      );
    }

    for (const privilege of ["SELECT", "INSERT", "UPDATE"] as const) {
      const heldRows = (await sql`
        SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
          AND n.nspname = current_schema()
          AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(${role}, c.oid, a.attnum, ${privilege})
        ORDER BY c.relname, a.attname
      `) as { table_name: string; column_name: string }[];
      const held = new Map<string, string[]>();

      for (const row of heldRows) {
        held.set(row.table_name, [
          ...(held.get(row.table_name) ?? []),
          row.column_name
        ]);
      }

      for (const table of new Set([...Object.keys(columns), ...held.keys()])) {
        const expected = columns[table]?.[privilege] ?? [];
        const actual = held.get(table) ?? [];
        const extra = actual.filter((column) => !expected.includes(column));
        const missing = expected.filter((column) => !actual.includes(column));

        if (extra.length > 0) {
          findings.push(
            `${role} over-granted: ${privilege} on ${table}(${extra.join(", ")})`
          );
        }
        if (missing.length > 0) {
          findings.push(
            `${role} under-granted: ${privilege} on ${table}(${missing.join(", ")})`
          );
        }
      }
    }

    // Every policy naming the role, compared EXACTLY with the pins (audit M-A:
    // a substring check let 9 of 11 widening mutations through).
    const policyRows = (await sql`
      SELECT c.relname AS table_name, p.polname AS name, p.polcmd::text AS cmd,
             p.polpermissive AS permissive,
             p.polroles = ARRAY[to_regrole(${role})::oid] AS only_role,
             pg_get_expr(p.polqual, p.polrelid) AS using_expr,
             pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      WHERE to_regrole(${role})::oid = ANY (p.polroles)
    `) as {
      table_name: string;
      name: string;
      cmd: string;
      permissive: boolean;
      only_role: boolean;
      using_expr: string | null;
      check_expr: string | null;
    }[];
    const pinnedKeys = new Set(
      (options?.policies ?? TELEGRAM_ENGAGEMENT_DISPATCH_POLICIES).map(
        (pin) => `${pin.table}.${pin.name}`
      )
    );

    for (const pin of options?.policies ??
      TELEGRAM_ENGAGEMENT_DISPATCH_POLICIES) {
      const row = policyRows.find(
        (candidate) =>
          candidate.table_name === pin.table && candidate.name === pin.name
      );

      if (!row) {
        findings.push(
          `${pin.table} restrictive policy ${pin.name} (TO ${role}) is missing`
        );
        continue;
      }

      const usingNow =
        row.using_expr === null
          ? null
          : normalizeWorkerPolicyExpression(row.using_expr);
      const checkNow =
        row.check_expr === null
          ? null
          : normalizeWorkerPolicyExpression(row.check_expr);

      if (
        row.permissive ||
        !row.only_role ||
        row.cmd !== pin.cmd ||
        usingNow !== pin.using ||
        checkNow !== pin.check
      ) {
        findings.push(
          `${pin.table} policy ${pin.name} differs from its pin (${row.permissive ? "PERMISSIVE" : "restrictive"}, command ${row.cmd}, ${row.only_role ? "this role only" : "other roles too"}${usingNow !== pin.using ? ", USING changed" : ""}${checkNow !== pin.check ? ", WITH CHECK changed" : ""})`
        );
      }
    }

    for (const row of policyRows) {
      if (!pinnedKeys.has(`${row.table_name}.${row.name}`)) {
        findings.push(
          `${row.table_name} policy ${row.name} names ${role} and is not a reviewed pin`
        );
      }
    }

    // The #1145 credential-path review, MEDIUM-2 (same helper as the social
    // dispatcher): a member of no role, and no unlisted member.
    findings.push(...(await findDedicatedRoleMembershipFindings(sql, role)));
    // sql/437: the role's own session timeouts.
    findings.push(...(await findDedicatedRoleTimeoutFindings(sql, role)));

    // sql/436: the health report definer and the contact version trigger,
    // pinned exactly; and the closure of definer functions the role can reach
    // (directly, through PUBLIC or a membership) is exactly the reviewed one.
    for (const pin of TELEGRAM_DISPATCH_DEFINER_FUNCTIONS) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of TELEGRAM_DISPATCH_TRIGGERS) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    const reviewedTelegramFunctions = new Set(
      TELEGRAM_DISPATCH_DEFINER_FUNCTIONS.map((pin) => pin.signature)
    );
    const reachableTelegram = (await sql`
      SELECT p.oid::regprocedure::text AS signature,
             pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p
      WHERE p.proowner = to_regrole(${TELEGRAM_HEALTH_REPORT_ROLE})::oid
         OR (p.prosecdef
             AND has_function_privilege(${role}, p.oid, 'EXECUTE'))
      ORDER BY 1
    `) as { signature: string; owner: string }[];

    for (const row of reachableTelegram) {
      if (!reviewedTelegramFunctions.has(row.signature)) {
        findings.push(
          `function ${row.signature} (owner ${row.owner}) is reachable by ${role} or owned by ${TELEGRAM_HEALTH_REPORT_ROLE} and is not a reviewed pin`
        );
      }
    }

    // ...and what the policies DO, as the role, in a rolled-back transaction.
    const probe = await probeTelegramEngagementDispatchRole(sql);

    if (probe !== null) findings.push(...probe);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${role} holds no table-level privilege, exactly its pinned column grants on ${Object.keys(columns).length} table(s), exactly its ${TELEGRAM_ENGAGEMENT_DISPATCH_POLICIES.length} pinned restrictive policies (secret view, contact/consent/outbox writes; the account and its health only through the sql/436 definer), its session timeouts, no role membership, and a rolled-back probe as the role confirms what they allow and refuse.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify ${role}: ${error instanceof Error ? error.message : "unknown error"}`
    };
  }
}

/**
 * sql/940 (Issue #1843): the AUTONOMOUS 90-day anonymisation of profiles and
 * identifiers no account owns. Both functions and the six RESTRICTIVE floors
 * are pinned exactly, the owner role is held to its reviewed column privileges
 * (and no other policy may name it), the referrer registry is checked against
 * the catalogue, and the whole behaviour (89 versus 91 days, an account's
 * profile, a live referrer, a legal hold, the floors AS the owner role) is
 * PROBED in a rolled-back transaction, with a positive control.
 *
 * A check of its own (not folded into `checkWorkerSetupRoleGrants`): the probe
 * seeds and rolls back a throwaway tenant, which is far slower than the grant
 * matrices that function pins, and that function is called many times by its
 * own tests.
 */
export async function checkRetainedProfileAnonymization(): Promise<SecurityCheckResult> {
  const name =
    "Autonomous profile anonymisation is the reviewed definer pair, floored in the database, and behaves as probed";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of RETAINED_PROFILE_FUNCTIONS) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of RETAINED_PROFILE_FLOOR_POLICIES) {
      const finding = await pinPolicyExpression(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await checkProfileAnonymizerPrivileges(sql)));

    const probe = await probeRetainedProfileAnonymization(sql);

    if (probe.finding) findings.push(probe.finding);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `awcms_anonymize_retained_profiles and awcms_retained_profile_eligible match their reviewed bodies, the eight RESTRICTIVE floors match their exact expressions, ${PROFILE_ANONYMIZER_ROLE} holds exactly its pinned column grants and no other policy, and ${probe.ran ? "the rolled-back behaviour probe passed" : "the behaviour probe was skipped (the checking connection is not a superuser)"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the retained-profile anonymisation: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/980-sql/982 (Issue #1682): the AUTONOMOUS retention sweep of leads, as a
 * check of its OWN. It is deliberately NOT inside `checkWorkerSetupRoleGrants`
 * (or any check a test calls repeatedly): its rolled-back probe seeds a tenant
 * and runs the sweep, which costs seconds. The three functions and the count
 * function are pinned exactly, the eighteen RESTRICTIVE floors to their
 * canonical expressions, the owner role to its reviewed column privileges, to
 * the lead referrer registry and to the tenant-isolation-only PERMISSIVE
 * policies, and the whole behaviour is PROBED in a rolled-back transaction with
 * a positive control.
 */
/**
 * sql/720 and sql/945 (Issue #1674): the two lead intake writers (website form,
 * inbound message) as a check of their OWN (each rolled-back probe seeds a tenant
 * and calls its function). Both functions are pinned exactly, the six
 * RESTRICTIVE floors to their canonical expressions (shared by the two, so they
 * name both source kinds), the owner role to its reviewed column privileges, and
 * the whole behaviour is PROBED with positive controls.
 */
export async function checkCrmLeadWebsiteIntake(
  database?: Bun.SQL
): Promise<SecurityCheckResult> {
  const name =
    "Lead intake writers (website form, inbound message): pinned functions, floors and owner-role privileges, behaviour probed";
  const severity: CheckSeverity = "critical";

  try {
    if (!database && !process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = database ?? getDatabaseClient();
    const findings: string[] = [];
    const finding = await pinDefinerFunction(sql, {
      ...CRM_LEAD_INTAKE_FUNCTION,
      executors: [WORKER_ROLE]
    });

    if (finding) findings.push(finding);

    const inbound = await pinDefinerFunction(sql, {
      ...CRM_LEAD_INBOUND_INTAKE_FUNCTION,
      executors: [WORKER_ROLE]
    });

    if (inbound) findings.push(inbound);

    const guard = await pinDefinerFunction(sql, {
      ...CRM_LEAD_CONSISTENCY_FUNCTION,
      executors: []
    });

    if (guard) findings.push(guard);

    const stamp = await pinTriggerFunction(
      sql,
      CRM_LEAD_INTAKE_RULES_ENABLED_AT_TRIGGER
    );

    if (stamp) findings.push(stamp);

    findings.push(...(await checkCrmLeadConsistencyRole(sql)));
    findings.push(
      ...(await checkCrmLeadIntakeRuleChecks(sql, normalizePolicyExpression))
    );

    for (const pin of [
      ...CRM_LEAD_INTAKER_FLOOR_POLICIES,
      ...CRM_LEAD_INBOUND_INTAKER_FLOOR_POLICIES
    ]) {
      const policy = await pinPolicyExpression(sql, pin);

      if (policy) findings.push(policy);
    }

    findings.push(
      ...(await checkCrmLeadIntakerPrivileges(sql, normalizePolicyExpression))
    );

    const probe = await probeCrmLeadWebsiteIntake(sql);

    if (probe.finding) findings.push(probe.finding);

    const inboundProbe = await probeCrmLeadInboundIntake(sql);

    if (inboundProbe.finding) findings.push(inboundProbe.finding);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `awcms_crm_lead_website_intake, awcms_crm_lead_inbound_intake and ${CRM_LEAD_INTAKER_FLOOR_POLICIES.length + CRM_LEAD_INBOUND_INTAKER_FLOOR_POLICIES.length} floors match their pins, ${CRM_LEAD_INTAKER_ROLE} and ${CRM_LEAD_INBOUND_INTAKER_ROLE} hold exactly their reviewed privileges, ${WORKER_ROLE} holds EXECUTE only${probe.ran && inboundProbe.ran ? ", and the behaviour probes passed (function outcomes, worker and owner-role denials, positive controls)" : "; the behaviour probes were skipped (the connection is not a superuser)"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the website intake writer: ${errorMessage(error)}.`
    };
  }
}

/** sql/950 (Issue #2098): the owner of the two functions of the sliced stock-ledger reconciliation. */
export const INVENTORY_RECONCILER_ROLE = "awcms_inventory_reconciler";

/**
 * sql/950: the picker (read only, STABLE, one uuid) and the proof of one
 * location (VOLATILE: it stores the verdict). Both are executable by the worker
 * alone and owned by the NOLOGIN role. The proof RETURNS scalar counts, a flag
 * and clocks only (never an item reference or a quantity), so these pins are
 * what keeps the worker from reading ledger data through a dry run.
 */
export const INVENTORY_RECONCILE_FUNCTIONS: readonly PinnedDefinerFunction[] = [
  {
    signature: "awcms_inventory_reconcile_pick_location(uuid,uuid[])",
    owner: INVENTORY_RECONCILER_ROLE,
    executors: [WORKER_ROLE],
    returns: "uuid",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_location uuid; BEGIN -- Only the tenant the calling session is scoped to. RLS would return nothing -- for any other, but a silent null reads as \"nothing left to do\": refuse loudly. IF p_tenant_id IS NULL OR v_context IS NULL OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN RAISE EXCEPTION 'awcms_inventory_reconcile_pick_location: the tenant argument must match the session tenant context' USING ERRCODE = '42501'; END IF; -- The skip list is the run's own attempted ids; a bound keeps the argument -- from being a way to ship an arbitrary array into the function. IF coalesce(cardinality(p_skip_location_ids), 0) > 5000 THEN RAISE EXCEPTION 'awcms_inventory_reconcile_pick_location: the skip list is limited to 5000 ids' USING ERRCODE = '22023'; END IF; SELECT l.id INTO v_location FROM awcms_inventory_locations l LEFT JOIN awcms_inventory_reconciliation_verdicts v ON v.tenant_id = l.tenant_id AND v.location_id = l.id WHERE l.tenant_id = p_tenant_id AND (p_skip_location_ids IS NULL OR NOT (l.id = ANY (p_skip_location_ids))) ORDER BY v.checked_at ASC NULLS FIRST, l.id LIMIT 1; RETURN v_location; END;"
  },
  {
    signature: "awcms_inventory_reconcile_location(uuid,uuid,boolean)",
    owner: INVENTORY_RECONCILER_ROLE,
    executors: [WORKER_ROLE],
    volatility: "v",
    returns: "set",
    body:
      "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_started timestamptz := clock_timestamp(); v_drift integer; v_drift_keys jsonb; v_keys integer; v_negative integer; v_duration integer; v_checked timestamptz; v_recorded boolean := false; BEGIN IF p_tenant_id IS NULL OR v_context IS NULL OR p_tenant_id IS DISTINCT FROM v_context::uuid THEN RAISE EXCEPTION 'awcms_inventory_reconcile_location: the tenant argument must match the session tenant context' USING ERRCODE = '42501'; END IF; IF p_location_id IS NULL OR p_record IS NULL THEN RAISE EXCEPTION 'awcms_inventory_reconcile_location: the location and the record flag are required' USING ERRCODE = '22023'; END IF; PERFORM 1 FROM awcms_inventory_locations l WHERE l.tenant_id = p_tenant_id AND l.id = p_location_id; IF NOT FOUND THEN RAISE EXCEPTION 'awcms_inventory_reconcile_location: no such stock location for this tenant' USING ERRCODE = 'P0002'; END IF; -- Drift: one statement, so balances and movements are read in ONE snapshot. -- `location_id` is pinned by equality (never `$1 IS NULL OR ...`), which is -- what lets the planner use `awcms_inventory_movements_item_idx` as an -- index-only GroupAggregate in key order instead of a seq scan plus a -- spilling sort. LIMIT 501 bounds the OUTPUT; the work is the location's rows. WITH ledger AS ( SELECT m.item_type, m.item_ref, SUM(m.quantity_delta) AS on_hand, count(*) AS movement_count FROM awcms_inventory_movements m WHERE m.tenant_id = p_tenant_id AND m.location_id = p_location_id GROUP BY m.item_type, m.item_ref ), stored AS ( SELECT b.item_type, b.item_ref, b.on_hand, b.movement_count FROM awcms_inventory_balances b WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id ), drift AS ( SELECT COALESCE(l.item_type, s.item_type) AS item_type, COALESCE(l.item_ref, s.item_ref) AS item_ref, COALESCE(l.on_hand, 0) AS ledger_on_hand, COALESCE(l.movement_count, 0) AS ledger_movement_count, s.on_hand AS balance_on_hand, s.movement_count AS balance_movement_count FROM ledger l FULL OUTER JOIN stored s ON s.item_type = l.item_type AND s.item_ref = l.item_ref WHERE s.item_ref IS NULL OR COALESCE(l.on_hand, 0) <> s.on_hand OR COALESCE(l.movement_count, 0) <> s.movement_count ORDER BY 1, 2 LIMIT 501 ), numbered AS ( SELECT d.*, row_number() OVER (ORDER BY d.item_type, d.item_ref) AS n FROM drift d ) SELECT count(*)::integer, COALESCE( jsonb_agg( jsonb_build_object( 'itemType', n.item_type, 'itemRef', n.item_ref, 'ledgerOnHand', n.ledger_on_hand::text, 'ledgerMovementCount', n.ledger_movement_count, 'balanceOnHand', n.balance_on_hand::text, 'balanceMovementCount', n.balance_movement_count ) ORDER BY n.n ) FILTER (WHERE n.n <= 25), '[]'::jsonb ) INTO v_drift, v_drift_keys FROM numbered n; SELECT count(*)::integer INTO v_keys FROM ( SELECT m.item_type, m.item_ref FROM awcms_inventory_movements m WHERE m.tenant_id = p_tenant_id AND m.location_id = p_location_id UNION SELECT b.item_type, b.item_ref FROM awcms_inventory_balances b WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id ) k; SELECT count(*)::integer INTO v_negative FROM awcms_inventory_balances b JOIN awcms_inventory_locations l ON l.tenant_id = b.tenant_id AND l.id = b.location_id WHERE b.tenant_id = p_tenant_id AND b.location_id = p_location_id AND b.on_hand < 0 AND COALESCE( l.negative_stock_policy, (SELECT s.default_negative_stock_policy FROM awcms_inventory_settings s WHERE s.tenant_id = b.tenant_id), 'forbid' ) = 'forbid'; v_duration := greatest( 0, round(extract(epoch FROM clock_timestamp() - v_started) * 1000) )::integer; IF p_record THEN INSERT INTO " +
      // Split so the table-write scanner does not count this pinned function
      // body (a string compared with pg_proc) as a tooling writer of the table.
      "awcms_inventory_reconciliation_verdicts AS v (tenant_id, location_id, checked_keys, drift_count, drift_truncated, drift_keys, negative_under_forbid, duration_ms, checked_at) VALUES (p_tenant_id, p_location_id, v_keys, least(v_drift, 500), v_drift > 500, v_drift_keys, v_negative, v_duration, v_started) ON CONFLICT (tenant_id, location_id) DO UPDATE SET checked_keys = EXCLUDED.checked_keys, drift_count = EXCLUDED.drift_count, drift_truncated = EXCLUDED.drift_truncated, drift_keys = EXCLUDED.drift_keys, negative_under_forbid = EXCLUDED.negative_under_forbid, duration_ms = EXCLUDED.duration_ms, checked_at = EXCLUDED.checked_at -- Never replace a newer verdict with an older one (two overlapping runs, a -- retried call): the proof that STARTED later wins. A skipped update -- returns no row. WHERE v.checked_at <= EXCLUDED.checked_at RETURNING v.checked_at INTO v_checked; v_recorded := FOUND; IF NOT v_recorded THEN SELECT v.checked_at INTO v_checked FROM awcms_inventory_reconciliation_verdicts v WHERE v.tenant_id = p_tenant_id AND v.location_id = p_location_id; END IF; ELSE v_checked := v_started; END IF; r_location_id := p_location_id; r_checked_keys := v_keys; r_drift_count := least(v_drift, 500); r_drift_truncated := v_drift > 500; r_negative_under_forbid := v_negative; r_duration_ms := v_duration; r_checked_at := v_checked; r_recorded := v_recorded; RETURN NEXT; END;"
  }
];

/**
 * sql/950: EXACTLY what `awcms_inventory_reconciler` may touch. Only the five
 * columns of the ledger the proof sums and groups by, six of the balances, the
 * policy columns it resolves, and a column-scoped verdict table: not a unit, an
 * actor, a note, a source identity or a movement type. Widening any of it turns
 * `security:readiness` red.
 */
export const INVENTORY_RECONCILER_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Readonly<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
  awcms_inventory_movements: {
    SELECT: [
      "item_ref",
      "item_type",
      "location_id",
      "quantity_delta",
      "tenant_id"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_inventory_balances: {
    SELECT: [
      "item_ref",
      "item_type",
      "location_id",
      "movement_count",
      "on_hand",
      "tenant_id"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_inventory_locations: {
    SELECT: ["id", "negative_stock_policy", "tenant_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_inventory_settings: {
    SELECT: ["default_negative_stock_policy", "tenant_id"],
    INSERT: [],
    UPDATE: []
  },
  awcms_inventory_reconciliation_verdicts: {
    SELECT: [
      "checked_at",
      "checked_keys",
      "drift_count",
      "drift_keys",
      "drift_truncated",
      "duration_ms",
      "location_id",
      "negative_under_forbid",
      "tenant_id"
    ],
    INSERT: [
      "checked_at",
      "checked_keys",
      "drift_count",
      "drift_keys",
      "drift_truncated",
      "duration_ms",
      "location_id",
      "negative_under_forbid",
      "tenant_id"
    ],
    UPDATE: [
      "checked_at",
      "checked_keys",
      "drift_count",
      "drift_keys",
      "drift_truncated",
      "duration_ms",
      "negative_under_forbid"
    ]
  }
};

/**
 * Findings for sql/950: the role holds no table-level privilege and exactly the
 * pinned column privileges, and `awcms_worker` holds NO privilege of any kind on
 * the ledger, the balances or the verdict table (it reaches them only through
 * the two pinned functions).
 */
export async function checkInventoryReconcilerPrivileges(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const held = await readColumnGrants(db, INVENTORY_RECONCILER_ROLE);
  const tableLevel = await readTableGrants(db, INVENTORY_RECONCILER_ROLE);

  for (const row of tableLevel) {
    findings.push(
      `${INVENTORY_RECONCILER_ROLE} holds the table-level privilege ${row.privilege_type} on ${row.table_name}; every privilege must be column-scoped`
    );
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    INVENTORY_RECONCILER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns) {
        expected.add(`${privilege} ${table}.${column}`);
      }
    }
  }

  const actual = new Set(
    held.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${INVENTORY_RECONCILER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${INVENTORY_RECONCILER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  const workerHeld = (await db`
    SELECT c.relname AS table_name
    FROM pg_class c
    WHERE c.relname IN (
        'awcms_inventory_movements', 'awcms_inventory_balances',
        'awcms_inventory_reconciliation_verdicts'
      )
      AND c.relnamespace = current_schema()::regnamespace
      AND to_regrole(${WORKER_ROLE}) IS NOT NULL
      AND (
        has_table_privilege(${WORKER_ROLE}, c.oid,
          'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege(${WORKER_ROLE}, c.oid,
          'SELECT, INSERT, UPDATE, REFERENCES')
      )
  `) as { table_name: string }[];

  for (const row of workerHeld) {
    findings.push(
      `${WORKER_ROLE} holds a privilege on ${row.table_name}; it may reach it only through the two pinned inventory reconcile functions`
    );
  }

  return findings;
}

export async function checkInventoryReconcileBoundary(): Promise<SecurityCheckResult> {
  const name =
    "Inventory reconcile job: pinned definer functions and owner-role privileges";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of INVENTORY_RECONCILE_FUNCTIONS) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await checkInventoryReconcilerPrivileges(sql)));

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The two reconcile functions match their pins (owner, search_path, EXECUTE for ${WORKER_ROLE} alone and not PUBLIC, body), ${INVENTORY_RECONCILER_ROLE} holds exactly its reviewed column privileges, and ${WORKER_ROLE} holds none on the ledger, the balances or the verdict table.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the inventory reconcile boundary: ${errorMessage(error)}`
    };
  }
}

/** sql/953 (Issue #1681, ADR-0194): the owner of the lead funnel projection's refresh function. */
export const CRM_LEAD_FUNNEL_BUILDER_ROLE = "awcms_crm_lead_funnel_builder";

/**
 * sql/953: the one writer of the funnel projection (VOLATILE, a table of the
 * mode, the bucket count and the watermark). Executable by the worker alone and
 * owned by the NOLOGIN role, which is what keeps the worker from reading or
 * writing the projection or the transitions directly.
 */
export const CRM_LEAD_FUNNEL_REFRESH_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_crm_lead_funnel_refresh(uuid,integer,boolean)",
  owner: CRM_LEAD_FUNNEL_BUILDER_ROLE,
  executors: [WORKER_ROLE],
  volatility: "v",
  returns: "set",
  // Split so the table-write scanner does not count this pinned function body
  // (a string compared with pg_proc) as a tooling writer of the tables.
  body:
    "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_found boolean; v_state_version integer; v_old_watermark timestamptz; v_mode text; v_since timestamptz; v_buckets integer; v_watermark timestamptz; BEGIN -- Only the transaction's own tenant: a wrong argument is an error, not a -- quiet refresh of somebody else's projection. IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'the funnel projection is refreshed only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_definition_version IS NULL OR p_definition_version < 1 OR p_definition_version > 32767 THEN RAISE EXCEPTION 'the definition version must be between 1 and 32767' USING ERRCODE = '22023'; END IF; -- One refresh of a tenant at a time (a second caller waits, then sees the -- first one's state and does the small incremental pass). PERFORM pg_advisory_xact_lock(hashtextextended('crm_leads:funnel:' || p_tenant_id::text, 0)); SELECT true, s.definition_version, s.watermark INTO v_found, v_state_version, v_old_watermark FROM awcms_crm_lead_funnel_state s WHERE s.tenant_id = p_tenant_id; IF p_rebuild OR v_found IS NOT TRUE OR v_state_version <> p_definition_version OR v_old_watermark IS NULL THEN v_mode := 'rebuild'; v_since := NULL; ELSE v_mode := 'incremental'; -- A transaction that began before the watermark and committed after the -- last pass carries an older `recorded_at`; the overlap catches it. v_since := v_old_watermark - interval '1 hour'; END IF; IF v_mode = 'rebuild' THEN -- Every row of the tenant goes, whatever its version: nothing of an older -- definition outlives a rebuild. DELETE FROM " +
    "awcms_crm_lead_funnel_daily WHERE tenant_id = p_tenant_id; WITH zones AS MATERIALIZED ( SELECT p.id, CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone) THEN p.time_zone ELSE 'UTC' END AS tz FROM awcms_crm_pipelines p WHERE p.tenant_id = p_tenant_id ) INSERT INTO " +
    "awcms_crm_lead_funnel_daily (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category, definition_version, transitions) SELECT p_tenant_id, t.pipeline_id, t.revision_id, (t.occurred_at AT TIME ZONE z.tz)::date, t.kind, t.to_category, p_definition_version, count(*) FROM awcms_crm_lead_transitions t JOIN zones z ON z.id = t.pipeline_id WHERE t.tenant_id = p_tenant_id GROUP BY t.pipeline_id, t.revision_id, (t.occurred_at AT TIME ZONE z.tz)::date, t.kind, t.to_category ON CONFLICT ON CONSTRAINT awcms_crm_lead_funnel_daily_pkey DO UPDATE SET transitions = EXCLUDED.transitions, refreshed_at = now(); GET DIAGNOSTICS v_buckets = ROW_COUNT; ELSE WITH zones AS MATERIALIZED ( SELECT p.id, CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = p.time_zone) THEN p.time_zone ELSE 'UTC' END AS tz FROM awcms_crm_pipelines p WHERE p.tenant_id = p_tenant_id ), days AS ( SELECT DISTINCT t.pipeline_id, t.revision_id, (t.occurred_at AT TIME ZONE z.tz)::date AS bucket_day, z.tz FROM awcms_crm_lead_transitions t JOIN zones z ON z.id = t.pipeline_id WHERE t.tenant_id = p_tenant_id AND t.recorded_at > v_since ), touched AS MATERIALIZED ( -- The bounds of each day are computed HERE, so the range read below -- compares plain columns: a function of the outer row in an index -- qualifier is not leakproof, and under row-level security the planner -- then reads the whole table instead of the index. SELECT d.pipeline_id, d.revision_id, d.bucket_day, (d.bucket_day::timestamp AT TIME ZONE d.tz) AS day_start, ((d.bucket_day + 1)::timestamp AT TIME ZONE d.tz) AS day_end FROM days d ) INSERT INTO " +
    "awcms_crm_lead_funnel_daily (tenant_id, pipeline_id, revision_id, bucket_day, kind, to_category, definition_version, transitions) SELECT p_tenant_id, d.pipeline_id, d.revision_id, d.bucket_day, c.kind, c.to_category, p_definition_version, c.n FROM touched d CROSS JOIN LATERAL ( -- One range read per touched bucket (a nested loop by construction, so a -- tenant's whole history is never scanned for a handful of new rows). SELECT t.kind, t.to_category, count(*) AS n FROM awcms_crm_lead_transitions t WHERE t.tenant_id = p_tenant_id AND t.pipeline_id = d.pipeline_id AND t.revision_id = d.revision_id AND t.occurred_at >= d.day_start AND t.occurred_at < d.day_end GROUP BY t.kind, t.to_category ) c ON CONFLICT ON CONSTRAINT awcms_crm_lead_funnel_daily_pkey DO UPDATE SET transitions = EXCLUDED.transitions, refreshed_at = now(); GET DIAGNOSTICS v_buckets = ROW_COUNT; END IF; SELECT COALESCE(max(t.recorded_at), v_old_watermark) INTO v_watermark FROM awcms_crm_lead_transitions t WHERE t.tenant_id = p_tenant_id; INSERT INTO " +
    "awcms_crm_lead_funnel_state (tenant_id, definition_version, watermark, refreshed_at, rebuilt_at) VALUES (p_tenant_id, p_definition_version, v_watermark, now(), CASE WHEN v_mode = 'rebuild' THEN now() END) ON CONFLICT (tenant_id) DO UPDATE SET definition_version = EXCLUDED.definition_version, watermark = EXCLUDED.watermark, refreshed_at = EXCLUDED.refreshed_at, rebuilt_at = CASE WHEN v_mode = 'rebuild' THEN now() ELSE awcms_crm_lead_funnel_state.rebuilt_at END; RETURN QUERY SELECT v_mode, v_buckets, v_watermark; END;"
};

/**
 * sql/953: EXACTLY what `awcms_crm_lead_funnel_builder` may touch: seven columns
 * of the transitions (no lead id, reason or actor), three of the pipelines (no
 * name or scope), and the two projection tables column by column. The one
 * table-level privilege is DELETE on the daily table (a rebuild deletes the
 * tenant's rows; PostgreSQL has no column-level DELETE), pinned below.
 */
export const CRM_LEAD_FUNNEL_BUILDER_COLUMN_GRANTS: Readonly<
  Record<
    string,
    Readonly<Record<"SELECT" | "INSERT" | "UPDATE", readonly string[]>>
  >
> = {
  awcms_crm_lead_transitions: {
    SELECT: [
      "kind",
      "occurred_at",
      "pipeline_id",
      "recorded_at",
      "revision_id",
      "tenant_id",
      "to_category"
    ],
    INSERT: [],
    UPDATE: []
  },
  awcms_crm_pipelines: {
    SELECT: ["id", "tenant_id", "time_zone"],
    INSERT: [],
    UPDATE: []
  },
  awcms_crm_lead_funnel_daily: {
    SELECT: [
      "bucket_day",
      "definition_version",
      "kind",
      "pipeline_id",
      "refreshed_at",
      "revision_id",
      "tenant_id",
      "to_category",
      "transitions"
    ],
    INSERT: [
      "bucket_day",
      "definition_version",
      "kind",
      "pipeline_id",
      "revision_id",
      "tenant_id",
      "to_category",
      "transitions"
    ],
    UPDATE: ["refreshed_at", "transitions"]
  },
  awcms_crm_lead_funnel_state: {
    SELECT: [
      "definition_version",
      "rebuilt_at",
      "refreshed_at",
      "tenant_id",
      "watermark"
    ],
    INSERT: [
      "definition_version",
      "rebuilt_at",
      "refreshed_at",
      "tenant_id",
      "watermark"
    ],
    UPDATE: ["definition_version", "rebuilt_at", "refreshed_at", "watermark"]
  }
};

/** The only table-level privilege of the funnel builder. */
const CRM_LEAD_FUNNEL_BUILDER_TABLE_PRIVILEGES = [
  "DELETE awcms_crm_lead_funnel_daily"
];

/** Findings for sql/953: the role's privileges are exactly the pinned ones, and the worker holds none on the three tables. */
export async function checkCrmLeadFunnelBuilderPrivileges(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const held = await readColumnGrants(db, CRM_LEAD_FUNNEL_BUILDER_ROLE);
  const tableLevel = await readTableGrants(db, CRM_LEAD_FUNNEL_BUILDER_ROLE);
  const heldTable = new Set(
    tableLevel.map((row) => `${row.privilege_type} ${row.table_name}`)
  );

  for (const grant of heldTable) {
    if (!CRM_LEAD_FUNNEL_BUILDER_TABLE_PRIVILEGES.includes(grant)) {
      findings.push(
        `${CRM_LEAD_FUNNEL_BUILDER_ROLE} holds the table-level privilege ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of CRM_LEAD_FUNNEL_BUILDER_TABLE_PRIVILEGES) {
    if (!heldTable.has(grant)) {
      findings.push(
        `${CRM_LEAD_FUNNEL_BUILDER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  const expected = new Set<string>();

  for (const [table, grants] of Object.entries(
    CRM_LEAD_FUNNEL_BUILDER_COLUMN_GRANTS
  )) {
    for (const [privilege, columns] of Object.entries(grants)) {
      for (const column of columns) {
        expected.add(`${privilege} ${table}.${column}`);
      }
    }
  }

  const actual = new Set(
    held.map(
      (row) => `${row.privilege_type} ${row.table_name}.${row.column_name}`
    )
  );

  for (const grant of actual) {
    if (!expected.has(grant)) {
      findings.push(
        `${CRM_LEAD_FUNNEL_BUILDER_ROLE} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }

  for (const grant of expected) {
    if (!actual.has(grant)) {
      findings.push(
        `${CRM_LEAD_FUNNEL_BUILDER_ROLE} lost the reviewed privilege ${grant}`
      );
    }
  }

  const workerHeld = (await db`
    SELECT c.relname AS table_name
    FROM pg_class c
    WHERE c.relname IN ('awcms_crm_lead_funnel_daily', 'awcms_crm_lead_funnel_state')
      AND c.relnamespace = current_schema()::regnamespace
      AND to_regrole(${WORKER_ROLE}) IS NOT NULL
      AND (
        has_table_privilege(${WORKER_ROLE}, c.oid,
          'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege(${WORKER_ROLE}, c.oid,
          'SELECT, INSERT, UPDATE, REFERENCES')
      )
  `) as { table_name: string }[];

  for (const row of workerHeld) {
    findings.push(
      `${WORKER_ROLE} holds a privilege on ${row.table_name}; it may reach it only through the pinned refresh function`
    );
  }

  return findings;
}

export async function checkCrmLeadFunnelBoundary(): Promise<SecurityCheckResult> {
  const name =
    "Lead funnel projection: pinned refresh function and owner-role privileges";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];
    const finding = await pinDefinerFunction(
      sql,
      CRM_LEAD_FUNNEL_REFRESH_FUNCTION
    );

    if (finding) findings.push(finding);

    findings.push(...(await checkCrmLeadFunnelBuilderPrivileges(sql)));

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The refresh function matches its pin (owner, search_path, EXECUTE for ${WORKER_ROLE} alone and not PUBLIC, body), ${CRM_LEAD_FUNNEL_BUILDER_ROLE} holds exactly its reviewed privileges, and ${WORKER_ROLE} holds none on the projection tables.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the lead funnel boundary: ${errorMessage(error)}`
    };
  }
}

export async function checkCrmLeadRetentionSweep(): Promise<SecurityCheckResult> {
  const name =
    "Lead retention sweep: pinned functions, floors and owner-role privileges, behaviour probed";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of [
      ...CRM_LEAD_RETENTION_FUNCTIONS,
      CRM_LEADS_LIFECYCLE_COUNT_FUNCTION
    ]) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of CRM_LEAD_RETAINER_FLOOR_POLICIES) {
      const finding = await pinPolicyExpression(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of CRM_LEAD_RELATIONSHIP_END_TRIGGERS) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await checkCrmLeadRetainerPrivileges(sql)));
    findings.push(...(await checkCrmLeadWorkerGrants(sql)));

    const probe = await probeCrmLeadRetention(sql);

    if (probe.finding) findings.push(probe.finding);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The lead retention functions and ${CRM_LEAD_RETAINER_FLOOR_POLICIES.length} floors match their pins, ${CRM_LEAD_RETAINER_ROLE} holds exactly its reviewed privileges${probe.ran ? ", and the rolled-back probe behaved as sql/981 and sql/1008 require" : " (the behavioural probe needs a superuser connection and was skipped)"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the lead retention sweep: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/1080 (Issue #2378): the one way the background role gets a contact value,
 * as ciphertext, of a lead whose data is erased within 7 days. Its function,
 * its owner role and the two floors that bound that role, pinned exactly. With
 * it sql/1081: whether the identity of a former customer was erased, yes or no.
 */
export async function checkCrmLeadErasureNotice(): Promise<SecurityCheckResult> {
  const name =
    "Lead erasure notice: functions, owner roles, column privileges and floors pinned (7 days before; erased or not after)";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of [
      CRM_LEAD_ERASURE_NOTICE_FUNCTION,
      CRM_LEAD_IDENTITY_ERASED_FUNCTION
    ]) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of [
      ...CRM_LEAD_NOTICE_READER_FLOOR_POLICIES,
      ...CRM_LEAD_IDENTITY_ERASED_FLOOR_POLICIES
    ]) {
      const finding = await pinPolicyExpression(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await checkCrmLeadNoticeReader(sql)));
    findings.push(...(await checkCrmLeadIdentityErasedReader(sql)));

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `Both functions match their pins and are executable by ${WORKER_ROLE} alone; each owner role holds exactly its reviewed column reads and is bounded by its RESTRICTIVE floors (sql/1080, sql/1081).`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the lead erasure notice: ${errorMessage(error)}`
    };
  }
}

/** Exported for the test that damages each part and expects a finding. */
export async function findProfileErasureNoticeFindings(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  for (const pin of [
    ...ERASURE_NOTICE_FUNCTIONS,
    ...ACCOUNT_ERASURE_NOTICE_FUNCTIONS
  ]) {
    const finding = await pinDefinerFunction(db, pin);

    if (finding) findings.push(finding);
  }

  for (const pin of [
    ...ERASURE_NOTIFIER_FLOOR_POLICIES,
    ...ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES,
    ERASURE_NOTICE_RETENTION_FLOOR
  ]) {
    const finding = await pinPolicyExpression(db, pin);

    if (finding) findings.push(finding);
  }

  for (const pin of [
    ERASURE_NOTICE_MAIL_TRIGGER,
    ACCOUNT_ERASURE_GATE_TRIGGER
  ]) {
    const finding = await pinTriggerFunction(db, pin);

    if (finding) findings.push(finding);
  }

  findings.push(...(await checkErasureNotifier(db)));
  findings.push(...(await checkAccountErasureNotifier(db)));

  return findings;
}

/**
 * sql/1190, sql/1192 and sql/1193 (Issue #2405): the notices about the automatic erasure
 * of a profile and of an account. The functions, their two owner roles with their column
 * privileges and floors, the trigger that keeps the mail categories for those roles, and
 * the trigger that makes an approval wait for the notice.
 */
export async function checkProfileErasureNotices(): Promise<SecurityCheckResult> {
  const name =
    "Erasure notices of profiles and accounts: functions, owner roles, column privileges, floors, mail guard and approval gate pinned";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings =
      await findProfileErasureNoticeFindings(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `Every function matches its pin and is executable only by the reviewed roles; ${ERASURE_NOTIFIER_ROLE} and ${ACCOUNT_ERASURE_NOTIFIER_ROLE} hold exactly their reviewed column privileges, are bounded by their RESTRICTIVE floors, and are the only roles that can queue mail of the notice categories (sql/1190, sql/1192); a retention proposal cannot be completed without the notice (sql/1193).`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the erasure notices: ${errorMessage(error)}`
    };
  }
}

/**
 * Issue #2405: whether people really are told, and in time. A warning: a duty of the
 * operator, not a hole.
 */
export async function checkProfileErasureNoticeState(): Promise<SecurityCheckResult> {
  const name =
    "People are told about the automatic erasure of their profile or account, and it happens on time";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const state = await readErasureNoticeState(getDatabaseClient());
    const findings: string[] = [];

    if (state.overdue > 0) {
      findings.push(
        `${state.overdue} profile(s) were deleted more than 91 days ago and are not erased; schedule data-lifecycle:erasure-notices:queue and data-lifecycle:retained-profile-anonymization:run (somebody told late waits 72 hours, so a few after an outage are normal)`
      );
    }

    if (state.accountsNotTold > 0) {
      findings.push(
        `${state.accountsNotTold} account(s) have been inactive for 90 days or more and nobody tried to tell the holder; schedule data-lifecycle:account-erasure-notices:queue (their erasure cannot be approved before)`
      );
    }

    if (state.tenantsWithoutContact > 0) {
      findings.push(
        `${state.tenantsWithoutContact} organization(s) with a deleted profile or an inactive account have no contact e-mail or phone in their site profile, so the notice names the organization only`
      );
    }

    if (state.mailsNotCleared > 0) {
      findings.push(
        `${state.mailsNotCleared} mail(s) of erased people still hold the address after 7 days; schedule data-lifecycle:erasure-notices:queue and data-lifecycle:account-erasure-notices:queue (a legal hold on email.messages is a valid reason)`
      );
    }

    if (state.mailsWaiting > 0) {
      findings.push(
        `${state.mailsWaiting} mail(s) to erased people were neither sent nor cancelled 7 days after the erasure; schedule data-lifecycle:erasure-notices:queue or data-lifecycle:retained-profile-anonymization:run, which cancel them`
      );
    }

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "No profile is overdue, every account that is due was told or could not be, every organization with a deleted person or an inactive account gives a contact, and no mail of an erased person waits or holds the address for more than 7 days."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not read the state of the erasure notices: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/1080 (Issue #2378): the notice counts months in UTC, the retention sweep in
 * the zone of its session. A warning, because a tenant that announces nothing
 * loses nothing by it.
 */
export async function checkCrmLeadSweepTimeZone(): Promise<SecurityCheckResult> {
  const name =
    "Lead erasure notice: the retention sweep counts months in UTC too";
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await findNonUtcDefaults(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The default TimeZone of the database and of ${WORKER_ROLE} is UTC.`
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: `${findings.join("; ")}. At the end of a month the retention sweep can erase a lead up to three days before the date a person was told. Set it to UTC (ALTER ROLE ${WORKER_ROLE} SET TimeZone TO 'UTC'), or send no erasure notices.`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not read the default time zones: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/954 (Issue #1683, ADR-0182 section 9): the dedicated login role of the
 * crm_leads contact-point rekey job, its exact column privileges, the two
 * RESTRICTIVE floors that bound it to a live row, and the pinned body of the
 * contact-point guard trigger that carries its one value-bounded exception.
 */
export async function checkCrmLeadContactRekeyRole(): Promise<SecurityCheckResult> {
  const name =
    "Lead contact-point rekey: dedicated role, column privileges, floors and guard trigger pinned";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of CRM_LEAD_REKEY_FLOOR_POLICIES) {
      const finding = await pinPolicyExpression(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await checkCrmLeadRekeyRole(sql)));

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${CRM_LEAD_REKEY_ROLE} holds exactly its reviewed column privileges (the tenant ids, the contact-point columns with UPDATE of the two value columns alone, and the audit INSERT), is reached only by the two RESTRICTIVE floors and audit bound of sql/954, owns nothing, has no membership and carries the dedicated-role session bounds; the contact-point guard trigger matches its pin.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the lead contact-point rekey role: ${errorMessage(error)}`
    };
  }
}

/** Every pin of sql/1085 and sql/1086 (Issue #2352): the function, the policies, the guards on an UPDATE, and both roles. */
export async function findChannelSecretAccessFindings(
  db: Bun.SQL
): Promise<string[]> {
  const pins = [await pinDefinerFunction(db, CHANNEL_WEBHOOK_SECRET_FUNCTION)];

  for (const pin of CHANNEL_SECRET_ACCESS_POLICIES) {
    pins.push(await pinPolicyExpression(db, pin));
  }
  for (const pin of CHANNEL_SECRET_GUARD_TRIGGERS) {
    pins.push(await pinTriggerFunction(db, pin));
  }

  return [
    ...pins.filter((finding) => finding !== null),
    ...(await findChannelSecretRoleFindings(db)),
    ...(await findChannelSecretAppReadFindings(db))
  ];
}

/**
 * Issue #2352 (ADR-0148 section 5): the narrow read of a channel ciphertext by
 * the web role, and the role of the key-rotation job.
 */
export async function checkChannelSecretCiphertextAccess(): Promise<SecurityCheckResult> {
  const name =
    "Channel secrets: webhook secret read, rekey role and update guards pinned, behaviour probed";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const probe = await probeChannelSecretAccess(sql);
    const findings = [
      ...(await findChannelSecretAccessFindings(sql)),
      ...probe.findings
    ];

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${CHANNEL_WEBHOOK_SECRET_FUNCTION.signature} matches its pin and is executable by the web role alone; the web role selects no channel ciphertext from the table; ${CHANNEL_WEBHOOK_SECRET_READER_ROLE} and ${CHANNEL_REKEY_ROLE} hold exactly their reviewed columns and policies; both guards on an UPDATE of a stored credential match their pins${probe.ran ? ", and the rolled-back probe behaved as sql/1085, sql/1086 and sql/1340 require" : " (the behavioural probe needs a superuser connection and was skipped)"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the access to channel secrets: ${errorMessage(error)}`
    };
  }
}

/** Every pin of sql/1560 (ADR-0200): the rights, the function, the guard and the owner role. */
export async function findSyncNodeKeyAccessFindings(
  db: Bun.SQL
): Promise<string[]> {
  const pins = [
    await pinDefinerFunction(db, SYNC_NODE_KEY_FUNCTION),
    await pinTriggerFunction(db, SYNC_NODE_KEY_GUARD_TRIGGER),
    await pinTriggerSet(db, {
      table: SYNC_NODE_KEY_TABLE,
      triggers: [SYNC_NODE_KEY_GUARD_TRIGGER.trigger]
    })
  ];

  return [
    ...pins.filter((finding) => finding !== null),
    ...(await findNarrowRoleFindings(db, {
      role: SYNC_NODE_KEY_READER_ROLE,
      grants: SYNC_NODE_KEY_READER_COLUMN_GRANTS,
      ownedFunctions: [SYNC_NODE_KEY_FUNCTION.signature],
      mayLogIn: false
    })),
    ...(await findSyncNodeKeyRightFindings(db))
  ];
}

/** ADR-0200 section 2: the web role reads no node key ciphertext from the table. */
export async function checkSyncNodeKeyAccess(): Promise<SecurityCheckResult> {
  const name =
    "Sync node keys: rights, reader function, guard and owner role pinned";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await findSyncNodeKeyAccessFindings(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `awcms_app selects no ciphertext from ${SYNC_NODE_KEY_TABLE} and updates only the columns that record use and end; awcms_worker holds nothing there; ${SYNC_NODE_KEY_FUNCTION.signature}, the guard trigger and ${SYNC_NODE_KEY_READER_ROLE} match their pins.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the access to sync node keys: ${errorMessage(error)}`
    };
  }
}

export type SyncNodeKeyMaterialFindings = {
  /** Keys that are not revoked and not past their overlap. */
  liveKeys: number;
  /** Of those, the ones the configured ring does not decrypt. */
  undecryptable: number;
};

/** Every live node key of every tenant, decrypted as a sync request would. */
export async function probeSyncNodeKeys(
  env: NodeJS.ProcessEnv,
  // Type inferred on purpose, see `probeWebsiteEngagementMaterial`.
  sql = getDatabaseClient()
): Promise<SyncNodeKeyMaterialFindings> {
  const ring = resolveSyncNodeKeyRing(env);
  const tenants = (await sql`
    SELECT id FROM awcms_tenants ORDER BY id
  `) as { id: string }[];
  const findings = { liveKeys: 0, undecryptable: 0 };

  for (const tenant of tenants) {
    await withTenantOrThrow(sql, tenant.id, async (tx) => {
      const nodes = (await tx`
        SELECT n.node_code, count(*)::int AS live
        FROM awcms_sync_node_keys k
        JOIN awcms_sync_nodes n
          ON n.tenant_id = k.tenant_id AND n.id = k.node_id
        WHERE k.tenant_id = ${tenant.id} AND k.revoked_at IS NULL
          AND (k.retire_at IS NULL OR k.retire_at > now())
        GROUP BY n.node_code
      `) as { node_code: string; live: number }[];

      for (const node of nodes) {
        const live = Number(node.live);
        const readable = ring.ok
          ? (await readLiveSyncNodeKeys(tx, tenant.id, node.node_code, ring))
              .length
          : 0;

        findings.liveKeys += live;
        findings.undecryptable += live - readable;
      }
    });
  }

  return findings;
}

/**
 * ADR-0200 section 9: once nodes have their own keys, the ring must be there,
 * valid, its own, and able to decrypt every live key. Counts only.
 */
export async function checkSyncNodeKeyMaterial(
  env: NodeJS.ProcessEnv = process.env
): Promise<SecurityCheckResult> {
  const name = "Sync node keys: the key ring is its own and decrypts them";
  const severity: CheckSeverity = "critical";

  try {
    if (!env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const { liveKeys, undecryptable } = await probeSyncNodeKeys(env);
    const problems = syncNodeKeyRingProblems(env);

    if (liveKeys > 0) {
      if (!resolveSyncNodeKeyRing(env).ok) {
        problems.unshift(
          `${liveKeys} live sync node key(s) and no valid AWCMS_SYNC_NODE_ENCRYPTION_KEYS: those nodes cannot authenticate.`
        );
      } else if (undecryptable > 0) {
        problems.unshift(
          `${undecryptable} of ${liveKeys} live sync node key(s) do not decrypt under AWCMS_SYNC_NODE_ENCRYPTION_KEYS.`
        );
      }
    }

    return problems.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${liveKeys} live sync node key(s), all readable with a ring of their own.`
        }
      : { name, severity, status: "fail", evidence: problems.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the sync node keys: ${errorMessage(error)}`
    };
  }
}

/** Every pin of sql/1610, sql/1620 and sql/1630: per table, the owner role and its functions. */
export async function findDefinerRetentionPurgeFindings(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  for (const boundary of DEFINER_PURGE_BOUNDARIES) {
    for (const pin of boundary.functions) {
      const finding = await pinDefinerFunction(db, pin);

      if (finding) findings.push(finding);
    }

    findings.push(
      ...(await findNarrowRoleFindings(db, {
        role: boundary.role,
        grants: boundary.grants,
        ownedFunctions: boundary.functions.map((pin) => pin.signature),
        tableDeletes: boundary.deletes,
        mayLogIn: false
      }))
    );
  }

  return findings;
}

/** Issue #1397: the purges `awcms_worker` runs without a right on the table. */
export async function checkDefinerRetentionPurges(): Promise<SecurityCheckResult> {
  const name = "Definer retention purges: functions and owner roles pinned";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings =
      await findDefinerRetentionPurgeFindings(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The count and purge functions of ${DEFINER_PURGE_BOUNDARIES.map((boundary) => boundary.table).join(", ")} match their pins, and each owner role holds only its reviewed columns and DELETE on its reviewed tables.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the definer retention purges: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/755-sql/759 (Issue #1818, ADR-0185 slice S1): the vocabulary of the
 * workflow retention purge, as a check of its OWN. Nothing is deleted by this
 * slice, so what is pinned is what a later purge stands on: the completion clock
 * no writer can set, the floor table no application role can touch, the
 * append-only tombstone, and the two read-only functions that state when an
 * instance may go. Pins are exact (bodies, trigger shapes, the EXACT trigger
 * sets, the floors, the CHECK and the index) and the behaviour is PROBED in a
 * rolled-back transaction with a positive control.
 */
export async function checkWorkflowRetentionExpand(): Promise<SecurityCheckResult> {
  const name =
    "Workflow retention: clock, floors, tombstone, eligibility, purge roles and functions pinned, behaviour probed";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of WORKFLOW_RETENTION_FUNCTIONS) {
      const finding = await pinPlainFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of WORKFLOW_PURGE_FUNCTIONS) {
      const finding = await pinDefinerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of [
      ...WORKFLOW_PURGE_FLOOR_POLICIES,
      ...WORKFLOW_PURGE_JOB_POLICIES
    ]) {
      const finding = await pinPolicyExpression(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await pinWorkflowPurgeRoles(sql)));

    for (const pin of [
      WORKFLOW_COMPLETED_CLOCK_TRIGGER,
      ...WORKFLOW_TOMBSTONE_TRIGGERS,
      ...WORKFLOW_PURGE_EXEMPTION_TRIGGERS
    ]) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of WORKFLOW_RETENTION_TRIGGER_SETS) {
      const finding = await pinTriggerSet(sql, pin);

      if (finding) findings.push(finding);
    }

    findings.push(...(await pinWorkflowRetentionExpand(sql)));

    const probe = await probeWorkflowRetentionExpand(sql);
    const purgeProbe = await probeWorkflowPurge(sql);

    findings.push(...probe.findings, ...purgeProbe.findings);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The two eligibility functions, the two purge functions, the completion clock, tombstone and delete-exemption triggers, the trigger sets, the six RESTRICTIVE floors, the four floors of retention, the tombstone privileges, the clock CHECK and the purge scan index match their pins, awcms_workflow_purge_owner holds exactly its reviewed privileges${probe.ran && purgeProbe.ran ? ", and the rolled-back probes behaved as sql/755-sql/795 require" : " (the behavioural probes need a superuser connection and were skipped)"}${listSkippedProbes().includes("probeWorkflowRetentionFloorRows") ? ". Not checked: the retention floor rows, which this login cannot read" : ""}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the workflow retention vocabulary: ${errorMessage(error)}`
    };
  }
}

/**
 * Issue #1644 / sql/485 — the "end all my sessions in every tenant" function
 * writes into every tenant the caller belongs to. Its body (by hash), who may
 * execute it, and exactly what its owner role may touch are pinned in
 * `scripts/lib/session-containment-readiness.ts`.
 */
export async function checkSessionContainmentFunction(options?: {
  bodyHash?: string;
}): Promise<SecurityCheckResult> {
  const name =
    "End-everywhere function is the reviewed body, executable only by awcms_app, owned by a column-granted role";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await pinSessionContainment(getDatabaseClient(), options);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${SESSION_CONTAINMENT_FUNCTION} is SECURITY DEFINER with the reviewed body and search_path, executable only by awcms_app, owned by ${SESSION_CONTAINMENT_ROLE} holding exactly its pinned column grants.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify ${SESSION_CONTAINMENT_FUNCTION}: ${errorMessage(error)}`
    };
  }
}

/**
 * The sender-verify job's role (`sql/460`, `sql/461`; Issue #1479, ADR-0162 O1,
 * owner decision K19.1): no table-level privilege, exactly the pinned column
 * grants, exactly the pinned RESTRICTIVE policies (its view of
 * `awcms_channel_secrets` is the `api_token` of a live Mailketing ESP account and
 * nothing else; its writes are bounded per row AND per value), the guard trigger
 * that bounds transitions and stamps, and a rolled-back probe AS the role. The
 * pins live in `scripts/lib/email-senders-verify-readiness.ts`.
 */
export async function checkEmailSendersVerifyRole(options?: {
  columns?: typeof EMAIL_SENDERS_VERIFY_COLUMN_GRANTS;
  policies?: readonly PinnedEmailVerifyPolicy[];
  guardHash?: string;
}): Promise<SecurityCheckResult> {
  const name =
    "Sender-verify job role sees only live Mailketing ESP tokens and writes only its own values";
  const severity: CheckSeverity = "critical";
  const role = EMAIL_SENDERS_VERIFY_ROLE;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinEmailSendersVerifyRole(sql, options);

    // The probe is skipped when the pins already say the role is absent.
    if (!findings.some((finding) => finding.includes("does not exist"))) {
      const probe = await probeEmailSendersVerifyRole(sql);

      if (probe !== null) findings.push(...probe);
    }

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${role} holds no table-level privilege, exactly its pinned column grants, exactly its ${EMAIL_SENDERS_VERIFY_POLICIES.length} pinned restrictive policies, the reviewed guard trigger, and a rolled-back probe as the role confirms what they allow and refuse.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify ${role}: ${errorMessage(error)}`
    };
  }
}

/**
 * `awcms_email_test_recipients` retention (Issue #1829, `sql/735`): the worker
 * may delete only rows past the 30-day DATABASE floor and nothing else. The
 * exact policy and trigger pins live in `checkWorkerSetupRoleGrants`; this is
 * their behavioural half, as the real worker role in a rolled-back transaction.
 * A floor policy widened or dropped AND its trigger neutralised, a worker grant
 * widened to INSERT/UPDATE, or a clock that accepts a future `created_at`, all
 * fail here.
 */
export async function checkEmailTestRecipientsRetention(): Promise<SecurityCheckResult> {
  const name =
    "Email test-recipient allowlist retention: the worker deletes only rows past the database floor";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const pins: string[] = [];
    const floor = await pinPolicyExpression(
      sql,
      EMAIL_TEST_RECIPIENT_RETENTION_FLOOR_POLICY
    );

    if (floor) pins.push(floor);

    for (const pin of EMAIL_TEST_RECIPIENT_TRIGGERS) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) pins.push(finding);
    }

    const probe = await probeEmailTestRecipientsRetentionFloor(sql);
    const findings = [...pins, ...probe.findings];

    if (findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `The retention floor of awcms_email_test_recipients is not what sql/735 installs: ${findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: probe.ran
        ? "The floor policy and both triggers match their reviewed definitions, and a rolled-back probe as awcms_worker deleted only the rows past 30 days (never a 10-day or 29-day row, nor another tenant's), was refused an INSERT, an UPDATE and a TRUNCATE, saw a member of the worker role held to the same floor, and saw a future created_at clamped."
        : "The policy and trigger pins match, but the behavioural probe did NOT run (the connection is not a superuser, or awcms_worker is not provisioned); the 'Behavioural probes of the dedicated DB roles ran' check names it."
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the test-recipient allowlist retention: ${errorMessage(error)}.`
    };
  }
}

/**
 * `awcms_email_test_recipients` (Issue #1627, `sql/490`): the request role holds
 * exactly SELECT, INSERT and DELETE (the exact set is pinned by
 * `checkRuntimeRoleGrants`), and the rolled-back probe as `awcms_app` shows what
 * that set and the FORCE RLS policy really allow: own-tenant insert and delete
 * work, a forged `tenant_id` is refused, another tenant's row is neither seen
 * nor deleted, and UPDATE is refused outright.
 */
export async function checkEmailTestRecipientsGrants(): Promise<SecurityCheckResult> {
  const name =
    "Email test-recipient allowlist is writable by the request role only as INSERT/DELETE within its own tenant";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const probe = await probeEmailTestRecipientsGrants(getDatabaseClient());

    if (probe.findings.length > 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `The request role's reach over awcms_email_test_recipients is not what sql/490 grants: ${probe.findings.join("; ")}.`
      };
    }

    return {
      name,
      severity,
      status: "pass",
      evidence: probe.ran
        ? "A rolled-back probe as awcms_app inserted and deleted its own tenant's row, was refused a forged tenant_id and an UPDATE, and neither saw nor deleted another tenant's row."
        : "The behavioural probe did NOT run (the connection is not a superuser, or awcms_app is not provisioned), so the exact privilege pin of checkRuntimeRoleGrants is the only guard here; the 'Behavioural probes of the dedicated DB roles ran' warning names it."
    };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the test-recipient allowlist grants: ${errorMessage(error)}.`
    };
  }
}

/**
 * Channel-account access guards (Issue #1215 M-c, `sql/398` and `sql/399`): an
 * account is `assigned` by default, an assigned account cannot lose its last
 * owner by a demotion, an erasure that orphans one leaves an audit row, and an
 * account's business scope and identity cannot be rewritten. Exact pins on the
 * column, the CHECK and the four trigger functions, plus a rolled-back
 * behavioural probe: a pin alone passes a hollowed-out function that keeps its
 * shape. Runs as whichever role the checking connection is; the guards are
 * triggers, so they fire for every role.
 */
export async function checkChannelAccountsAccessGuards(): Promise<SecurityCheckResult> {
  const name = "Channel accounts are assigned by default and keep their owner";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinChannelAccountsAccessGuards(sql);
    const probe = await probeChannelAccountsAccessGuards(sql);

    if (probe !== null) findings.push(...probe);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `access_mode defaults to the closed mode behind its CHECK and the ${CHANNEL_ACCOUNTS_ACCESS_GUARDS.length} guard triggers (identity and scope, owned switch, claim basis, publish authorisation, last-owner demotion, orphan audit) equal their reviewed bodies${probe === null ? "; the rolled-back behavioural probe was NOT run (this connection cannot seed a throwaway tenant), so only the exact pins stood" : ", and a rolled-back probe confirmed what they refuse and what they allow"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the channel account access guards: ${errorMessage(error)}`
    };
  }
}

/**
 * The media registry's visibility class (ADR-0186, Issue #1745, `sql/890` and
 * `sql/892`): a private object has no URL in its row, the class is set once and
 * never flipped, and a private object is never `attached`. Exact pins on the
 * column, the three CHECKs and the set-once trigger, plus a rolled-back
 * behavioural probe: a pin alone passes a hollowed-out trigger that keeps its
 * shape. The guards are a trigger and CHECKs, so they bind every role.
 */
export async function checkMediaVisibilityGuards(): Promise<SecurityCheckResult> {
  const name = "Private media objects have no URL and keep their class";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinMediaVisibilityGuards(sql);
    const probe = await probeMediaVisibilityGuards(sql);

    if (probe !== null) findings.push(...probe);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `visibility defaults to public, the ${MEDIA_VISIBILITY_CHECKS.length} CHECKs (class, URL bound to class, private never attached) and the set-once trigger equal their reviewed definitions${probe === null ? "; the rolled-back behavioural probe was NOT run (this connection cannot seed a throwaway tenant), so only the exact pins stood" : ", and a rolled-back probe confirmed what they refuse and what they allow"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the media visibility guards: ${errorMessage(error)}`
    };
  }
}

/**
 * The external-account claim (Issue #1215, ADR-0170, `sql/416`): the global
 * claim index is held by verification for a provider whose id a connector
 * proves and by registration for every other, one tenant cannot hold an id
 * twice, the basis is immutable, and the platform release action's locator is
 * one narrow read-only SECURITY DEFINER lookup. Exact pins plus a rolled-back
 * behavioural probe (a pin alone passes an index that kept its shape but
 * changed what it covers).
 */
export async function checkChannelAccountsClaimGuards(): Promise<SecurityCheckResult> {
  const name =
    "External-account claims are held by verification, one tenant per id";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinChannelAccountsClaimGuards(sql);
    const probe = await probeChannelAccountsClaimGuards(sql);

    if (probe !== null) findings.push(...probe);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `the claim_basis column, its CHECK, the two unique claim indexes and the locator (role, columns, owner, search_path, body, EXECUTE) equal their reviewed definitions${probe === null ? "; the rolled-back behavioural probe was NOT run (this connection cannot seed a throwaway tenant), so only the exact pins stood" : ", and a rolled-back probe confirmed pending verification-basis rows hold nothing, the first to connect wins, registration-basis rows hold from the start, one tenant cannot hold an id twice, and the locator answers only a held claim"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the channel account claim guards: ${errorMessage(error)}`
    };
  }
}

/**
 * The follow-up pipeline stamp (sql/750, Issue #1813, ADR-0183): its definer
 * owner, search path, EXECUTE, column grant on `awcms_crm_leads` and triggers
 * equal their reviewed definitions.
 */
export async function checkCrmFollowUpStampGuards(): Promise<SecurityCheckResult> {
  const name = "The follow-up pipeline stamp is a narrow definer read";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await pinCrmFollowUpStampGuards(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "awcms_crm_follow_up_pipeline_stamp() is SECURITY DEFINER with search_path public, pg_temp, owned by the NOLOGIN memberless awcms_crm_follow_up_stamper, executable by nobody else, which holds a column SELECT of exactly (id, pipeline_id, tenant_id) of awcms_crm_leads and nothing else; its triggers are enabled."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the follow-up pipeline stamp: ${errorMessage(error)}`
    };
  }
}

/**
 * The profile-link evidence cleanup (sql/941, Issue #1678): its definer owner,
 * search path, body, EXECUTE, column and delete privileges, policies and trigger
 * equal their reviewed definitions.
 */
export async function checkProfileLinkEvidenceCleanupGuards(): Promise<SecurityCheckResult> {
  const name = "The profile-link evidence cleanup is a narrow definer delete";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings =
      await pinProfileLinkEvidenceCleanupGuards(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "awcms_contact_link_evidence_end_profile_link() is SECURITY DEFINER with search_path public, pg_temp and its reviewed body, owned by the NOLOGIN memberless awcms_profile_link_evidence_cleanup, executable by nobody else, which holds a column SELECT of exactly four columns and DELETE on awcms_profile_entity_links, bounded by two restrictive policies to lead-link rows, and nothing else; its AFTER UPDATE trigger is enabled."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the profile-link evidence cleanup: ${errorMessage(error)}`
    };
  }
}

/**
 * The purge of retired payout accounts (sql/1600, Issue #959): the SECURITY
 * DEFINER function and the role that owns it equal their reviewed definitions.
 */
export async function checkPayrollRetentionRoleGuards(): Promise<SecurityCheckResult> {
  const name = "The payout account purge is a narrow definer delete";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = await pinPayrollRetentionRole(sql);
    const definer = await pinDefinerFunction(sql, {
      signature: PAYROLL_RETENTION_PURGE,
      owner: PAYROLL_RETENTION_ROLE,
      executors: ["awcms_worker"],
      volatility: "v",
      returns: "integer",
      body: {
        sha256:
          "e653189bb8717a2940b9e40e3bb4109e20d6b2570b3cf808befaead6c91ceffa"
      }
    });

    if (definer) findings.push(definer);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `awcms_hr_payroll_purge_retired_payout_accounts() is SECURITY DEFINER with its reviewed body, owned by the NOLOGIN memberless ${PAYROLL_RETENTION_ROLE} and executable by awcms_worker only; the role holds the ${PAYROLL_RETENTION_GRANTS.length} privileges of sql/1600 and nothing else.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the payout account purge: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/1180 (Issue #2404), sql/1330, sql/1580, sql/1700 and sql/1900 (Issue #2437). The ledger of
 * executed erasures, revocations, stops and suppressions is only as whole as its recorders:
 * each trigger is pinned with its events and WHEN clause, and the functions with their body, owner and `search_path`.
 */
export const ERASURE_RECORDER_TRIGGERS: readonly {
  table: string;
  trigger: string;
  definition: string;
}[] = [
  {
    table: "awcms_email_suppression_list",
    trigger: "awcms_email_suppression_list_record_all",
    definition:
      "CREATE TRIGGER awcms_email_suppression_list_record_all AFTER INSERT ON public.awcms_email_suppression_list FOR EACH ROW WHEN (((new.source = 'operator'::text) AND (new.reason <> 'unsubscribed'::text) AND (new.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'::text))) EXECUTE FUNCTION awcms_record_suppression('email_suppressed_all')"
  },
  {
    table: "awcms_email_suppression_list",
    trigger: "awcms_email_suppression_list_record_except_security",
    definition:
      "CREATE TRIGGER awcms_email_suppression_list_record_except_security AFTER INSERT ON public.awcms_email_suppression_list FOR EACH ROW WHEN ((((new.source <> 'operator'::text) OR (new.reason = 'unsubscribed'::text)) AND (new.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'::text))) EXECUTE FUNCTION awcms_record_suppression('email_suppressed_except_security')"
  },
  {
    table: "awcms_whatsapp_suppressions",
    trigger: "awcms_whatsapp_suppressions_record_all",
    definition:
      "CREATE TRIGGER awcms_whatsapp_suppressions_record_all AFTER INSERT ON public.awcms_whatsapp_suppressions FOR EACH ROW WHEN (((new.reason = 'hard_failure'::text) AND (new.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'::text))) EXECUTE FUNCTION awcms_record_suppression('whatsapp_suppressed_all')"
  },
  {
    table: "awcms_whatsapp_suppressions",
    trigger: "awcms_whatsapp_suppressions_record_except_security",
    definition:
      "CREATE TRIGGER awcms_whatsapp_suppressions_record_except_security AFTER INSERT ON public.awcms_whatsapp_suppressions FOR EACH ROW WHEN (((new.reason <> 'hard_failure'::text) AND (new.recipient_hash ~ '^[^,:]+:[0-9a-f]{64}$'::text))) EXECUTE FUNCTION awcms_record_suppression('whatsapp_suppressed_except_security')"
  },
  {
    table: "awcms_access_policies",
    trigger: "awcms_access_policies_record_revocation",
    definition:
      "CREATE TRIGGER awcms_access_policies_record_revocation AFTER UPDATE OF status ON public.awcms_access_policies FOR EACH ROW WHEN (((new.status = 'revoked'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_executed_erasure('access_policy_revoked')"
  },
  {
    table: "awcms_business_scope_assignments",
    trigger: "awcms_business_scope_assignments_record_revocation",
    definition:
      "CREATE TRIGGER awcms_business_scope_assignments_record_revocation AFTER UPDATE OF status ON public.awcms_business_scope_assignments FOR EACH ROW WHEN (((new.status = 'revoked'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_executed_erasure('scope_assignment_revoked')"
  },
  {
    table: "awcms_machine_credentials",
    trigger: "awcms_machine_credentials_record_revocation",
    definition:
      "CREATE TRIGGER awcms_machine_credentials_record_revocation AFTER UPDATE OF revoked_at ON public.awcms_machine_credentials FOR EACH ROW WHEN (((new.revoked_at IS NOT NULL) AND (old.revoked_at IS NULL))) EXECUTE FUNCTION awcms_record_executed_erasure('machine_credential_revoked')"
  },
  {
    table: "awcms_delegated_access_grants",
    trigger: "awcms_delegated_access_grants_record_revocation",
    definition:
      "CREATE TRIGGER awcms_delegated_access_grants_record_revocation AFTER UPDATE OF revoked_at ON public.awcms_delegated_access_grants FOR EACH ROW WHEN (((new.revoked_at IS NOT NULL) AND (old.revoked_at IS NULL) AND ((new.revoke_reason IS DISTINCT FROM 'expired'::text) OR (new.revoked_by_tenant_user_id IS NOT NULL)))) EXECUTE FUNCTION awcms_record_executed_erasure('delegated_grant_revoked')"
  },
  {
    table: "awcms_principals",
    trigger: "awcms_principals_record_password_change",
    definition:
      "CREATE TRIGGER awcms_principals_record_password_change AFTER UPDATE OF password_hash ON public.awcms_principals FOR EACH ROW WHEN (((new.password_hash IS DISTINCT FROM old.password_hash) AND ((old.password_hash IS NOT NULL) OR (new.credential_epoch IS DISTINCT FROM old.credential_epoch)))) EXECUTE FUNCTION awcms_record_credential_change('password_changed')"
  },
  {
    table: "awcms_principal_mfa_factors",
    trigger: "awcms_principal_mfa_factors_record_change",
    definition:
      "CREATE TRIGGER awcms_principal_mfa_factors_record_change AFTER UPDATE OF status ON public.awcms_principal_mfa_factors FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) AND ((old.status = 'active'::text) OR (new.status = 'active'::text)))) EXECUTE FUNCTION awcms_record_credential_change('mfa_changed')"
  },
  {
    table: "awcms_principal_mfa_recovery_codes",
    trigger: "awcms_principal_mfa_recovery_codes_record_change",
    definition:
      "CREATE TRIGGER awcms_principal_mfa_recovery_codes_record_change AFTER INSERT ON public.awcms_principal_mfa_recovery_codes FOR EACH ROW EXECUTE FUNCTION awcms_record_credential_change('mfa_changed')"
  },
  {
    table: "awcms_newsletter_subscribers",
    trigger: "awcms_newsletter_subscribers_record_unsubscribe",
    definition:
      "CREATE TRIGGER awcms_newsletter_subscribers_record_unsubscribe AFTER UPDATE OF status ON public.awcms_newsletter_subscribers FOR EACH ROW WHEN (((new.status = 'unsubscribed'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_unsubscribed', 'id')"
  },
  {
    table: "awcms_newsletter_subscribers",
    trigger: "awcms_newsletter_subscribers_record_suppression",
    definition:
      "CREATE TRIGGER awcms_newsletter_subscribers_record_suppression AFTER UPDATE OF status ON public.awcms_newsletter_subscribers FOR EACH ROW WHEN (((new.status = 'suppressed'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_suppressed', 'id')"
  },
  {
    table: "awcms_newsletter_subscribers",
    trigger: "awcms_newsletter_subscribers_record_removal",
    definition:
      "CREATE TRIGGER awcms_newsletter_subscribers_record_removal AFTER DELETE ON public.awcms_newsletter_subscribers FOR EACH ROW EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_removed', 'id')"
  },
  {
    table: "awcms_newsletter_subscribers",
    trigger: "awcms_newsletter_subscribers_record_emptying",
    definition:
      "CREATE TRIGGER awcms_newsletter_subscribers_record_emptying AFTER UPDATE OF email_normalized ON public.awcms_newsletter_subscribers FOR EACH ROW WHEN (((new.email_normalized IS NULL) AND (old.email_normalized IS NOT NULL))) EXECUTE FUNCTION awcms_record_stopped_processing('newsletter_removed', 'id')"
  },
  {
    table: "awcms_whatsapp_consents",
    trigger: "awcms_whatsapp_consents_record_withdrawal",
    definition:
      "CREATE TRIGGER awcms_whatsapp_consents_record_withdrawal AFTER UPDATE OF status ON public.awcms_whatsapp_consents FOR EACH ROW WHEN (((new.status = 'withdrawn'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_stopped_processing('whatsapp_consent_withdrawn', 'id')"
  },
  {
    table: "awcms_processing_restrictions",
    trigger: "awcms_processing_restrictions_record_request",
    definition:
      "CREATE TRIGGER awcms_processing_restrictions_record_request AFTER INSERT ON public.awcms_processing_restrictions FOR EACH ROW EXECUTE FUNCTION awcms_record_stopped_processing('processing_restriction_requested', 'profile_id')"
  },
  {
    table: "awcms_processing_restrictions",
    trigger: "awcms_processing_restrictions_record_application",
    definition:
      "CREATE TRIGGER awcms_processing_restrictions_record_application AFTER UPDATE OF status ON public.awcms_processing_restrictions FOR EACH ROW WHEN (((new.status = 'applied'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_stopped_processing('processing_restriction_applied', 'profile_id')"
  },
  {
    table: "awcms_telegram_engagement_consents",
    trigger: "awcms_telegram_engagement_consents_record_support_withdrawal",
    definition:
      "CREATE TRIGGER awcms_telegram_engagement_consents_record_support_withdrawal AFTER INSERT ON public.awcms_telegram_engagement_consents FOR EACH ROW WHEN (((new.action = 'opt_out'::text) AND (new.purpose = 'support'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('telegram_support_consent_withdrawn', 'contact_id')"
  },
  {
    table: "awcms_telegram_engagement_consents",
    trigger: "awcms_telegram_engagement_consents_record_transactional",
    definition:
      "CREATE TRIGGER awcms_telegram_engagement_consents_record_transactional AFTER INSERT ON public.awcms_telegram_engagement_consents FOR EACH ROW WHEN (((new.action = 'opt_out'::text) AND (new.purpose = 'transactional'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('telegram_transactional_consent_withdrawn', 'contact_id')"
  },
  {
    table: "awcms_telegram_engagement_consents",
    trigger: "awcms_telegram_engagement_consents_record_marketing",
    definition:
      "CREATE TRIGGER awcms_telegram_engagement_consents_record_marketing AFTER INSERT ON public.awcms_telegram_engagement_consents FOR EACH ROW WHEN (((new.action = 'opt_out'::text) AND (new.purpose = 'marketing'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('telegram_marketing_consent_withdrawn', 'contact_id')"
  },
  {
    table: "awcms_telegram_bindings",
    trigger: "awcms_telegram_bindings_record_end",
    definition:
      "CREATE TRIGGER awcms_telegram_bindings_record_end AFTER UPDATE OF status ON public.awcms_telegram_bindings FOR EACH ROW WHEN (((new.status = ANY (ARRAY['revoked'::text, 'suspended'::text])) AND (old.status = ANY (ARRAY['pending_confirmation'::text, 'active'::text])))) EXECUTE FUNCTION awcms_record_stopped_processing('telegram_binding_ended', 'id')"
  },
  {
    table: "awcms_push_subscriptions",
    trigger: "awcms_push_subscriptions_record_removal",
    definition:
      "CREATE TRIGGER awcms_push_subscriptions_record_removal AFTER UPDATE OF status ON public.awcms_push_subscriptions FOR EACH ROW WHEN (((new.status = 'disabled'::text) AND (old.status = 'active'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('push_subscription_removed', 'id')"
  },
  {
    table: "awcms_push_subscriptions",
    trigger: "awcms_push_subscriptions_record_transfer",
    definition:
      "CREATE TRIGGER awcms_push_subscriptions_record_transfer AFTER UPDATE OF tenant_user_id ON public.awcms_push_subscriptions FOR EACH ROW WHEN ((new.tenant_user_id IS DISTINCT FROM old.tenant_user_id)) EXECUTE FUNCTION awcms_record_stopped_processing('push_subscription_removed', 'id')"
  },
  {
    table: "awcms_crm_follow_up_stop_signals",
    trigger: "awcms_crm_follow_up_stop_signals_record_stop",
    definition:
      "CREATE TRIGGER awcms_crm_follow_up_stop_signals_record_stop AFTER INSERT ON public.awcms_crm_follow_up_stop_signals FOR EACH ROW WHEN (((new.source <> 'inbound_event'::text) AND (new.kind <> 'reply_received'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('crm_follow_up_stopped', 'lead_id')"
  },
  {
    table: "awcms_crm_follow_up_stop_signals",
    trigger: "awcms_crm_follow_up_stop_signals_record_reply",
    definition:
      "CREATE TRIGGER awcms_crm_follow_up_stop_signals_record_reply AFTER INSERT ON public.awcms_crm_follow_up_stop_signals FOR EACH ROW WHEN (((new.kind = 'reply_received'::text) AND ((new.source <> 'inbound_event'::text) OR awcms_crm_follow_up_lead_has_rule_task(new.tenant_id, new.lead_id)))) EXECUTE FUNCTION awcms_record_stopped_processing('crm_follow_up_reply_stopped', 'lead_id')"
  },
  {
    table: "awcms_telegram_engagement_endpoints",
    trigger: "awcms_telegram_engagement_endpoints_record_revocation",
    definition:
      "CREATE TRIGGER awcms_telegram_engagement_endpoints_record_revocation AFTER UPDATE OF state ON public.awcms_telegram_engagement_endpoints FOR EACH ROW WHEN (((new.state = 'revoked'::text) AND (old.state <> 'revoked'::text))) EXECUTE FUNCTION awcms_record_stopped_processing('telegram_bot_endpoint_revoked', 'id')"
  },
  {
    table: "awcms_crm_lead_notes",
    trigger: "awcms_crm_lead_notes_record_erasure",
    definition:
      "CREATE TRIGGER awcms_crm_lead_notes_record_erasure AFTER UPDATE OF erased_at ON public.awcms_crm_lead_notes FOR EACH ROW WHEN (((new.erase_reason = 'deleted'::text) AND (old.erased_at IS NULL))) EXECUTE FUNCTION awcms_record_executed_erasure('crm_lead_note')"
  },
  {
    table: "awcms_crm_leads",
    trigger: "awcms_crm_leads_record_erasure",
    definition:
      "CREATE TRIGGER awcms_crm_leads_record_erasure AFTER UPDATE OF status ON public.awcms_crm_leads FOR EACH ROW WHEN (((new.status = 'anonymized'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_executed_erasure('crm_lead')"
  },
  {
    table: "awcms_engagement_submissions",
    trigger: "awcms_engagement_submissions_record_erasure",
    definition:
      "CREATE TRIGGER awcms_engagement_submissions_record_erasure AFTER UPDATE OF status ON public.awcms_engagement_submissions FOR EACH ROW WHEN (((new.status = 'withdrawn'::text) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION awcms_record_executed_erasure('form_submission')"
  },
  {
    table: "awcms_subject_requests",
    trigger: "awcms_subject_requests_record_erasure",
    definition:
      "CREATE TRIGGER awcms_subject_requests_record_erasure AFTER INSERT OR UPDATE OF status ON public.awcms_subject_requests FOR EACH ROW WHEN (((new.request_type = 'erasure'::text) AND (new.status = 'completed'::text))) EXECUTE FUNCTION awcms_record_executed_erasure('subject_request')"
  },
  {
    table: "awcms_telegram_engagement_contacts",
    trigger: "awcms_telegram_engagement_contacts_record_erasure",
    definition:
      "CREATE TRIGGER awcms_telegram_engagement_contacts_record_erasure AFTER UPDATE OF state ON public.awcms_telegram_engagement_contacts FOR EACH ROW WHEN (((new.state = 'ended'::text) AND (old.state IS DISTINCT FROM new.state))) EXECUTE FUNCTION awcms_record_executed_erasure('telegram_contact')"
  }
];

const ERASURE_RECORDER_FUNCTIONS: Record<string, string> = {
  awcms_record_suppression:
    "DECLARE v_previous text := current_setting('app.current_tenant_id', true); BEGIN PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true); INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, recipient_hashes, executed_at) VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, NEW.recipient_hash, NEW.created_at) ON CONFLICT DO NOTHING; PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true); RETURN NULL; END;",
  awcms_record_stopped_processing:
    "DECLARE v_row jsonb; v_previous text := current_setting('app.current_tenant_id', true); BEGIN IF TG_OP = 'DELETE' THEN v_row := to_jsonb(OLD); ELSE v_row := to_jsonb(NEW); END IF; PERFORM set_config('app.current_tenant_id', v_row ->> 'tenant_id', true); INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id) VALUES ((v_row ->> 'tenant_id')::uuid, TG_ARGV[0], (v_row ->> TG_ARGV[1])::uuid) ON CONFLICT DO NOTHING; PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true); RETURN NULL; END;",
  awcms_record_credential_change:
    "DECLARE v_tenant uuid := nullif(current_setting('app.current_tenant_id', true), '')::uuid; v_principal uuid; BEGIN IF v_tenant IS NULL THEN RAISE EXCEPTION 'a password or second factor is changed only in a transaction with app.current_tenant_id set, so that the change is recorded' USING ERRCODE = '42501'; END IF; IF TG_ARGV[0] = 'password_changed' THEN v_principal := NEW.id; ELSE v_principal := NEW.principal_id; END IF; INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id) VALUES (v_tenant, TG_ARGV[0], v_principal) ON CONFLICT DO NOTHING; RETURN NULL; END;",
  awcms_record_erased_whatsapp_recipient:
    "BEGIN IF p_tenant_id IS DISTINCT FROM nullif(current_setting('app.current_tenant_id', true), '')::uuid OR p_recipient_hashes IS NULL THEN RAISE EXCEPTION 'an erased recipient is recorded only for the transaction tenant, with its hashes' USING ERRCODE = '42501'; END IF; INSERT INTO awcms_executed_erasures (tenant_id, kind, recipient_hashes) VALUES (p_tenant_id, 'whatsapp_recipient', p_recipient_hashes); END;",
  awcms_record_executed_erasure:
    "DECLARE v_scope text; v_subject uuid; v_previous text := current_setting('app.current_tenant_id', true); BEGIN IF TG_ARGV[0] = 'subject_request' THEN v_scope := NEW.scope; v_subject := NEW.subject_tenant_user_id; END IF; PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true); INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id, scope, subject_tenant_user_id) VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, v_scope, v_subject) ON CONFLICT DO NOTHING; PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true); RETURN NULL; END;"
};

export async function checkErasureRecorders(): Promise<SecurityCheckResult> {
  const name = "Executed erasures are recorded by the reviewed triggers";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of ERASURE_RECORDER_TRIGGERS) {
      const [row] = (await sql`
        SELECT t.tgenabled = 'O' AS enabled, pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t
        WHERE t.tgrelid = to_regclass(${pin.table}) AND t.tgname = ${pin.trigger}
      `) as { enabled: boolean; definition: string }[];

      if (!row) findings.push(`${pin.table} trigger ${pin.trigger} is missing`);
      else if (!row.enabled || row.definition !== pin.definition) {
        findings.push(
          `${pin.table} trigger ${pin.trigger} is disabled or was changed`
        );
      }
    }

    for (const [fn, body] of Object.entries(ERASURE_RECORDER_FUNCTIONS)) {
      const [row] = (await sql`
        SELECT prosecdef AS definer, pg_get_userbyid(proowner) AS owner,
               array_to_string(proconfig, ';') AS config, prosrc AS body
        FROM pg_proc WHERE oid = to_regproc(${fn})
      `) as {
        definer: boolean;
        owner: string;
        config: string | null;
        body: string;
      }[];

      if (
        !row ||
        !row.definer ||
        row.owner !== "awcms_erasure_recorder" ||
        row.config !== "search_path=public, pg_temp" ||
        row.body.replace(/\s+/g, " ").trim() !== body
      ) {
        findings.push(`function ${fn} is missing or was changed`);
      }
    }

    // Who may append a row without a trigger, and what the recorder may do.
    const executors = (await sql`
      SELECT r.rolname AS role
      FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE p.oid = to_regproc('awcms_record_erased_whatsapp_recipient')
        AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
    `) as { role: string | null }[];

    if (executors.map((row) => row.role ?? "PUBLIC").join() !== "awcms_app") {
      findings.push(
        "awcms_record_erased_whatsapp_recipient must be executable by awcms_app only"
      );
    }

    // The trigger functions are run by their triggers only.
    const direct = (await sql`
      SELECT DISTINCT p.proname AS name
      FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid IN (to_regproc('awcms_record_executed_erasure'),
                      to_regproc('awcms_record_credential_change'),
                      to_regproc('awcms_record_stopped_processing'),
                      to_regproc('awcms_record_suppression'))
        AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
    `) as { name: string }[];

    for (const { name: fn } of direct) {
      findings.push(`${fn} must be executable by no other role`);
    }

    const grants = (await sql`
      SELECT c.relname || ':' || a.privilege_type AS grant
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a
      JOIN pg_roles r ON r.oid = a.grantee
      WHERE r.rolname = 'awcms_erasure_recorder'
      UNION ALL
      SELECT c.relname || '.' || x.attname || ':' || a.privilege_type
      FROM pg_attribute x
      JOIN pg_class c ON c.oid = x.attrelid
      CROSS JOIN LATERAL aclexplode(x.attacl) a
      JOIN pg_roles r ON r.oid = a.grantee
      WHERE r.rolname = 'awcms_erasure_recorder'
    `) as { grant: string }[];

    if (
      grants.map((row) => row.grant).join() !== "awcms_executed_erasures:INSERT"
    ) {
      findings.push(
        "awcms_erasure_recorder must hold INSERT on awcms_executed_erasures and nothing else"
      );
    }

    for (const pin of GUARDED_TABLE_TRIGGER_SETS.filter(
      (set) => set.table === "awcms_executed_erasures"
    )) {
      const finding = await pinTriggerSet(sql, pin);

      if (finding) findings.push(finding);
    }

    return findings.length === 0
      ? { name, severity, status: "pass", evidence: "Recorders match." }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

/**
 * The legal-hold register's integrity (Issue #1918, `sql/710`): the state-machine
 * trigger equals its reviewed definition and is the table's only trigger, and a
 * rolled-back probe as `awcms_app` confirms what it refuses (DELETE, a hold
 * born released, moving the scope or the clock of an active hold, reviving or
 * rewriting a released hold) and stamps (the release and creation times) and what it allows (the release, the one thing the
 * application does). The `awcms_app` privilege matrix is `checkRuntimeRoleGrants`
 * over `RETIRED_TENANT_TABLE_PRIVILEGES`.
 */
export async function checkLegalHoldIntegrity(): Promise<SecurityCheckResult> {
  const name = "Legal holds cannot be deleted or rewritten by the runtime role";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of LEGAL_HOLD_GUARD_TRIGGERS) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }

    for (const pin of GUARDED_TABLE_TRIGGER_SETS.filter(
      (set) => set.table === "awcms_data_lifecycle_legal_holds"
    )) {
      const finding = await pinTriggerSet(sql, pin);

      if (finding) findings.push(finding);
    }

    const probe = await probeLegalHoldIntegrity(sql);

    if (probe !== null) findings.push(...probe);

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `The three legal-hold triggers (BEFORE INSERT, UPDATE and DELETE; SECURITY INVOKER, search_path pg_catalog, pg_temp) equal their reviewed bodies and are the table's only triggers${probe === null ? "; the rolled-back behavioural probe was NOT run (this connection cannot assume awcms_app), so only the exact pins stood" : ", and a rolled-back probe as awcms_app confirmed they refuse DELETE (for every role), a hold born released, moving the scope or clock of an active hold, and reviving or rewriting a released hold, stamp the release and creation times from the database clock, and allow the release"}.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the legal-hold integrity guard: ${errorMessage(error)}`
    };
  }
}

/**
 * Issue #2403 (`sql/1233`): the step trigger of a restriction of processing is the
 * reviewed one and the only one on its table, and so is the merge guard on
 * `awcms_profiles`. The rights on the table are `checkRuntimeRoleGrants`.
 */
export async function checkProcessingRestrictionSteps(): Promise<SecurityCheckResult> {
  const name = "A restriction of processing changes only by its reviewed steps";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];

    for (const pin of PROCESSING_RESTRICTION_TRIGGERS) {
      const finding = await pinTriggerFunction(sql, pin);

      if (finding) findings.push(finding);
    }
    for (const pin of GUARDED_TABLE_TRIGGER_SETS.filter(({ table }) =>
      PROCESSING_RESTRICTION_TRIGGERS.some((pin) => pin.table === table)
    )) {
      const finding = await pinTriggerSet(sql, pin);

      if (finding) findings.push(finding);
    }

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "The step guard and the merge guard match the reviewed ones."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the guards of a restriction: ${errorMessage(error)}`
    };
  }
}

/**
 * sql/190 (Issue #1975): the two primary runtime roles carry their own
 * transaction bounds.
 *
 * `statement_timeout` ends one statement; it says nothing about a transaction
 * that ran a fast statement and then sat on its row locks and its pool slot.
 * Three dedicated roles already carry such a bound (sql/428, sql/437,
 * sql/479); `awcms_app` and `awcms_worker`, which take far more locks, carried
 * none. A per-database override of any of the six values is a finding too: it
 * takes precedence over the role-wide one.
 */
export async function checkPrimaryRoleTransactionTimeouts(): Promise<SecurityCheckResult> {
  const name = "The app and worker roles bound their own transactions";
  // `warning`, not `critical`: only a `critical` failure makes
  // `security:readiness` exit non-zero, and a database that has not yet
  // applied sql/190 is behind on a hardening measure, not holding a hole that
  // should stop a release. Issue #1975 rates it low severity itself.
  const severity: CheckSeverity = "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings = [
      ...(await findDedicatedRoleTimeoutFindings(
        sql,
        LEAST_PRIVILEGE_APP_ROLE,
        APP_ROLE_SESSION_TIMEOUTS
      )),
      ...(await findDedicatedRoleTimeoutFindings(
        sql,
        WORKER_ROLE,
        WORKER_ROLE_SESSION_TIMEOUTS
      ))
    ];

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${LEAST_PRIVILEGE_APP_ROLE} and ${WORKER_ROLE} (where provisioned) hold their reviewed idle_in_transaction_session_timeout, transaction_timeout and statement_timeout role-wide, with no per-database override of any of them.`
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the primary roles' transaction bounds: ${errorMessage(error)}`
    };
  }
}

/**
 * The follow-up scope reader (sql/768, Issue #1877, ADR-0183 section 2): its
 * definer owner, search path, volatility, EXECUTE list and exact column grants
 * equal their reviewed definitions, and its behaviour (probed in a transaction
 * that is always rolled back) still answers the coverage questions as the
 * hierarchy adapter does.
 */
export async function checkCrmFollowUpScopeReader(): Promise<SecurityCheckResult> {
  const name =
    "The follow-up scope reader is a narrow definer read and still answers as the hierarchy does";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await pinCrmFollowUpScopeReader(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "awcms_crm_follow_up_recipient_coverage() is SECURITY DEFINER and STABLE with search_path public, pg_temp, owned by the NOLOGIN memberless awcms_crm_follow_up_scope_reader, executable only by its owner and awcms_worker, which holds a column SELECT of exactly the read columns of nine tables and nothing else; its coverage answers (key tenant-wide, scoped only, group, deleted role, own office, ancestor, sibling, tenant-wide pipeline, unknown pipeline, other scope type, not started, ended, revoked, deleted, inactive, cycle, cycle in the ancestors, foreign tenant) hold when probed (a login that cannot run that probe reports it by name as skipped)."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the follow-up scope reader: ${errorMessage(error)}`
    };
  }
}

/**
 * The consent-state reader (sql/972, Issue #1485, ADR-0187 slice S3): its
 * definer owner, search path, volatility, EXECUTE list and exact column grants
 * equal their reviewed definitions, and its answers (read from the consent
 * ledger, latest row of each purpose, any purpose) hold when probed in a
 * transaction that is always rolled back.
 */
export async function checkTelegramConsentStateReader(): Promise<SecurityCheckResult> {
  const name =
    "The consent-state reader is a narrow definer read of the consent ledger";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await pinTelegramConsentStateReader(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "awcms_telegram_engagement_contact_opted_out() is SECURITY DEFINER and STABLE with search_path public, pg_temp, owned by the NOLOGIN memberless awcms_telegram_consent_state_reader, executable only by its owner, awcms_app and awcms_worker, which holds a column SELECT of exactly the read columns of the consent ledger and the contacts and nothing else; its answers (no row, opted in, opted out, any purpose, latest row decides, another account, malformed reference, foreign tenant) hold when probed (a login that cannot run that probe reports it by name as skipped)."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the consent-state reader: ${errorMessage(error)}`
    };
  }
}

/**
 * The consent ledgers a follow-up cadence asks before it starts (sql/1020,
 * Issue #2325, ADR-0187): the domain that lists them, that each of them can
 * answer, and that only the migration owner can change the list.
 */
export async function checkConsentLedgers(): Promise<SecurityCheckResult> {
  const name = "Every registered consent ledger can hold a follow-up cadence";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await pinConsentLedgers(getDatabaseClient());

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            "The domain awcms_crm_follow_up_contactable belongs to the migration owner and lists at least Telegram's consent ledger; every constraint is validated and is exactly one public ledger function IS FALSE; every ledger function is SECURITY DEFINER and STABLE with a search_path ending in pg_temp, an owner without superuser or BYPASSRLS, and EXECUTE for awcms_app and awcms_worker and not PUBLIC; each answers false about an unknown contact when asked as awcms_worker (skipped, and listed as skipped, on a connection that cannot take that role); the hold asks them with its caller's own rights."
        }
      : { name, severity, status: "fail", evidence: findings.join("; ") };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the consent ledgers: ${errorMessage(error)}`
    };
  }
}

/**
 * The #1271 audit, L3: the behavioural probes of the dedicated roles
 * (`awcms_worker`'s secret view, `awcms_social_dispatch`'s secret view and
 * write boundary, `awcms_telegram_engagement_dispatch`) run only when the
 * readiness connection can assume the role. On the usual production
 * `DATABASE_URL` (`awcms_app`) they cannot, and each probe quietly returns
 * "did not run": the exact policy pins are then the only guard. That is
 * reported here as a WARNING, naming the roles, instead of passing silently.
 * Run readiness once with a superuser or role-member connection to prove them.
 */
export async function checkDedicatedRoleProbesRan(): Promise<SecurityCheckResult> {
  const name =
    "Behavioural probes of the dedicated DB roles ran (not only the policy pins)";
  // Strict (production): a probe that cannot run blocks go-live (Issue #1837).
  const severity: CheckSeverity = isStrictReadiness() ? "critical" : "warning";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = probeConnection(getDatabaseClient());
    const rows = (await sql`
      SELECT r.rolname AS role,
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
               OR pg_has_role(current_user, r.oid, 'MEMBER') AS can
      FROM pg_roles r
      WHERE r.rolname IN (${WORKER_ROLE}, ${SOCIAL_DISPATCH_ROLE},
                          'awcms_telegram_engagement_dispatch',
                          ${EMAIL_SENDERS_VERIFY_ROLE}, ${CHANNEL_REPLY_ROLE})
      ORDER BY r.rolname
    `) as { role: string; can: boolean }[];
    const skipped = rows.filter((row) => !row.can).map((row) => row.role);
    const superuser = (await sql`
      SELECT rolsuper FROM pg_roles WHERE rolname = current_user
    `) as { rolsuper: boolean }[];

    // The tenant-isolation probe (#1279, X4) needs a superuser, not a member.
    if (!superuser[0]?.rolsuper) {
      skipped.push(
        `the tenant-isolation probe (${LEAST_PRIVILEGE_APP_ROLE}, ${SOCIAL_SOURCE_CHECK_ROLE})`
      );
      skipped.push(
        `the test-recipient grant probe (${LEAST_PRIVILEGE_APP_ROLE} on awcms_email_test_recipients)`
      );
      skipped.push(
        `the test-recipient retention probe (${WORKER_ROLE} on awcms_email_test_recipients)`
      );
    }

    return skipped.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence:
            rows.length === 0
              ? "No dedicated role is provisioned; there is nothing to probe."
              : `The readiness connection can assume ${rows.map((row) => row.role).join(", ")}, so their rolled-back probes ran.`
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: `The readiness connection cannot assume ${skipped.join(", ")}: their rolled-back behavioural probes did NOT run and only the exact policy pins guarded them. Run security:readiness once with a superuser, or with a member of those roles that is listed in SECURITY_READINESS_DEDICATED_ROLE_MEMBERS (any other member of a dedicated role is itself a finding), to prove what the policies allow and refuse: set SECURITY_READINESS_PROBE_DATABASE_URL to such a login.`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not tell whether the role probes ran: ${errorMessage(error)}`
    };
  }
}

// ---------------------------------------------------------------------------
// 7f. No schema/database CREATE for a restricted role (critical) — #1279 (X3)
// ---------------------------------------------------------------------------

/** sql/420: the minimal role of the scheduled payroll catalog check. */
export const PAYROLL_CATALOG_AUDIT_ROLE = "awcms_catalog_boundary_audit";

/**
 * The role of `payroll:catalog-boundary:job` (sql/420, Issue #1095) holds
 * CONNECT and the catalog views and NOTHING ELSE: it exists, is not SUPERUSER,
 * BYPASSRLS, CREATEDB or CREATEROLE, holds no TABLE- or COLUMN-level privilege
 * (SELECT, INSERT, UPDATE, DELETE, REFERENCES, TRIGGER, TRUNCATE; through
 * PUBLIC or a membership included, which `has_*_privilege` accounts for) on any
 * relation outside the system schemas, is a member of no role, owns no
 * relation, function or schema, and no role is a member of it that could
 * widen it. A role that can read a single payroll row defeats the point of a
 * check whose login sits in a cron container.
 */
export async function checkPayrollCatalogAuditRole(): Promise<SecurityCheckResult> {
  const name =
    "Payroll catalog audit role holds no privilege on any application table";
  const severity: CheckSeverity = "critical";
  const role = PAYROLL_CATALOG_AUDIT_ROLE;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const findings: string[] = [];
    const roleRows = (await sql`
      SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit
      FROM pg_roles WHERE rolname = ${role}
    `) as {
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolinherit: boolean;
    }[];

    if (roleRows.length === 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${role} does not exist: sql/420 has not been applied, and payroll:catalog-boundary:job has no least-privilege role to connect as.`
      };
    }

    const attributes = roleRows[0]!;

    if (
      attributes.rolsuper ||
      attributes.rolbypassrls ||
      attributes.rolcreatedb ||
      attributes.rolcreaterole
    ) {
      findings.push(
        `${role} is SUPERUSER, BYPASSRLS, CREATEDB or CREATEROLE (it must hold CONNECT and nothing else)`
      );
    }

    // sql/420 creates it NOINHERIT: a later GRANT of another role would then not
    // flow to it silently. INHERIT removes that second line of defence.
    if (attributes.rolinherit) {
      findings.push(
        `${role} is INHERIT (sql/420 ships it NOINHERIT; a role it joins would pass its privileges on)`
      );
    }

    // The closure of what the role can reach through a definer: a SECURITY
    // DEFINER function runs with its owner's rights, so a role that may EXECUTE
    // one (directly, through PUBLIC or a membership) reads whatever it reads.
    // There is NO reviewed pin for this role: the set must be empty (the same
    // rule as the #1274 audit L3 for awcms_social_dispatch, with no exceptions).
    const reachableDefiners = (await sql`
      SELECT p.oid::regprocedure::text AS signature,
             pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p
      WHERE p.prosecdef
        AND has_function_privilege(${role}, p.oid, 'EXECUTE')
      ORDER BY 1
    `) as { signature: string; owner: string }[];

    for (const row of reachableDefiners) {
      findings.push(
        `SECURITY DEFINER function ${row.signature} (owner ${row.owner}) is executable by ${role}; it has no reviewed pin`
      );
    }

    const tableGrants = (await sql`
      SELECT n.nspname || '.' || c.relname AS relation
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\_toast%'
        AND (
          has_table_privilege(${role}, c.oid, 'SELECT')
          OR has_table_privilege(${role}, c.oid, 'INSERT')
          OR has_table_privilege(${role}, c.oid, 'UPDATE')
          OR has_table_privilege(${role}, c.oid, 'DELETE')
          OR has_table_privilege(${role}, c.oid, 'TRUNCATE')
          OR has_table_privilege(${role}, c.oid, 'REFERENCES')
          OR has_table_privilege(${role}, c.oid, 'TRIGGER')
        )
      ORDER BY 1
    `) as { relation: string }[];

    for (const row of tableGrants) {
      findings.push(`${role} holds a TABLE-level privilege on ${row.relation}`);
    }

    const columnGrants = (await sql`
      SELECT DISTINCT n.nspname || '.' || c.relname AS relation
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\_toast%'
        AND a.attnum > 0 AND NOT a.attisdropped
        AND (
          has_column_privilege(${role}, c.oid, a.attnum, 'SELECT')
          OR has_column_privilege(${role}, c.oid, a.attnum, 'INSERT')
          OR has_column_privilege(${role}, c.oid, a.attnum, 'UPDATE')
          OR has_column_privilege(${role}, c.oid, a.attnum, 'REFERENCES')
        )
      ORDER BY 1
    `) as { relation: string }[];

    for (const row of columnGrants) {
      findings.push(
        `${role} holds a COLUMN-level privilege on ${row.relation}`
      );
    }

    const memberships = (await sql`
      SELECT g.rolname AS other, 'member of' AS direction
      FROM pg_auth_members m
      JOIN pg_roles g ON g.oid = m.roleid
      WHERE m.member = to_regrole(${role})::oid
      UNION ALL
      SELECT mm.rolname AS other, 'has member' AS direction
      FROM pg_auth_members m
      JOIN pg_roles mm ON mm.oid = m.member
      WHERE m.roleid = to_regrole(${role})::oid
    `) as { other: string; direction: string }[];

    for (const row of memberships) {
      findings.push(`${role} ${row.direction} ${row.other}`);
    }

    const owned = (await sql`
      SELECT 'relation ' || relname AS what FROM pg_class
        WHERE relowner = to_regrole(${role})::oid
      UNION ALL
      SELECT 'function ' || proname FROM pg_proc
        WHERE proowner = to_regrole(${role})::oid
      UNION ALL
      SELECT 'schema ' || nspname FROM pg_namespace
        WHERE nspowner = to_regrole(${role})::oid
    `) as { what: string }[];

    for (const row of owned) {
      findings.push(`${role} owns ${row.what}`);
    }

    return findings.length === 0
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${role} exists, is not SUPERUSER, BYPASSRLS, CREATEDB or CREATEROLE, holds no table- or column-level privilege on any relation, is in no role membership and owns nothing (the scheduled payroll catalog check reads the catalog and no data).`
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: findings.join("; ")
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `The payroll catalog audit role check could not run: ${errorMessage(error)}`
    };
  }
}

/**
 * The scheduled payroll catalog check is only an alarm once the operator has
 * given its role a login (Issue #1095, M3). Until then the job prints
 * `SKIPPED (not activated)` and exits 0, so a deployment that never activates it
 * has NO drift alarm and says nothing about it. This WARNING (never blocking)
 * is the place that says so: it fails while `awcms_catalog_boundary_audit`
 * cannot LOG IN. A fresh or local database therefore shows it; that is the
 * intended nudge, not a failure of the database.
 */
export async function checkPayrollCatalogAuditActivated(): Promise<SecurityCheckResult> {
  const name = "Scheduled payroll catalog check is activated";
  const severity: CheckSeverity = "warning";
  const role = PAYROLL_CATALOG_AUDIT_ROLE;

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const rows = (await sql`
      SELECT rolcanlogin FROM pg_roles WHERE rolname = ${role}
    `) as { rolcanlogin: boolean }[];

    if (rows.length === 0) {
      return {
        name,
        severity,
        status: "fail",
        evidence: `${role} does not exist (sql/420 has not been applied): the daily payroll catalog check cannot run.`
      };
    }

    return rows[0]!.rolcanlogin
      ? {
          name,
          severity,
          status: "pass",
          evidence: `${role} can log in, so the daily payroll:catalog-boundary:job can connect (that PAYROLL_CATALOG_AUDIT_DATABASE_URL is set in the jobs container is not visible from the database).`
        }
      : {
          name,
          severity,
          status: "fail",
          evidence: `${role} has no LOGIN: payroll:catalog-boundary:job prints "SKIPPED (not activated)" and exits 0, so this deployment has NO daily payroll drift alarm. Activate it (docs/awcms/payroll-catalog-boundary-job.md).`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `The payroll catalog activation check could not run: ${errorMessage(error)}`
    };
  }
}

/**
 * Roles allowed to hold CREATE besides the schema/database owner: a deployment
 * whose migrator is a LOGIN member of a NOLOGIN owner role lists it in
 * `SECURITY_READINESS_MIGRATOR_ROLES` (comma separated). Empty by default.
 */
function migratorRolesFromEnv(): string[] {
  return (process.env.SECURITY_READINESS_MIGRATOR_ROLES ?? "")
    .split(",")
    .map((role) => role.trim())
    .filter((role) => role.length > 0);
}

export async function checkNoRestrictedSchemaCreate(
  definerOwners?: readonly string[],
  migrators?: readonly string[]
): Promise<SecurityCheckResult> {
  const name = "No restricted role can CREATE in the schema or the database";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const findings = await findRestrictedCreatePrivileges(
      getDatabaseClient(),
      definerOwners ?? DEFINER_OWNER_ROLES,
      migrators ?? migratorRolesFromEnv()
    );

    return findings.length > 0
      ? {
          name,
          severity,
          status: "fail",
          evidence: `Every SECURITY DEFINER function pins search_path = public, pg_temp, so a role that can CREATE in the schema can plant an object they resolve. Only the schema/database owner and the explicitly allow-listed migrators may hold CREATE, and every SECURITY DEFINER function must pin exactly that search_path: ${findings.join("; ")}.`
        }
      : {
          name,
          severity,
          status: "pass",
          evidence:
            "Only the schema and database owner (and any allow-listed migrator) hold CREATE: PUBLIC, every other LOGIN role, the runtime, worker, setup and dispatch roles and every definer owner do not (ACLs and effective privilege, membership included); every SECURITY DEFINER function pins exactly search_path = public, pg_temp."
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify schema CREATE privileges: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7g. Tenant isolation policies keep their canonical shape (critical) — #1279 (X4)
// ---------------------------------------------------------------------------

export async function checkTenantIsolationPoliciesCanonical(): Promise<SecurityCheckResult> {
  const name =
    "Every FORCE-RLS table keeps its canonical tenant isolation policy";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const sql = getDatabaseClient();
    const { checkedTables, findings } =
      await findTenantIsolationPolicyDrift(sql);
    const probe = await probeTenantIsolationUnderDefinerRead(sql, [
      LEAST_PRIVILEGE_APP_ROLE,
      SOCIAL_SOURCE_CHECK_ROLE
    ]);

    findings.push(...probe.findings);

    return findings.length > 0
      ? {
          name,
          severity,
          status: "fail",
          evidence: `A permissive policy is OR-ed with the tenant isolation policy, and a SECURITY DEFINER function reads on the strength of it, so a widened or extra policy exposes other tenants: ${findings.join("; ")}.`
        }
      : {
          name,
          severity,
          status: "pass",
          evidence: `${checkedTables} FORCE-RLS table(s): each has the canonical FOR ALL tenant isolation policy and no unreviewed permissive policy; ${probe.ran ? `the rolled-back probe saw only its own tenant's rows as ${probe.probedRoles.join(", ")}${probe.skippedRoles.length > 0 ? ` (not probed: ${probe.skippedRoles.join(", ")}, not provisioned or without a read grant)` : ""}` : "the behavioural probe did not run (the connection is not a superuser), so the exact expression pin is the only guard here"}.`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify the tenant isolation policies: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// 7h. No view or materialized view bypasses RLS (critical) — #1347
// ---------------------------------------------------------------------------

export async function checkNoViewBypassesRls(): Promise<SecurityCheckResult> {
  const name = "No view or materialized view bypasses RLS on a FORCE-RLS table";
  const severity: CheckSeverity = "critical";

  try {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL is not set.");
    }

    const { checkedViews, findings } =
      await findViewRlsBypass(getDatabaseClient());

    return findings.length > 0
      ? {
          name,
          severity,
          status: "fail",
          evidence: `A view runs with its owner's privileges and policies unless it is security_invoker (and FORCE RLS does not bind a superuser or BYPASSRLS owner); a materialized view has no RLS at all. Views also need an entry in the reviewed view grant matrix before a restricted role can touch them: ${findings.join("; ")}.`
        }
      : {
          name,
          severity,
          status: "pass",
          evidence: `${checkedViews} view(s)/materialized view(s) in every non-system schema: no view that reaches a FORCE-RLS table lacks security_invoker (whatever its owner), no materialized view over one is owned by a superuser or BYPASSRLS role, no materialized view over one is readable by a restricted role, and no restricted role holds a privilege on a view outside the reviewed matrix.`
        };
  } catch (error) {
    return {
      name,
      severity,
      status: "fail",
      evidence: `Could not verify views: ${errorMessage(error)}.`
    };
  }
}

// ---------------------------------------------------------------------------
// crm_leads business-scope confinement rollback switch (ADR-0181, Issue #1739)
// ---------------------------------------------------------------------------

/**
 * `CRM_LEADS_SCOPE_ENFORCED=false` is the ONE-RELEASE rollback switch of the
 * confinement of leads to the business scope of their pipeline. OFF is FAIL-OPEN
 * by nature: every caller is treated as tenant-wide again, so a person confined
 * to one brand or office can once more list, read, edit, assign, merge, convert
 * and anonymise the leads of every other brand. The switch exists so a planned
 * rollout can be undone without a redeploy of code; it must never be a quiet
 * permanent setting, so it is REPORTED here while it is OFF: a `warning` outside
 * production (the deployment chose it, and it stays visible in every readiness
 * run) and a `critical` failure when `APP_ENV=production` (it blocks go-live: a
 * production deployment must not ship with the confinement of leads off; pre-merge
 * audit L3 of #1814). Only the
 * exact value `false` turns it off; an unset or any other value keeps the
 * confinement on, and `config:validate` rejects a non-boolean outright.
 *
 * Reads the same function the runtime reads (`isCrmLeadsScopeEnforced`), not a
 * second spelling of the rule, so the check cannot report ON while the runtime
 * is OFF.
 */
export function checkCrmLeadsScopeEnforced(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "CRM leads are confined to the business scope of their pipeline (ADR-0181 rollback switch is not OFF)";
  const severity: CheckSeverity =
    env.APP_ENV === "production" ? "critical" : "warning";

  if (env.CRM_LEADS_ENABLED !== "true") {
    return {
      name,
      severity: "info",
      status: "pass",
      evidence:
        'CRM_LEADS_ENABLED is not "true" — the lead pipeline is off for this deployment, so the confinement switch changes nothing.'
    };
  }

  if (!isCrmLeadsScopeEnforced(env)) {
    return {
      name,
      severity,
      status: "fail",
      evidence:
        "CRM_LEADS_SCOPE_ENFORCED=false — the confinement of leads to the business scope of their pipeline is OFF (fail-open): every caller is treated as tenant-wide, so a person confined to one brand or office can reach the leads of every other. The switch exists for ONE release; turn it back on (unset it) and delete it from the environment."
    };
  }

  return {
    name,
    severity,
    status: "pass",
    evidence:
      'CRM_LEADS_SCOPE_ENFORCED is not "false" — leads are confined to the business scope of their pipeline.'
  };
}

/**
 * No behavioural probe was skipped in this run (Issue #1837).
 *
 * A probe seeds rows in a rolled-back transaction and assumes the role it
 * checks, which takes a superuser connection (or a member of that role). On the
 * application's own `awcms_app` login every one of them used to answer "did not
 * run" and the report stayed green on the exact catalogue pins alone, which is a
 * comparison, not a proof. Each skip is now recorded by name
 * (`scripts/lib/readiness-probe-skips.ts`) and this check, which reads the
 * register after every probing check has run, fails by name:
 *
 *  - `critical` when `APP_ENV=production` (strict: an unproven boundary blocks
 *    go-live; run readiness from a connection that can probe, see
 *    `docs/awcms/production-readiness.md`);
 *  - `warning` elsewhere (a development database may run the pins only, but the
 *    skip stays visible in every run).
 *
 * The caller passes the environment so the severity is testable; the register
 * is the module's own (reset at the start of `runSecurityReadinessChecks`).
 */
export function checkBehaviouralProbesRan(
  env: NodeJS.ProcessEnv = process.env
): SecurityCheckResult {
  const name =
    "No behavioural probe was skipped (every rolled-back probe ran, not only the pins)";
  const strict = isStrictReadiness(env);
  const severity: CheckSeverity = strict ? "critical" : "warning";
  const skipped = listSkippedProbes();

  if (skipped.length === 0) {
    return {
      name,
      severity,
      status: "pass",
      evidence:
        "Every behavioural probe that applies to this database ran on the checking connection."
    };
  }

  return {
    name,
    severity,
    status: "fail",
    evidence: `${skipped.length} behavioural probe(s) did NOT run, so only the exact catalogue pins stood for them: ${skipped.join(", ")}. A probe seeds rows in a rolled-back transaction and assumes the role it checks, which needs a superuser connection (or a member of that role); ${strict ? "APP_ENV=production is strict, so this blocks go-live: set SECURITY_READINESS_PROBE_DATABASE_URL to a login that can probe" : "outside production this is a warning: set SECURITY_READINESS_PROBE_DATABASE_URL to a superuser login once to prove them"}.`
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export async function runSecurityReadinessChecks(): Promise<
  SecurityCheckResult[]
> {
  // The skip register is per run: a stale entry must not outlive its run.
  resetSkippedProbes();

  // Before every check: the probes ask `probeConnection` for their login.
  const probeLogin = await openProbeConnection(getDatabaseClient);

  try {
    const results = await runChecks();

    if (probeLogin !== null) {
      // Fails closed: a probe reads any error as a refusal, so one cut short
      // statement makes its answers unreliable.
      const cutShort = probeStatementsCutShort();

      results.push({
        name: "The probe login reaches the database under check",
        severity: "critical",
        status: probeLogin.usable && cutShort.length === 0 ? "pass" : "fail",
        evidence:
          cutShort.length === 0
            ? probeLogin.evidence
            : `${cutShort.length} probe statement(s) were cut short by a timeout or a deadlock (SQLSTATE ${[...new Set(cutShort)].join(", ")}), so the probe results of this run are not proof. Run security:readiness again when the database is not holding those locks.`
      });
    }

    // A probe reports the database's own error text, so the whole report is
    // cleaned of the probe login's secrets, whatever produced a line.
    return results.map((result) => ({
      ...result,
      evidence: redactProbeSecrets(result.evidence)
    }));
  } finally {
    await closeProbeConnection();
  }
}

async function runChecks(): Promise<SecurityCheckResult[]> {
  return [
    await checkNoHardcodedSecret(),
    checkEnvNotTracked(),
    await checkPasswordHashingModern(),
    await checkLoginLockoutImplemented(),
    await checkRlsEnabled(),
    await checkAppDbUserNotSuperuser(),
    await checkLeastPrivilegeRoleProvisioned(),
    await checkRuntimeRoleGrants(),
    await checkWorkerSetupRoleGrants(),
    await checkWorkerJobsReachableWithoutWorkerUrl(),
    await checkWorkerCredentialColumnsUnreadable(),
    await checkTelegramEngagementDispatchRole(),
    await checkEmailSendersVerifyRole(),
    await checkSessionContainmentFunction(),
    await checkRetainedProfileAnonymization(),
    await checkCrmLeadRetentionSweep(),
    await checkCrmLeadErasureNotice(),
    await checkCrmLeadSweepTimeZone(),
    await checkProfileErasureNotices(),
    await checkProfileErasureNoticeState(),
    await checkCrmLeadContactRekeyRole(),
    await checkChannelSecretCiphertextAccess(),
    await checkSyncNodeKeyAccess(),
    await checkSyncNodeKeyMaterial(),
    await checkCrmLeadFunnelBoundary(),
    await checkInventoryReconcileBoundary(),
    await checkDefinerRetentionPurges(),
    await checkWorkflowRetentionExpand(),
    await checkCrmLeadWebsiteIntake(),
    await checkEmailTestRecipientsGrants(),
    await checkEmailTestRecipientsRetention(),
    await checkPayrollCatalogAuditRole(),
    await checkPayrollCatalogAuditActivated(),
    await checkChannelAccountsAccessGuards(),
    await checkMediaVisibilityGuards(),
    await checkChannelAccountsClaimGuards(),
    await checkCrmFollowUpStampGuards(),
    await checkProfileLinkEvidenceCleanupGuards(),
    await checkPayrollRetentionRoleGuards(),
    await checkLegalHoldIntegrity(),
    await checkProcessingRestrictionSteps(),
    await checkErasureRecorders(),
    await checkCrmFollowUpScopeReader(),
    await checkTelegramConsentStateReader(),
    await checkConsentLedgers(),
    await checkPrimaryRoleTransactionTimeouts(),
    await checkDedicatedRoleProbesRan(),
    await checkDefinerOwnerRolesNoLogin(),
    await checkAbacPolicyVersionBump(),
    await checkPasskeyStoreGuards(),
    await checkNoRestrictedSchemaCreate(),
    await checkTenantIsolationPoliciesCanonical(),
    await checkNoViewBypassesRls(),
    checkAbacDefaultDeny(),
    checkDataLifecycleRegistryValid(),
    checkDataLifecycleLegalHoldReleaseSeparate(),
    await checkAuditLogTableReachable(),
    await checkPlatformTenantIdentifiable(),
    checkEnvConfigValid(),
    await checkPayrollAddendumOnRecord(),
    await checkGeolocationSwitchedOn(),
    await checkHrLocationEvidenceErasure(),
    checkSyncHmacSecretNotDefault(),
    checkSyncLegacySignaturesRefused(),
    checkMfaEncryptionKeyConfigured(),
    checkMfaRecoveryPepperConfigured(),
    checkSsoCredentialEncryptionKeyConfigured(),
    checkCommentsSecretsConfigured(),
    checkEdgeCacheConfigured(),
    checkPrivateMediaConfigCoherent(),
    checkOnlineAuthSecurityReady(),
    await checkSsoBreakGlassReady(),
    checkMfaEnrolmentAvailableForRequiredPermissions(),
    await checkMfaRequiredPermissionHolders(),
    await checkHrEmploymentLinksMatchProfile(),
    await checkCommissionAccrualsNotSelfSettled(),
    checkTurnstileReady(),
    checkCrmLeadsScopeEnforced(),
    checkLoginRateLimitImplemented(),
    checkRouteRateLimitMode(),
    checkSecurityHeadersBuilt(),
    await checkResponseCompressionOwnership(),
    await checkPushAuthSecretsEncryptedAtRest(),
    checkPushAuthSecretRingConfigured(),
    checkIdentifierProtectionRingsConfigured(),
    checkPayoutAccountRingsConfigured(),
    await checkPushAuthSecretKeyIds(),
    await checkPayoutAccountKeyIds("ciphertext"),
    await checkPayoutAccountKeyIds("hash"),
    await checkTelegramChatKeyIds(),
    await checkWebsiteEngagementTokenKeyIds(),
    await checkWebsiteEngagementContactKeyIds(),
    await checkEmailRecipientHashKeyIds(),
    await checkOutboundHoldSettable(),
    // After EVERY probing check (it reads the skip register), and before the
    // pool-closing check below.
    checkBehaviouralProbesRan(),
    // MUST stay last: it closes the shared database pool when it finishes.
    await checkEntitlementBlastRadius()
  ];
}

function statusIcon(result: SecurityCheckResult): string {
  return result.status === "pass" ? "PASS" : "FAIL";
}

export function printReport(results: SecurityCheckResult[]): boolean {
  console.log("security:readiness — production security readiness checklist");
  console.log("");

  for (const result of results) {
    console.log(
      `[${statusIcon(result)}] (${result.severity}) ${result.name}\n    ${result.evidence}`
    );
  }

  // Always printed, empty or not: a skipped probe must be visible in every run.
  const skippedProbes = listSkippedProbes();

  console.log("");
  console.log(
    skippedProbes.length === 0
      ? "Behavioural probes skipped: none."
      : `Behavioural probes skipped (${skippedProbes.length}): ${skippedProbes.join(", ")}.`
  );

  console.log("");
  console.log("Out of scope for this base (documented, not silently dropped):");

  for (const item of OUT_OF_SCOPE_ITEMS) {
    console.log(`  - ${item.name}: ${item.reason}`);
  }

  const criticalFailures = results.filter(
    (result) => result.severity === "critical" && result.status === "fail"
  );
  const warningFailures = results.filter(
    (result) => result.severity === "warning" && result.status === "fail"
  );

  console.log("");
  console.log(
    `Summary: ${results.length} check(s) run, ${criticalFailures.length} critical failure(s), ${warningFailures.length} warning failure(s).`
  );

  if (criticalFailures.length > 0) {
    console.log("GO-LIVE DIBLOKIR — critical finding(s) present:");
    for (const failure of criticalFailures) {
      console.log(`  - ${failure.name}: ${failure.evidence}`);
    }
    return false;
  }

  console.log("No critical findings — security:readiness passes.");
  return true;
}

async function main() {
  try {
    const results = await runSecurityReadinessChecks();
    const passed = printReport(results);

    if (!passed) {
      process.exitCode = 1;
    }
  } catch (error) {
    // Never the raw error object: it may carry the probe login's URL.
    console.error(redactProbeSecrets(safeErrorDetail(error)));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
