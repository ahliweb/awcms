/**
 * Module descriptor contract (docs/awcms/10_template_kode_coding_standard.md
 * §Module descriptor). Trusted code-only metadata — written by a module's own
 * `module.ts`, never user/tenant-controlled, never carries a runtime secret.
 */

import type { ModuleInboxConversationSource } from "./inbox-source-contract";
import type { SubjectDataEraser } from "./subject-data-eraser-contract";
import type { ModuleDomainEventConsumer } from "./domain-event-consumer-contract";
import type { ModuleWhatsappAttachmentSource } from "./whatsapp-attachment-contract";
import type { ModuleWhatsappInboundHandler } from "./whatsapp-inbound-contract";
import type { ModuleWhatsappMediaReceiver } from "./whatsapp-media-contract";
import type {
  ModulePublicFormChallengeForm,
  ModulePublicFormChallengeProvider
} from "./public-form-challenge-contract";

/** Descriptive category only — not itself an authorization or enable/disable mechanism. */
export type ModuleType = "base" | "system" | "domain" | "integration";

/**
 * `disabled` here means globally disabled by code/deployment — not a
 * per-tenant toggle (that is separate database state, added when the
 * module-management module lands).
 */
export type ModuleLifecycleStatus =
  "active" | "experimental" | "deprecated" | "maintenance" | "disabled";

export type ModuleApiContract = {
  openApiPath: string;
  /**
   * The module's primary API prefix — for display, docs and the
   * `openapi_documented` readiness signal. NOT a claim of ownership on its own:
   * see `routes`.
   */
  basePath: string;
  /**
   * Every route prefix this module owns, API and public alike.
   *
   * Added by Issue #256. `basePath` alone could not express ownership, and one
   * module proved it: `tenant_admin` declared `basePath: "/api/v1"`, which is a
   * prefix of every route in the application. Resolve a route to the
   * longest-matching `basePath` and `tenant_admin` swallowed 36 it does not own
   * — all of `/api/v1/access`, `/api/v1/roles`, `/api/v1/users`, `/api/v1/abac`
   * and `/api/v1/identity` (`identity_access`), plus `/api/v1/tenant/modules`
   * (`module_management`). Ownership was therefore not derivable at all, and
   * any gate built on it would have accused the wrong module.
   *
   * A list, because ownership genuinely is not one prefix: `tenant_admin` owns
   * `/api/v1/{offices,settings,setup}`, and `/api/v1/tenant` is SPLIT between
   * `tenant_domain` (`/domains`) and `module_management` (`/modules`).
   * Longest-prefix wins, so a split like that resolves without special cases.
   *
   * Public non-API surfaces belong here too (`/blog/{tenantCode}`, `robots.txt`,
   * `/search`, `/theming`) — they are routes a module owns just as much as its
   * `/api/v1` ones, and leaving them out is what let 30 real routes belong to
   * nobody.
   *
   * Omitted means "`[basePath]`", so every existing descriptor keeps working.
   * `modules:routes:check` requires the resulting map to cover every file under
   * `src/pages` exactly once, or name it in a reviewed platform/public
   * allow-list.
   */
  routes?: string[];
};

export type ModuleEventContract = {
  asyncApiPath?: string;
  publishes?: string[];
  subscribes?: string[];
};

/**
 * Who a permission can ever be held BY (ADR-0053) — not what it lets you do.
 *
 * `tenant` (the default, and what every permission in this base was before the
 * field existed): an ordinary per-tenant permission. It is seeded into the
 * global catalogue and granted to a tenant's `owner` role when that tenant is
 * created.
 *
 * `platform`: the action's effect crosses tenant boundaries, so it is NEVER
 * included in the blanket grant a new tenant's owner receives, and the
 * authorization chokepoint additionally refuses it unless the acting tenant IS
 * the platform tenant (`lib/tenant/platform-tenant.ts`). Two independent
 * mechanisms on purpose: a grant that leaks — by a hand-written INSERT, a
 * restored backup, a future provisioning path that forgets the filter — still
 * cannot be exercised from another tenant.
 */
export type ModulePermissionScope = "tenant" | "platform";

export type ModulePermissionDescriptor = {
  activityCode: string;
  action: string;
  description: string;
  /**
   * Defaults to `"tenant"` when omitted, which is what every existing
   * descriptor means. Declared HERE (in code) rather than read from the
   * database at request time so the chokepoint needs no extra query per call;
   * `tests/platform-scoped-permissions.test.ts` pins this declaration against
   * the migration that seeds it, so the two cannot drift apart silently.
   */
  scope?: ModulePermissionScope;
  /**
   * `true` declares that exercising this permission requires the acting PERSON
   * to have an enrolled MFA factor (ADR-0141, finding PS-13).
   *
   * Omitted means `false`, which is what every existing descriptor already
   * meant. It is a REFUSAL condition on an otherwise-allowed decision, enforced
   * at the `authorizeInTransaction` chokepoint: a holder with no active factor
   * is refused `403 MFA_ENROLMENT_REQUIRED` with the way to enrol, and a machine
   * credential — which can never hold a factor — is refused outright. It is
   * NOT a step-up: it does not demand a fresh second-factor proof, it demands
   * that one CAN be given. Step-up stays the owning module's own conditional
   * call (ADR-0141 §4), and once this flag has been satisfied that call is
   * always applicable, because an enrolled holder is exactly who it applies to.
   *
   * Declared here, in code, and never read from the database: a flag a row
   * could clear would be a requirement a single UPDATE removes while every check
   * stays green (the argument ADR-0053 §3 makes for `scope`). There is
   * accordingly no column and no migration.
   *
   * Mark only a permission whose misuse by an account protected by a password
   * alone is unacceptable — money movement, disclosure of a recoverable secret,
   * and the authority to change the rules those depend on. Every flag removes
   * that permission from anyone who has not enrolled, so a flag on a routine
   * permission is a lockout the tenant did not choose.
   */
  requiresMfaEnrolment?: boolean;
};

/**
 * One permission of THIS module that has no admin screen yet (`4.13.0`, Issue
 * #1463). The descriptor-side twin of an entry in
 * `scripts/admin-screen-coverage-ledger.ts`: "nobody has built it", never "an
 * operator should not". The shrink-only rule is the same gate's: once a screen
 * claims the permission the declaration turns the gate RED until deleted.
 */
export type ModuleScreenPending = {
  /** Full `module.activity.action` key; MUST belong to the declaring module. */
  permission: string;
  /** Why no screen exists yet. Required and non-blank. */
  reason: string;
};

/**
 * One environment rule a module declares for a variable it owns (`4.15.0`,
 * Issue #1466). Same vocabulary as the central rules in
 * `scripts/validate-env.ts`, minus `required`: a module cannot make a deployment
 * fail to boot on its own say-so, only the central rules can.
 */
export type ModuleEnvironmentRule = {
  name: string;
  type: "string" | "int" | "bool" | "url-postgres" | "url-http" | "enum";
  values?: readonly string[];
  min?: number;
  /** A secret that may not hold a placeholder value in production. */
  secret?: boolean;
};

/** A variable read through a computed expression no scan can see literally. */
export type ModuleEnvironmentComputedRead = {
  name: string;
  /** Inside the module's own directory. */
  file: string;
  /** RegExp SOURCE matched against the file with comments stripped. */
  needle: string;
  reason: string;
};

/** A secret handed only to the named jobs; narrows, never widens. */
export type ModuleEnvironmentJobScopedSecret = {
  name: string;
  reason: string;
  jobs: readonly { target: string; reason: string }[];
};

export type ModuleEnvironmentContract = {
  rules?: ModuleEnvironmentRule[];
  /** `.env.example`-style lines for variables the module owns. */
  exampleFragment?: string;
  computedReads?: ModuleEnvironmentComputedRead[];
  jobScoped?: ModuleEnvironmentJobScopedSecret[];
};

/**
 * A reasoned refusal about one table of THIS module (`4.16.0`, Issue #1467):
 * "this table is bounded by design" or "this table holds nothing about a
 * person". The descriptor-side twin of a line in `BOUNDED_BY_DESIGN` /
 * `NO_SUBJECT_DATA`.
 */
export type ModuleExemptionEntry = {
  /** `awcms_*` table; MUST exist in `sql/` and be WRITTEN by this module's own code (a literal INSERT/UPDATE/DELETE outside `module.ts`; Issue #1748). */
  table: string;
  /** The mechanism a reviewer can dispute. Substance is enforced per list. */
  reason: string;
};

/**
 * A file of THIS module allowed to name an access-grant table (`4.16.0`,
 * Issue #1467): the descriptor-side twin of a `GRANT_READERS` entry.
 */
export type ModuleFileExemption = {
  /** Repo-relative path inside this module's own `src/modules/<key>/`. */
  file: string;
  reason: string;
};

export type ModuleExemptions = {
  boundedByDesign?: ModuleExemptionEntry[];
  noSubjectData?: ModuleExemptionEntry[];
  /** Never accepted from `identity_access` (it owns the grant model). */
  grantReaders?: ModuleFileExemption[];
};

/**
 * What a module's integration-harness request hook is shown (`4.17.0`, Issue
 * #1469). Deliberately small and read-only: no headers to rewrite, no `locals`,
 * no handler, no database.
 */
export type ModuleHarnessRequest = {
  method: string;
  /** Path without the query string. */
  pathname: string;
  /** The `X-AWCMS-Tenant-Id` header the test sent, if any. */
  tenantHeader: string | null;
};

/**
 * A hook returns JSON-body fields to ADD to the request (e.g. a solved
 * challenge) or `null`. The harness merges them UNDER the caller's own fields,
 * so a hook can never overwrite what a test deliberately sent.
 */
export type ModuleHarnessRequestHook = (
  request: ModuleHarnessRequest
) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;

/**
 * A pre-request requirement of this module's own routes that the integration
 * harness must satisfy for every `invoke` (`4.17.0`, Issue #1469), instead of a
 * hand-added line in `tests/integration/harness.ts`.
 */
export type ModuleHarnessHook = {
  /** Unique kebab-case key; a test opts out with `invoke(..., { hooks: { [key]: false } })`. */
  key: string;
  /** Repo-relative `src/modules/<key>/testing/*.ts` exporting `harnessRequestHook`. */
  file: string;
  /** Paths of the module's OWN OpenAPI fragment the hook applies to (`{param}` allowed). */
  paths: string[];
  /** Why the harness must add this on the module's behalf. Substantive. */
  reason: string;
};

/**
 * A non-tenant session setting (GUC) a migration of THIS module reads with
 * `current_setting(...)` (`4.18.0`, Issue #1470): the descriptor-side twin of the
 * allow-list in `tests/migration-tenant-guc-consistency.test.ts`.
 */
export type ModuleMigrationSetting = {
  /** `awcms.<module_key>.<name>`: the prefix binds the setting to this module. */
  name: string;
  /** What the setting switches and why it carries no authorization decision. */
  reason: string;
};

export type ModuleAppPrivilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/**
 * The runtime privileges `awcms_app` is expected to hold on ONE tenant-scoped
 * (FORCE RLS) table of THIS module, when that is NARROWER than the default of all
 * four verbs (`4.19.0`, Issue #1471): the descriptor-side twin of an entry in
 * `RETIRED_TENANT_TABLE_PRIVILEGES` in `scripts/security-readiness.ts`. It
 * DECLARES an expectation about the migrated database; it grants nothing, and it
 * has no field for any role other than `awcms_app`.
 */
export type ModuleExpectedPrivilege = {
  /** `awcms_*` table; MUST exist in `sql/`, have FORCE RLS and be WRITTEN by this module's own code (a literal INSERT/UPDATE/DELETE outside `module.ts`; Issue #1748). */
  table: string;
  /** The exact set `awcms_app` may hold: non-empty and STRICTLY narrower than all four. */
  appMay: ModuleAppPrivilege[];
  /** Why the table is narrower than the default. Substantive. */
  reason: string;
};

export type ModuleNavigationEntry = {
  labelKey: string;
  /**
   * The ENGLISH text rendered for this link, which is also its gettext msgid
   * (`4.12.0`, Issue #1462).
   *
   * Until this field, every label lived in the central `SIDEBAR_LABELS` table of
   * `module-management/domain/sidebar-menu.ts`, so each module that added a
   * screen edited one shared file. A module may now declare its own label here.
   * Both are read during the transition. The central table WINS when it has the
   * key (a descriptor can add a label, never change one it does not own), and
   * `tests/admin-navigation-registry.test.ts` fails when the two disagree, when
   * two entries sharing a `labelKey` disagree, or when neither supplies one. The
   * text must be declared in `locales/*.po` (or a module fragment, #1460):
   * `tests/i18n-sidebar-labels.test.ts` reads descriptor labels too.
   *
   * The link's icon needs no new field: `icon` below already wins over the
   * central default-icon table, and must name a glyph `ADMIN_ICON_PATHS` has.
   */
  label?: string;
  path: string;
  icon?: string;
  order?: number;
  group?: string;
  requiredPermission?: string;
  /**
   * Further permissions that ALSO make the link visible (`4.4.0`, Issue #965).
   *
   * `requiredPermission` names one key; a screen with several independent
   * panels, each gated on its own key, cannot be reached from a menu that
   * checks only one of them (a diagnostics-only administrator would never see
   * the link). The link is shown when the caller holds `requiredPermission` OR
   * ANY key listed here. Visibility only, never authorization: every target
   * route still runs its own server-side guard, so a visible link grants
   * nothing. Each key must be a permission the declaring module declares.
   */
  requiredAnyPermission?: readonly string[];
  /**
   * A small count shown as a badge beside the link's label (`.admin-sidebar-
   * count` in `admin.css`, awcms-one#170) — an unread count, a pending-review
   * queue depth, that sort of thing.
   *
   * Optional and populated by NOTHING today: this field only defines the
   * shape a future module can use, it does not itself compute a count for any
   * existing entry. `sidebar-menu.ts`'s `SidebarDefaultEntry`/`ComposedEntry`
   * carry it through unchanged; `AdminLayout.astro` renders the badge only
   * when a composed entry actually has one.
   */
  badgeCount?: number;
  /**
   * The labelled sub-group of the sidebar this entry sits in (`4.20.0`, Issue
   * #1779). A catalogue key: `SIDEBAR_SECTION_LABELS` (or the shared table) in
   * `module-management/domain/sidebar-menu.ts` resolves it, and a key that
   * table does not know renders as its own text, which is also its gettext msgid
   * — so a module can name a section without editing that file (see
   * `sectionLabel`).
   *
   * Entries of ONE module that name the same section render as one fold under
   * the module's menu type; a module that declares none renders exactly as it
   * did before this field. Presentation only: it changes no
   * `requiredPermission`, route, guard or tenant-module filter, so it can never
   * reveal a link. `tests/sidebar-sections.test.ts` proves, per permission set,
   * that the visible paths are identical before and after grouping.
   */
  sectionLabelKey?: string;
  /**
   * The ENGLISH text of `sectionLabelKey` (`4.20.0`, Issue #1779), the section
   * twin of `label`: also the gettext msgid, declared in `locales/*.po`. The
   * central section tables WIN when they have the key, so a descriptor can add a
   * heading nobody owns and never rewrite one that is owned.
   */
  sectionLabel?: string;
  /**
   * `"shared"` makes every entry — of ANY module in the same menu type — that
   * names this `sectionLabelKey` render as ONE fold (`4.20.0`, Issue #1779). It
   * is how the platform ("System") menu gathers entries of many modules under
   * six common headings. Absent, a section groups per module. Meaningless
   * without `sectionLabelKey`.
   */
  sectionScope?: "shared";
};

/**
 * A small indicator a module draws in the admin TOPBAR (`4.21.0`, Issue #1782):
 * an icon that links to a screen and carries a count — unread messages, items
 * waiting for review.
 *
 * Declared data, not shell code: the shell draws every indicator the viewer may
 * see and runs ONE generic poller (`src/lib/ui/admin-topbar-indicators.ts`) for
 * all of them, so a module adds a count without touching `AdminLayout.astro`.
 *
 * **Visibility is not authorization.** `requiredPermission` decides only
 * whether the icon is DRAWN for this viewer; it is required (an indicator with
 * no permission would be drawn for everyone, so the contract has no such shape)
 * and must be a permission this module declares. The thing that matters is the
 * endpoint: `countPath` MUST authorize its own caller (default-deny, tenant
 * context, `authorizeInTransaction`) and answer
 * `{ success: true, data: { count: <non-negative integer> } }` and nothing
 * else. The shell never trusts the drawn icon as a gate, and the poller stops
 * for an indicator whose endpoint answers 401/403/404.
 *
 * Shape rules are enforced by `modules:compose:check`
 * (`module-management/domain/topbar-indicators.ts`): same-origin paths only
 * (`href` under `/admin`, `countPath` under `/api/v1/`), no scheme, no
 * traversal, no query string.
 */
export type ModuleTopbarIndicator = {
  /** Lower snake case, unique across the registry (it is the DOM identity). */
  key: string;
  /** Catalogue key of the accessible label, like `ModuleNavigationEntry.labelKey`. */
  labelKey: string;
  /** The ENGLISH text of `labelKey` (also its gettext msgid); the central sidebar table wins when it has the key. */
  label?: string;
  /** A glyph `ADMIN_ICON_PATHS` has; an unknown name draws a neutral dot. Defaults to `bell`. */
  icon?: string;
  /** Where the indicator links: an admin screen path. */
  href: string;
  /** The same-origin API path that returns the number. GET only, no query string. */
  countPath: string;
  /** A permission of the declaring module; the icon is drawn only for a holder. */
  requiredPermission: string;
  /** Position among the indicators (ascending); ties by module then key. */
  order?: number;
};

export type ModuleSettingsContract = {
  schemaVersion?: number;
  defaults?: Record<string, unknown>;
};

/**
 * When a job runs, in a form a machine can install.
 *
 * `recommendedSchedule` has always been free prose ("Every 1-2 minutes via
 * cron/systemd timer."). Prose is readable and unexecutable, and the result was
 * measurable: on the production host `crontab -l` carried exactly ONE of the 32
 * declared jobs. Scheduled publishing never fired, the domain-event outbox was
 * never drained, push delivery was inert, and the entire retention family never
 * ran — which means the retention guarantees ADR-0094 states were enforced by
 * nothing at all. Nothing reported this, because a job that is never scheduled
 * produces no error; it produces silence.
 *
 * So the schedule becomes data. `jobs:crontab:generate` renders the crontab from
 * these declarations, and `jobs:schedule:check` fails when a job declares none —
 * a new job can no longer be born dormant.
 */
export type ModuleJobSchedule =
  | {
      mode: "manual";
      /**
       * Why this job is NOT on a timer. Required, and it must be a structural
       * reason ("one-shot data migration", "run before a deploy"), not "nobody
       * got round to it" — that answer belongs in a cron expression.
       */
      because: string;
    }
  | {
      mode: "cron";
      /** Standard five-field cron expression, e.g. `*​/2 * * * *`. UTC. */
      expression: string;
      /**
       * What happens the FIRST time this runs on a system where it has never
       * run.
       *
       * This is not ceremony. Enabling these jobs on a deployment that has been
       * up for months is not "resuming a schedule" — for some of them it is a
       * single unbounded action against a backlog that accumulated the whole
       * time: every overdue post published at once, every queued push delivered
       * to real devices, every row past its retention deleted in one pass. Each
       * of those is the CORRECT behaviour and still needs to be seen before it
       * happens once.
       *
       * `bounded` — the first run costs no more than any later run.
       * `review-before-first-run` — do a `--dry-run` and read the counts first.
       * `active-with-backlog` — the first run does act on a backlog, and the
       * owner decided that the job ships switched on all the same (Issue #2405).
       * Read `--dry-run` before installing the schedule.
       */
      backlog: "bounded" | "review-before-first-run" | "active-with-backlog";
      /** Required unless `backlog` is `bounded`: what the first run would do. */
      backlogNote?: string;
    };

export type ModuleJobDescriptor = {
  command: string;
  purpose: string;
  /** Human prose. Kept for the operator-facing API; `schedule` is the executable form. */
  recommendedSchedule?: string;
  /** Machine-readable schedule — see `ModuleJobSchedule`. */
  schedule?: ModuleJobSchedule;
  environmentNotes?: string;
  safeInOfflineLan?: boolean;
};

export type ModuleHealthContract = {
  hasHealthCheck?: boolean;
  hasReadinessCheck?: boolean;
};

/**
 * Deployment profile names (Issue #178, epic #177 ERP-readiness, ADR-0025).
 * Same three operating profiles `docs/awcms/deployment-profiles.md` defines
 * (development / production / offline-LAN). Declared inline here
 * as string literals rather than imported from a config module, to keep
 * this contract file dependency-free — every module's `module.ts`
 * transitively depends on this file, so it must never import anything itself.
 * Build-time
 * composition (`module-management/domain/module-composition.ts`) compares
 * these structurally (plain string equality), so keeping the list in sync
 * with the deployment-profiles doc is a documentation obligation, not a
 * compile-time-enforced one.
 *
 * `staging` was REMOVED by ADR-0083 as amended on 11 August 2026. The ADR as
 * first written kept it and listed its deletion under REJECTED ("revoking a
 * capability from every template user"); the repo owner overrode that, so the
 * profile does not exist anywhere — not as this repo's topology, and not as an
 * option offered downstream. Nothing about the removal is enforced at runtime:
 * composition compares plain strings, so a descriptor that reaches this build
 * as DATA carrying `"staging"` is simply a profile no dependency declares. What
 * the union buys is the authoring path — every `module.ts` in the family is
 * TypeScript, so a stale `deploymentProfiles: ["staging"]` is a compile error
 * rather than a silent no-op. Do not re-add it to "be compatible": an
 * environment name nothing deploys to is exactly the confidently-wrong artefact
 * ADR-0083 exists to remove.
 */
export type ModuleDeploymentProfile =
  "development" | "production" | "offline-lan";

export type ModuleCompatibilityContract = {
  minAppVersion?: string;
  /**
   * Deployment profiles (`docs/awcms/deployment-profiles.md`) this module is
   * declared compatible with
   * (Issue #178). Absence means "no constraint declared", the same
   * convention `minAppVersion`'s absence already uses (compatible with every
   * profile). Build-time composition reports a
   * `deployment_profile_incompatible` issue when a module claims a profile
   * one of its own lifecycle `dependencies` does not support.
   */
  deploymentProfiles?: readonly ModuleDeploymentProfile[];
};

/**
 * One capability this module's application/domain code consumes from ANOTHER
 * module, via a port (ADR-0011) — `_shared/ports/*.ts` defines the actual
 * TypeScript interface; `providedBy` names the module whose adapter
 * implements it, wired at the composition root, never a direct cross-module
 * import inside `application`/`domain`. Deliberately separate from
 * `dependencies` (which governs enable/disable LIFECYCLE ORDERING only):
 * `capabilities` documents a SOURCE-LEVEL relationship, not a lifecycle
 * constraint. `optional: true` means the CONSUMING module's own feature
 * degrades safely when the capability resolves to "not applicable" for a
 * given tenant/request.
 */
export type ModuleCapabilityDependency = {
  capability: string;
  providedBy: string;
  optional?: boolean;
};

/** Trusted, code-only capability declaration (ADR-0011, `capability-contract-versions.ts`). */
export type ModuleCapabilityContract = {
  /** Capability names THIS module provides an adapter for (matches a port in `_shared/ports/`), for other modules to declare in their own `consumes`. */
  provides?: readonly string[];
  consumes?: readonly ModuleCapabilityDependency[];
};

/** One `derived.*` e-mail category a module owns (ADR-0164). */
export type ModuleEmailTemplateCategory = {
  /** `derived.<name>`, lower-case snake segments. Base categories are fixed in `email`. */
  category: string;
  /** The variable allow-list; a variable not on it is never substituted. */
  allowedVariables: readonly string[];
  /**
   * `true` when the category is enqueued from an `awcms_worker` transaction (a
   * domain-event consumer, a job). The database refuses a worker insert in any
   * category that is not a row of `awcms_email_worker_categories`, so the
   * module's migration must seed one; `bun run extension-points:check` fails
   * if it does not. Omit for categories enqueued on the request path.
   */
  workerInsert?: boolean;
};

/**
 * One BASE e-mail category (not `derived.*`) a module's `awcms_worker`
 * transactions enqueue (ADR-0164). Base categories cannot be redeclared in
 * `emailTemplateCategories`; this is how the owning module claims the worker
 * allowance. `bun run extension-points:check` requires the claim and the rows
 * of `awcms_email_worker_categories` to match exactly.
 */
export type ModuleWorkerEmailCategory = {
  category: string;
  /** Why this module's worker transaction sends it; reviewed with the claim. */
  reason: string;
};

/** One WhatsApp template a module owns (ADR-0164); the shape `registerWhatsappTemplate` validates. */
export type ModuleWhatsappTemplate = {
  /** `<moduleKey>.<name>`, lower-case snake segments. */
  key: string;
  version: number;
  purpose: "transactional" | "security" | "marketing";
  body: string;
  variables: readonly string[];
  secretVariables?: readonly string[];
  /** Meta's name for it. With purpose `security`, exactly one secret variable: Meta sends the code and nothing else (Issue #2254). */
  providerTemplate?: { name: string; language: string };
  /**
   * Issue #2324. `at_most_once`: a message the provider MAY have taken is never
   * sent again. Omitted: `at_least_once`, it is repeated.
   */
  deliveryPolicy?: "at_most_once" | "at_least_once";
  /**
   * Issue #2324. Variables that keep their line breaks and may be up to 4,096
   * characters. Not together with `providerTemplate`.
   */
  multilineVariables?: readonly string[];
  /**
   * Issue #2341. The body and the variables are emptied as soon as the message
   * is sent, failed, cancelled or expired, and no provider text is kept. A
   * message with a secret always does this.
   */
  clearContentAtEnd?: boolean;
  /**
   * Issue #2342. Every message of this template carries one file, and `body` is
   * the text under it (up to 1,024 characters, may render empty). Only for a
   * `transactional`, `at_most_once` template without `providerTemplate`. Do not
   * add it to a key that already sends texts: declare a new key.
   */
  attachment?: "required";
};

/**
 * A module's own share of the APP client-asset budget (`build:asset-budget:check`,
 * Issue #1461, epic #1356). Before this, every module that shipped a screen
 * script raised ONE number in `scripts/client-asset-budget.ts`, so parallel
 * branches collided on it. The gate now sums the allowances of the registered
 * modules on top of the central `APP_BUDGET_BYTES`.
 *
 * This only ever ADDS room, and only for the APP audience, under central
 * ceilings the descriptor cannot move: each allowance is capped
 * (`MODULE_ASSET_ALLOWANCE_CEILING_BYTES`), their sum is capped
 * (`TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES`), and the reader, font and
 * per-file budgets are not affected at all. Omitting it means "no allowance",
 * which every existing descriptor already meant.
 */
export type ModuleClientAssetAllowance = {
  /** Bytes of `_astro/*` weight this module's screens may add. Positive integer. */
  appBytes: number;
  /** What the weight bought (which screen/feature); reviewed with the number. */
  reason: string;
};

export type ModuleDescriptor = {
  key: string;
  name: string;
  version: string;
  status: ModuleLifecycleStatus;
  description: string;
  dependencies: string[];
  api?: ModuleApiContract;
  events?: ModuleEventContract;
  type?: ModuleType;
  isCore?: boolean;
  permissions?: ModulePermissionDescriptor[];
  navigation?: ModuleNavigationEntry[];
  /** Topbar indicators this module draws (`4.21.0`, Issue #1782). See `ModuleTopbarIndicator`. */
  topbarIndicators?: ModuleTopbarIndicator[];
  /**
   * Permissions of this module with no admin screen yet (`4.13.0`, Issue #1463).
   * Read by `admin:screen-coverage:check` together with the central
   * `NOT_YET_SCREENED` ledger. Under a central ceiling: a descriptor can only
   * name its OWN, DECLARED permissions, cannot touch `DELIBERATELY_UNSCREENED`
   * (decisions stay central), and cannot duplicate a central entry. Omitting it
   * changes nothing.
   */
  screensPending?: ModuleScreenPending[];
  /**
   * Key of the module this one follows in the registry (`4.14.0`, Issue #1465).
   * Replaces "where the module sits in the `src/modules/index.ts` array" with a
   * statement on the descriptor; resolved by `orderByRegisterAfter`
   * (`_shared/module-registry-order.ts`) and checked by `modules:dag:check`:
   * the anchor must be a registered module, never the module itself, and the
   * chain must not cycle. Omitting it keeps the positional order.
   */
  registerAfter?: string;
  /**
   * Environment rules, `.env.example` fragment, computed reads and job scoping
   * for the variables this module owns (`4.15.0`, Issue #1466). Read by
   * `config:validate`, `config:env:coverage:check` and `jobs:env-allowlist`
   * together with the central lists, under a central ceiling checked by
   * `scripts/lib/module-environment.ts`: add or narrow only; the global
   * forbidden list, deny-lists and the dedicated-role job class stay central.
   * Omitting it changes nothing.
   */
  environment?: ModuleEnvironmentContract;
  /**
   * Reasoned refusals this module owns (`4.16.0`, Issue #1467): tables bounded
   * by design (`data-lifecycle:table-coverage:check`), tables with no subject
   * data (`subject-data:coverage:check`) and files that may name an access-grant
   * table (`access:grant-readers:check`). Each gate reads these with its central
   * list under a central ceiling checked by `scripts/lib/module-exemptions.ts`:
   * the object must exist and be the module's own, the reason must be as
   * substantive as the central bar, an entry appears once and never repeats a
   * central one, and `identity_access` cannot declare grant readers. Forbidden
   * lists and the grant-table lists stay central. Omitting it changes nothing.
   */
  exemptions?: ModuleExemptions;
  /**
   * Integration-harness request hooks this module contributes (`4.17.0`, Issue
   * #1469). Read by `tests/integration/harness.ts` after the central hooks, and
   * checked by `harness:hooks:check` under a central ceiling
   * (`scripts/lib/module-harness-hooks.ts`): a hook file inside the module's own
   * `testing/` directory that exports `harnessRequestHook`, applies only to
   * paths of the module's own OpenAPI fragment, can only ADD body fields under
   * the caller's, and every hook has an opt-out by key. The central `challenge`
   * hook and its opt-out stay central. Omitting it changes nothing.
   */
  harnessHooks?: ModuleHarnessHook[];
  /**
   * Non-tenant session settings a migration of this module may read
   * (`4.18.0`, Issue #1470). Read by `tests/migration-tenant-guc-consistency.test.ts`
   * with its central allow-list, under a central ceiling
   * (`scripts/lib/module-migration-settings.ts`): the name must be
   * `awcms.<this_module_key>.<name>` (so a module can only add settings it owns),
   * a migration must really read it, it can never be the tenant GUC or a
   * tenant-scope look-alike, and it cannot repeat a central entry. The central
   * allow-list and the tenant GUC stay central. Omitting it changes nothing.
   */
  migrationSettings?: ModuleMigrationSetting[];
  /**
   * Narrowed `awcms_app` table privileges this module expects (`4.19.0`, Issue
   * #1471, SECURITY-REVIEWED). Merged by `security:readiness` into the central
   * `RETIRED_TENANT_TABLE_PRIVILEGES` comparison (exact set, both directions, plus
   * the TRUNCATE/TRIGGER/REFERENCES and column-level checks), and validated
   * without a database by `db:expected-privileges:check` under a central ceiling
   * (`scripts/lib/module-expected-privileges.ts`): a descriptor may only DECLARE a
   * narrower expectation for a FORCE-RLS table of its own; it can never add a
   * privilege, name an RLS-free table, touch a table a central matrix already
   * owns (`GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`, `RETIRED_TENANT_TABLE_PRIVILEGES`,
   * `WORKER_ROLE_GRANTS`), or reach `awcms_worker` or any dedicated role. An
   * invalid declaration turns `security:readiness` RED. Omitting it changes
   * nothing.
   */
  expectedPrivileges?: ModuleExpectedPrivilege[];
  settings?: ModuleSettingsContract;
  jobs?: ModuleJobDescriptor[];
  health?: ModuleHealthContract;
  compatibility?: ModuleCompatibilityContract;
  /**
   * Cross-module capability provider/consumer bindings this module declares
   * (ADR-0011, Issue #178) — see `ModuleCapabilityContract` above. Validated
   * registry-wide by build-time composition
   * (`module-management/domain/module-composition.ts`): a capability may have
   * at most one provider, and every REQUIRED consumed capability must
   * resolve to a registered provider that actually declares it.
   */
  capabilities?: ModuleCapabilityContract;
  maintainers?: string[];
  /**
   * Client-asset weight this module's admin/auth screens add to the APP budget
   * (`4.11.0`, Issue #1461) — see `ModuleClientAssetAllowance`.
   */
  clientAssetAllowance?: ModuleClientAssetAllowance;
  /**
   * This module stores, computes or notifies about PAYROLL data: pay, payslips,
   * commission statements, compensation (`4.4.0`, Issue #965, ADR-0140).
   *
   * A declared fact, not a name pattern: consumers that must keep payroll off a
   * channel (today `telegram_delivery`, whose registry refuses a template from a
   * flagged module and whose CI gate refuses a flagged module's source touching
   * the Telegram port at all) read THIS, so a payroll module the day it is added
   * cannot be missed because its directory name was spelled unexpectedly.
   * Omitting it means "not payroll-bearing", which every existing descriptor
   * already meant. It is a heuristic's replacement, not a proof: a module that
   * handles payroll data and does not say so is a review finding.
   */
  handlesPayrollData?: true;
  /**
   * Read-model projection descriptors this module owns (ported from
   * awcms-mini Issue #753) — see `ProjectionDescriptor`'s own doc comment
   * below. A module that wants a derived, incrementally-maintained read
   * model contributes ONE of these per projection in its own `module.ts`;
   * `reporting`'s engine aggregates every module's array via
   * `reporting/domain/projection-registry.ts` and only ever writes ITS OWN
   * `awcms_reporting_projection_*` tables.
   */
  reportingProjections?: ProjectionDescriptor[];
  /**
   * Domain-event consumers this module OWNS (ADR-0134, Issue #918) — see
   * `ModuleDomainEventConsumer` in `domain-event-consumer-contract.ts`. Same
   * "module declares its own array, a central engine reads `listModules()`"
   * shape as the rest of this contract: `domain_event_runtime` builds its
   * consumer registry from every module's array
   * (`domain-event-runtime/domain/consumer-declarations.ts`), validated by
   * `bun run domain-events:consumers:check`. A declaring module must list
   * `domain_event_runtime` in `dependencies` (the runtime itself excepted).
   */
  domainEventConsumers?: ModuleDomainEventConsumer[];
  /**
   * `derived.*` e-mail template categories this module OWNS (ADR-0164, Issue
   * #1277). `email` resolves a category's variable allow-list from every
   * module's array on demand, in EVERY process (web, `email:dispatch`, a
   * script), so a module never registers one at startup and a second process
   * can never lack it. A declaring module must list `email` in `dependencies`.
   */
  emailTemplateCategories?: ModuleEmailTemplateCategory[];
  /**
   * BASE e-mail categories this module enqueues from an `awcms_worker`
   * transaction (ADR-0164). Not a `dependencies` edge: the e-mail path is
   * optional for these modules. See `ModuleWorkerEmailCategory`.
   */
  workerEmailCategories?: ModuleWorkerEmailCategory[];
  /**
   * WhatsApp templates this module OWNS (ADR-0164, Issue #1277). The template
   * registry of `whatsapp_delivery` resolves them from every module's array on
   * demand, in EVERY process, including `whatsapp:dispatch`. Keys are
   * `<moduleKey>.<name>`. A declaring module must list `whatsapp_delivery` in
   * `dependencies` or in `capabilities.consumes`.
   */
  whatsappTemplates?: ModuleWhatsappTemplate[];
  /**
   * Conversation sources this module feeds into the staff inbox (Issue #2322,
   * ADR-0206): each is one `source_kind` of `omnichannel_inbox`, fed by the
   * neutral body-free events of `inbox-source-contract.ts`. The platform
   * declares none. A declaring module must list `domain_event_runtime` in
   * `dependencies` and `awcms.inbox_source.interaction.received` in
   * `events.publishes`.
   */
  inboxConversationSources?: ModuleInboxConversationSource[];
  /**
   * Handlers that take the CONTENT of inbound WhatsApp messages (Issue #2323,
   * ADR-0150 addendum). The Meta webhook calls them in its own transaction; the
   * platform declares none. A declaring module must list `whatsapp_delivery` in
   * `dependencies` or in `capabilities.consumes`. What a handler must and must
   * not do: `ModuleWhatsappInboundHandler`.
   */
  whatsappInboundHandlers?: ModuleWhatsappInboundHandler[];
  /**
   * Sources that hand over the file of a WhatsApp reply (Issue #2342, ADR-0133
   * addendum). `whatsapp:dispatch` asks them just before the file is sent; the
   * platform declares none. A declaring module must list `whatsapp_delivery` in
   * `dependencies` or in `capabilities.consumes`. What a source must and must
   * not do: `ModuleWhatsappAttachmentSource`.
   */
  whatsappAttachmentSources?: ModuleWhatsappAttachmentSource[];
  /**
   * Receivers of the files people sent over WhatsApp, for a module that asks for
   * them (Issue #2359, ADR-0133 addendum). `whatsapp:media:fetch` calls them; the
   * platform declares none. A declaring module must list `whatsapp_delivery` in
   * `dependencies` or in `capabilities.consumes`. What a receiver must and must
   * not do: `ModuleWhatsappMediaReceiver`.
   */
  whatsappMediaReceivers?: ModuleWhatsappMediaReceiver[];
  /**
   * Public-form challenge (captcha) providers this module OWNS (Issue #1353,
   * ADR-0164's model). `enforcePublicFormCaptcha`
   * (`src/lib/security/public-form-challenge.ts`) resolves them from every
   * module's array on demand, in the web process. OFF by default: a provider
   * participates only when its own `isEnabled(env)` says so, and the platform
   * itself ships exactly one (Cloudflare Turnstile, declared by
   * `identity-access`). See `ModulePublicFormChallengeProvider`.
   */
  publicFormChallengeProviders?: ModulePublicFormChallengeProvider[];
  /**
   * Public pre-session forms this module OWNS and the API routes that carry
   * them (Issue #1353). Declaring a form here is what lets the integration
   * harness supply a solved challenge for its routes with no harness edit, and
   * `extension-points:check` fails a route that calls `enforcePublicFormCaptcha`
   * without being declared. See `ModulePublicFormChallengeForm`.
   */
  publicFormChallengeForms?: ModulePublicFormChallengeForm[];
  /**
   * High-volume table lifecycle descriptors this module owns (ported from
   * awcms-micro Issue #745, ADR-0037) — see `HighVolumeTableDescriptor`'s own
   * doc comment below. Same "module declares its own array, a central engine
   * reads `listModules()`" shape the rest of this contract uses: the
   * `data_lifecycle` module's `domain/lifecycle-registry.ts` aggregates every
   * module's array and validates it (`bun run data-lifecycle:registry:check`),
   * and its bounded archive/purge engine operates ONLY on the metadata the
   * OWNING module declared here — it never reaches into another module's schema
   * (ADR-0013 §6 "no shared-table write").
   */
  dataLifecycle?: HighVolumeTableDescriptor[];
  /** ADR-0094 — one entry per owned table that holds data ABOUT A PERSON. */
  subjectData?: SubjectDataDescriptor[];
  /**
   * Public search-source descriptors this module contributes to `site_search`
   * (ported from awcms-micro Issue #270, ADR-0040) — see
   * `SearchSourceDescriptor`'s own doc comment below. Same "module declares its
   * own array, a central engine reads `listModules()`" shape `dataLifecycle`/
   * `reportingProjections`/`sodRules` above already use: `site_search`'s
   * `domain/search-source-registry.ts` aggregates + validates every module's
   * array (`bun run site-search:sources:check`), and its generic extraction
   * engine reads a source table using ONLY the column names + declarative
   * publication filter the OWNING module declared here — never a cross-module
   * TypeScript import and never a write into another module's tables
   * (ADR-0013 §6).
   */
  searchSources?: SearchSourceDescriptor[];
  /**
   * Public commentable-resource descriptors this module contributes to
   * `comments` (ported from awcms-micro Issue #271, ADR-0041) — see
   * `CommentableResourceDescriptor`'s own doc comment below. Exactly the
   * `searchSources` shape one field up: the owning content module declares
   * which of ITS resources may be commented on, and `comments`'s
   * `domain/commentable-resource-registry.ts` aggregates + validates every
   * module's array through `listModules()` (`bun run
   * comments:resources:check`). The engine confirms publication state by
   * reading the source table through ONLY the column names + declarative
   * filter declared here — never a cross-module TypeScript import, never a
   * write into another module's tables (ADR-0013 §6).
   */
  commentableResources?: CommentableResourceDescriptor[];
  /**
   * Segregation-of-duties conflict rules this module owns (Issue #181,
   * epic #177 Wave 2 authorization) — see `SoDRuleDescriptor`'s own doc
   * comment below. A module contributes ONE of these per GENERIC
   * conflicting-permission declaration it wants enforced;
   * `identity_access/domain/sod-rule-registry.ts` is the aggregator/validator
   * (`collectSoDRuleDescriptors`/`validateSoDRuleRegistry` over
   * `listModules()`). The BASE ships NO domain *business* SoD rules (issue #181
   * out-of-scope: "Hardcode rule finance/procurement/payroll/inventory ke
   * base" — the base never invents a business rule); a domain module declares
   * its own, and the in-repo test-support fixture
   * `tests/fixtures/example-domain-modules/` carries the illustrative examples.
   * A System-Foundation module MAY still ship a rule governing ITS OWN
   * permissions: since ADR-0037 the base `data_lifecycle` module ships one
   * governance maker/checker rule over its `legal_hold.create`/`.release`.
   */
  sodRules?: SoDRuleDescriptor[];
  /**
   * The entitlement key this module's GUARDED surface requires (ADR-0084,
   * Gelombang 5 of #423). Absence — which is every base module today — means
   * "no commercial precondition", which is exactly what every descriptor has
   * always meant, and is what makes the entitlement gate land inert.
   *
   * Deliberately a single optional STRING and not an array of conditions. A
   * module either is or is not part of what a customer bought; expressing "any
   * of these three" here would be a policy language, and a policy language on
   * the deny path is how a deny-only gate grows an accidental allow. A
   * deployment that needs finer granularity attaches entitlements to more
   * modules, not to more expressions.
   *
   * It is NOT read at the module's own boundary. `identity_access`'s chokepoint
   * resolves it (`requiredEntitlementForModule`) and refuses with
   * `403 ENTITLEMENT_REQUIRED` before any permission is looked up, so a module
   * declaring one needs no code of its own and cannot forget to check.
   *
   * A descriptor with `isCore: true` may not declare one — `module_management`
   * is what re-enables everything else, so a plan wall in front of it is a
   * control that bricks its own remedy. `requiredEntitlementForModule` ignores
   * it and `bun run modules:compose:check` reports the contradiction.
   */
  requiresEntitlement?: string;
};

/**
 * Module-contributed read-model projection descriptor (ported from
 * awcms-mini Issue #753). Same "module declares its own array, a central
 * aggregator (`reporting/domain/projection-registry.ts`) reads
 * `listModules()`" shape the rest of this contract uses. `reporting`'s
 * engine never writes another module's transactional table; it only ever
 * READS a source table (a bounded cursor re-scan of a column the owning
 * module declares here, or a `domain_event_runtime` consumer it registers
 * itself) and writes its own `awcms_reporting_projection_*` tables.
 *
 * TRUSTED CODE-ONLY METADATA (same rule as every descriptor type above) —
 * declared by the owning module's source, never tenant/request-controlled.
 */
export type ProjectionScope = "tenant" | "global";

/** One event type/version this projection's steady-state updates consume via a `domain_event_runtime` consumer — the actual consumer entry is declared in the SAME module's `domainEventConsumers` (ADR-0134). `eventVersion` is a STRING (e.g. `"1.0"`), matching `DomainEventEnvelope.eventVersion`. */
export type ProjectionEventSource = {
  eventType: string;
  eventVersion: string;
};

/** One rule evaluated against a fetched batch row (`reporting/application/projection-incremental-worker.ts`) — `matchColumn`/`matchValue` are optional (omit both to count every row); when present, both are required together. */
export type ProjectionCursorMetricRule = {
  metricKey: string;
  effect: "increment" | "decrement";
  matchColumn?: string;
  matchValue?: string;
  /**
   * Add up this column over the matching rows instead of counting them (Issue
   * #944): a projection that carries a QUANTITY (booked unit-nights, booked
   * seconds) rather than an event count. The column must hold a non-negative
   * integer on every source row; the engine refuses a row that does not.
   */
  sumColumn?: string;
};

/**
 * One bounded, cursor-ordered re-scan of a single source table — the ONLY
 * mechanism this system uses to poll-update a `cursor_table` projection or
 * to recompute ANY projection during a rebuild. `cursorColumn` must be a
 * monotonically-increasing, insert-time-only column on an effectively
 * append-only table/stream.
 */
export type ProjectionCursorStream = {
  /** Unique within the descriptor — keys this stream's own cursor row. */
  streamKey: string;
  /** Must start with `awcms_` and be snake_case. */
  tableName: string;
  /** Defaults to `"tenant_id"`. */
  tenantColumn?: string;
  cursorColumn: string;
  metrics: readonly ProjectionCursorMetricRule[];
};

export type ProjectionSourceContract =
  | { strategy: "cursor_table"; streams: readonly ProjectionCursorStream[] }
  | {
      strategy: "domain_event";
      events: readonly ProjectionEventSource[];
      /** Must match the `DomainEventConsumerDefinition.name` declared for this projection in the owning module's `domainEventConsumers`. */
      consumerName: string;
    };

export type ProjectionFreshnessPolicy = {
  /** Below this age since the last successful update, the projection reports `"current"`. */
  targetSeconds: number;
  /** At or above this age, the projection reports `"stale"` (between `targetSeconds` and this, `"delayed"`). Must be `>= targetSeconds`. */
  staleAfterSeconds: number;
  /** Consecutive update failures at or above this count report `"failed"` regardless of age. */
  errorAfterConsecutiveFailures: number;
};

export type ProjectionDescriptor = {
  /** Stable, unique across the whole registry, `"<ownerModuleKey>.<name>"`. */
  key: string;
  version: number;
  /** Must equal the declaring module's own `key` — validated by the registry gate, not the type system (see `reporting/domain/projection-registry.ts`). */
  ownerModuleKey: string;
  scope: ProjectionScope;
  description: string;
  /** How this projection's STEADY-STATE (ongoing, incremental) updates arrive. */
  source: ProjectionSourceContract;
  /** How a REBUILD recomputes this projection from scratch — ALWAYS a bounded cursor re-scan of the authoritative source table(s), even for a `domain_event`-strategy projection. */
  rebuildSource: { streams: readonly ProjectionCursorStream[] };
  /** `metricKey` (from `source`/`rebuildSource`'s own rules) -> human-readable label. */
  metricLabels: Readonly<Record<string, string>>;
  /** `module.activity.action` permission key required to READ this projection's snapshot/freshness/reconciliation. Rebuild/export use their own separate permissions. */
  requiredPermission: string;
  freshness: ProjectionFreshnessPolicy;
  /** API path a client can follow to see the live, fully-reauthorized source view this projection summarizes — MUST independently re-check RBAC/ABAC at request time. */
  drillDownPath?: string;
  /** Free-text reference to a lifecycle registry key if this projection's own tables are separately registered there, or a short rationale if not — documentation only. */
  retentionClass: string;
  /** Bounded per-pass row limit for both incremental and rebuild cursor scans. */
  batchLimit: number;
};

/**
 * Segregation-of-duties conflict rule descriptor (Issue #181, epic #177
 * Wave 2 authorization). Ported from awcms-mini (`_shared/module-contract.ts`,
 * Issue #746). Same "module declares its own descriptor, a central engine
 * reads `listModules()`" shape `permissions`/`reportingProjections` above
 * already use — `identity_access`'s `domain/sod-rule-registry.ts` is the
 * aggregator/validator, mirroring `reporting/domain/projection-registry.ts`.
 *
 * A module contributes ONE of these per real SoD policy it wants enforced
 * (maker/checker, requester/approver, posting/period-control, ...) — the
 * base never hardcodes a domain-specific rule itself (issue #181 out-of-scope:
 * "Hardcode rule finance, procurement, payroll, atau inventory ke base");
 * every entry is a GENERIC conflicting-permission-pair declaration, never a
 * business rule about what those permissions actually do.
 *
 * TRUSTED CODE-ONLY METADATA (same rule as every descriptor type above) —
 * declared by the owning module's source, never tenant/request-controlled,
 * never a secret/executable expression (issue #181 out-of-scope: no
 * tenant-supplied arbitrary expression/SQL).
 */
export type SoDRuleScopeApplicability =
  "any" | "same_scope_only" | "global_within_tenant";

export type SoDRuleSeverity = "low" | "medium" | "high" | "critical";

export type SoDRuleExceptionPolicy = {
  allowed: boolean;
  /** Required when `allowed` is `true` — the permission key a DIFFERENT tenant user must hold to approve an exception to THIS rule (never the same permission the rule itself conflicts over). */
  requiresApprovalPermission?: string;
  /** Required only when `allowed` is `true` — an exception must always have a bounded lifetime (issue #181: "Exception harus ... time-bound"; no indefinite override); moot (must be absent) when `allowed` is `false`. */
  maxDurationDays?: number;
};

export type SoDRuleDescriptor = {
  /** Stable, unique across the whole registry, e.g. `"sales.invoice_maker_checker"`, matching `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$` (`<module_key>.<rule_shortname>`). */
  ruleKey: string;
  /** Must equal the declaring module's own `key` — validated by the registry gate, not the type system (see `identity-access/domain/sod-rule-registry.ts`). */
  ownerModuleKey: string;
  description: string;
  /** At least 2 `module.activity.action` permission keys (the `permissionKey()` format, `identity-access/domain/access-control.ts`) that must never all be held/exercised by the same subject for the same scope (or anywhere in the tenant, per `scopeApplicability`) without an approved exception. */
  conflictingPermissionKeys: string[];
  /**
   * `"global_within_tenant"` — the conflict applies even without any shared
   * business scope (holding both permissions anywhere in the tenant is itself
   * the conflict). `"same_scope_only"` — the conflict only applies when both
   * permissions would apply to the SAME `scopeType`+`scopeId`. `"any"` is
   * reserved for a future scope-agnostic rule kind (neither global nor
   * scope-matched) — treated the same as `"global_within_tenant"` by the
   * evaluator so it never silently fails open; no rule in this base uses it.
   */
  scopeApplicability: SoDRuleScopeApplicability;
  severity: SoDRuleSeverity;
  exceptionPolicy: SoDRuleExceptionPolicy;
};

/**
 * A declarative, pure-data public search-source descriptor a content module
 * contributes to `site_search` (ported from awcms-micro Issue #270, ADR-0040).
 * Same "module declares its own descriptor array, a central engine reads
 * `listModules()`" shape `dataLifecycle`/`reportingProjections`/`sodRules`
 * already use — `site_search`'s `domain/search-source-registry.ts` is the
 * aggregator/validator, mirroring `data-lifecycle/domain/lifecycle-registry.ts`.
 *
 * ## Why a descriptor-list, not a capability `provides` (ADR-0040 §3)
 *
 * Search wants MANY content modules to contribute sources. Modeling
 * `search_source` as a capability `provides` would immediately trip
 * `module-composition.ts`'s `capability_provider_conflict` (>1 declared provider
 * of the same capability string). A descriptor-list riding `listModules()` lets
 * a module contribute a reviewed source by declaring it in its own `module.ts`
 * WITHOUT writing to `site_search`'s index tables.
 *
 * ## Pure DATA, not an executable extractor
 *
 * This descriptor carries NO function reference — only reviewed, code-only
 * column/table NAMES and a declarative `publicationFilter`. `site_search`'s
 * generic engine builds a PARAMETERIZED extraction query from it: literal filter
 * VALUES are always bound parameters; only the IDENTIFIERS (table/column names)
 * are interpolated, and they are re-validated with a strict identifier pattern
 * immediately before interpolation — the exact discipline `data_lifecycle`'s
 * `generic` executionMode uses. There is no place for a tenant to inject SQL.
 *
 * TRUSTED CODE-ONLY METADATA (same rule as every descriptor type here) —
 * declared by the owning module's source, never tenant/request-controlled.
 */
export type SearchSourcePublicationFilter = {
  /**
   * Column = literal-value equality checks, e.g. `{ status: "published",
   * visibility: "public" }`. The VALUES are bound parameters (never
   * interpolated), the KEYS are validated identifiers. All must hold (AND).
   */
  equals?: Readonly<Record<string, string>>;
  /** Columns that must be `IS NOT NULL` for a row to be public (e.g. `published_at`). */
  notNullColumns?: readonly string[];
  /** Columns that must be `IS NULL` for a row to be public — the soft-delete gate (e.g. `deleted_at`). */
  nullColumns?: readonly string[];
  /** Columns whose value must be `<= now()` for a row to be public — the schedule gate (e.g. `published_at`). */
  timeReachedColumns?: readonly string[];
};

/**
 * ONE allow-listed way for a search source to declare a facetable term
 * dimension (Issue #633).
 *
 * ## Why a name alone could not express this
 *
 * `tagsColumn` names a single COLUMN on the source table, and since `sql/131`
 * channel/topic live in `awcms_blog_terms` reached through
 * `awcms_blog_post_terms`, while institution lives in `awcms_blog_institutions`
 * reached through `awcms_blog_post_institutions`. A column name cannot say
 * "join". So the facets PRD FR-DSC-002 asks for were not merely unimplemented;
 * there was no way to declare them.
 *
 * Two shapes, because the data really has two shapes. `region` is a plain
 * column on `awcms_blog_posts` (PRD §8.5 gives an article ONE region), and
 * declaring it through a join it does not have would be a fiction the query
 * builder would then have to honour.
 *
 * ## Every name here is interpolated into SQL
 *
 * Which is exactly why `assertSafeIdentifier`/`assertSafeTableName` exist and
 * why `site-search:sources:check` validates this shape in the same PR that
 * introduced it, rather than after. A descriptor is reviewed, code-only DATA —
 * never a function, never a fragment of SQL, never a value that reached the
 * process from a request. `valueEquals` VALUES are bound parameters; only
 * identifiers are interpolated.
 *
 * ## `value` and `label` are not the same field
 *
 * `value` is what a filter matches on and what a URL carries — a slug, a code,
 * something stable. `label` is what a reader sees. Collapsing them would either
 * put display text in a query string or slugs on screen, and renaming a channel
 * would silently break every saved filter.
 */
export type SearchSourceTermFacet =
  | {
      /** The facet name reported to clients, e.g. `"channel"`. Unique per descriptor. */
      facetKey: string;
      /** The value lives in a column on the SOURCE table itself — no join. */
      kind: "column";
      /** Column carrying the stable value (e.g. `region_code`). */
      valueColumn: string;
      /**
       * Column carrying the display label. Omit when the source has none and
       * the value is all there is — the value is then used for both, which is
       * honest about the fact that no label was stored.
       */
      labelColumn?: string | null;
    }
  | {
      facetKey: string;
      /** The value lives in another table, reached through a link table. */
      kind: "join";
      /** Link table (`awcms_`-prefixed), e.g. `awcms_blog_post_terms`. */
      linkTable: string;
      /** Column on the link table referencing the SOURCE row's id. */
      linkSourceColumn: string;
      /** Column on the link table referencing the VALUE row's id. */
      linkValueColumn: string;
      /** Value table (`awcms_`-prefixed), e.g. `awcms_blog_terms`. */
      valueTable: string;
      /** Primary-key column on the value table that `linkValueColumn` points at. */
      valueIdColumn: string;
      /** Column on the value table carrying the stable value (a slug or code). */
      valueColumn: string;
      /** Column on the value table carrying the display label. */
      labelColumn: string;
      /**
       * Literal equality predicates on the VALUE table — how one shared
       * vocabulary table is split into several facets (`taxonomy_type =
       * 'channel'` vs `'topic'`). Values are bound parameters.
       */
      valueEquals?: Readonly<Record<string, string>>;
      /** Columns on the value table that must be `IS NULL` — the soft-delete gate. */
      valueNullColumns?: readonly string[];
      /**
       * Tenant column present on BOTH the link and value tables; defaults to
       * `tenant_id`. It is applied to both and bound to the tenant being
       * indexed, so a join can never reach across tenants even if RLS were
       * somehow not in force on one of them.
       */
      tenantColumn?: string;
    };

export type SearchSourceDescriptor = {
  /** Stable, unique across the whole registry, `"<module_key>.<short>"` (e.g. `"blog_content.post"`). */
  key: string;
  /** Must equal the declaring module's own `key` — validated by the registry gate (`site-search/domain/search-source-registry.ts`), not the type system. */
  ownerModuleKey: string;
  /** Opaque content-type discriminator, e.g. `"blog_post"` / a domain module's `"product"`. Stored on each index document and used for admitted-type filtering; never interpreted structurally by `site_search`. */
  resourceType: string;
  /** Source table the generic engine reads (must start with `awcms_`). */
  tableName: string;
  /** Defaults to `"tenant_id"`. */
  tenantColumn?: string;
  /** Defaults to `"id"` — the resource primary key stored as the index document's `resource_id`. */
  idColumn?: string;
  /** Column carrying the BCP-47 locale of each row — every index document is locale-scoped. */
  localeColumn: string;
  /** Column carrying the row's last-modified `timestamptz` — the reconciliation staleness/`source_updated_at` signal. */
  updatedAtColumn: string;
  /** Column mapped to the index document's weighted `title` (tsvector weight A). */
  titleColumn: string;
  /** Column mapped to the index document's `summary` (tsvector weight B); `null`/omit when the source has none. */
  summaryColumn?: string | null;
  /** Columns concatenated into the index document's `body_text` (tsvector weight D + snippet source). */
  bodyColumns: readonly string[];
  /** `text[]` column mapped to the index document's `tags` (tsvector weight C); `null`/omit when the source has none. */
  tagsColumn?: string | null;
  /**
   * Facetable term dimensions (Issue #633) — channel, topic, institution,
   * region, and whatever a future module contributes. Omit when the source has
   * none; every existing descriptor stays valid unchanged.
   *
   * These are kept OUT of `tags`/`tags_text` on purpose. `tags` feeds the
   * weighted `search_vector`, so folding facet values into it would change
   * relevance ranking as a side effect of adding a facet — and a
   * `channel:politik` token in the tsvector is a term readers can accidentally
   * match on.
   */
  termFacets?: readonly SearchSourceTermFacet[];
  /**
   * Public URL template resolved at index time. Placeholders: `:slug` and `:id`
   * (from `slugColumn`/`idColumn`) plus `:tenantCode` — an AWCMS-SPECIFIC
   * addition over the awcms-micro original, because this base's public content
   * routes are path-tenant-scoped (`/blog/{tenantCode}/{slug}`, ADR-0009) rather
   * than host-resolved `/news/:slug`. `site_search`'s engine substitutes
   * `:tenantCode` from `awcms_tenants.tenant_code` for the tenant being indexed;
   * every substituted value is `encodeURIComponent`'d, so no source value can
   * inject a path segment or a scheme.
   */
  urlTemplate: string;
  /** Column supplying `:slug` in `urlTemplate`; `null`/omit when the template uses only `:id`. */
  slugColumn?: string | null;
  /** Declarative publication predicate enforced at the source→index boundary — the draft/private/deleted-leakage defense (ADR-0040 §5). */
  publicationFilter: SearchSourcePublicationFilter;
  /** Relevance multiplier applied to `ts_rank` at query time — lets a source rank above/below another (`0 < weight <= 10`). */
  weight: number;
  /** Privacy classification — ONLY `"public"` content is admitted to the index (never private/admin business data). */
  privacyClassification: "public";
};

/**
 * A declarative, pure-data public commentable-resource descriptor a content
 * module contributes to `comments` (ported from awcms-micro Issue #271,
 * ADR-0041). Same seam as `searchSources` above, and for the same reason: many
 * content modules may want to accept comments, so modeling
 * `commentable_resource` as a capability `provides` would immediately trip
 * `module-composition.ts`'s `capability_provider_conflict`. A descriptor-list
 * riding `listModules()` lets a module admit a reviewed commentable type by
 * declaring it in its own `module.ts` WITHOUT writing to `comments`'s tables.
 *
 * ## Pure DATA, not an executable extractor
 *
 * No function reference — only reviewed, code-only column/table NAMES and a
 * declarative `publicationFilter`. `comments`'s engine builds a PARAMETERIZED
 * existence/publication query from it: literal filter VALUES are always bound
 * parameters; only the IDENTIFIERS are interpolated, re-validated with the
 * sanctioned `assertSafeIdentifier` pattern immediately before interpolation. A
 * resource must be PUBLISHED & PUBLIC (per `publicationFilter`) before a comment
 * on it is ever accepted or shown, so a draft/private/deleted/scheduled resource
 * can neither receive nor expose comments — and the comment surface is never an
 * authorization source for the underlying resource.
 *
 * TRUSTED CODE-ONLY METADATA (same rule as every descriptor type here) —
 * declared by the owning module's source, never tenant/request-controlled.
 */
export type CommentableResourcePublicationFilter = {
  /** Column = literal-value equality checks, e.g. `{ status: "published", visibility: "public" }`. VALUES are bound parameters, KEYS are validated identifiers. All must hold (AND). */
  equals?: Readonly<Record<string, string>>;
  /** Columns that must be `IS NOT NULL` for a row to be public (e.g. `published_at`). */
  notNullColumns?: readonly string[];
  /** Columns that must be `IS NULL` for a row to be public — the soft-delete gate (e.g. `deleted_at`). */
  nullColumns?: readonly string[];
  /** Columns whose value must be `<= now()` for a row to be public — the schedule gate (e.g. `published_at`). */
  timeReachedColumns?: readonly string[];
};

/**
 * The policy a resource type's thread opens with until the tenant overrides it.
 * Same four modes as `awcms_comments_settings.default_policy_mode` and the
 * `comment-policy.ts` decision function.
 */
export type CommentableResourceDefaultPolicy =
  | "disabled"
  | "authenticated-only"
  | "moderated-anonymous"
  | "moderated-registered";

export type CommentableResourceDescriptor = {
  /** Stable, unique across the whole registry, `"<module_key>.<short>"` (e.g. `"blog_content.post"`). */
  key: string;
  /** Must equal the declaring module's own `key` — validated by the registry gate (`comments/domain/commentable-resource-registry.ts`), not the type system. */
  ownerModuleKey: string;
  /** Opaque content-type discriminator, e.g. `"blog_post"`. Stored on each thread; never interpreted structurally by `comments`. */
  resourceType: string;
  /** Source table the engine reads to confirm a resource is published/public (must start with `awcms_`). */
  tableName: string;
  /** Defaults to `"tenant_id"`. */
  tenantColumn?: string;
  /** Defaults to `"id"` — the resource primary key. */
  idColumn?: string;
  /** Column carrying the BCP-47 locale of each row — every thread is locale-scoped. */
  localeColumn: string;
  /** Column supplying `:slug` in `urlTemplate`; `null`/omit when the template uses only `:id`. */
  slugColumn?: string | null;
  /**
   * Public URL template resolved when a thread is opened. Placeholders `:slug`,
   * `:id`, and `:tenantCode` — the last one being the same AWCMS-specific
   * addition `SearchSourceDescriptor.urlTemplate` carries, because this base's
   * public content routes are path-tenant-scoped (`/blog/{tenantCode}/{slug}`,
   * ADR-0009) rather than host-resolved. Every substituted value is
   * `encodeURIComponent`'d.
   */
  urlTemplate: string;
  /** Declarative publication predicate enforced at the resource→thread boundary — the draft/private/deleted-leakage defense (ADR-0041 §5). */
  publicationFilter: CommentableResourcePublicationFilter;
  /** Policy mode a fresh thread for this resource type opens with (the tenant's settings may override). */
  defaultPolicy: CommentableResourceDefaultPolicy;
};

/**
 * High-volume table lifecycle descriptor family (ported from awcms-micro
 * Issue #745, ADR-0037). A module contributes ONE `HighVolumeTableDescriptor`
 * per high-volume table it owns, in its own `module.ts`'s `dataLifecycle`
 * array — trusted, code-only metadata (never tenant/request-controlled). The
 * `data_lifecycle` module's engine reads `listModules()`, validates the whole
 * registry (`data-lifecycle/domain/lifecycle-registry.ts`), plans dry-runs,
 * and — for `"generic"` descriptors only — performs bounded archive/purge on
 * the owning module's behalf using ONLY the column names/limits declared here.
 * A `"delegated"` descriptor keeps its OWN existing purge mechanism as the
 * sole mutator; the engine only reads it for a dry-run backlog snapshot.
 */
export type LifecycleTableScope = "tenant" | "global";

/** Broad retention rationale bucket — used for readiness/compliance-mapping grouping, not itself a legal category (never asserts one universal legal retention period). */
export type LifecycleRetentionClass =
  | "audit_security"
  | "analytics_telemetry"
  | "operational_queue"
  | "financial_tax"
  | "communication_log"
  | "system_event";

/**
 * `"delegated"` — the owning module already has its own hand-rolled
 * purge/retention function and/or scheduled job (e.g.
 * `purgeExpiredAuditEvents`); `data_lifecycle`'s engine may read this table for
 * dry-run counts (read-only, safe) but NEVER mutates it — real archive/purge
 * stays owned by the existing mechanism. `"generic"` — the owning module has
 * NO existing purge mechanism and explicitly opts the table into
 * `data_lifecycle`'s generic bounded archive/purge execution (table name,
 * tenant column, cursor column, batch limit — all declared right here, by the
 * owner, so this is never an unsanctioned cross-module schema access).
 * `"definer"` — `data_lifecycle` purges the table, but only through SECURITY
 * DEFINER functions of a migration (`definerPurge`), so that the job gets no
 * right on the table: `awcms_worker` may only execute the named functions
 * (`awcms_app` keeps whatever it already holds). The functions hold the
 * condition and the age floor.
 */
export type LifecycleExecutionMode = "delegated" | "generic" | "definer";

/**
 * The database functions of a `definer` descriptor. For a `tenant` table the
 * purge takes `(tenant_id, cutoff, limit)` and every count `(tenant_id,
 * cutoff)`, for a `global` one the same without the tenant; all return one
 * integer.
 */
export type LifecycleDefinerPurge = {
  /** `awcms_..._retention_count`: the rows the purge would delete. */
  countFunction: string;
  /** `awcms_..._retention_purge`: deletes at most `limit` of them. */
  purgeFunction: string;
  /**
   * `awcms_..._retention_held_count`: of the counted rows, those the purge
   * keeps for a reason of their own (a processing restriction). A dry run
   * reports them as held. Left out when the functions keep no counted row.
   */
  heldCountFunction?: string;
  /**
   * `awcms_..._retention_linked_count`: of the counted rows, those of a linked
   * table that go with a row of this one. A dry run reports them separately.
   */
  linkedCountFunction?: string;
  /** Which old rows the functions delete, and which they keep. */
  reason: string;
};

export type LifecycleArchivePortKind =
  "local_offline" | "external_object_storage" | "none";

export type LifecycleArchiveFormat = "jsonl" | "csv";

export type LifecycleDeletionMode =
  "hard_delete" | "anonymize" | "status_transition_then_purge";

export type LifecyclePartitionPolicy = {
  eligible: boolean;
  granularity?: "daily" | "monthly" | "yearly";
  /** Required either way — "not eligible" needs as much of a stated reason as "eligible". */
  rationale: string;
};

export type LifecycleArchivePolicy = {
  archivable: boolean;
  format?: LifecycleArchiveFormat;
  port?: LifecycleArchivePortKind;
  rationale: string;
  /**
   * A nullable `timestamptz` column of the table that records that a row has
   * been archived (Issue #2463). The archive pass then picks every row that may
   * go and has no mark, instead of resuming after a point in time, and the purge
   * deletes marked rows only. So a row that may not go yet is skipped by itself:
   * it holds nothing else back and is archived once it may go. Required when an
   * archivable table asks about a person, and the job role needs `UPDATE` on the
   * column. Without it the archive stops at the oldest row that may not go.
   */
  archivedColumn?: string;
  /**
   * `true`: nothing of this table is archived or purged unless the deployment
   * has named an archive store (`DATA_LIFECYCLE_ARCHIVE_ROOT_PATH`, Issue
   * #1397). The default path does not count: in a container it can vanish with
   * the only copy. Needs `archivable` and `archivedColumn`.
   */
  requiresConfiguredStore?: boolean;
};

export type LifecycleDeletionPolicy = {
  mode: LifecycleDeletionMode;
  rationale: string;
};

export type LifecycleLegalHoldPolicy = {
  /**
   * DOCUMENTATION/GUIDANCE ONLY — whether this class of data plausibly warrants
   * a legal hold at all, for an operator deciding whether to bother creating
   * one. Deliberately NOT consulted by the runtime engine
   * (`data-lifecycle/domain/legal-hold.ts`'s `evaluateLegalHoldForDescriptor`)
   * to decide whether an ACTUAL hold record applies — a hold record (a human,
   * permission-gated, audited action) targeting this descriptor's `key`, or a
   * tenant-wide hold (`descriptorKey: null`), always applies regardless of what
   * this flag says. The one exception is a `global` table: a hold belongs to one
   * tenant and cannot reach it, so `createLegalHold` refuses a hold that names a
   * global descriptor with `applicable: false` (Issue #1397). Letting `applicable: false` suppress enforcement would let
   * an owning module silently defeat legal hold coverage for its own table by
   * declaring it "not applicable" — exactly the bypass Issue #745 forbids
   * ("cannot be silently bypassed by tenant policy").
   */
  applicable: boolean;
  /**
   * A literal, not a free-choice enum value, when `applicable` is `true` —
   * "legal hold overrides ordinary retention/purge" (Issue #745 critical
   * requirement) can never be declared away per-descriptor by an owning module
   * picking a different precedence value. When `applicable` is `false`,
   * precedence is moot (`"not_applicable"`).
   */
  precedence: "overrides_retention" | "not_applicable";
};

export type LifecycleIndexRequirement = {
  columns: readonly string[];
  purpose: string;
};

/** Documents an EXISTING hand-rolled purge mechanism this descriptor adopts rather than duplicates — required when `executionMode: "delegated"`. */
export type LifecycleExistingAdopter = {
  jobCommand?: string;
  purgeFunctionRef: string;
  description: string;
};

/** A condition on one column of a row. Values are bound, never pasted into SQL. */
export type LifecycleColumnCondition =
  | { column: string; in: readonly string[] }
  /** The row's end lies before the retention cutoff. An empty value never does. */
  | { column: string; before: "cutoff" }
  /**
   * The row's end lies more than this many days back: a fixed period of its own
   * beside the retention period of the table. An empty value never does.
   */
  | { column: string; olderThanDays: number }
  | { column: string; isNull: true };

/**
 * A condition on a row, or on another table of the same tenant. `match` pairs a
 * column of that table with a column of this one.
 */
export type LifecycleRowCondition =
  | LifecycleColumnCondition
  | { noRowIn: string; match: Readonly<Record<string, string>> }
  | {
      rowIn: string;
      match: Readonly<Record<string, string>>;
      where: readonly LifecycleColumnCondition[];
    }
  /**
   * The person the row is about has no request to restrict processing that waits
   * or is in force (ADR-0203). `personVia` is the table that names the person in
   * its `profile_id`, or `awcms_tenant_users`, which names it through its
   * identity. A row whose person is not found there stays; a row whose column
   * may be empty needs an `isNull` group beside it. With `awcms_identities` or
   * `awcms_tenant_users`, a row of an account whose erasure has run may go.
   */
  | { personVia: string; match: Readonly<Record<string, string>> }
  /**
   * For a row that names no account: the address in this column of the row is
   * no login or email identifier of a person with such a request. Trimmed and
   * in lower case; `[erased]` never matches. A changed address is missed and a
   * shared address keeps the row (ADR-0203). A NULL address counts as not
   * restricted, so the column must be NOT NULL.
   */
  | { personByAddress: string }
  /**
   * At least this many rows of the same group (the columns of `groupBy`, within
   * the tenant) stand above this one in `orderBy`: a "keep the last N" rule.
   * `orderBy` must be unique within a group (Issue #1397).
   */
  | {
      newerRowsAtLeast: number;
      groupBy: readonly string[];
      orderBy: string;
    };

/**
 * Which rows of a `generic` table may be purged once they are old enough
 * (Issue #2434). Always on top of the age: a statement never makes a row go
 * earlier.
 *
 * - `"all"`: every old row may go. `stateColumns` names every column that looks
 *   like a state or an end (`status`, `expires_at`...), so that a column added
 *   later is a question for the gate and not a silent loss.
 * - `"none"`: age never removes a row of this table.
 * - `"only"`: a row may go when it meets every condition of at least one group.
 */
export type LifecyclePurgeableRows =
  | { rows: "all"; stateColumns?: readonly string[]; reason: string }
  | { rows: "none"; reason: string }
  | {
      rows: "only";
      anyOf: readonly (readonly LifecycleRowCondition[])[];
      reason: string;
    };

/**
 * A person a row names (Issue #1397, ADR-0203): an `awcms_tenant_users` id.
 * While that person's processing is restricted, or a request to restrict it
 * waits, the row is neither archived nor purged, and the dry run counts it as
 * held. An account whose erasure has completed holds nothing. An account that
 * cannot be resolved holds the row (fail closed).
 */
export type LifecycleRestrictionHold = {
  /**
   * The column that names the account: on this table, or on `through`. A NULL
   * column names nobody.
   */
  column: string;
  /**
   * The account is named by a parent row of the same tenant. `match` pairs a
   * column of that table with a column of this one; a row without its parent
   * stays. Not together with `tenantColumn`.
   */
  through?: { table: string; match: Readonly<Record<string, string>> };
  /**
   * The account belongs to the tenant named in this column of the row, not to
   * the tenant of the row (a platform operator). Its restriction is read under
   * that tenant's context.
   */
  tenantColumn?: string;
};

export type HighVolumeTableDescriptor = {
  /** Stable, unique across the whole registry, e.g. `"logging.audit_events"` (`<ownerModuleKey>.<table_shortname>`). */
  key: string;
  /** Must start with `awcms_` and be snake_case. */
  tableName: string;
  /** Must equal the declaring module's own `key` — validated by the registry gate, not by the type system (see `data-lifecycle/domain/lifecycle-registry.ts`). */
  ownerModuleKey: string;
  scope: LifecycleTableScope;
  cursorColumn: string;
  /**
   * SQL type of `cursorColumn`; defaults to `"timestamptz"`. `"date"` is for a
   * daily aggregate (a reporting projection's `day`). A `date` cursor is
   * purge-only: the registry gate refuses `archive.archivable: true` with it,
   * because the archive resume cursor (a JS `Date`, strictly "cursor >= last")
   * cannot step through many rows sharing one day without a composite
   * `(cursor, id)` cursor (Issue #1276).
   */
  cursorColumnType?: "timestamptz" | "date";
  /** Defaults to `"tenant_id"` when `scope === "tenant"`. */
  tenantColumn?: string;
  retentionClass: LifecycleRetentionClass;
  retentionMinDays: number;
  retentionMaxDays: number;
  defaultRetentionDays: number;
  partition: LifecyclePartitionPolicy;
  archive: LifecycleArchivePolicy;
  deletion: LifecycleDeletionPolicy;
  legalHold: LifecycleLegalHoldPolicy;
  requiredIndexes: readonly LifecycleIndexRequirement[];
  batchLimit: number;
  backupRestoreNotes: string;
  executionMode: LifecycleExecutionMode;
  existingAdopter?: LifecycleExistingAdopter;
  /** Required when `executionMode` is `"generic"`, refused otherwise. */
  purgeableRows?: LifecyclePurgeableRows;
  /** Required when `executionMode` is `"definer"`, refused otherwise. */
  definerPurge?: LifecycleDefinerPurge;
  /**
   * The people whose processing restriction holds a row, reported by the dry
   * run as held (`generic` only). An archivable table needs
   * `archive.archivedColumn` with it.
   */
  restrictionHolds?: readonly LifecycleRestrictionHold[];
};

/**
 * Subject-data descriptor family — ADR-0094, Issue #542.
 *
 * A module contributes ONE `SubjectDataDescriptor` per table it owns that holds
 * data ABOUT A PERSON, in its own `module.ts`'s `subjectData` array. Same
 * shape, same reasoning and the same gate design as `dataLifecycle`: the owner
 * declares, one engine reads `listModules()`, and
 * `subject-data:coverage:check` makes "never answered" impossible for a table
 * that arrives tomorrow.
 *
 * The question each descriptor answers is one sentence — **how does this table
 * answer about a data subject** — and the only unacceptable answer is silence.
 *
 * ## The subject is a TENANT USER, never the global principal
 *
 * ADR-0094 Decision 1, and it is load-bearing rather than a simplification.
 * `awcms_principals` is global; every table that holds personal data is behind
 * FORCE RLS in ONE tenant. A descriptor naming a principal column would
 * describe a read the database refuses — the plan that ADR-0087 and ADR-0088
 * each wrote once and each discovered at implementation.
 *
 * It is also the substantively right unit: each tenant is a separate
 * controller, and one controller must not hand over data another one holds.
 */
export type SubjectDataErasure =
  /** Sever the link to the person, keep the fact. The DEFAULT, and what any table an audit trail references must use. */
  | "anonymize"
  /** Remove the row. Only for rows whose whole content is the person's own and which nothing references as evidence. */
  | "hard_delete"
  /** Flip a status, let ordinary retention purge it — for rows whose deletion is already modelled. */
  | "status_transition_then_purge"
  /**
   * Nothing to do HERE: this table only carries the subject's id as a stamp
   * (`created_by`, `deleted_by`, `actor_tenant_user_id`), and anonymising
   * `awcms_identities` already makes every one of those stamps resolve to
   * nobody.
   *
   * This is the answer roughly ninety tables in this schema honestly give, and
   * it earns a name of its own rather than being folded into `anonymize`. The
   * difference is not bookkeeping: an executor told to `anonymize` here would
   * rewrite the stamp — destroying the tenant's own record of who deleted a
   * page, to remove a link that the identity row had already made
   * unresolvable. Erasure would do avoidable damage in ninety places and call
   * it compliance.
   *
   * It is only honest while `identity_access.identities` really does
   * anonymise, so `subject-data:registry:check` refuses this value if no
   * descriptor in the registry severs the chain it names.
   */
  | "severed_with_subject_row"
  /** Kept ON PURPOSE: a statutory obligation or an active legal hold. "Erase everything" is not what the law says, and a descriptor that pretends otherwise misleads the operator who trusts it. */
  | "retain_under_obligation";

export type SubjectDataColumn = {
  column: string;
  /**
   * `awcms_tenant_users.id`, `awcms_identities.id`, `awcms_profiles.id`, or —
   * on a global table ONLY — `awcms_principals.id`. See `subjectColumns`.
   *
   * `"profile"` is not a convenience. `awcms_profiles` is the first table Issue
   * #557 names, and NEITHER of the original two ids appears on it: the link
   * runs the other way, from `awcms_identities.profile_id`. A model with only
   * `tenant_user` and `identity` could not describe the person's own name and
   * contact details at all — the descriptor would have had to name a column
   * that does not exist, or the table would have stayed silent.
   *
   * `"principal"` is never bound to a value and never queried: ADR-0094
   * Decision 1 keeps the global principal out of every per-tenant plan, so
   * those descriptors exist to be NAMED in the report, not read. It is a member
   * of this union anyway because the alternative was labelling
   * `awcms_principal_mfa_factors.principal_id` as an identity column, which is
   * false, unverifiable-looking, and exactly the mislabelling
   * `subject-data:registry:check` refuses everywhere else.
   *
   * `subject-data:registry:check` allows it only where `tenantColumn` is
   * `null`, so it cannot become a back door to the cross-tenant read ADR-0087
   * and ADR-0088 each planned once.
   */
  references: "tenant_user" | "identity" | "profile" | "principal";
  /**
   * How the column holds the id. `"equals"` (the default) is the uuid column
   * almost every table uses.
   *
   * `"jsonb_array_contains"` exists because one table really does keep a LIST:
   * `awcms_tenant_auth_policies.break_glass_identity_ids` is a jsonb array of
   * the identities that may bypass SSO. Without this member the descriptor
   * would have had to name only the neighbouring `updated_by` stamp, and the
   * one column on that table that genuinely says something about a person —
   * that this person holds a break-glass exemption — would have been left out
   * of every export and every erasure, with three artefacts claiming coverage
   * was total.
   */
  match?: "equals" | "jsonb_array_contains";
  /**
   * Is a row that matches through this column ABOUT the person, or merely
   * STAMPED by them (`4.22.0`, Issue #1834)?
   *
   * - `"subject"`: the row IS the person's (`awcms_profiles.id`, a session's
   *   `identity_id`, `awcms_invitations.accepted_tenant_user_id`, the id in a
   *   break-glass list). An `anonymize` or `hard_delete` erasure may write it.
   * - `"actor"`: the person is only named as whoever did it (`created_by`,
   *   `updated_by`, `deleted_by`, `reviewed_by`, `invited_by`...). The row is
   *   somebody else's: a supplier the person once edited, an invitation they
   *   sent to a new colleague. An erasure MUST NOT write it, and the export
   *   still reports it (what the person did is theirs to see). The stamp stops
   *   resolving to anybody once the identity row is anonymised, which is the
   *   severance every `severed_with_subject_row` descriptor already rests on.
   *
   * Before this field the erasure OR-ed every column of a descriptor, so
   * erasing the person who last edited a supplier overwrote the SUPPLIER's name
   * and erasing whoever invited a colleague destroyed the colleague's login and
   * token. `subject-data:registry:check` therefore requires every column of a
   * descriptor that WRITES (`anonymize`, `hard_delete`,
   * `status_transition_then_purge`) to be classified, and at least one to be a
   * subject.
   *
   * ## The export honours it too (`4.23.0`, Issue #1845)
   *
   * A row that matches ONLY through `actor` columns is somebody else's row
   * (the invitation the person sent carries the invitee's name and address; the
   * supplier profile they created carries the supplier's). The export returns
   * it as METADATA in `actorStampedRows`, never in `rows`: its `id`, the matched
   * stamp, its timestamps and whatever the descriptor lists in
   * `actorRowColumns`. A row matching through a `subject` column keeps every
   * column it always had. So `subject-data:registry:check` now requires every
   * column of an EXPORTABLE descriptor to be classified as well, and the
   * executor treats an unclassified column as `actor` (fail-closed: a column
   * nobody classified discloses metadata, never the whole row).
   *
   * Classify by the question "is this row ABOUT the person, or a record of
   * their own conduct?" (`subject`) versus "did they merely administer
   * somebody else's row?" (`actor`).
   */
  kind?: "subject" | "actor";
};

/**
 * An INDIRECT path from a row to the subject — ADR-0142, Issue #985.
 *
 * Some tables never carry a person's id. `awcms_hr_employment_terms` and
 * `awcms_hr_shift_assignments` carry `employment_id`, and only the employment
 * they point at names the person (`profile_id` / `tenant_user_id`). A direct
 * subject column cannot say that, so before this the two were `exportable:
 * false` and a subject-access export omitted the employee's own terms history
 * and schedule.
 *
 * ## One hop, by design
 *
 * The path is exactly one foreign key to ONE other descriptor's table, whose
 * own subject columns are the ones named. It is not a graph language: a
 * second hop would be a join planner on the privacy path, and no table in this
 * schema needs it.
 *
 * ## Why `parentColumns` is explicit
 *
 * The parent's `subjectColumns` mix identity columns (`profile_id`) with actor
 * stamps (`created_by`). Following ALL of them would make an HR administrator's
 * export include every employment history they merely created for somebody
 * else — a disclosure of other people's data under the administrator's own
 * request. So the descriptor names which of the parent's columns say "this row
 * IS about the person"; the registry gate refuses a name the parent does not
 * declare.
 *
 * ## It replaces the table's own `subjectColumns`
 *
 * A descriptor with `subjectVia` has NO `subjectColumns` (gate-enforced). The
 * same stamp problem applies to the child: OR-ing `created_by` with the join
 * would hand the person every row they scheduled for others. The stamps are
 * answered by `severed_with_subject_row` semantics on their own and stay
 * described in the `rationale`.
 *
 * ## The generic erasure does NOT follow the join
 *
 * A descriptor with `subjectVia` answers `retain_under_obligation`, with one
 * exception: `hard_delete` with an `eraser` of the module itself, which then is
 * the whole deletion (Issue #2402, ADR-0142 amendment of 2026-12-27). The
 * registry gate refuses any other mode. Rewriting or deleting a child row
 * because of a parent match is a different and more dangerous operation than
 * the direct case (the parent could be matched by a stamp-free identity but the
 * child may be append-only evidence). Until a table needs it and an ADR
 * decides it, the safe default is the one the two tables above have: kept
 * under the employer's obligations, resolving to nobody once the profile is
 * anonymised.
 */
export type SubjectDataJoin = {
  /** Column on THIS table holding the parent's `id` (e.g. `employment_id`). */
  column: string;
  /** `key` of the parent descriptor (e.g. `hr_workforce.employments`). Must itself be a direct (non-`subjectVia`) tenant-scoped descriptor. */
  parentKey: string;
  /** Which of the parent's `subjectColumns` mean "the row IS about the person". A non-empty subset of the parent's declared columns. */
  parentColumns: readonly string[];
};

/**
 * A redacted column that a person has to release row by row before it reaches an
 * export (Issue #2407, contract 4.36.0). The default stays withheld: the value
 * is read only from a row whose `releasedWhenSet` column holds something.
 */
export type SubjectDataReleasableColumn = {
  /** Must also be named in `redactedColumns`. */
  column: string;
  /** The column that records the release, e.g. its timestamp. Exported as it is, so never redacted. */
  releasedWhenSet: string;
};

export type SubjectDataDescriptor = {
  /** Stable, unique across the whole registry, e.g. `"identity_access.sessions"` (`<ownerModuleKey>.<table_shortname>`). */
  key: string;
  /** Must start with `awcms_` and be snake_case. */
  tableName: string;
  /** Must equal the declaring module's own `key` — validated by the registry gate, not by the type system. */
  ownerModuleKey: string;
  /**
   * Every column joining a row to the SUBJECT, and WHICH id each one carries.
   *
   * Both kinds are tenant-scoped, so either satisfies RLS — but they are not
   * interchangeable, and a planner that assumed one would bind the wrong value
   * to half the schema: `awcms_sessions` reaches the person through
   * `identity_id`, while `awcms_audit_events` reaches them through
   * `actor_tenant_user_id`.
   *
   * Several entries means several ways to be about one person, and ALL of them
   * count: a row naming the subject as both actor and target appears once in
   * the export and is erased once, but a descriptor naming only the first would
   * silently omit every row where they are the second.
   */
  subjectColumns: readonly SubjectDataColumn[];
  /**
   * Reach the subject through a parent row instead of a column of this table —
   * see `SubjectDataJoin`. Mutually exclusive with `subjectColumns`.
   */
  subjectVia?: SubjectDataJoin;
  /**
   * The table holds data about people, but NO column can be matched to a
   * per-tenant subject — so `subjectColumns` is empty ON PURPOSE.
   *
   * This is a real category and not a loophole. `awcms_comments_reports` stores
   * a hash of the reporter's address and nothing else, deliberately, so a
   * moderator cannot see who reported whom; `awcms_comments_abuse_events` is
   * keyed by a hashed IP that was never attached to an account. Those rows are
   * personal data, so `NO_SUBJECT_DATA` would be a lie — and they are
   * unreachable, so a `subjectColumns` entry would be a fiction. Without this
   * flag the only remaining answer was an empty array, which the planner drops
   * silently: the table would vanish from every export with nothing anywhere
   * recording that it had been considered.
   *
   * Marked descriptors are carried into `SubjectPlan.unansweredEntries` and
   * reported to the operator beside the global tables, under one heading —
   * what this answer does not cover, and why.
   *
   * `subject-data:registry:check` enforces the pair in both directions, and
   * requires `exportable: false` with `erasure: "retain_under_obligation"`:
   * a table nothing can find rows in cannot honestly promise either.
   */
  unreachableBySubject?: true;
  /**
   * `undefined` (the usual case) means `"tenant_id"`. An explicit `null` means
   * the table is GLOBAL — it has no tenant column at all.
   *
   * The two are deliberately different values rather than "absent = global".
   * Absence is what a descriptor written in a hurry produces, and under that
   * encoding a forgotten field would quietly move a table OUT of every
   * per-tenant answer — a table that stops being exported and stops being
   * erased, reported by nothing. Being global has to be typed on purpose.
   *
   * A global table is not thereby excused: ADR-0094 Decision 1 says a subject
   * is answered per tenant, so `awcms_principals` and its MFA satellites are
   * named, given a rationale, and reported to the operator as OUTSIDE this
   * answer — see `SubjectPlan.globalEntries`. Silence and a per-tenant read the
   * database would refuse are both worse.
   */
  tenantColumn?: string | null;
  /** Included in a portability export, or held back and why. */
  exportable: boolean;
  erasure: SubjectDataErasure;
  /**
   * Required in every direction. A table that exports nothing needs as much of
   * a stated reason as one that exports everything, and
   * `retain_under_obligation` without a named obligation is a refusal wearing a
   * policy's clothes.
   */
  rationale: string;
  /** Columns a portability export must NEVER carry — hashes, tokens, secrets — even though the row is the subject's own. */
  redactedColumns?: readonly string[];
  /**
   * Redacted columns a row may release (`4.36.0`, Issue #2407). Optional;
   * omitted means a redacted column is never exported.
   * `subject-data:registry:check` refuses any column that is not listed in
   * `RELEASABLE_COLUMN_KEYS`, so each one is a recorded decision.
   */
  releasableColumns?: readonly SubjectDataReleasableColumn[];
  /**
   * Extra columns an export may return for a row that matches ONLY through
   * `actor` columns (`4.23.0`, Issue #1845). Optional; omitted means the
   * default metadata set: `id`, the matched actor stamp(s), and the table's
   * timestamp columns.
   *
   * An ALLOW-list, on purpose: the leak this closes was a block-list that
   * named only the token hash. List a column only when it is a kind or a
   * category that says nothing about a third party (`profile_type`, `status`),
   * never a name, address, free text or amount. Columns also named in
   * `redactedColumns` are still withheld.
   */
  actorRowColumns?: readonly string[];
  /**
   * Columns an `anonymize` erasure OVERWRITES.
   *
   * ## Why this is not `redactedColumns`
   *
   * Until ADR-0108 there was one list, and the executor used it for both jobs.
   * That silently conflated two different questions, and the conflation had
   * teeth in both directions:
   *
   * - `awcms_profiles` names the person — `display_name`, `legal_name`. Those
   *   must be OVERWRITTEN and must still be EXPORTED (they are the subject's
   *   own data, and a subject-access request is largely about them). Under one
   *   list, declaring them would have withheld them from the export, so the
   *   descriptor declared nothing — and an "anonymised" profile kept the
   *   person's name. Three descriptors answered `anonymize` and wrote nothing
   *   at all.
   * - `awcms_identities.password_hash` must be overwritten AND never exported.
   *   That is the case one list happens to fit, which is why the defect was
   *   invisible: the tables where both answers coincide worked perfectly.
   *
   * So: `redactedColumns` answers "may the subject be handed this?" and this
   * field answers "must the erasure destroy this?". A column may be in both,
   * either, or neither.
   *
   * ## What the executor does with it
   *
   * Text-like columns get the shared `[erased]` sentinel; `jsonb`/`json` get an
   * empty object. A column that participates in any UNIQUE index gets a
   * per-row-unique sentinel instead — derived from `pg_index` at run time, not
   * declared here, because a declaration would be a second copy of the schema
   * that can rot. Without it, erasing a subject who holds TWO rows in such a
   * table (two invitations, two identifiers, two suppressed addresses) aborts
   * the whole erasure on a unique violation, mid-transaction, after the request
   * has already been claimed.
   *
   * `subject-data:registry:check` refuses an `anonymize` descriptor that names
   * no column here and has no `jsonb_array_contains` subject column, because
   * that combination is precisely "reports anonymisation, writes nothing"; and
   * it refuses a column name this table does not have.
   */
  anonymizedColumns?: readonly string[];
  /**
   * Issue #2341 (`4.27.0`). What the generic erasure cannot do for this table;
   * runs before it, never instead of it. Only with `erasure: "anonymize"`, or
   * (Issue #2402, `4.31.0`) with `"hard_delete"` on a table that uses
   * `subjectVia`, where it is the deletion.
   */
  eraser?: SubjectDataEraser;
};

/**
 * SemVer of this file's own exported type shape — independent of
 * `package.json` (release version) and OpenAPI/AsyncAPI `info.version`.
 * MAJOR: a field removed/renamed or an optional field becomes required.
 * MINOR: a new optional field added. PATCH: doc-only clarification.
 *
 * `1.1.0` — added the optional `ModuleDescriptor.reportingProjections`
 * field plus the `ProjectionDescriptor` family of exported types (MINOR:
 * purely additive), ported from awcms-mini Issue #753.
 *
 * `1.2.0` (Issue #178, epic #177 ERP-readiness) — added the optional
 * `ModuleDescriptor.capabilities` field (`ModuleCapabilityContract`),
 * `ModuleCompatibilityContract.deploymentProfiles`, and the new
 * `ApplicationModuleRegistry`/`ModuleMigrationNamespace` composition types
 * (MINOR: purely additive, no existing field removed/retyped — every base
 * `module.ts` that only set the original fields stays valid unchanged).
 *
 * `1.3.0` (Issue #181, epic #177 Wave 2 authorization) — added the optional
 * `ModuleDescriptor.sodRules` field plus the `SoDRuleDescriptor` family of
 * exported types (`SoDRuleScopeApplicability`/`SoDRuleSeverity`/
 * `SoDRuleExceptionPolicy`), ported from awcms-mini Issue #746 (MINOR: purely
 * additive — every base `module.ts` that omits `sodRules` stays valid).
 *
 * `2.0.0` (ADR-0034 §3 — derived application pathway removal) — REMOVED the
 * `ApplicationModuleRegistry` and `ModuleMigrationNamespace` composition types
 * (MAJOR: exported types removed). The derived-application seam
 * (`src/modules/application-registry.ts`, migration namespace 900-999,
 * `extension:check`) is deleted; the base is a template used directly. No
 * `ModuleDescriptor` field changed — every `module.ts` stays valid unchanged.
 *
 * `2.1.0` (ADR-0037, ported from awcms-micro Issue #745) — added the optional
 * `ModuleDescriptor.dataLifecycle` field plus the `HighVolumeTableDescriptor`
 * family of exported types (`Lifecycle{TableScope,RetentionClass,ExecutionMode,
 * ArchivePortKind,ArchiveFormat,DeletionMode}`, `Lifecycle{Partition,Archive,
 * Deletion,LegalHold}Policy`, `LifecycleIndexRequirement`,
 * `LifecycleExistingAdopter`) — MINOR: purely additive, every base `module.ts`
 * that omits `dataLifecycle` stays valid unchanged.
 *
 * `2.2.0` (ADR-0040, ported from awcms-micro Issue #270) — added the optional
 * `ModuleDescriptor.searchSources` field plus the `SearchSourceDescriptor` /
 * `SearchSourcePublicationFilter` exported types — MINOR: purely additive, every
 * base `module.ts` that omits `searchSources` stays valid unchanged.
 *
 * `2.3.0` (ADR-0041, ported from awcms-micro Issue #271) — added the optional
 * `ModuleDescriptor.commentableResources` field plus the
 * `CommentableResourceDescriptor` / `CommentableResourcePublicationFilter` /
 * `CommentableResourceDefaultPolicy` exported types — MINOR: purely additive,
 * every base `module.ts` that omits `commentableResources` stays valid
 * unchanged.
 *
 * `2.4.0` (Issue #256, PR #267) — added `ModuleApiContract.routes`, making
 * route ownership DERIVABLE instead of inferred from a single `basePath`.
 * `tenant_admin` had declared `basePath: "/api/v1"` — a prefix of every route
 * in the application — so longest-prefix resolution handed it 36 routes it does
 * not own. MINOR: purely additive, `basePath` keeps its display/docs meaning.
 * This entry was MISSING from this changelog until 8 August 2026, which is how
 * `absorb-awcms-micro-roadmap.md` came to reserve `2.4.0` for a seam that had
 * not landed while the slot was already taken.
 *
 * `2.5.0` (ADR-0053) — added the optional `ModulePermissionDescriptor.scope`
 * field plus the `ModulePermissionScope` exported type — MINOR: purely
 * additive, and omitting it means `"tenant"`, which is exactly what every
 * existing descriptor already meant.
 *
 * `3.0.0` (ADR-0083 as amended 11 August 2026) — REMOVED the `"staging"` member
 * of the exported `ModuleDeploymentProfile` union. MAJOR by this file's own
 * rule and by the `2.0.0` precedent: the exported type shape SHRANK, so a
 * `module.ts` that was valid against `2.5.0` — any descriptor declaring
 * `compatibility.deploymentProfiles: ["staging", ...]` — stops compiling. No
 * base module declares `deploymentProfiles` at all, so the in-repo blast radius
 * is zero; the bump exists for the consumer that reads this number instead of
 * the diff. Deliberately NOT called a PATCH "documentation sync": narrowing a
 * published union is a capability withdrawal, and pretending otherwise would
 * let a downstream pin `^2` and get a type it cannot satisfy.
 *
 * `3.1.0` (ADR-0084, Gelombang 5 PR 5.1 of #423) — added the optional
 * `ModuleDescriptor.requiresEntitlement` field. MINOR: purely additive, and
 * omitting it means "no commercial precondition", which is what every existing
 * descriptor already meant. No base module declares it, so the in-repo blast
 * radius is zero by construction — that is what "the wave lands inert" is.
 *
 * `3.2.0` (ADR-0094, Issue #542) — added the optional
 * `ModuleDescriptor.subjectData` field plus the `SubjectDataDescriptor` /
 * `SubjectDataErasure` exported types. MINOR: purely additive, and omitting it
 * means the table has not answered the subject question yet — which
 * `subject-data:coverage:check` allows only for tables that predate the rule,
 * on a ledger that may only shrink.
 *
 * `4.0.0` (ADR-0094 wave 2, Issue #557) — two changes to the `subjectData`
 * family, both MAJOR by this file's own rule:
 *
 * - `SubjectDataErasure` gained the member `"severed_with_subject_row"`. A
 *   widened union is MAJOR here because the consumers that matter are
 *   exhaustive `switch`es over it, and the whole point of adding it is that
 *   they must each decide what it means rather than fall through a `default`.
 * - `SubjectDataDescriptor.tenantColumn` was retyped `string | null`, so an
 *   explicit `null` states "this table is global" instead of the previous
 *   encoding where absence meant both "use `tenant_id`" and "global at once" —
 *   a contradiction the planner resolved by silently binding `tenant_id`.
 *
 * No `ModuleDescriptor` field was removed and every wave-1 descriptor stays
 * valid unchanged.
 *
 * `4.2.0` (ADR-0134, Issue #918) — added the optional
 * `ModuleDescriptor.domainEventConsumers` field plus the
 * `ModuleDomainEventConsumer` family (`domain-event-consumer-contract.ts`).
 * MINOR: purely additive, no existing descriptor changes meaning. It is a
 * behaviour change for module AUTHORS, though: a domain-event consumer is now
 * declared in the owning module's descriptor instead of being appended to
 * `domain-event-runtime/infrastructure/consumer-registry.ts`.
 *
 * `4.1.0` (ADR-0108) — added the optional
 * `SubjectDataDescriptor.anonymizedColumns` and NARROWED the documented meaning
 * of `redactedColumns` to export exclusion alone. MINOR: the field is additive
 * and no existing descriptor becomes invalid. It is a behaviour change for the
 * ERASURE, though — the executor now writes what `anonymizedColumns` names
 * rather than what `redactedColumns` named, so every `anonymize` descriptor was
 * updated in the same change, and `subject-data:registry:check` refuses an
 * `anonymize` that names nothing so the omission cannot be silent.
 *
 * `4.3.0` (ADR-0141, Issue #977) — added the optional
 * `ModulePermissionDescriptor.requiresMfaEnrolment` field. MINOR: purely
 * additive, and omitting it means "no enrolment requirement", which is what
 * every existing descriptor already meant. No base module sets it, so the
 * in-repo blast radius is zero by construction; the first user is the
 * `hr_payroll` module (#957), whose payroll-critical permissions are named in
 * `docs/awcms/hr-payroll.md` §17 (PS-13).
 *
 * `4.4.0` (ADR-0140, Issue #965) — added the optional
 * `ModuleDescriptor.handlesPayrollData` and
 * `ModuleNavigationEntry.requiredAnyPermission`. MINOR: both are purely
 * additive, and omitting either means what every existing descriptor already
 * meant (not payroll-bearing; visible on `requiredPermission` alone).
 * `handlesPayrollData` replaces a name-pattern guess in the Telegram registry
 * with a declaration; `requiredAnyPermission` lets a multi-panel screen be
 * linked from the menu for a holder of any of its panels' keys.
 *
 * `4.5.0` (Issue #944, ADR-0143) — added the optional `ProjectionCursorMetricRule.sumColumn`.
 * MINOR: purely additive, and omitting it means "count the matching rows", which
 * is what every existing rule already meant. It lets a projection carry a
 * quantity (the first user is `booking`: unit-nights and seconds booked) through
 * the same `cursor_table` engine instead of a second one.
 *
 * `4.35.0` (Issue #2403, ADR-0203): `purgeableRows` accepts the condition
 * `personVia`, which keeps the rows of a person whose processing is restricted.
 * MINOR: every existing condition means what it meant.
 *
 * `4.34.0` (Issue #2322, ADR-0206): added the optional
 * `ModuleDescriptor.inboxConversationSources`
 * (`inbox-source-contract.ts`). MINOR: purely additive; omitting it means
 * "this module feeds no inbox source", which every existing module meant.
 *
 * `4.33.0` (Issue #2405): a job schedule may declare
 * `backlog: "active-with-backlog"`, a job whose first run acts on a backlog and
 * ships switched on. MINOR: a new alternative, no descriptor changes meaning.
 *
 * `4.32.0` (Issue #2449): a `purgeableRows` condition may be
 * `{ column, olderThanDays }`. MINOR: a new alternative, no descriptor changes.
 *
 * `4.31.0` (Issue #2402, ADR-0142 and ADR-0108 amendments): a descriptor with
 * `subjectVia` may answer `erasure: "hard_delete"` when it has an `eraser`, which
 * then is the whole deletion. MINOR: no shape changed, and the registry gate
 * refused the combination before.
 *
 * `4.30.0` (Issue #2434, ADR-0037 addendum): added
 * `HighVolumeTableDescriptor.purgeableRows`. MINOR like `4.22.0`: the field is
 * optional in the type, but a module with a `generic` descriptor has to add it.
 * The registry gate refuses the descriptor without it and the engine purges
 * nothing from that table.
 *
 * `4.29.0` (Issue #2359, ADR-0133 addendum): added the optional
 * `ModuleDescriptor.whatsappMediaReceivers` (`whatsapp-media-contract.ts`).
 * MINOR: omitting it means what every existing descriptor meant.
 *
 * `4.28.0` (Issue #2342, ADR-0133 addendum): added the optional
 * `ModuleDescriptor.whatsappAttachmentSources`
 * (`whatsapp-attachment-contract.ts`) and `ModuleWhatsappTemplate.attachment`.
 * MINOR: omitting them means what every existing descriptor and template meant.
 *
 * `4.27.0` (Issue #2341, ADR-0108 and ADR-0133 addenda): added the optional
 * `SubjectDataDescriptor.eraser` (`subject-data-eraser-contract.ts`) and
 * `ModuleWhatsappTemplate.clearContentAtEnd`. MINOR: omitting them means what
 * every existing descriptor and template meant.
 *
 * `4.26.0` (Issue #2324, ADR-0133 addendum): added the optional
 * `ModuleWhatsappTemplate.deliveryPolicy` and `.multilineVariables` fields.
 * MINOR: omitting them means what every existing template meant (a send with an
 * unknown outcome is repeated; every variable is one line).
 *
 * `4.25.0` (Issue #2323, ADR-0150 addendum) — added the optional
 * `ModuleDescriptor.whatsappInboundHandlers` field plus the
 * `ModuleWhatsappInboundHandler` family (`whatsapp-inbound-contract.ts`).
 * MINOR: purely additive; omitting it means "this module takes no inbound
 * WhatsApp content", which every existing module meant.
 *
 * `4.24.0` (Issue #1485 O2, ADR-0187) — `DomainEventForHandler`
 * (`_shared/domain-event-consumer-contract.ts`, the event a descriptor-declared
 * consumer's `handle` receives) gained the REQUIRED field `eventSequence`: the
 * event's `event_sequence` as a decimal string (monotone INSERTION order, never
 * a clock; visible at COMMIT, so a consumer must not assume it has seen every
 * lower value). MINOR: the dispatcher always supplies it, so no existing
 * consumer changes; but code that CONSTRUCTS a `DomainEventForHandler` (a test,
 * a replay tool) must now supply it, which is why it is recorded here.
 *
 * `4.23.0` (Issue #1845) — added the optional
 * `SubjectDataDescriptor.actorRowColumns` and gave `SubjectDataColumn.kind` an
 * EXPORT meaning: a row that matches only through `actor` columns is returned as
 * metadata in `actorStampedRows`, never whole. MINOR: the field is additive, but
 * the export CHANGES for any descriptor that classified a column `actor`, and
 * `subject-data:registry:check` now requires every column of an exportable
 * descriptor to be classified (the whole registry was classified in the same
 * change).
 *
 * `4.22.0` (Issue #1834) — added the optional `SubjectDataColumn.kind`
 * (`"subject" | "actor"`). MINOR: purely additive at the type level; omitting it
 * on a descriptor that never writes means what it always meant (the export reads
 * every column). For a descriptor that WRITES, `subject-data:registry:check` now
 * requires every column to be classified, so the omission is a gate failure, not
 * a silent widening of an erasure.
 * `4.21.0` (Issue #1782) — added the optional `ModuleDescriptor.topbarIndicators`
 * (`ModuleTopbarIndicator`: `key`, `labelKey`, `label`, `icon`, `href`,
 * `countPath`, `requiredPermission`, `order`), so a module declares a topbar
 * count and the shell draws it for a permitted viewer through one generic
 * poller. MINOR: purely additive; omitting it means "no indicator", which every
 * existing descriptor meant. No base module declares one yet.
 *
 * `4.20.0` (Issue #1779) — added the optional `ModuleNavigationEntry.sectionLabelKey`,
 * `sectionLabel` and `sectionScope`, so a module declares the labelled sidebar
 * sub-group of each entry and the shell renders one fold per section. MINOR:
 * purely additive; omitting them means "one block per module", which every
 * existing descriptor meant. Presentation only: no permission, route or guard
 * changes.
 *
 * `4.19.0` (Issue #1471) — added the optional `ModuleDescriptor.expectedPrivileges`
 * (`{ table, appMay, reason }[]`), the descriptor-side half of the narrowed
 * `awcms_app` privilege matrix. MINOR: purely additive; omitting it means "the
 * central matrices decide", which every existing module meant.
 *
 * `4.18.0` (Issue #1470) — added the optional `ModuleDescriptor.migrationSettings`
 * (`{ name, reason }[]`), the descriptor-side half of the migration non-tenant
 * GUC allow-list. MINOR: purely additive; omitting it means "the central
 * allow-list decides", which every existing module meant.
 *
 * `4.17.0` (Issue #1469) — added the optional `ModuleDescriptor.harnessHooks`
 * (`{ key, file, paths, reason }[]`), the module-side registration of
 * integration-harness request hooks. MINOR: purely additive; omitting it means
 * "only the central hooks run", which every existing module meant.
 *
 * `4.16.0` (Issue #1467) — added the optional `ModuleDescriptor.exemptions`
 * (`boundedByDesign`, `noSubjectData`, `grantReaders`), the descriptor-side half
 * of three central reasoned-refusal lists. MINOR: purely additive; omitting it
 * means "the central lists decide", which every existing module meant.
 *
 * `4.15.0` (Issue #1466) — added the optional `ModuleDescriptor.environment`
 * (`rules`, `exampleFragment`, `computedReads`, `jobScoped`). MINOR: purely
 * additive; omitting it means "the central lists decide", which every existing
 * module meant.
 *
 * `4.14.0` (Issue #1465) — added the optional `ModuleDescriptor.registerAfter`
 * (the key of the module this one follows in the registry). MINOR: purely
 * additive; omitting it means "positional order in `index.ts`", which every
 * existing module meant.
 *
 * `4.13.0` (Issue #1463) — added the optional `ModuleDescriptor.screensPending`
 * (`{ permission, reason }[]`), the descriptor-side half of the admin
 * screen-coverage ledger. MINOR: purely additive; omitting it means "the central
 * `NOT_YET_SCREENED` ledger decides", which every existing module meant.
 *
 * `4.12.0` (Issue #1462) — added the optional `ModuleNavigationEntry.label`
 * (the English text and msgid of the sidebar link). MINOR: purely additive;
 * omitting it means "the label comes from the central `SIDEBAR_LABELS` table",
 * which every existing entry meant. Numbers 4.9.0/4.10.0 are held by open PRs
 * #1525/#1582 and 4.11.0 by #1603 (#1461).

 * `4.11.0` (Issue #1461) — added the optional
 * `ModuleDescriptor.clientAssetAllowance` field plus the
 * `ModuleClientAssetAllowance` type. MINOR: purely additive; omitting it means
 * "no allowance", which every existing descriptor meant. The client-asset gate
 * sums the registered modules' allowances onto `APP_BUDGET_BYTES` under central
 * per-module and total ceilings, so a module that ships a screen script no
 * longer edits the one global figure.
 *
 * `4.10.0` (Issue #1524) — added the optional
 * `ModulePublicFormChallengeProvider.sharedBurnLedger`. MINOR: purely additive,
 * and unset means what every provider already meant (no database ledger). A
 * provider whose own `verify` does not refuse a second use of a token declares
 * it, and the seam also claims each presented token in the shared burn ledger
 * (`sql/470`) before `verify`, so a token burned on one replica is refused on
 * another.
 *
 * `4.9.0` (Issue #1353) — added the optional
 * `ModuleDescriptor.publicFormChallengeForms` field
 * (`ModulePublicFormChallengeForm`) and the optional
 * `ModulePublicFormChallengeProvider.widget` (`ModulePublicFormChallengeWidget`).
 * MINOR: purely additive, no existing descriptor changes meaning. A module
 * declares the routes of its public forms (the harness no longer keeps a shared
 * route-to-form table) and a provider declares the client widget a page renders.
 *
 * `4.8.0` (Issue #1353) — added the optional
 * `ModuleDescriptor.publicFormChallengeProviders` field plus the
 * `ModulePublicFormChallengeProvider` family
 * (`public-form-challenge-contract.ts`). MINOR: purely additive, no existing
 * descriptor changes meaning. A public pre-session form opts into a captcha
 * with ONE call (`enforcePublicFormCaptcha`) and a module contributes the
 * provider from its own descriptor; Turnstile is the first provider.
 *
 * `4.7.0` (ADR-0164, Issue #1277) — added the optional
 * `ModuleDescriptor.emailTemplateCategories`, `workerEmailCategories` and
 * `whatsappTemplates` fields plus the `ModuleEmailTemplateCategory` /
 * `ModuleWorkerEmailCategory` / `ModuleWhatsappTemplate` types.
 * MINOR: purely additive, no existing descriptor changes meaning. It is a
 * behaviour change for module AUTHORS: a derived e-mail category or a WhatsApp
 * template is declared in the owning module's descriptor and resolved by the
 * dispatcher processes, instead of registered by a side-effect import in an
 * upstream-owned file. The worker category allow-list of `awcms_email_messages`
 * is now rows of `awcms_email_worker_categories`, not a function body.
 *
 * `4.6.0` (ADR-0142, Issue #985) — added the optional
 * `SubjectDataDescriptor.subjectVia` field plus the `SubjectDataJoin` type, so a
 * table that reaches the subject only through a parent row (a foreign key to
 * another descriptor's table) can be exported. MINOR: purely additive, and no
 * existing descriptor changes meaning. Erasure deliberately does not follow the
 * join (the registry gate requires `retain_under_obligation`); the first users
 * are `awcms_hr_employment_terms` and `awcms_hr_shift_assignments`.
 *
 * `4.39.0` (Issue #2463, ADR-0203): added the optional
 * `LifecycleArchivePolicy.archivedColumn`, a mark per archived row. MINOR:
 * additive, and without it a table is archived as before.
 *
 * `4.38.0` (Issue #2463, ADR-0203): `purgeableRows` accepts the condition
 * `personByAddress`. MINOR: every existing condition means what it meant.
 *
 * `4.37.0` (Issue #2463, ADR-0203): `personVia` accepts `awcms_tenant_users`,
 * and with it or `awcms_identities` a completed erasure lets the row go. MINOR:
 * no existing descriptor names either table.
 *
 * `4.36.0` (Issue #2407, ADR-0142 amendment): added the optional
 * `SubjectDataDescriptor.releasableColumns`. MINOR: additive, and omitting it
 * keeps a redacted column withheld from every export.
 *
 * `4.40.0` (Issue #2322, ADR-0206): added the optional
 * `ModuleInboxConversationSource.channelProviders`. MINOR: additive, and
 * omitting it lets the source name no channel account.
 *
 * `4.41.0` (Issue #1397): `purgeableRows` accepts the condition
 * `newerRowsAtLeast`, which keeps the last rows of a group. MINOR: a new
 * alternative, no descriptor changes meaning.
 *
 * `4.42.0` (Issue #1397): added the optional
 * `LifecycleArchivePolicy.requiresConfiguredStore`. MINOR: additive, and
 * without it a table is archived as before.
 *
 * `4.43.0` (Issue #1397, ADR-0203): added the optional
 * `HighVolumeTableDescriptor.restrictionHolds`. MINOR: additive, and without it
 * a table is purged as before.
 *
 * `4.44.0` (Issue #1397): added the execution mode `definer` with
 * `HighVolumeTableDescriptor.definerPurge`. MINOR: a new alternative, no
 * existing descriptor changes meaning.
 *
 * `4.45.0` (Issue #1397): added the optional
 * `LifecycleDefinerPurge.heldCountFunction` and `linkedCountFunction`. MINOR:
 * additive, and without them a dry run reports as before.
 */
export const MODULE_CONTRACT_VERSION = "4.45.0";

export function defineModule(descriptor: ModuleDescriptor): ModuleDescriptor {
  return descriptor;
}
