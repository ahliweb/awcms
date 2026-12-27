import { orderByRegisterAfter } from "./_shared/module-registry-order";
import type { ModuleDescriptor } from "./_shared/module-contract";
import { loggingModule } from "./logging/module";
import { tenantAdminModule } from "./tenant-admin/module";
import { profileIdentityModule } from "./profile-identity/module";
import { identityAccessModule } from "./identity-access/module";
import { moduleManagementModule } from "./module-management/module";
import { domainEventRuntimeModule } from "./domain-event-runtime/module";
import { syncStorageModule } from "./sync-storage/module";
import { workflowApprovalModule } from "./workflow-approval/module";
import { emailModule } from "./email/module";
import { reportingModule } from "./reporting/module";
import { themingModule } from "./theming/module";
import { mediaLibraryModule } from "./media-library/module";
import { blogContentModule } from "./blog-content/module";
import { tenantDomainModule } from "./tenant-domain/module";
import { visitorAnalyticsModule } from "./visitor-analytics/module";
import { dataLifecycleModule } from "./data-lifecycle/module";
import { seoDistributionModule } from "./seo-distribution/module";
import { formDraftsModule } from "./form-drafts/module";
import { siteSearchModule } from "./site-search/module";
import { newsletterModule } from "./newsletter/module";
import { siteProfileModule } from "./site-profile/module";
import { taxModule } from "./tax/module";
import { commentsModule } from "./comments/module";
import { idnAdminRegionsModule } from "./idn-admin-regions/module";
import { pushDeliveryModule } from "./push-delivery/module";
import { omesControlModule } from "./omes-control/module";
import { inventoryModule } from "./inventory/module";
import { procurementModule } from "./procurement/module";
import { hrWorkforceModule } from "./hr-workforce/module";
import { whatsappDeliveryModule } from "./whatsapp-delivery/module";
import { bookingModule } from "./booking/module";
import { hrCommissionModule } from "./hr-commission/module";
import { hrPayrollModule } from "./hr-payroll/module";
import { telegramDeliveryModule } from "./telegram-delivery/module";
import { channelAccountsModule } from "./channel-accounts/module";
import { websiteEngagementModule } from "./website-engagement/module";
import { socialPublishingModule } from "./social-publishing/module";
import { crmLeadsModule } from "./crm-leads/module";
import { telegramEngagementModule } from "./telegram-engagement/module";
import { crmFollowUpModule } from "./crm-follow-up/module";
import { omnichannelInboxModule } from "./omnichannel-inbox/module";

/**
 * The reviewed BASE registry. Every module below is reviewed, in-repo code.
 */
const positionalModules: ModuleDescriptor[] = [
  loggingModule,
  tenantAdminModule,
  profileIdentityModule,
  identityAccessModule,
  moduleManagementModule,
  domainEventRuntimeModule,
  syncStorageModule,
  workflowApprovalModule,
  emailModule,
  reportingModule,
  // ADR-0034 Fase 3 — the first website module implemented directly in the base
  // (depends only on the two Core modules; provides no capability, so the DAG is
  // unchanged). See src/modules/theming/README.md.
  themingModule,
  // ADR-0036 media-library ownership inversion (adapting awcms-micro ADR-0026):
  // the tenant media registry + presigned-upload flow + reconciliation job,
  // EXTRACTED out of news_portal, plus the managed-media enforcement switch.
  // Depends only on tenant_admin/identity_access (both above); PROVIDES the
  // `media_library` capability (consumed by blog_content optionally + news_portal
  // required), but capability edges are not DAG edges, so the graph stays
  // acyclic. Listed BEFORE blog_content/news_portal for readability (they consume
  // it). See src/modules/media-library/module.ts's `description`.
  mediaLibraryModule,
  // Ported from awcms-mini (tenant-scoped blog/content management). Depends
  // on tenant_admin/identity_access/module_management/logging, all already
  // above in this list, so the DAG stays acyclic. See
  // src/modules/blog-content/module.ts and module.ts's own `description`
  // field for what was ported vs. dropped.
  blogContentModule,
  // ADR-0044 retired `news_portal`; the comment block that stood here described
  // that entry and outlived it. What it recorded is not lost: the editorial
  // homepage sections and R2-only ad placements it named now belong to
  // `blogContentModule` above (and say so in its own `description`), and the
  // media registry ADR-0036 moved out of it belongs to `mediaLibraryModule`.
  //
  // Ported from awcms-micro (epic #555): tenant hostname/subdomain -> tenant
  // mapping for host-based public routing, plus a SECURITY DEFINER host-lookup
  // bootstrap function and the additive public host resolver. Depends only on
  // tenant_admin/identity_access (both above), so the DAG stays acyclic. See
  // src/modules/tenant-domain/module.ts's `description` for what was ported vs.
  // deferred.
  tenantDomainModule,
  // Ported from awcms-micro (epic #617-#624): privacy-first human visitor
  // analytics. Standalone/additive — depends only on
  // tenant_admin/identity_access/logging/reporting (all above), so the DAG
  // stays acyclic. Collection is an additive PUBLIC ingest endpoint (not
  // middleware); the news_portal preset wiring is deferred. The data_lifecycle
  // legal-hold coupling (dropped at its original port) is RE-WIRED by
  // dataLifecycleModule below (ADR-0037). See
  // src/modules/visitor-analytics/module.ts's `description`.
  visitorAnalyticsModule,
  // Ported from awcms-micro (Issue #745, ADR-0037): System Foundation retention
  // governance + legal-hold engine (module-contributed high-volume table
  // registry, dry-run planning, bounded archive/purge on the worker runner,
  // provider-neutral archive port). Depends only on
  // tenant_admin/identity_access/logging (all above), so the DAG stays acyclic.
  // Provides the source-level LegalHoldGuardPort that logging and
  // visitor_analytics consume at their purge composition roots (NOT a
  // capability-registry entry). See src/modules/data-lifecycle/module.ts's
  // `description`.
  dataLifecycleModule,
  // Ported from awcms-micro (ADR-0038, adapting awcms-micro ADR-0028): the DISCOVERY
  // scope of `seo_distribution` — the central SEO metadata renderer + public
  // discovery/syndication surfaces (robots.txt, sitemap index/child, RSS/Atom/JSON
  // feeds) + the tenant SEO config admin API. Depends only on
  // tenant_admin/identity_access (both above), so the DAG stays acyclic. It is the
  // CONSUMER/aggregator of the frozen `seo_facts` capability (`blog_content`
  // provides it, optional) + `media_library` (optional); capability edges are not
  // DAG edges. Redirect governance + 404 telemetry are DEFERRED to a follow-up PR.
  // See src/modules/seo-distribution/module.ts's `description`.
  seoDistributionModule,
  // Ported from awcms-micro (Issue #484), Gelombang-1 row 1 of
  // docs/awcms/absorb-awcms-micro-roadmap.md: a generic, domain-agnostic
  // server-side draft store for multi-step forms. Net-new and additive —
  // depends only on identity_access (above), so the DAG stays acyclic, and
  // nothing consumes it yet. Registers a `delegated` data_lifecycle descriptor
  // whose real purge (and legal-hold check) stays in this module's own
  // `purgeExpiredFormDrafts`. The awcms-micro wizard COMPONENT library is a
  // separate, still-open Gelombang-0 row and is not part of this port. See
  // src/modules/form-drafts/module.ts's `description`.
  formDraftsModule,
  // Ported from awcms-micro (Issue #270, ADR-0040), Gelombang-1 of
  // docs/awcms/absorb-awcms-micro-roadmap.md: the tenant-scoped, cross-content
  // PostgreSQL full-text search index + public query/suggest surface + admin
  // index/settings/diagnostics API. Depends only on tenant_admin/identity_access
  // (both above), so the DAG stays acyclic, and no existing module depends on
  // it: content modules CONTRIBUTE reviewed, pure-data `searchSources`
  // descriptors (blog_content declares `blog_content.post`) that this module's
  // generic engine reads through `listModules()` — a descriptor-list seam, not a
  // capability `provides`, precisely because many providers are expected. See
  // src/modules/site-search/module.ts's `description`.
  siteSearchModule,
  // Issue #596 / ADR-0102 — per-tenant SITE CHROME (masthead, footer,
  // editorial address, contact details, social links). Listed after
  // `site_search` because it depends on `seo_distribution` and
  // `media_library`, both of which appear above it; the DAG check enforces
  // that ordering rather than trusting this comment.
  newsletterModule,
  siteProfileModule,
  // ADR-0127 (Issue #889): jurisdiction-neutral tax calculation. Listed after
  // `reporting`/`domain_event_runtime`/`logging`, which it depends on.
  taxModule,
  // Ported from awcms-micro (Issue #271, ADR-0041), Gelombang-1 of
  // docs/awcms/absorb-awcms-micro-roadmap.md: moderation-first commenting over
  // PUBLISHED, PUBLIC resources. Depends only on tenant_admin/identity_access
  // (both above), so the DAG stays acyclic, and no existing module depends on
  // it: content modules CONTRIBUTE reviewed, pure-data `commentableResources`
  // descriptors (blog_content declares `blog_content.post`) that this module's
  // generic engine reads through `listModules()` — a descriptor-list seam, not a
  // capability `provides`, precisely because many providers are expected. The
  // same shape site_search uses one entry up. See
  // src/modules/comments/module.ts's `description`.
  commentsModule,
  // Admitted by ADR-0046 (adapted from awcms-mini's epic #654 scaffold, whose
  // import/lookup half was never built there): versioned master data for
  // Indonesia's administrative hierarchy, imported from a vendored third-party
  // dump under `data/idn-admin-regions/`. Depends only on
  // tenant_admin/identity_access (both above), so the DAG stays acyclic, and
  // nothing depends on it — consumers read its lookup API rather than importing
  // it. Its two tables are the first GLOBAL, non-tenant-scoped domain tables in
  // this base: the rows are identical for every tenant, which is why they carry
  // no `tenant_id`/RLS and are instead registered in
  // `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` with per-role privileges spelled out.
  // See src/modules/idn-admin-regions/module.ts's `description`.
  idnAdminRegionsModule,
  // Admitted by ADR-0074 (epic #463): a transactional outbox for device push
  // notifications. It is a SECOND outbox deliberately — `domain_event_runtime`
  // above calls its consumers INSIDE the claim transaction by design, and
  // ADR-0006 forbids the external HTTP call a push provider needs from inside a
  // transaction, so hanging push off domain events would violate that rule
  // without a single gate going red. Depends on tenant_admin/logging, both
  // already above, so the DAG stays acyclic; nothing depends on it yet.
  // See src/modules/push-delivery/module.ts's `description`.
  pushDeliveryModule,
  // Admitted by ADR-0122 (Issue ahliweb/omes#196): OMES Control Center domain
  // module for host fleet lifecycle, worker enrollments, desired vs observed
  // deployments, operation requests, worker job dispatch queue, health snapshots,
  // backup verification, and host execution audit projections.
  // Depends only on tenant_admin/identity_access (both above), so the DAG stays acyclic.
  // See src/modules/omes-control/module.ts's `description`.
  omesControlModule,
  // Admitted by ADR-0126 (Issue #887): a generic multi-location stock ledger —
  // append-only movements, derived balances, reconciliation, a negative-stock
  // policy and a low-stock projection — that a commerce/POS/storefront module
  // adopts through `_shared/ports/inventory-ledger-port.ts` instead of keeping
  // its own counter. Depends on tenant_admin/identity_access/logging/
  // domain_event_runtime/reporting (all above), so the DAG stays acyclic; nothing
  // depends on it. API-first: no admin screen yet. See
  // src/modules/inventory/module.ts's `description`.
  inventoryModule,
  // Admitted by ADR-0128 (Issue #888): suppliers, receiving, supplier returns,
  // requisitions and location transfers whose stock effects are posted ONLY
  // through the inventory ledger's port. Depends on tenant_admin/identity_access/
  // profile_identity/logging/domain_event_runtime/reporting/inventory (all
  // above), so the DAG stays acyclic; nothing depends on it. workflow_approval
  // is an optional soft integration, not a dependency. API-first: no admin
  // screen yet. See src/modules/procurement/module.ts's `description`.
  procurementModule,
  // Admitted by ADR-0132 (Issue #945), phase 1 of the hr_* family: the
  // employment context (employment header referencing a profile_identity party,
  // effective-dated terms, settings). Depends only on tenant_admin and
  // profile_identity (both above), so the DAG stays acyclic; nothing depends on
  // it. `experimental` (flag off): no admin screen yet. See
  // src/modules/hr-workforce/module.ts's `description`.
  hrWorkforceModule,
  // Admitted by ADR-0133 (Issue #963): generic WhatsApp delivery — a channel
  // queue with a lease dispatcher, WhatsApp-specific provider adapters, a consent
  // store and a suppression list. Depends on tenant_admin/profile_identity/
  // logging/domain_event_runtime (all above), so the DAG stays acyclic; nothing
  // depends on it (consumers reach it through the capability port). Ships INERT:
  // WHATSAPP_ENABLED is off by default. See
  // src/modules/whatsapp-delivery/module.ts's `description`.
  whatsappDeliveryModule,
  // Admitted by ADR-0131 / ADR-0135 (Issue #937): generic resources, schedules
  // and reservations whose double-booking guarantee is held by the database.
  // Foundation slice only (`experimental`, no route or screen until #938-#941).
  // Depends on tenant_admin/identity_access/logging (all above), so the DAG
  // stays acyclic; nothing depends on it and it never imports commerce.
  bookingModule,
  // Admitted by ADR-0132 (Issue #950), phase 2 of the hr_* family: versioned,
  // jurisdiction-neutral commission rules (draft / publish / retire, immutable
  // once published) and their pure evaluation. Depends on tenant_admin and
  // hr_workforce (both above), so the DAG stays acyclic; nothing depends on it.
  // `experimental` (flag off): no admin screen yet. See
  // src/modules/hr-commission/module.ts's `description`.
  hrCommissionModule,
  // Admitted by ADR-0140 (Issue #965): an optional, off-by-default Telegram
  // adapter for OPERATIONAL AND STAFF ALERTS ONLY — one queue per deployment, a
  // chat bound by an audited one-time-code handshake with confirmation in the
  // staff member's own session, the chat id stored only as ciphertext, and the
  // bot token redacted from every sink. Depends on tenant_admin/identity_access/
  // logging (all above), so the DAG stays acyclic; nothing depends on it
  // (consumers reach it through the capability port) and it is never a fallback
  // for another channel (ADR-0139). Ships INERT: TELEGRAM_ENABLED is off by
  // default. See src/modules/telegram-delivery/module.ts's `description`.
  telegramDeliveryModule,
  // Admitted by ADR-0148 (Issue #1140): the omnichannel account and credential
  // CONTROL PLANE — tenant-scoped multi-account registry, provider connections,
  // fail-closed per-account capability and envelope-encrypted secret references.
  // It sends nothing and calls no provider. Depends on tenant_admin/
  // identity_access/logging (all above), so the DAG stays acyclic; nothing
  // depends on it yet (the WhatsApp sender key, #1141, is its first consumer).
  // Ships INERT: CHANNEL_ACCOUNTS_ENABLED is off by default. See
  // src/modules/channel-accounts/module.ts's `description`.
  channelAccountsModule,
  // Admitted by ADR-0155 (Issue #1153): tenant-scoped website lead/contact
  // capture and inbound website interaction events. INTAKE ONLY: one public,
  // token- and Origin-authenticated endpoint, consent provenance, and an outbox
  // event a CRM adapter consumes. Creates, matches and merges no person.
  // Depends on tenant_admin/identity_access/logging/module_management/
  // tenant_domain/domain_event_runtime/profile_identity (all above), so the DAG
  // stays acyclic; nothing depends on it. Inert until a tenant creates a source.
  // See src/modules/website-engagement/module.ts's `description`.
  websiteEngagementModule,
  // Admitted by ADR-0157 (Issue #1145, ADR-0148 capability C3): account-scoped
  // social publishing behind the existing `SocialPublishingPort`. One
  // publication, one job per target `channel_account`, a credential that never
  // enters a job. Ships with NO provider adapter (connectors are #1146 to #1151),
  // `experimental` and OFF by default (SOCIAL_PUBLISHING_ENABLED). Depends on
  // tenant_admin/identity_access/logging/domain_event_runtime (all above);
  // `channel_accounts` and `media_library` are soft (optional capability)
  // consumptions, and nothing depends on it. See
  // src/modules/social-publishing/module.ts's `description`.
  socialPublishingModule,
  // Admitted by ADR-0153 (Issue #1166): the reusable lead/prospect pipeline, a
  // PRE-CUSTOMER context that never owns the customer, the identity or the
  // consent. `experimental` and OFF at three levels (CRM_LEADS_ENABLED, Module
  // Management, its own tenant switch). Depends on
  // tenant_admin/identity_access/logging/module_management/domain_event_runtime/
  // profile_identity (all above); nothing depends on it. See
  // src/modules/crm-leads/module.ts's `description`.
  crmLeadsModule
];

/**
 * Modules whose registry position is DECLARED on their own descriptor
 * (`registerAfter`, Issue #1465) rather than by where they sit here. The order
 * of this array does not matter: keep it alphabetical by identifier so two
 * additions rarely touch the same line. `orderByRegisterAfter` resolves it.
 * The comments are the admission notes that used to sit in the positional list.
 */
const anchoredModules: ModuleDescriptor[] = [
  // Admission PROPOSED by ADR-0159 (Issue #1165): rule-versioned STAFF
  // follow-up tasks keyed by crm_leads events, with stop signals that win every
  // race. `experimental` and OFF at three levels (CRM_FOLLOW_UP_ENABLED, Module
  // Management, its own tenant switch). Depends on crm_leads (above) for its
  // events; consumes `email`'s workflow_notification capability optionally.
  // See src/modules/crm-follow-up/module.ts's `description`.
  crmFollowUpModule,
  // Admitted by ADR-0132 (Issue #957), phase 3 of the hr_* family: the
  // segregation-of-duties mode, compensation versions and the payroll calendar.
  // Depends on tenant_admin and hr_workforce (both above), so the DAG stays
  // acyclic; nothing depends on it. `experimental`, no screen, and refused for
  // every caller until the deployment records an approved DPIA addendum (Issue
  // #1449). See src/modules/hr-payroll/module.ts's `description`.
  hrPayrollModule,
  // ADR-0160 (Accepted, Issue #1164): a body-free staff work projection over the
  // verified Telegram and website envelopes (assignment, tags, status, SLA).
  // Depends on tenant_admin/identity_access/logging/module_management/
  // domain_event_runtime/channel_accounts (all above); it imports nothing from
  // the channel modules (it reads their published events). Ships INERT:
  // OMNICHANNEL_INBOX_ENABLED is off by default.
  omnichannelInboxModule,
  // Admitted by ADR-0152 (Issue #1156): CUSTOMER Telegram conversations through
  // a tenant's own bots, a context separate from the staff-only
  // `telegram_delivery` (unchanged; nothing is shared). Per-bot verified
  // webhooks, account-scoped contacts, append-only consent evidence and its own
  // outbound queue. Depends on tenant_admin/identity_access/logging/
  // module_management/domain_event_runtime/channel_accounts (all above), so the
  // DAG stays acyclic; nothing depends on it. `experimental` and OFF by default
  // (TELEGRAM_ENGAGEMENT_ENABLED). See
  // src/modules/telegram-engagement/module.ts's `description`.
  telegramEngagementModule
];

/**
 * The effective BASE order: positional entries keep their place, anchored
 * entries follow the module they name (`orderByRegisterAfter`, which never
 * throws — `modules:dag:check` reports an unresolvable declaration).
 */
const baseModules: ModuleDescriptor[] = orderByRegisterAfter([
  ...positionalModules,
  ...anchoredModules
]);

/**
 * Base registry accessor. Retained as a distinct name from `listModules()`
 * for the composition/SoD/reporting gates that validate the reviewed base
 * registry explicitly.
 */
export function listBaseModules(): readonly ModuleDescriptor[] {
  return baseModules;
}

/**
 * The effective module registry. `index.ts` stays pure data — module load
 * never validates or throws; the registry's VALIDITY is a separate, explicit
 * check (`bun run modules:compose:check`, `bun run modules:dag:check`,
 * tests). Each entry keeps its own object identity from `baseModules`.
 *
 * NOTE: `modules` is a single stable module-level array reference (returned
 * as-is by `listModules()`, never rebuilt per call) — `descriptor-sync.ts`
 * relies on `descriptors === listModules()` identity to distinguish "syncing
 * the real global registry" from "syncing a synthetic/test array".
 */
export const modules: ModuleDescriptor[] = [...baseModules];

export function listModules(): ModuleDescriptor[] {
  return modules;
}

export function getModuleByKey(
  moduleKey: string
): ModuleDescriptor | undefined {
  return modules.find((module) => module.key === moduleKey);
}
