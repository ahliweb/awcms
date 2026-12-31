🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:fda848c57c636caeedcc3c7731f3dfb71b3f5f27b628981d3f629eceadeb3afd -->

# Scripts AWCMS

Skrip tooling/ops repo, dijalankan lewat Bun (`bun scripts/<x>.ts` atau target
`bun run <name>` di `package.json`).

## Inventaris

Tabel di bawah **dihasilkan dari `package.json`** oleh
`bun run scripts:inventory:generate`, dan `bun run scripts:inventory:check`
(di rantai `check`) menolak kalau ia basi.

Alasannya bukan kerapian. Versi tulis-tangan sebelumnya mendaftar 12 dari 52
skrip sebagai aktif, dan tabel pendampingnya menyebut lima belas tooling sebagai
"belum diport" padahal semuanya sudah mendarat — sebagian bahkan sudah ada di
rantai `bun run check` (`api:docs:check`, `modules:compose:check`,
`db:work-class:check`, dan seluruh worker per-modul). Klaim **negatif** adalah
jenis yang berbahaya: "X belum ada" makin salah seiring waktu dan tak pernah
gagal sendiri, tak seperti klaim positif yang langsung pecah begitu kodenya
berubah. Pembacanya akan menyimpulkan `db:work-class:check` masih perlu dibangun,
lalu membangun duplikatnya.

<!-- BEGIN GENERATED: script-inventory -->

<!-- Dihasilkan `bun run scripts:inventory:generate`. JANGAN diedit tangan. -->

214 target menjalankan berkas di `scripts/`; 81 di antaranya
ada di rantai `bun run check` (kolom **Gate**), sisanya dijalankan manual,
terjadwal, atau oleh workflow CI tertentu.

| Target                                              | Script                                              | Gate |
| --------------------------------------------------- | --------------------------------------------------- | ---- |
| `access:chokepoint:check`                           | `access-chokepoint-check.ts`                        | ✅   |
| `access:decision-log:coverage:check`                | `access-decision-log-coverage-check.ts`             | ✅   |
| `access:entitlement:deny-only:check`                | `access-entitlement-deny-only-check.ts`             | ✅   |
| `access:grant-readers:check`                        | `access-grant-readers-check.ts`                     | ✅   |
| `access:granter-bounds:check`                       | `granter-bounds-writers-check.ts`                   | ✅   |
| `access:permissions:enforcement:check`              | `permission-enforcement-check.ts`                   | ✅   |
| `admin:screen-coverage:check`                       | `admin-screen-coverage-check.ts`                    | ✅   |
| `admin:ux-rules:audit`                              | `admin-ux-rules-audit.ts`                           | —    |
| `admin:ux-rules:check`                              | `admin-ux-rules-audit.ts`                           | ✅   |
| `analytics:purge`                                   | `visitor-analytics-purge.ts`                        | —    |
| `analytics:rollup`                                  | `visitor-analytics-rollup.ts`                       | —    |
| `api:body-limit:check`                              | `request-body-limit-check.ts`                       | ✅   |
| `api:consumer-contract:check`                       | `api-consumer-contract.ts`                          | ✅   |
| `api:consumer-contract:generate`                    | `api-consumer-contract.ts`                          | —    |
| `api:contract:lint`                                 | `api-contract-lint.ts`                              | ✅   |
| `api:contract:policy:check`                         | `api-contract-policy.ts`                            | ✅   |
| `api:docs:check`                                    | `api-docs-check.ts`                                 | ✅   |
| `api:docs:generate`                                 | `api-docs-generate.ts`                              | —    |
| `api:fixtures:check`                                | `api-contract-fixtures.ts`                          | ✅   |
| `api:fixtures:generate`                             | `api-contract-fixtures.ts`                          | —    |
| `api:session-free:check`                            | `api-session-free-generate.ts`                      | ✅   |
| `api:session-free:generate`                         | `api-session-free-generate.ts`                      | —    |
| `api:silent-defaults:check`                         | `silent-default-check.ts`                           | ✅   |
| `api:spec:check`                                    | `api-spec-check.ts`                                 | ✅   |
| `api:tenant-route:check`                            | `tenant-route-factory-check.ts`                     | ✅   |
| `asyncapi:provisional:check`                        | `asyncapi-provisional-check.ts`                     | ✅   |
| `bench:booking`                                     | `bench-booking.ts`                                  | —    |
| `blog:ads:drop-readiness`                           | `blog-ads-drop-readiness.ts`                        | —    |
| `blog:ads:ingest`                                   | `blog-ads-ingest.ts`                                | —    |
| `blog:legacy:article-paths`                         | `blog-legacy-article-paths.ts`                      | —    |
| `blog:legacy:cutover:verify`                        | `blog-legacy-cutover-verify.ts`                     | —    |
| `blog:legacy:edge:verify`                           | `blog-legacy-edge-verify.ts`                        | —    |
| `blog:legacy:import`                                | `blog-legacy-import.ts`                             | —    |
| `blog:legacy:redirects:import`                      | `blog-legacy-redirects-import.ts`                   | —    |
| `blog:legacy:rubrik-redirects`                      | `blog-legacy-rubrik-redirects.ts`                   | —    |
| `blog:portable-text:backfill`                       | `blog-portable-text-backfill.ts`                    | —    |
| `blog:publish:scheduled`                            | `blog-scheduled-publish.ts`                         | —    |
| `booking:holds:expire`                              | `booking-holds-expire.ts`                           | —    |
| `booking:reminders:dispatch`                        | `booking-reminders-dispatch.ts`                     | —    |
| `build:asset-budget:check`                          | `client-asset-budget.ts`                            | —    |
| `build:inline-scripts:check`                        | `build-inline-script-check.ts`                      | —    |
| `build:preview-overlay`                             | `build-preview-overlay.ts`                          | —    |
| `build:preview-overlay:check`                       | `build-preview-overlay.ts`                          | ✅   |
| `changesets:policy:check`                           | `changeset-policy-check.ts`                         | —    |
| `channel-accounts:authorization-notice`             | `channel-accounts-authorization-notice.ts`          | —    |
| `channel-accounts:oauth-state:sweep`                | `channel-accounts-oauth-state-sweep.ts`             | —    |
| `channel-accounts:secrets:rekey`                    | `channel-accounts-secrets-rekey.ts`                 | —    |
| `check:agent-doc-tables`                            | `check-agent-doc-tables.mjs`                        | ✅   |
| `check:astro-frontmatter:check`                     | `astro-frontmatter-typecheck.ts`                    | ✅   |
| `check:astro-scripts:check`                         | `astro-script-typecheck.ts`                         | ✅   |
| `check:docs`                                        | `check-docs.mjs`                                    | ✅   |
| `check:docs:translation`                            | `check-docs-translation.mjs`                        | ✅   |
| `ci:evidence:verify`                                | `ci-evidence-verify.ts`                             | —    |
| `ci:local`                                          | `ci-local.ts`                                       | —    |
| `comments:resources:check`                          | `comments-resources-check.ts`                       | ✅   |
| `comments:retention`                                | `comments-retention.ts`                             | —    |
| `config:env:coverage:check`                         | `env-contract-coverage-check.ts`                    | ✅   |
| `config:validate`                                   | `validate-env.ts`                                   | —    |
| `contracts:omes:sync`                               | `sync-omes-contracts.ts`                            | —    |
| `contracts:omes:sync:check`                         | `sync-omes-contracts.ts`                            | ✅   |
| `crm-follow-up:dispatch`                            | `crm-follow-up-dispatch.ts`                         | —    |
| `crm-follow-up:retention:purge`                     | `crm-follow-up-retention-purge.ts`                  | —    |
| `crm-follow-up:scope-impact:report`                 | `crm-follow-up-scope-impact-report.ts`              | —    |
| `crm-follow-up:scope:check`                         | `crm-follow-up-scope-check.ts`                      | ✅   |
| `crm-leads:contacts:rekey`                          | `crm-leads-contacts-rekey.ts`                       | —    |
| `crm-leads:funnel:refresh`                          | `crm-leads-funnel-refresh.ts`                       | —    |
| `crm-leads:retention:sweep`                         | `crm-leads-retention-sweep.ts`                      | —    |
| `crm-leads:scope-impact:report`                     | `crm-leads-scope-impact-report.ts`                  | —    |
| `crm-leads:scope:check`                             | `crm-leads-scope-check.ts`                          | ✅   |
| `data-lifecycle:account-erasure-notices:queue`      | `data-lifecycle-account-erasure-notices.ts`         | —    |
| `data-lifecycle:archive-purge`                      | `data-lifecycle-archive-purge.ts`                   | —    |
| `data-lifecycle:erasure-notices:queue`              | `data-lifecycle-erasure-notices.ts`                 | —    |
| `data-lifecycle:registry:check`                     | `data-lifecycle-registry-check.ts`                  | ✅   |
| `data-lifecycle:retained-profile-anonymization:run` | `data-lifecycle-retained-profile-anonymization.ts`  | —    |
| `data-lifecycle:retention-anonymization:propose`    | `data-lifecycle-retention-anonymization-propose.ts` | —    |
| `data-lifecycle:table-coverage:check`               | `data-lifecycle-table-coverage-check.ts`            | ✅   |
| `data-lifecycle:worker-grants:check`                | `data-lifecycle-worker-grants-check.ts`             | ✅   |
| `database:capacity:check`                           | `database-capacity-check.ts`                        | —    |
| `database:pgbouncer:verify`                         | `database-pgbouncer-verify.ts`                      | —    |
| `db:expected-privileges:check`                      | `expected-privileges-check.ts`                      | ✅   |
| `db:fk-index:check`                                 | `db-fk-index-check.ts`                              | ✅   |
| `db:function-search-path:check`                     | `db-function-search-path-check.ts`                  | ✅   |
| `db:jsonb-binding:check`                            | `jsonb-binding-check.ts`                            | ✅   |
| `db:migrate`                                        | `db-migrate.ts`                                     | —    |
| `db:pool:health`                                    | `db-pool-health.ts`                                 | —    |
| `db:rls-policy-wrapper:check`                       | `db-rls-policy-wrapper-check.ts`                    | —    |
| `db:tenant-context:check`                           | `tenant-context-usage-check.ts`                     | ✅   |
| `db:transaction-swallow:check`                      | `transaction-swallow-check.ts`                      | ✅   |
| `db:work-class:check`                               | `work-class-registry-check.ts`                      | ✅   |
| `db:work-class:generate`                            | `work-class-registry-generate.ts`                   | —    |
| `deps:audit:check`                                  | `dependency-audit-check.ts`                         | ✅   |
| `deps:freshness`                                    | `dependency-freshness.ts`                           | —    |
| `deps:held-back:check`                              | `dependency-held-back-check.ts`                     | ✅   |
| `deps:issues:sync`                                  | `dependency-issue-sync.ts`                          | —    |
| `deps:license:check`                                | `dependency-license-check.ts`                       | ✅   |
| `deps:provider-changelog:check`                     | `provider-changelog-check.ts`                       | ✅   |
| `design:token-contrast:check`                       | `design-token-contrast-check.ts`                    | ✅   |
| `docs:i18n:stamp`                                   | `docs-i18n-stamp.mjs`                               | —    |
| `docs:i18n:stamp:check`                             | `docs-i18n-stamp.mjs`                               | ✅   |
| `domain-events:consumers:check`                     | `domain-event-consumers-check.ts`                   | ✅   |
| `domain-events:deliveries:purge`                    | `domain-event-deliveries-purge.ts`                  | —    |
| `domain-events:dispatch`                            | `domain-events-dispatch.ts`                         | —    |
| `domain-events:dispatch-email`                      | `domain-events-dispatch-email.ts`                   | —    |
| `domain-events:events:purge`                        | `domain-event-events-purge.ts`                      | —    |
| `edge-cache:purge`                                  | `edge-cache-purge.ts`                               | —    |
| `edge-cache:surfaces:check`                         | `edge-cache-surfaces-check.ts`                      | ✅   |
| `edge-cache:vcl:smoke`                              | `edge-cache-vcl-smoke.ts`                           | —    |
| `email:dispatch`                                    | `email-dispatch.ts`                                 | —    |
| `email:provider:health`                             | `email-provider-health.ts`                          | —    |
| `email:queue:purge`                                 | `email-queue-purge.ts`                              | —    |
| `email:senders:verify`                              | `email-senders-verify.ts`                           | —    |
| `email:templates:seed-defaults`                     | `email-templates-seed-defaults.ts`                  | —    |
| `entitlements:backfill`                             | `identity-access-entitlement-backfill.ts`           | —    |
| `erasures:replay`                                   | `erasure-replay.ts`                                 | —    |
| `extension-points:check`                            | `extension-points-check.ts`                         | ✅   |
| `family:conformance:check`                          | `family-conformance-check.ts`                       | ✅   |
| `form-drafts:purge`                                 | `form-draft-purge.ts`                               | —    |
| `graph:artifacts:check`                             | `graph-artifacts-check.ts`                          | —    |
| `harness:hooks:check`                               | `harness-hooks-check.ts`                            | ✅   |
| `hr-commission:intents:post`                        | `hr-commission-intents-post.ts`                     | —    |
| `i18n:catalog:check`                                | `i18n-catalog-check.ts`                             | ✅   |
| `i18n:compile`                                      | `i18n-compile.ts`                                   | —    |
| `i18n:screens:check`                                | `i18n-screen-coverage-check.ts`                     | ✅   |
| `identity-access:business-scope:expiry`             | `identity-access-business-scope-expiry.ts`          | —    |
| `identity-access:delegated-access:expiry`           | `identity-access-delegated-access-expiry.ts`        | —    |
| `identity-access:granter-bounds:report`             | `granter-bounds-impact-report.ts`                   | —    |
| `identity-access:permissions:backfill`              | `identity-access-owner-permission-backfill.ts`      | —    |
| `identity-access:sod-registry:check`                | `identity-access-sod-registry-check.ts`             | ✅   |
| `identity-access:sso-jit-display-name:backfill`     | `identity-access-sso-jit-display-name-backfill.ts`  | —    |
| `identity-access:subscription-lifecycle`            | `identity-access-subscription-lifecycle.ts`         | —    |
| `identity:mfa-collisions:preflight`                 | `identity-mfa-collisions-preflight.ts`              | —    |
| `identity:principal-access:check`                   | `identity-principal-access-check.ts`                | ✅   |
| `identity:principals:preflight`                     | `identity-access-principal-preflight.ts`            | —    |
| `identity:reset-link`                               | `identity-reset-link.ts`                            | —    |
| `identity:session-readers:check`                    | `session-readers-check.ts`                          | ✅   |
| `idn-regions:activate`                              | `idn-regions-activate.ts`                           | —    |
| `idn-regions:import`                                | `idn-regions-import.ts`                             | —    |
| `idn-regions:rollback`                              | `idn-regions-rollback.ts`                           | —    |
| `inventory:balances:reconcile`                      | `inventory-balances-reconcile.ts`                   | —    |
| `jobs:crontab:check`                                | `jobs-crontab.ts`                                   | ✅   |
| `jobs:crontab:generate`                             | `jobs-crontab.ts`                                   | —    |
| `jobs:env-allowlist:check`                          | `jobs-env-allowlist.ts`                             | ✅   |
| `jobs:env-allowlist:generate`                       | `jobs-env-allowlist.ts`                             | —    |
| `knowledge:check`                                   | `knowledge-obsidian-sync.ts`                        | ✅   |
| `knowledge:obsidian:export`                         | `knowledge-obsidian-sync.ts`                        | —    |
| `logging:lint:check`                                | `logging-lint-check.ts`                             | ✅   |
| `logs:audit:purge`                                  | `audit-log-purge.ts`                                | —    |
| `modules:compose:check`                             | `validate-module-composition.ts`                    | ✅   |
| `modules:composition:inventory:check`               | `module-composition-inventory-check.ts`             | ✅   |
| `modules:composition:inventory:generate`            | `module-composition-inventory-generate.ts`          | —    |
| `modules:dag:check`                                 | `validate-module-graph.ts`                          | ✅   |
| `modules:health-checks:purge`                       | `module-health-checks-purge.ts`                     | —    |
| `modules:jobs:check`                                | `module-job-registry-check.ts`                      | ✅   |
| `modules:routes:check`                              | `validate-module-routes.ts`                         | ✅   |
| `modules:table-writes:check`                        | `table-write-ownership-check.ts`                    | ✅   |
| `news-media:reconcile`                              | `news-media-r2-reconcile.ts`                        | —    |
| `omes:contract:preflight`                           | `omes-contract-preflight.ts`                        | ✅   |
| `omes:repository-progress:poll`                     | `omes-repository-progress-poll.ts`                  | —    |
| `omnichannel-inbox:sla`                             | `omnichannel-inbox-sla.ts`                          | —    |
| `openapi:bundle`                                    | `openapi-bundle.ts`                                 | —    |
| `ops:restore-drill`                                 | `restore-drill.ts`                                  | —    |
| `outbound:release`                                  | `outbound-release.ts`                               | —    |
| `payroll:catalog-boundary:check`                    | `payroll-catalog-boundary-check.ts`                 | —    |
| `payroll:catalog-boundary:job`                      | `payroll-catalog-boundary-job.ts`                   | —    |
| `payroll:sql-boundary:check`                        | `payroll-sql-boundary-check.ts`                     | ✅   |
| `project-state:inventory:check`                     | `project-state-inventory.ts`                        | ✅   |
| `project-state:inventory:generate`                  | `project-state-inventory.ts`                        | —    |
| `push:auth-secret:backfill`                         | `push-auth-secret-backfill.ts`                      | —    |
| `push:auth-secret:rekey`                            | `push-auth-secret-backfill.ts`                      | —    |
| `push:dispatch`                                     | `push-dispatch.ts`                                  | —    |
| `push:queue:purge`                                  | `push-queue-purge.ts`                               | —    |
| `push:vapid:generate`                               | `push-vapid-generate.ts`                            | —    |
| `pwa:icons:generate`                                | `generate-pwa-icons.ts`                             | —    |
| `redis:health`                                      | `redis-health.ts`                                   | —    |
| `release:verify`                                    | `release-verify.ts`                                 | —    |
| `repo:inventory:check`                              | `repo-inventory.ts`                                 | ✅   |
| `repo:inventory:generate`                           | `repo-inventory.ts`                                 | —    |
| `reporting:exports:dispatch`                        | `reporting-exports-dispatch.ts`                     | —    |
| `reporting:exports:purge`                           | `reporting-exports-purge.ts`                        | —    |
| `reporting:projections:refresh`                     | `reporting-projections-refresh.ts`                  | —    |
| `reporting:projections:registry:check`              | `reporting-projection-registry-check.ts`            | ✅   |
| `runtime:singletons:check`                          | `runtime-singletons-check.ts`                       | ✅   |
| `scripts:inventory:check`                           | `scripts-inventory.ts`                              | ✅   |
| `scripts:inventory:generate`                        | `scripts-inventory.ts`                              | —    |
| `security:readiness`                                | `security-readiness.ts`                             | —    |
| `sensitive-reads:check`                             | `sensitive-reads-check.ts`                          | ✅   |
| `site-origin:check`                                 | `site-origin-check.ts`                              | ✅   |
| `site-search:reconcile`                             | `site-search-reconcile.ts`                          | —    |
| `site-search:sources:check`                         | `site-search-sources-check.ts`                      | ✅   |
| `skills:check`                                      | `skills-check.ts`                                   | ✅   |
| `social-publishing:dispatch`                        | `social-publishing-dispatch.ts`                     | —    |
| `social-publishing:retention:purge`                 | `social-publishing-retention-purge.ts`              | —    |
| `social-publishing:token-exchange`                  | `social-publishing-token-exchange.ts`               | —    |
| `social-publishing:token-refresh`                   | `social-publishing-token-refresh.ts`                | —    |
| `subject-data:coverage:check`                       | `subject-data-coverage-check.ts`                    | ✅   |
| `subject-data:registry:check`                       | `subject-data-registry-check.ts`                    | ✅   |
| `sync:objects:dispatch`                             | `object-sync-dispatch.ts`                           | —    |
| `sync:objects:purge`                                | `object-queue-purge.ts`                             | —    |
| `sync:retention:purge`                              | `sync-retention-purge.ts`                           | —    |
| `telegram-engagement:dispatch`                      | `telegram-engagement-dispatch.ts`                   | —    |
| `telegram:chat:rekey`                               | `telegram-chat-rekey.ts`                            | —    |
| `telegram:dispatch`                                 | `telegram-dispatch.ts`                              | —    |
| `telegram:queue:purge`                              | `telegram-queue-purge.ts`                           | —    |
| `telegram:templates:check`                          | `telegram-templates-check.ts`                       | ✅   |
| `telegram:webhook:register`                         | `telegram-webhook-register.ts`                      | —    |
| `tenant-domain:dns:sync`                            | `tenant-domain-dns-sync.ts`                         | —    |
| `ui:single-flight:audit`                            | `ui-single-flight-audit.ts`                         | —    |
| `version:check`                                     | `version-check.ts`                                  | ✅   |
| `whatsapp:dispatch`                                 | `whatsapp-dispatch.ts`                              | —    |
| `whatsapp:media:fetch`                              | `whatsapp-media-fetch.ts`                           | —    |
| `whatsapp:meta:preflight`                           | `whatsapp-meta-preflight.ts`                        | —    |
| `whatsapp:queue:purge`                              | `whatsapp-queue-purge.ts`                           | —    |
| `workflow:escalations:dispatch`                     | `workflow-escalations-dispatch.ts`                  | —    |
| `workflow:purge`                                    | `workflow-purge.ts`                                 | —    |

<!-- END GENERATED: script-inventory -->

## Yang tidak masuk `check`, dan kenapa

Rantai `check` harus aman dijalankan di checkout lokal mana pun tanpa database,
tanpa server, dan tanpa konteks PR. Yang di luar rantai ada karena melanggar
salah satu syarat itu:

| Target                                                                                               | Kenapa di luar `check`                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `security:readiness`                                                                                 | Butuh database termigrasi, sebagai role aplikasi (`awcms_app`) — memeriksa RLS `FORCE`, role app non-superuser, grant worker/setup |
| `config:validate`                                                                                    | Butuh environment nyata (`process.env`, atau `--file <path>`). Jalankan sebelum deploy                                             |
| `db:migrate`, `db:pool:health`, `database:pgbouncer:verify`, `redis:health`, `email:provider:health` | Butuh database/Redis/provider yang berjalan                                                                                        |
| Seluruh worker terjadwal                                                                             | Butuh database, dan dijalankan cron/systemd — lihat `ModuleDescriptor.jobs` + `GET /api/v1/modules/{key}/jobs`                     |
| `changesets:policy:check`                                                                            | Berbentuk PR-diff (`origin/main...HEAD`); dijalankan `.github/workflows/changesets.yml`                                            |
| `release:verify`                                                                                     | Hanya bermakna pada commit ber-tag `vX.Y.Z`; dijalankan job `validate` di `.github/workflows/release.yml`                          |
| `*:generate`                                                                                         | Pasangan tulis dari sebuah `*:check`. Yang menggerbangi CI adalah `:check`-nya                                                     |

Urutan otoritatif rantai `check` ada di `package.json` langsung — sengaja tidak
diduplikasi di sini supaya tidak drift.

## Jadwal job

Tidak didaftar di sini. Sumber kebenarannya `ModuleDescriptor.jobs` (per modul,
membawa `purpose`, `recommendedSchedule`, `environmentNotes`,
`safeInOfflineLan`), disajikan lewat `GET /api/v1/modules/{moduleKey}/jobs` dan
digerbangi `bun run modules:jobs:check`. Lihat
[`docs/awcms/deployment-profiles.md`](../docs/awcms/deployment-profiles.md)
§Job registry.

## Ditunda (belum ada di repo ini)

Skrip acuan berikut belum diport karena bergantung pada arsitektur yang belum
dibangun. `scripts:inventory:check` **menolak** kalau salah satu dari nama di
bawah ternyata sudah terdaftar di `package.json` — itu tepat cara tabel
sebelumnya membusuk.

Nama-nama ini boleh disebut sebagai **target** di `docs/awcms/` dan
`.claude/skills/` (dokumen yang diadaptasi dari repo acuan), tetapi tidak boleh
muncul sebagai `bun run <target>` di berkas **current-state**: `README*.md`,
`AGENTS.md`, `CONTRIBUTING.md`, `docs/ARCHITECTURE.md`, `docs/PROJECT_STATE.md`,
berkas ini, README modul `src/**`, dan **komentar kode** di `src/`/`scripts/`.
`check:docs` menggerbanginya. Cakupan sumber itu ditambahkan setelah ditemukan
enam komentar di `src/modules/module-management/` yang menyuruh pembacanya
menjalankan target `modules:sync` — perintah yang tak pernah ada di repo ini
(mekanisme sesungguhnya `POST /api/v1/modules/sync`) — sementara `bun run check`
tetap hijau karena gate lamanya hanya membaca lima berkas markdown akar.

`check:docs` juga menolak **penanda konflik git yang ter-commit** di berkas
Markdown mana pun, di luar blok kode berpagar (Issue #1956). Perbandingannya
dilakukan setelah spasi dibuang, karena prettier memformat ulang `>>>>>>> theirs`
yang tertinggal menjadi rantai blockquote `> > > > > > > theirs` — bentuk yang
lolos `prettier --check` dan bersembunyi dari grep penanda biasa.
`docs/PROJECT_STATE.id.md` sempat memuat blok seperti itu di `main` selama
sehari karena hal ini.

| Target acuan                                    | Prasyarat yang belum ada                                           |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `config:docs:check`                             | Rekonsiliasi tiga-arah `.env.example` ↔ doc 18 ↔ `validate-env.ts` |
| `i18n:extract` / `:pot:check` / `:parity:check` | Setup i18n (`.po`/`.pot`) + UI                                     |
| `production:preflight`, `resilience:dr-drill`   | Mengagregasi gate di atas + server berjalan                        |
| `performance:*`                                 | Harness beban + environment berukuran produksi                     |

Lihat peta sprint di
[`docs/awcms/11_implementation_blueprint.md`](../docs/awcms/11_implementation_blueprint.md)
dan skill terkait di [`.claude/skills/`](../.claude/skills/README.md).
