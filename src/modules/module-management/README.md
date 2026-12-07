🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Module Management

Database-backed, tenant-aware module registry. Generic infrastructure for
managing every other registered module — not a domain-specific feature.
Ported and adapted from the awcms-mini module-management module.

## What it does

- **Descriptor sync** (`application/descriptor-sync.ts`) — reads the trusted,
  in-process code registry (`listModules()`, `src/modules/index.ts`) and
  upserts it into the database registry (`awcms_modules` +
  `awcms_module_dependencies`/`_navigation`/`_jobs`, migration 008). Naturally
  idempotent. Refuses to write when the registry fails dependency-graph
  validation (`_shared/module-dependency-graph.ts`).
- **Module catalog** (`application/module-catalog.ts`) — merges each
  descriptor's always-current static metadata with the DB's tracked lifecycle
  state. `GET /api/v1/modules`, `GET /api/v1/modules/{moduleKey}`.
- **Tenant module lifecycle** (`application/tenant-module-lifecycle.ts`) —
  per-tenant enable/disable, dependency-validated. A missing
  `awcms_tenant_modules` row means "enabled by default" (backward-compatible).
  `isCore` modules cannot be disabled (prevents admin lockout). Writes only
  `awcms_tenant_modules`, never unloads code.
- **Module settings** (`application/module-settings.ts`) — tenant-aware,
  **non-secret** operational preferences. `PATCH` shallow-merges. Secret-shaped
  keys and secret-shaped values are rejected at request time (never stored),
  reusing `_shared/redaction.ts`'s `findSensitiveKeys`/`findSecretShapedValues`.
- **Permission sync/status** (`application/permission-sync.ts`) — read-only
  report of `synced`/`missing`/`orphaned`/`mismatched_description` against
  `awcms_permissions`. Never writes to the catalog.
- **Navigation registry** (`application/navigation-registry.ts`) — filters
  module-declared nav entries by module status, tenant enablement, and
  required permission, as a flat list for `GET /api/v1/modules`. Navigation
  filtering is **not** authorization.
- **Sidebar model** (`domain/sidebar-menu.ts`) — the same declarations, grouped
  into the admin shell's `type -> module -> entries` tree.
  `src/layouts/AdminLayout.astro` renders from this; it previously kept its own
  hand-written array, which had drifted into three entries pointing at pages
  that do not exist and eight pages the registry had never heard of.
  `tests/admin-navigation-registry.test.ts` binds declarations to the
  filesystem in both directions.

  **Label and icon on the descriptor (Issue #1462, contract 4.12.0).** A
  `navigation` entry may carry `label` (the English text, which is also its
  gettext msgid) and `icon` (a glyph `ADMIN_ICON_PATHS` has), so a module that
  adds a screen no longer edits the central `SIDEBAR_LABELS` /
  `DEFAULT_SIDEBAR_ICONS` tables. Both sources are read during the transition;
  the central table wins when it has the key, and the registry test fails on a
  contradiction, a blank label, an entry with neither source, an unknown glyph,
  or a declared label missing from `locales/`. Moved so far: `form_drafts`,
  `site_search`, `newsletter`, `site_profile` (rendered sidebar byte-identical).
  Nothing declared means the central tables decide, exactly as before.

  **Screens still pending, on the descriptor (Issue #1463, contract 4.13.0).** A
  module may declare `screensPending: [{ permission, reason }]` for its own
  permissions that have no admin screen yet, instead of editing the central
  `scripts/admin-screen-coverage-ledger.ts`. `admin:screen-coverage:check` reads
  both, with the same shrink-only rule. The central ceiling: only the module's
  own declared permissions, a non-blank reason, no duplicates, no overlap with
  the central ledger, and never a `DELIBERATELY_UNSCREENED` decision. Moved so
  far: `comments` (3) and `form_drafts` (2).

  **Registry order on the descriptor (Issue #1465, contract 4.14.0).** A module
  may declare `registerAfter: "<module key>"` instead of depending on where it
  sits in `src/modules/index.ts`. The base registry is `positionalModules` plus
  `anchoredModules` (array order irrelevant, kept alphabetical), resolved by
  `orderByRegisterAfter` in `_shared/module-registry-order.ts`: a follower lands
  immediately after its anchor's block, anchors may be anchored, and an
  unresolvable declaration is appended last rather than thrown (module load
  never validates). `modules:dag:check` fails on an unknown, self or blank
  anchor and on a cycle. Moved so far: `telegram_engagement`, `crm_follow_up`,
  `omnichannel_inbox`; the resulting order is unchanged.

  **Environment on the descriptor (Issue #1466, contract 4.15.0).** A module may
  declare `environment: { rules, exampleFragment, computedReads, jobScoped }` for
  the variables it owns instead of editing `validate-env`'s central rules,
  `.env.example`, `COMPUTED_ENV_READS` and `JOB_SCOPED`. `config:validate` applies
  the declared rules after the central ones; `config:env:coverage:check` accepts
  fragment names as documented and reads declared computed reads;
  `jobs:env-allowlist` merges declared job scoping into the generated
  `ops/awcms-jobs.env-*` files (byte-identical to before for what was moved).
  The central ceiling, enforced by `jobs:env-allowlist:check` through
  `scripts/lib/module-environment.ts`: a descriptor only ADDS or NARROWS. A rule
  must be a new name, never `required`, and read by the module's own code; a
  secret-looking name appears in a fragment only as a commented placeholder;
  computed reads live in the module's own files and must still match the code;
  job scoping can only narrow a secret the module itself reads to scripts that
  exist, and cannot touch a name `JOB_SCOPED`/`WEB_ONLY`/`TOOLING_ONLY`/
  `GLOBAL_SECRETS` already classify. The global forbidden list and the
  dedicated-role job class stay central. Moved so far: `push_delivery`'s job
  scoping (3 secrets) and two rules, `email`'s two sender DNS-evidence rules and
  `social_publishing`'s two token-exchange rules (the Facebook switch and the
  Meta app id). The dedicated-role logins (`EMAIL_SENDERS_VERIFY_DATABASE_URL`,
  `SOCIAL_TOKEN_DATABASE_URL`), the platform process rules
  (`APP_PROCESS_COUNT`, `APP_SHUTDOWN_TIMEOUT_MS`) and every cross-variable rule
  stay in `scripts/lib/env-rules.ts` / `scripts/validate-env.ts`.

  **Reasoned refusals on the descriptor (Issue #1467, contract 4.16.0).** A
  module may declare `exemptions: { boundedByDesign, noSubjectData, grantReaders }`
  for the tables and files it owns instead of editing `BOUNDED_BY_DESIGN`
  (`data-lifecycle:table-coverage:check`), `NO_SUBJECT_DATA`
  (`subject-data:coverage:check`) and `GRANT_READERS`
  (`access:grant-readers:check`). Each gate reads the central list plus the
  declaration, and prints a declaration's problems itself. The central ceiling,
  `scripts/lib/module-exemptions.ts`: the table must exist in `sql/` and be one
  the module's own code WRITES (a literal `INSERT INTO` / `UPDATE` / `DELETE FROM`
  outside `module.ts`, comments removed, whole identifier: the descriptor that
  names a table is never evidence that it owns it, Issue #1748); a grant reader must be an
  existing file inside the module's own directory; the reason must be as
  substantive as the central bar (120 / 60 / 60 characters); an entry appears
  once and never repeats a central entry or a central ledger line; and
  `identity_access`, which owns the grant model, can declare no grant readers.
  The grant-table lists, the retired tables and the descriptor-`tableName`
  allowance stay central. Moved so far: `crm_leads` (5 bounded, 2 no-subject);
  the merged lists are identical to before. Nothing declared means the central
  lists alone.

  **Harness request hooks on the descriptor (Issue #1469, contract 4.17.0).** A
  module whose own routes need something added to every integration-test request
  (a solved proof, say) declares `harnessHooks: [{ key, file, paths, reason }]`
  instead of adding an awaited line to `invoke` in
  `tests/integration/harness.ts`. `file` is a `src/modules/<key>/testing/*.ts`
  exporting `harnessRequestHook`; the harness loads it after the central
  `challenge` hook, runs it only for the declared paths, and every hook has an
  opt-out by key (`invoke(..., { hooks: { "my-key": false } })`). The central
  ceiling, `harness:hooks:check` through `scripts/lib/module-harness-hooks.ts`:
  the file is inside the module's own `testing/` directory and exports the
  function; the paths are literal paths of the module's own OpenAPI fragment; the
  key is unique and never a reserved central key (`challenge`); the runner gives
  a hook a read-only request description and merges what it returns UNDER the
  caller's own body fields (no headers, no `locals`, no handler, no database).
  No module declares one yet; the existing challenge hook moved into the same
  runner unchanged. Nothing declared means only the central hook runs.

  **Migration settings on the descriptor (Issue #1470, contract 4.18.0).** A module
  whose own migrations read a non-tenant session setting with `current_setting(...)`
  declares `migrationSettings: [{ name, reason }]` instead of editing the
  allow-list in `tests/migration-tenant-guc-consistency.test.ts`. The gate (that
  test) allows the central list plus every valid declaration. The central ceiling,
  `scripts/lib/module-migration-settings.ts`: the name must be
  `awcms.<this_module_key>.<setting>` (one lowercase segment, so a module can only
  add settings bound to itself), never the tenant GUC, `app.*` or a `tenant`
  look-alike; a migration in `sql/` must really read it (a stale declaration
  fails); no repeat of a central entry; a real reason. The tenant GUC and the
  central entries (`transaction_isolation`, `awcms.realtime_wake`, which is not
  module-bound) stay central. No module declares one yet. Nothing declared means
  the central list alone.

  **Narrowed `awcms_app` privileges on the descriptor (Issue #1471, contract 4.19.0,
  security-reviewed).** A module may declare `expectedPrivileges: [{ table, appMay,
reason }]` for a tenant-scoped (FORCE RLS) table of its own that `awcms_app` holds
  FEWER than the default four verbs on, instead of editing the central
  `RETIRED_TENANT_TABLE_PRIVILEGES` map in `scripts/security-readiness.ts`.
  `security:readiness` merges the valid entries into the same comparison against a
  migrated database (exact set, both directions, plus TRUNCATE/TRIGGER/REFERENCES
  and column-level checks) and fails closed on an invalid one;
  `db:expected-privileges:check` validates without a database. A declaration is an
  EXPECTATION, not a grant: privileges still come only from migrations, and there
  is no field for any role but `awcms_app`, so `awcms_worker`, the setup role and
  every dedicated-role job are unreachable. The central ceiling,
  `scripts/lib/module-expected-privileges.ts`: the table exists, has FORCE RLS and
  is WRITTEN by the module's own code (same ownership fact as `exemptions`: a literal
  write outside `module.ts`, Issue #1748); it is not RLS-free
  (`GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` stays central) and not owned by any central
  matrix (`RETIRED_TENANT_TABLE_PRIVILEGES`, `WORKER_ROLE_GRANTS`, the setup,
  dispatch and credential-report matrices): the central entry always wins, and is
  also spread last in the merge; `appMay` is a non-empty subset of
  SELECT/INSERT/UPDATE/DELETE STRICTLY narrower than all four; a real reason; one
  declaration per table. Moved so far: `crm_leads` (12 tables), the merged map
  byte-identical to before; the audit/ledger pins and every other central entry
  stay central. Nothing declared means the central matrices alone.

  Ported from awcms-micro's `domain/sidebar-menu.ts` **minus the per-tenant
  override layer** — its `sidebar_menu_types`/`sidebar_menu_items` tables and
  admin editor let a tenant reorder, hide, relabel and re-bucket entries. That
  needs a migration and is a separate increment; the model here is the default
  those overrides apply on top of, so it arrives without rework.

- **Sidebar sections** (`ModuleNavigationEntry.sectionLabelKey` / `sectionLabel` / `sectionScope`, contract `4.20.0`, Issue #1779) — a module names the labelled fold each entry sits in; entries of one module naming one section render as one fold, and `sectionScope: "shared"` gathers the entries of several modules in a menu type into one. Presentation only (no permission, route or guard changes); `tests/sidebar-sections.test.ts` proves the visible paths are identical before and after grouping.
- **The platform ("System") menu** (Issue #1781) — `tenant_admin`, `tenant_domain`, `idn_admin_regions`, `identity_access`, `profile_identity`, `logging`, `domain_event_runtime`, `reporting`, `data_lifecycle`, `form_drafts`, `module_management`, `sync_storage`, `workflow` and `email` declare their entries into six fixed shared sections (`_shared/platform-sidebar-sections.ts`: Tenant & organisation, Users & access, Logs & audit, Data & privacy, Modules, menus & sync, Email) and sit in the `system` menu type; the shell ranks the six right after System dashboard / My account. `tests/sidebar-system-sections.test.ts` pins the headings, the order, the placement of each path and that grouping leaves the visible paths unchanged for every permission set.
- **Topbar indicators** (`ModuleDescriptor.topbarIndicators`, contract `4.21.0`, Issue #1782) — a module declares a counted topbar icon (`key`, `labelKey`/`label`, `icon`, `href`, `countPath`, `requiredPermission`, `order`); the shell draws it only for a holder of the permission and one generic poller reads `data.count` from `countPath`. Visibility, not authorization: the count endpoint must authorize its own caller (default-deny). `domain/topbar-indicators.ts` holds the shape rules (run by `modules:compose:check` as `invalid_topbar_indicator`) and the composer. No base module declares one yet.
- **Module presets** (`domain/module-presets.ts`, `application/module-presets.ts`)
  — named profiles (`minimal`, `website`, `news_portal`, `back_office`) a tenant
  can be brought TO in one action. A preset ENABLES what it lists and DISABLES
  every enabled, unlisted, unprotected module; enable-only would make presets
  useless as a way to reach a profile. Executed through the existing
  `enableTenantModule`/`disableTenantModule` primitives, one call per planned
  change, so a change can still be rejected and is reported rather than
  swallowed (`complete: false` with per-module reasons).

  "Protected" is not `isCore`: only `module_management` sets that flag, and the
  rest are protected indirectly by the reverse-dependency check.
  `resolveProtectedModuleKeys` makes that explicit for planning.

  No new permission: an apply IS a sequence of enables and disables, so
  `POST .../presets/{name}/apply` guards on
  `module_management.tenant_modules.disable` — the stronger of the two the
  underlying calls already need. A new action would need a seed migration, and
  an unseeded action denies even the owner.

- **Tenant-module matrix** (`application/module-matrix.ts`) — every module ×
  what matters for this tenant, in TWO queries (catalog + tenant entries; the
  rest is pure). Adds two lifecycle warnings by re-running the REAL
  `evaluateModuleEnable`/`evaluateModuleDisable` against each module's actual
  state, never a UI-side re-derivation that can drift from the endpoints.

  One-directional on purpose: `dependencyWarning` only for a DISABLED module,
  `reverseDependencyWarning` only for an ENABLED one. The other two combinations
  cannot arise, and asking `evaluateModuleEnable` about an enabled module
  short-circuits to `MODULE_ALREADY_ENABLED` — an answer that looks like a check
  and is not one.

  **No health column.** awcms-micro's matrix has one, fed by a BATCHED health
  reader this base does not have; a per-row `fetchModuleHealthReport` would be
  21 reads in one transaction. Health stays at
  `GET /api/v1/modules/{moduleKey}/health` until a batched reader exists.

- **Module audit summary** (`application/module-audit-summary.ts`) — recent
  activity recorded against one module key (`tenant_module`, `module_settings`,
  `module_health`, `module_preset`). Guarded by `logging.audit_trail.read`, not
  a module-management permission: these are audit-log rows, and whoever may not
  read the audit log must not get a filtered view of it through another door.
  `module_registry` is excluded — descriptor sync's `resource_id` is not a
  module key, so it would match nothing while implying it might.

- **Sidebar arrangement** (`domain/sidebar-menu.ts` override half,
  `application/sidebar-menu-config.ts`, `sql/071`/`sql/072`) — per-tenant
  reorder, hide, relabel, move-between-sections, and custom sections, applied on
  top of the code-derived default.

  Stored as a DELTA, never a snapshot. A tenant with no rows renders exactly the
  code default, which is what makes a newly added module's nav entry appear
  everywhere with no data migration; a snapshot would freeze each tenant's
  sidebar at the moment they first touched it.

  **A tenant can override, never inject.** Every stored row is resolved BY KEY
  against `buildDefaultSidebarModel`, and one that matches nothing is ignored —
  there is no code path from a request body to a new menu link. Overrides are
  also applied BEFORE `composeSidebarSections`, so relabelling or moving an
  entry can never carry it past `requiredPermission` or a disabled module.

  `module_management.navigation.configure` (`sql/072`) gates the mutations; the
  read reuses the pre-existing `navigation.read`. Existing tenants do NOT gain
  the new permission automatically — see the migration's operator note.

- **Job registry** (`application/job-registry.ts`) — documentation-only
  metadata about each module's operational commands. Never an execution
  surface.
- **Health/readiness** (`application/health-registry.ts`) — cheap, bounded
  signals (registry synced, migrations applied, permissions synced, settings
  valid, jobs documented, OpenAPI/AsyncAPI documented). `GET .../health` is a
  passive read; `POST .../health/check` records history and runs any live
  provider check (none in this base yet).

## "Sync first"

`awcms_tenant_modules`, `awcms_module_settings`, and
`awcms_module_health_checks` all have a foreign key to
`awcms_modules.module_key`. Registering a module in `src/modules/index.ts` does
**not** automatically create its registry row. Every tenant-scoped mutation
that needs the registry row to exist (`enableTenantModule`,
`disableTenantModule`, `updateModuleSettings`, `runModuleHealthCheck`) calls
`syncModuleDescriptors(tx)` itself first — do not assume an operator ran
`POST /api/v1/modules/sync` beforehand.

## Module-registry composition (Issue #178, ADR-0025; ADR-0034 §3)

Distinct from the tenant lifecycle above: **which modules exist in the code**
is determined at build/compile time, not at runtime and never from tenant
input. ADR-0034 §3 removed the derived-application pathway — the composition
engine now validates the reviewed **base** registry (the same shape a new
domain module added directly to `src/modules/` produces).

- **`domain/module-composition.ts`** — the pure validation engine.
  `composeModuleRegistry(registry)` / `validateComposedModuleRegistry(registry)`
  reject: duplicate module key, missing/cyclic dependency (reuses
  `_shared/module-dependency-graph.ts`), capability provider conflict/missing
  (`ModuleCapabilityContract`), deployment-profile incompatibility, navigation
  path conflict, and invalid job descriptor (reuses `domain/job-registry.ts`).
  It lives here — not `_shared/` — so both reused validators are imported
  cleanly (DAG down from `_shared/`, job-registry as a sibling); see the file
  header and ADR-0025 for the placement rationale.
- **`buildComposedModuleInventory()`** — a deterministic, sorted-by-key,
  timestamp-free snapshot for CI/release evidence
  (`docs/awcms/module-composition-inventory.json`).
- **Gates** (all in `bun run check` + CI): `modules:compose:check`,
  `modules:composition:inventory:generate`/`:check`.
- Fixture: `tests/fixtures/example-domain-modules/` (a test-support example
  domain module), exercised by `tests/module-composition-fixture.test.ts`.

## API surface

| Method + Path                                       | Permission                                 |
| --------------------------------------------------- | ------------------------------------------ |
| `GET /api/v1/modules`                               | `module_management.modules.read`           |
| `GET /api/v1/modules/{moduleKey}`                   | `module_management.modules.read`           |
| `POST /api/v1/modules/sync`                         | `module_management.modules.sync`           |
| `GET /api/v1/modules/{moduleKey}/health`            | `module_management.health.read`            |
| `POST /api/v1/modules/{moduleKey}/health/check`     | `module_management.health.check`           |
| `GET /api/v1/modules/{moduleKey}/jobs`              | `module_management.jobs.read`              |
| `GET /api/v1/modules/{moduleKey}/permissions`       | `module_management.permissions.read`       |
| `GET /api/v1/tenant/modules`                        | `module_management.tenant_modules.read`    |
| `POST /api/v1/tenant/modules/{moduleKey}/enable`    | `module_management.tenant_modules.enable`  |
| `POST /api/v1/tenant/modules/{moduleKey}/disable`   | `module_management.tenant_modules.disable` |
| `GET /api/v1/tenant/modules/{moduleKey}/settings`   | `module_management.settings.read`          |
| `PATCH /api/v1/tenant/modules/{moduleKey}/settings` | `module_management.settings.update`        |
| `GET /api/v1/access/modules`                        | `identity_access.access_control.read`      |

All high-risk mutations (sync, enable, disable, settings update, health check)
write an audit event to `awcms_audit_events` with
`module_key = 'module_management'`.

## Adapted for this base

Relative to the awcms-mini source, module-registry composition IS present
(Issue #178 — `modules:compose:check`, `modules:composition:inventory:*`; see
the section above). ADR-0034 §3 removed the derived-application pathway (the
`application-registry.ts` seam, migration namespace 900-999, and the
`extension:check` gate) — awcms is a template used directly, so those no longer
exist. The following remain intentionally **not** ported (they depend on
toolchain/UI that does not exist in this repo, or are scheduled separately):
tenant module presets, the tenant-module matrix, module audit summary (admin
UI), and the live email provider health check. The core registry, lifecycle,
settings, permission sync, navigation, jobs, health, and composition services
are all present.
