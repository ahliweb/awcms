/**
 * The admin sidebar model, derived from the module registry.
 *
 * ## Why this exists
 *
 * `ModuleDescriptor.navigation` was already consumed three ways — validated
 * for path conflicts by `module-composition.ts`, written to
 * `awcms_module_navigation` by `descriptor-sync.ts`, and served by
 * `GET /api/v1/modules` through `navigation-registry.ts` — while
 * `AdminLayout.astro` rendered a hand-maintained array that read none of it.
 *
 * Two sources, never compared, and both had rotted in opposite directions:
 * three declared entries pointed at admin pages that do not exist
 * (`/admin/blog`, two `/admin/news-portal/*`), and eight pages that DO exist
 * were unknown to the registry. The dead entries were being synced to the
 * database and served by the API as valid menu items. `comments/module.ts`
 * spelled the arrangement out honestly — "the sidebar entry is added there by
 * hand. Both must be kept in step until that subsystem exists" — which is a
 * description of drift waiting to happen, not a safeguard.
 *
 * This file is that subsystem's first half: the DEFAULT model, computed from
 * `listModules()`. Ported from awcms-micro's
 * `module-management/domain/sidebar-menu.ts`, minus the per-tenant override
 * layer (its `awcms_sidebar_menu_{types,items}` tables and admin editor are a
 * separate increment — see the module README).
 *
 * ## What this is not
 *
 * **Not authorization.** `requiredPermission` here only decides whether a LINK
 * is drawn. Every target page and API runs its own server-side guard
 * regardless, exactly as `navigation-registry.ts` already documents. A visible
 * link grants nothing and a hidden one protects nothing.
 *
 * The entry set is trusted BUILD-TIME data: the synthetic core items below plus
 * whatever modules declare. Nothing here reads user input, so no entry can be
 * injected at runtime.
 */
import type {
  ModuleDescriptor,
  ModuleLifecycleStatus
} from "../../_shared/module-contract";
import {
  PLATFORM_SECTION_ACCESS,
  PLATFORM_SECTION_AUDIT,
  PLATFORM_SECTION_DATA,
  PLATFORM_SECTION_EMAIL,
  PLATFORM_SECTION_ORDER,
  PLATFORM_SECTION_PLATFORM,
  PLATFORM_SECTION_TENANT
} from "../../_shared/platform-sidebar-sections";

/** Synthetic module key for admin items that belong to no module. */
export const CORE_MODULE_KEY = "core";

/** Bucket for any entry whose module is absent from `DEFAULT_MODULE_TYPE` and whose nav entry declares no `group`. */
export const DEFAULT_FALLBACK_TYPE = "general";

/**
 * The ordered type taxonomy. Position here IS the rendered section order.
 *
 * Kept identical to awcms-micro's list so the two admin shells stay
 * structurally comparable — including `commerce`, which no module in this base
 * populates yet. An unpopulated type renders nothing at all (see
 * `composeSidebarSections`), so carrying it costs a line and avoids a family
 * divergence that would have to be justified in
 * `awcms-family-compatibility.yaml`. ADR-0035 puts the e-commerce cluster in
 * scope for this template, so it is a slot that is expected to fill.
 */
export const DEFAULT_MENU_TYPES: readonly {
  typeKey: string;
  labelKey: string;
}[] = [
  { typeKey: "system", labelKey: "admin.menu_type.system" },
  { typeKey: "content", labelKey: "admin.menu_type.content" },
  { typeKey: "commerce", labelKey: "admin.menu_type.commerce" },
  { typeKey: "engagement", labelKey: "admin.menu_type.engagement" },
  { typeKey: "operations", labelKey: "admin.menu_type.operations" },
  { typeKey: "identity", labelKey: "admin.menu_type.identity" },
  { typeKey: "general", labelKey: "admin.menu_type.general" }
];

const DEFAULT_TYPE_INDEX = new Map(
  DEFAULT_MENU_TYPES.map((type, index) => [type.typeKey, index])
);

/**
 * Default type placement per module key, so a module lands in a sensible
 * section without every `module.ts` having to carry a `group`. Covers all 20
 * registered modules; `tests/admin-navigation-registry.test.ts` fails when a
 * module is added without a placement — and, as ADR-0044 proved, also when a
 * RETIRED module keeps its placement. `news_portal` merged into `blog_content`
 * and its line was removed here; the assertion caught it, which is the second
 * direction of the completeness check earning its place.
 *
 * This map WINS over a nav entry's own `group` — the same precedence
 * awcms-micro uses. `comments` previously declared `group: "content"`; that
 * key was removed rather than left to be overridden here, because a field
 * whose value can never take effect is the drift this file exists to remove.
 */
export const DEFAULT_MODULE_TYPE: Readonly<Record<string, string>> = {
  // Issue #1781 — the platform ("System") menu. The modules below declare their
  // entries into the six fixed shared sections (`PLATFORM_SECTION_ORDER`), and
  // a section gathers entries only inside ONE menu type, so every platform
  // module is placed in `system`: identity/access, profiles, workflow,
  // reporting, sync, data lifecycle, domain events and the region datasets
  // used to sit in `identity`/`operations`, scattering the owner's menu across
  // three headings.
  // System / platform administration.
  module_management: "system",
  tenant_admin: "system",
  tenant_domain: "system",
  theming: "system",
  seo_distribution: "system",
  site_search: "system",
  // Issue #596 — site identity is tenant-wide configuration, so it sits with
  // the other `system` posture/config screens rather than under content.
  site_profile: "system",
  email: "system",
  form_drafts: "system",
  logging: "system",
  // Content authoring & media.
  blog_content: "content",
  media_library: "content",
  // Audience engagement.
  comments: "engagement",
  // Issue #598 — a subscriber list is audience engagement, not content: it is
  // about who is reached, not about what is published.
  newsletter: "engagement",
  // ADR-0155 (Issue #1153). Audience engagement: it captures what a visitor
  // submits on a website. Placed even though the module declares NO navigation
  // yet (the operator screen is a follow-up): this map must cover every
  // registered module so its first screen lands in `engagement`.
  website_engagement: "engagement",
  // ADR-0157 (Issue #1145). Audience engagement: it puts the tenant's content in
  // front of an audience on social platforms. Placed even though the module
  // declares NO navigation yet (the operator screen is a follow-up): this map
  // must cover every registered module so its first screen lands in
  // `engagement`.
  social_publishing: "engagement",
  // ADR-0152 (Issue #1156). Audience engagement: customer conversations through
  // the tenant's own Telegram bots. Placed even though the module declares NO
  // navigation yet (the operator screen is a follow-up): this map must cover
  // every registered module so its first screen lands in `engagement`.
  telegram_engagement: "engagement",
  // ADR-0160 (Issue #1164). Customer conversations worked by staff: engagement.
  // Placed even though the module declares NO navigation yet (the operator
  // screen is a follow-up): this map must cover every registered module.
  omnichannel_inbox: "engagement",
  // ADR-0127. Placed even though the module declares NO navigation yet (the
  // rule-authoring screens are a recorded follow-up): this map must cover every
  // registered module, so its first screen lands in `commerce` rather than
  // silently in `general`.
  tax: "commerce",
  // Operations / observability. `workflow` (the `workflow-approval` directory)
  // has no counterpart in awcms-micro, so it is absent from the map this was
  // ported from — the completeness assertion in
  // `tests/admin-navigation-registry.test.ts` failed on exactly that the first
  // time it ran, which is the assertion earning its place.
  workflow: "system",
  reporting: "system",
  visitor_analytics: "operations",
  sync_storage: "system",
  data_lifecycle: "system",
  domain_event_runtime: "system",
  // ADR-0074. Placed even though the module declares NO navigation yet: this
  // map must cover every registered module, and the placement is what stops its
  // first screen from landing silently in `general` — a real section, so the
  // mistake would render as a plausible sidebar rather than as a gap.
  push_delivery: "operations",
  // ADR-0133 (Issue #963). The sibling channel of push_delivery and email, so it
  // sits beside push in operations; the map must cover every registered module.
  whatsapp_delivery: "operations",
  // ADR-0140 (Issue #965). The fourth delivery channel; beside the others.
  telegram_delivery: "operations",
  // ADR-0148 (Issue #1140). The account and credential control plane every
  // channel above conforms to; placed even though the module declares NO
  // navigation yet (the connection manager, #1154, is a separate issue): this map
  // must cover every registered module so its first screen lands in operations.
  channel_accounts: "operations",
  // ADR-0122 (ahliweb/omes#196). Placed even though the module declares NO navigation yet:
  // this map must cover every registered module so its first screen lands in operations.
  omes_control: "operations",
  // ADR-0126 (Issue #887). Placed even though the module declares NO navigation
  // yet (API-first; admin screens are a recorded follow-up): this map must cover
  // every registered module so its first screen lands in the commerce section
  // rather than silently in `general`.
  inventory: "commerce",
  // ADR-0128 (Issue #888). Placed even though the module declares NO navigation
  // yet (API-first; admin screens are a recorded follow-up): this map must cover
  // every registered module so its first screen lands in the commerce section.
  procurement: "commerce",
  // ADR-0153 (Issue #1166). The pre-customer pipeline sits beside the other
  // commercial modules. Placed even though the module declares NO navigation yet
  // (the operator screen is a recorded follow-up): this map must cover every
  // registered module so its first screen lands in the commerce section.
  crm_leads: "commerce",
  // ADR-0159 (Issue #1165). The follow-up worklist sits beside the lead
  // pipeline it serves. Placed even though the module declares NO navigation
  // yet (the worklist screen is a recorded follow-up).
  crm_follow_up: "commerce",
  // ADR-0132 (Issue #945). Placed even though the module declares NO navigation
  // yet (`experimental`, no admin screen): this map must cover every registered
  // module so its first screen lands with the people/identity screens rather
  // than silently in `general`.
  hr_workforce: "identity",
  // ADR-0131 (Issue #937). Placed even though the module declares NO navigation
  // yet (foundation slice, `experimental`): this map must cover every registered
  // module so its first screen lands in the commerce section.
  booking: "commerce",
  // ADR-0132 (Issue #950). Placed even though the module declares NO navigation
  // yet (`experimental`, no admin screen); see hr_workforce above.
  hr_commission: "identity",
  // ADR-0132 (Issue #957). No navigation yet, and switched off by default.
  hr_payroll: "identity",
  // Master reference data. This module DOES declare navigation now
  // (`/admin/idn-regions`, landed with ADR-0053/PR #332). The comment that used
  // to sit here said its operator screen lived in awcms-astro per ADR-0047 —
  // wrong ADR (that split was ADR-0048) and a decision since revoked (ADR-0051
  // consolidated every SYSTEM admin screen here; ADR-0047 itself is superseded
  // by ADR-0055). The placement still earns its line: the map must cover every
  // registered module, so the screen lands in `operations` rather than silently
  // in "general".
  idn_admin_regions: "system",
  // Identity.
  identity_access: "system",
  profile_identity: "system"
};

/**
 * Admin items owned by no module.
 *
 * Two entries, where awcms-micro has five. `/admin/access-users`,
 * `/admin/sync` and `/admin/settings` remain pages this base does not have;
 * listing them would put permanent 404s in the sidebar — the exact defect this
 * change removed — so they arrive if and when their pages do.
 *
 * micro's `/admin/profile` DID arrive, as `/admin/account` (ADR-0096). The name
 * differs on purpose: `profile_identity` owns a `Profiles` screen about parties
 * in general, and two sidebar items both called some form of "profile" would be
 * two different things wearing one word.
 *
 * Both entries are ungated on purpose. `/admin/index.astro` renders without
 * `reporting.dashboard.read`, degrading to an empty state instead of a denial,
 * so gating the link would hide a page the user can still open; `/admin/account`
 * carries no permission at all, because its subject is the caller (ADR-0096).
 */
export const CORE_NAV_ENTRIES: readonly {
  path: string;
  labelKey: string;
  order: number;
}[] = [
  { path: "/admin", labelKey: "admin.layout.nav_system_dashboard", order: 0 },
  // ADR-0096. The comment above named `/admin/profile` as one of the pages this
  // base "does not have … they arrive if and when their pages do". This is that
  // arrival, under the name the screen actually uses.
  //
  // Core rather than `identity_access`, and ungated for the same reason the
  // dashboard is: every signed-in person has an account, the screen carries no
  // `requiredPermission`, and `identity_access`'s own entries (Users, Roles,
  // Invitations) are administrative screens about OTHER people. Filing it there
  // would group it with things it is not, under a heading that implies authority
  // over someone else.
  { path: "/admin/account", labelKey: "admin.layout.nav_account", order: 1 }
];

/**
 * `labelKey` -> the English string actually rendered.
 *
 * Descriptors have always carried `labelKey` — and, for a long time, nothing
 * rendered it. A key with no resolver is how `admin.layout.nav_blog` sat in the
 * registry unnoticed while pointing at a missing page. So: one table, gated for
 * completeness in both directions.
 *
 * ADR-0095 landed the catalog this comment used to anticipate, and it is the
 * SEED that was predicted rather than a thing that had to be unpicked — but note
 * carefully what did NOT happen. The catalog is keyed on the English STRING, not
 * on `labelKey`, so this table is unchanged and `AdminLayout` translates its
 * output (`t(entry.label)`). Two consequences worth stating:
 *
 *   - The values below are `msgid`s. Rewording one silently detaches its
 *     translation, and `i18n:catalog:check` is what makes that visible.
 *   - `tests/i18n-sidebar-labels.test.ts` asserts every value here exists in the
 *     catalogs. That check reads this table rather than call syntax, which is why
 *     `AdminLayout` is exempt from the gate's literal-msgid harvest.
 */
export const SIDEBAR_LABELS: Readonly<Record<string, string>> = {
  "admin.menu_type.system": "System",
  "admin.menu_type.content": "Content",
  "admin.menu_type.commerce": "Commerce",
  "admin.menu_type.engagement": "Engagement",
  "admin.menu_type.operations": "Operations",
  "admin.menu_type.identity": "Identity",
  "admin.menu_type.general": "General",
  "admin.layout.nav_system_dashboard": "System dashboard",
  "admin.layout.nav_account": "My account",
  "admin.layout.nav_tenants": "Tenants",
  "admin.layout.nav_offices": "Offices",
  "admin.layout.nav_tenant_domains": "Tenant domains",
  "admin.layout.nav_modules": "Modules",
  "admin.layout.nav_sidebar_menu": "Sidebar menu",
  "admin.layout.nav_theming": "Theming",
  "admin.layout.nav_email_templates": "Email templates",
  "admin.layout.nav_email_suppression": "Email suppression",
  "admin.layout.nav_email_senders": "Email senders",
  "admin.layout.nav_email_queue": "Email queue",
  "admin.layout.nav_email_webhooks": "Email webhooks",
  "admin.layout.nav_audit_trail": "Audit trail",
  "admin.layout.nav_comments": "Moderation queue",
  "admin.layout.nav_visitor_analytics": "Visitor analytics",
  "admin.layout.nav_data_lifecycle": "Data lifecycle",
  "admin.layout.nav_subject_requests_platform": "Subject requests (platform)",
  "admin.layout.nav_idn_regions": "Region datasets",
  "admin.layout.nav_blog": "Blog posts",
  "admin.layout.nav_blog_pages": "Blog pages",
  "admin.layout.nav_blog_taxonomy": "Blog taxonomy",
  "admin.layout.nav_blog_institutions": "Institutions",
  "admin.layout.nav_blog_homepage": "Homepage composition",
  "admin.layout.nav_blog_ads": "Advertisement inventory",
  "admin.layout.nav_blog_presentation": "Blog presentation",
  "admin.layout.nav_blog_settings": "Blog settings",
  "admin.layout.nav_media": "Media library",
  "admin.layout.nav_reporting": "Reporting operations",
  "admin.layout.nav_approvals": "Approvals",
  "admin.layout.nav_domain_events": "Domain events",
  "admin.layout.nav_push_notifications": "Push notifications",
  "admin.layout.nav_whatsapp": "WhatsApp delivery",
  "admin.layout.nav_telegram": "Telegram delivery",
  "admin.layout.nav_channel_accounts": "Channel accounts",
  "admin.layout.nav_channel_account_claims": "Account claims",
  "admin.layout.nav_channel_provider_apps": "Provider apps",
  "admin.layout.nav_omnichannel_inbox": "Omnichannel inbox",
  "admin.layout.nav_omnichannel_inbox_settings": "Inbox settings",
  "admin.layout.nav_website_engagement": "Website engagement",
  "admin.layout.nav_website_engagement_sources": "Website sources",
  "admin.layout.nav_crm_leads": "Lead pipeline",
  "admin.layout.nav_crm_leads_settings": "Pipeline settings",
  "admin.layout.nav_crm_leads_new": "New lead",
  "admin.layout.nav_crm_leads_deleted": "Deleted leads",
  "admin.layout.nav_crm_leads_pipeline_new": "New pipeline",
  "admin.layout.nav_crm_follow_up": "Follow-up",
  "admin.layout.nav_crm_follow_up_rules": "Follow-up rules",
  "admin.layout.nav_social_publishing": "Social publishing",
  "admin.layout.nav_social_publishing_rules": "Publishing rules",
  "admin.layout.nav_social_publishing_new": "New publication",
  "admin.layout.nav_sync": "Sync & storage",
  "admin.layout.nav_profiles": "Profiles",
  "admin.layout.nav_users": "Users",
  "admin.layout.nav_roles": "Roles",
  "admin.layout.nav_abac_policies": "ABAC policies",
  "admin.layout.nav_access_policies": "Access policies",
  "admin.layout.nav_user_groups": "User groups",
  "admin.layout.nav_registrations": "Registration requests",
  "admin.layout.nav_security": "Authentication & security",
  "admin.layout.nav_partners": "Partner access",
  "admin.layout.nav_partner_registry": "Partner registry",
  "admin.layout.nav_machine_credentials": "Machine credentials",
  "admin.layout.nav_invitations": "Invitations",
  "admin.layout.nav_business_scope": "Business scope",
  "admin.layout.nav_seo": "SEO & distribution",
  "admin.layout.nav_inventory": "Inventory",
  "admin.layout.nav_tax": "Tax",
  "admin.layout.nav_procurement": "Procurement",
  "admin.layout.nav_booking_reservations": "Reservations",
  "admin.layout.nav_booking_resources": "Booking resources",
  "admin.layout.nav_booking_offerings": "Booking offerings",
  "admin.layout.nav_booking_schedules": "Booking schedules",
  "admin.layout.nav_booking_blocks": "Blocked nights",
  "admin.layout.nav_booking_policy": "Booking policy",
  "admin.layout.nav_hr_my_work": "My work",
  "admin.layout.nav_hr_my_metrics": "My workforce metrics",
  "admin.layout.nav_hr_my_commission": "My commission",
  "admin.layout.nav_hr_commission_holds": "Waiting commission",
  "admin.layout.nav_hr_team": "My team",
  "admin.layout.nav_hr_workforce": "Workforce",
  "admin.layout.nav_omes_overview": "OMES overview",
  "admin.layout.nav_omes_servers": "OMES servers",
  "admin.layout.nav_omes_deployments": "OMES deployments",
  "admin.layout.nav_omes_operations": "OMES operations",
  "admin.layout.nav_omes_jobs": "OMES jobs",
  "admin.layout.nav_omes_health": "OMES health",
  "admin.layout.nav_omes_backups": "OMES backups",
  "admin.layout.nav_omes_audit": "OMES audit",
  "admin.layout.nav_omes_enrollments": "OMES enrollment tokens",
  "admin.layout.nav_omes_ai_privacy": "OMES AI privacy",
  "admin.layout.nav_omes_orkestrasi_langsung": "OMES live orchestration",
  "admin.layout.nav_omes_hermes": "OMES Hermes",
  "admin.layout.nav_omes_progres_hermes": "OMES Hermes progress",
  "admin.layout.nav_omes_arsitektur": "OMES architecture",
  "admin.layout.nav_omes_mission_control": "OMES Mission Control"
};

/**
 * `labelKey` -> icon name, resolved by `src/lib/ui/admin-icons.ts` (ADR-0120).
 *
 * ## Why this table exists at all
 *
 * `ModuleDescriptor.navigation[].icon` has been in the contract, validated by
 * the composition checker, and threaded through `SidebarDefaultEntry` and
 * `ComposedEntry` since the sidebar was ported. It was also DEAD, in both
 * directions: no descriptor in each module's `module.ts` set it, and
 * `AdminLayout.astro` never read it. A field declared, validated, carried
 * through two type layers, and rendered by nothing.
 *
 * The redesign needs an icon per entry, so the honest options were to fill in
 * `icon` across 21 descriptors or to default it here. This table does the
 * latter, and the descriptor field now genuinely WINS over it (see
 * `buildDefaultSidebarModel`) — so the contract field is live rather than
 * ceremonial, without a change that touches every module to prove it.
 *
 * ## Keyed on `labelKey`, not on path or module
 *
 * `labelKey` is the identifier this file already gates for completeness in both
 * directions (`tests/admin-navigation-registry.test.ts`, and the i18n sidebar
 * test). Keying on the same thing means a new screen that forgets an icon is
 * caught by the assertion that already exists, and a retired screen cannot
 * leave an orphan here.
 *
 * A missing entry is NOT an error: `resolveAdminIcon` falls back to a neutral
 * dot. That is deliberate — an icon is decoration on a labelled link, and a
 * sidebar should never fail to render because a glyph was not chosen.
 */
export const DEFAULT_SIDEBAR_ICONS: Readonly<Record<string, string>> = {
  "admin.layout.nav_system_dashboard": "dashboard",
  "admin.layout.nav_account": "user",
  // System / platform.
  "admin.layout.nav_tenants": "building",
  "admin.layout.nav_offices": "building",
  "admin.layout.nav_tenant_domains": "globe",
  "admin.layout.nav_modules": "puzzle",
  "admin.layout.nav_sidebar_menu": "layers",
  "admin.layout.nav_theming": "palette",
  "admin.layout.nav_email_templates": "mail",
  "admin.layout.nav_email_suppression": "flag",
  "admin.layout.nav_email_senders": "mail",
  "admin.layout.nav_email_queue": "mail",
  "admin.layout.nav_email_webhooks": "link",
  "admin.layout.nav_audit_trail": "clock",
  "admin.layout.nav_seo": "link",
  // Content.
  "admin.layout.nav_blog": "doc",
  "admin.layout.nav_blog_pages": "page",
  "admin.layout.nav_blog_taxonomy": "tag",
  "admin.layout.nav_blog_institutions": "building",
  "admin.layout.nav_blog_homepage": "home",
  "admin.layout.nav_blog_ads": "ads",
  "admin.layout.nav_blog_presentation": "layers",
  "admin.layout.nav_blog_settings": "gear",
  "admin.layout.nav_media": "image",
  // Engagement.
  "admin.layout.nav_comments": "chat",
  "admin.layout.nav_push_notifications": "bell",
  "admin.layout.nav_whatsapp": "chat",
  "admin.layout.nav_telegram": "chat",
  "admin.layout.nav_channel_accounts": "chat",
  "admin.layout.nav_channel_account_claims": "shield",
  "admin.layout.nav_channel_provider_apps": "gear",
  "admin.layout.nav_omnichannel_inbox": "chat",
  "admin.layout.nav_omnichannel_inbox_settings": "gear",
  "admin.layout.nav_website_engagement": "globe",
  "admin.layout.nav_website_engagement_sources": "gear",
  "admin.layout.nav_crm_leads": "users",
  "admin.layout.nav_crm_leads_settings": "gear",
  "admin.layout.nav_crm_leads_new": "users",
  "admin.layout.nav_crm_leads_deleted": "doc",
  "admin.layout.nav_crm_leads_pipeline_new": "gear",
  "admin.layout.nav_crm_follow_up": "chat",
  "admin.layout.nav_crm_follow_up_rules": "gear",
  "admin.layout.nav_social_publishing": "chat",
  "admin.layout.nav_social_publishing_rules": "gear",
  "admin.layout.nav_social_publishing_new": "doc",
  // Operations.
  "admin.layout.nav_visitor_analytics": "chart",
  "admin.layout.nav_data_lifecycle": "database",
  "admin.layout.nav_subject_requests_platform": "shield",
  "admin.layout.nav_idn_regions": "map",
  "admin.layout.nav_reporting": "chart",
  "admin.layout.nav_approvals": "check",
  "admin.layout.nav_domain_events": "bolt",
  "admin.layout.nav_sync": "sync",
  // Identity.
  "admin.layout.nav_profiles": "user",
  "admin.layout.nav_users": "users",
  "admin.layout.nav_roles": "key",
  "admin.layout.nav_abac_policies": "shield",
  "admin.layout.nav_access_policies": "shield",
  "admin.layout.nav_user_groups": "users",
  "admin.layout.nav_registrations": "inbox",
  "admin.layout.nav_security": "lock",
  "admin.layout.nav_partners": "handshake",
  "admin.layout.nav_partner_registry": "handshake",
  "admin.layout.nav_machine_credentials": "key",
  "admin.layout.nav_invitations": "send",
  "admin.layout.nav_business_scope": "layers",
  "admin.layout.nav_inventory": "layers",
  "admin.layout.nav_tax": "doc",
  "admin.layout.nav_procurement": "layers",
  "admin.layout.nav_booking_reservations": "inbox",
  "admin.layout.nav_booking_resources": "building",
  "admin.layout.nav_booking_offerings": "tag",
  "admin.layout.nav_booking_schedules": "clock",
  "admin.layout.nav_booking_blocks": "lock",
  "admin.layout.nav_booking_policy": "gear",
  "admin.layout.nav_hr_my_work": "clock",
  "admin.layout.nav_hr_my_metrics": "chart",
  "admin.layout.nav_hr_my_commission": "doc",
  "admin.layout.nav_hr_commission_holds": "clock",
  "admin.layout.nav_hr_team": "users",
  "admin.layout.nav_hr_workforce": "users",
  "admin.layout.nav_omes_overview": "dashboard",
  "admin.layout.nav_omes_servers": "monitor",
  "admin.layout.nav_omes_deployments": "layers",
  "admin.layout.nav_omes_operations": "bolt",
  "admin.layout.nav_omes_jobs": "clock",
  "admin.layout.nav_omes_health": "shield",
  "admin.layout.nav_omes_backups": "database",
  "admin.layout.nav_omes_audit": "clock",
  "admin.layout.nav_omes_enrollments": "key",
  "admin.layout.nav_omes_ai_privacy": "shield",
  "admin.layout.nav_omes_orkestrasi_langsung": "bolt",
  "admin.layout.nav_omes_hermes": "layers",
  "admin.layout.nav_omes_progres_hermes": "chart",
  "admin.layout.nav_omes_arsitektur": "map",
  "admin.layout.nav_omes_mission_control": "globe"
};

/**
 * `sectionLabelKey` -> the English heading of a sub-group a module's navigation
 * entries name (Issue #1779). A section is a heading, not a link, so it is a
 * separate table from `SIDEBAR_LABELS`. A key absent here falls back to the
 * descriptor's own `sectionLabel`, then to the key itself (which is also a
 * gettext msgid), so a module can name a section without editing this file.
 * The values are msgids: `tests/i18n-sidebar-labels.test.ts` reads this table.
 */
export const SIDEBAR_SECTION_LABELS: Readonly<Record<string, string>> = {};

/**
 * Headings of sections that gather entries of SEVERAL modules
 * (`sectionScope: "shared"`): the six fixed sections of the platform ("System")
 * menu (Issue #1781). The keys are `_shared/platform-sidebar-sections.ts`; the
 * values are msgids, declared in `locales/*.po` and read by
 * `tests/i18n-sidebar-labels.test.ts`. The Indonesian text lives in the
 * catalogue, so these English headings can be reworded only together with it.
 */
export const SIDEBAR_SHARED_SECTION_LABELS: Readonly<Record<string, string>> = {
  [PLATFORM_SECTION_TENANT]: "Tenant & organisation",
  [PLATFORM_SECTION_ACCESS]: "Users & access",
  [PLATFORM_SECTION_AUDIT]: "Logs & audit",
  [PLATFORM_SECTION_DATA]: "Data & privacy",
  [PLATFORM_SECTION_PLATFORM]: "Modules, menus & sync",
  [PLATFORM_SECTION_EMAIL]: "Email"
};

/**
 * Where a platform section sits among the groups of its menu type. The core
 * group (System dashboard, My account) ranks 0 and the six sections come
 * straight after it, in `PLATFORM_SECTION_ORDER`, ahead of any module block that
 * keeps its own rank. Fixed on purpose: an entry's `order` is meaningful inside
 * its own module, and letting twelve modules' numbers decide where the Email
 * section lands would make the six sections reshuffle whenever one module added
 * an entry.
 */
const SHARED_SECTION_RANK_BASE = 0.5;
const SHARED_SECTION_RANK_STEP = 0.01;

function sharedSectionRank(
  entry: SidebarDefaultEntry | undefined
): number | undefined {
  if (entry?.sectionScope !== "shared" || !entry.sectionLabelKey) {
    return undefined;
  }

  const index = PLATFORM_SECTION_ORDER.indexOf(entry.sectionLabelKey);

  return index < 0
    ? undefined
    : SHARED_SECTION_RANK_BASE + index * SHARED_SECTION_RANK_STEP;
}

/**
 * Display text of a section key. Central tables win, then the descriptor's own
 * English text, then the key — the same precedence `resolveSidebarLabel` uses.
 */
export function resolveSidebarSectionLabel(
  sectionLabelKey: string,
  declaredLabel?: string
): string {
  return (
    SIDEBAR_SHARED_SECTION_LABELS[sectionLabelKey] ??
    SIDEBAR_SECTION_LABELS[sectionLabelKey] ??
    declaredLabel ??
    sectionLabelKey
  );
}

/** Display name for the synthetic core group. Rendered as a module sub-label. */
export const CORE_GROUP_LABEL = "General";

/** Resolve a label key, falling back to the key itself so a gap is visible rather than blank. */
export function resolveSidebarLabel(
  labelKey: string,
  declaredLabel?: string
): string {
  // The central table wins when it has the key (Issue #1462): a descriptor can
  // ADD a label for a key nobody else owns, never rewrite one that is owned.
  return SIDEBAR_LABELS[labelKey] ?? declaredLabel ?? labelKey;
}

/**
 * Icon name for a label key, or `undefined` when none is mapped.
 *
 * `undefined` rather than a fallback string, so the ONE place that decides what
 * an unmapped entry looks like is `resolveAdminIcon` in the presentation layer.
 * Two fallbacks would eventually be two different glyphs.
 */
export function resolveSidebarIcon(labelKey: string): string | undefined {
  return DEFAULT_SIDEBAR_ICONS[labelKey];
}

/** One default (code-derived) entry, before any filtering. */
export type SidebarDefaultEntry = {
  path: string;
  /** Owning module key, or `CORE_MODULE_KEY`. */
  moduleKey: string;
  /** Owning module's display name, or `CORE_GROUP_LABEL`. */
  moduleName: string;
  /** Top-level section this entry lands under. */
  typeKey: string;
  labelKey: string;
  /** See `ModuleNavigationEntry.label` — the descriptor-declared English text, if any. */
  label?: string;
  /** See `ModuleNavigationEntry.sectionLabelKey` (Issue #1779): the labelled sub-group inside the menu type. */
  sectionLabelKey?: string;
  /** See `ModuleNavigationEntry.sectionLabel` — the descriptor-declared English heading, if any. */
  sectionLabel?: string;
  /** See `ModuleNavigationEntry.sectionScope`: `"shared"` gathers the entries that name this section across modules. */
  sectionScope?: "shared";
  icon?: string;
  order: number;
  /** Exact permission key required to see the link, if any. */
  requiredPermission?: string;
  /** See `ModuleNavigationEntry.requiredAnyPermission`: holding ANY of these also shows the link. */
  requiredAnyPermission?: readonly string[];
  /** See `ModuleNavigationEntry.badgeCount` — carried through unchanged. */
  badgeCount?: number;
};

export type SidebarComposeOptions = {
  grantedPermissionKeys: ReadonlySet<string>;
  /** Modules the tenant switched off (`awcms_tenant_modules.enabled = false`). Absent = enabled, matching the tenant module lifecycle service. */
  tenantDisabledModuleKeys: ReadonlySet<string>;
  /** Used to mark `aria-current`; compared exactly. */
  currentPath?: string;
};

export type ComposedEntry = {
  path: string;
  label: string;
  icon?: string;
  isCurrent: boolean;
  /** See `ModuleNavigationEntry.badgeCount` — carried through unchanged. */
  badgeCount?: number;
};

export type ComposedModuleGroup = {
  moduleKey: string;
  /** `null` for the core group — rendered without a module sub-label. For a section group (`isSection`) it is the section heading. */
  moduleLabel: string | null;
  /**
   * True when this group is a declared section (Issue #1779): the shell draws it
   * as a fold of its own instead of a plain module sub-label.
   */
  isSection: boolean;
  /**
   * Stable identity of a section fold (`null` for a plain module block): the
   * section key itself when it is shared, `<module>:<section>` otherwise. The
   * shell writes it on the fold (`data-sidebar-key`) so the folds a person
   * closed can be remembered per browser (Issue #1780). It is a menu key, never
   * anything about the person.
   */
  sectionKey: string | null;
  entries: ComposedEntry[];
};

export type ComposedType = {
  typeKey: string;
  label: string;
  groups: ComposedModuleGroup[];
};

/**
 * Build the default model from the registry: the synthetic core items, then
 * every non-`disabled` module's declared navigation.
 *
 * Only the global `disabled` lifecycle status drops a module here — the same
 * rule `filterVisibleNavigationEntries` applies. The tenant-level toggle is a
 * per-request concern and belongs to `composeSidebarSections`.
 */
export function buildDefaultSidebarModel(
  modules: readonly ModuleDescriptor[]
): SidebarDefaultEntry[] {
  const disabled: ModuleLifecycleStatus = "disabled";
  const entries: SidebarDefaultEntry[] = CORE_NAV_ENTRIES.map((core) => ({
    path: core.path,
    moduleKey: CORE_MODULE_KEY,
    moduleName: CORE_GROUP_LABEL,
    typeKey: "system",
    labelKey: core.labelKey,
    icon: resolveSidebarIcon(core.labelKey),
    order: core.order
  }));

  for (const descriptor of modules) {
    if (descriptor.status === disabled) {
      continue;
    }

    for (const nav of descriptor.navigation ?? []) {
      entries.push({
        path: nav.path,
        moduleKey: descriptor.key,
        moduleName: descriptor.name,
        typeKey:
          DEFAULT_MODULE_TYPE[descriptor.key] ??
          nav.group ??
          DEFAULT_FALLBACK_TYPE,
        labelKey: nav.labelKey,
        ...(nav.label !== undefined ? { label: nav.label } : {}),
        ...(nav.sectionLabelKey !== undefined
          ? {
              sectionLabelKey: nav.sectionLabelKey,
              ...(nav.sectionLabel !== undefined
                ? { sectionLabel: nav.sectionLabel }
                : {}),
              ...(nav.sectionScope !== undefined
                ? { sectionScope: nav.sectionScope }
                : {})
            }
          : {}),
        // ADR-0120 — the descriptor's own `icon` WINS; the table is the
        // default. That ordering is what makes the contract field live rather
        // than ceremonial: a module that wants its own glyph sets one and it
        // takes effect, and every module that does not still gets an icon.
        icon: nav.icon ?? resolveSidebarIcon(nav.labelKey),
        order: nav.order ?? 0,
        requiredPermission: nav.requiredPermission,
        ...(nav.requiredAnyPermission
          ? { requiredAnyPermission: nav.requiredAnyPermission }
          : {}),
        badgeCount: nav.badgeCount
      });
    }
  }

  return entries;
}

/** Types not in the taxonomy sort after it, alphabetically — deterministic without needing an edit here. */
function typeRank(typeKey: string): number {
  return DEFAULT_TYPE_INDEX.get(typeKey) ?? DEFAULT_MENU_TYPES.length;
}

/**
 * The bucket an entry is grouped into inside its menu type (Issue #1779).
 *
 * No section: the owning module, exactly as before. A section: one bucket per
 * (module, section), or — for `sectionScope: "shared"` — one bucket per section
 * across every module. The NUL separators cannot appear in a module key or a
 * section key, so a section can never collide with a module key.
 */
function sectionGroupKey(entry: SidebarDefaultEntry): string {
  if (entry.sectionLabelKey === undefined) {
    return entry.moduleKey;
  }

  return entry.sectionScope === "shared"
    ? `\u0000shared\u0000${entry.sectionLabelKey}`
    : `${entry.moduleKey}\u0000${entry.sectionLabelKey}`;
}

/**
 * Filter the default model for one caller and group it into
 * type -> module (or section) -> entries.
 *
 * Dropped: entries whose module the tenant disabled (core is never
 * tenant-disabled) and entries whose `requiredPermission` the caller lacks.
 * Types and module groups left with no entries are dropped entirely, so an
 * empty section never renders as a bare heading.
 *
 * Ordering is total and stable: type by taxonomy position, module group by its
 * lowest entry `order`, entries by `order` then `path`. Two modules can never
 * claim the same path (`module-composition.ts` rejects that), so the path tie-
 * break is a determinism belt rather than a real contest.
 */
export function composeSidebarSections(
  defaultEntries: readonly SidebarDefaultEntry[],
  options: SidebarComposeOptions
): ComposedType[] {
  const visible = defaultEntries.filter((entry) => {
    if (
      entry.moduleKey !== CORE_MODULE_KEY &&
      options.tenantDisabledModuleKeys.has(entry.moduleKey)
    ) {
      return false;
    }

    return (
      !entry.requiredPermission ||
      options.grantedPermissionKeys.has(entry.requiredPermission) ||
      (entry.requiredAnyPermission ?? []).some((key) =>
        options.grantedPermissionKeys.has(key)
      )
    );
  });

  const byType = new Map<string, Map<string, SidebarDefaultEntry[]>>();

  for (const entry of visible) {
    let groups = byType.get(entry.typeKey);

    if (!groups) {
      groups = new Map();
      byType.set(entry.typeKey, groups);
    }

    const groupKey = sectionGroupKey(entry);
    const bucket = groups.get(groupKey);

    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(groupKey, [entry]);
    }
  }

  const composed: ComposedType[] = [];

  for (const [typeKey, groups] of byType) {
    const ranked: {
      rank: number;
      groupKey: string;
      group: ComposedModuleGroup;
    }[] = [];

    for (const [groupKey, bucket] of groups) {
      const sorted = [...bucket].sort(
        (a, b) => a.order - b.order || a.path.localeCompare(b.path)
      );

      const first = sorted[0];
      const moduleKey = first?.moduleKey ?? CORE_MODULE_KEY;
      const isSection = first?.sectionLabelKey !== undefined;

      ranked.push({
        // The group's own position is its earliest entry — already at index 0
        // after the sort above.
        rank: sharedSectionRank(first) ?? first?.order ?? 0,
        groupKey,
        group: {
          moduleKey,
          moduleLabel: isSection
            ? resolveSidebarSectionLabel(
                first?.sectionLabelKey ?? "",
                first?.sectionLabel
              )
            : moduleKey === CORE_MODULE_KEY
              ? null
              : (first?.moduleName ?? null),
          isSection,
          sectionKey:
            isSection && first?.sectionLabelKey !== undefined
              ? first.sectionScope === "shared"
                ? first.sectionLabelKey
                : `${moduleKey}:${first.sectionLabelKey}`
              : null,
          entries: sorted.map((entry) => ({
            path: entry.path,
            label: resolveSidebarLabel(entry.labelKey, entry.label),
            icon: entry.icon,
            isCurrent: entry.path === options.currentPath,
            badgeCount: entry.badgeCount
          }))
        }
      });
    }

    ranked.sort(
      (a, b) => a.rank - b.rank || a.groupKey.localeCompare(b.groupKey)
    );

    composed.push({
      typeKey,
      label: resolveSidebarLabel(
        DEFAULT_MENU_TYPES.find((type) => type.typeKey === typeKey)?.labelKey ??
          typeKey
      ),
      groups: ranked.map((entry) => entry.group)
    });
  }

  return composed.sort(
    (a, b) =>
      typeRank(a.typeKey) - typeRank(b.typeKey) ||
      a.typeKey.localeCompare(b.typeKey)
  );
}

/* ===========================================================================
 * Per-tenant override layer (Issue #260)
 * ===========================================================================
 *
 * Everything above computes the DEFAULT model from the registry. What follows
 * lets a tenant reorder, hide, relabel and re-bucket that default, and add
 * custom sections.
 *
 * The security boundary is the same one this file opens with, and it is why
 * overrides are stored as a delta rather than a snapshot: the ITEM SET stays
 * trusted build-time data. A tenant can only override an entry that
 * `buildDefaultSidebarModel` already produced — `applySidebarOverrides` looks
 * every override up BY KEY against the default model and ignores anything that
 * does not match. There is no code path that turns a stored row into a new
 * link, so a malicious or corrupted write cannot inject one.
 */

/** Bounds mirrored by `sql/071`'s CHECK constraints — validated before a write reaches the database. */
export const MAX_TYPE_KEY_LENGTH = 64;
export const MAX_ENTRY_KEY_LENGTH = 256;
export const MAX_LABEL_OVERRIDE_LENGTH = 120;

/**
 * Coarse ceiling on how many rows one save may submit. Defence against a
 * pathological payload, not a product limit: the default model is about a dozen
 * entries, so anything near this is already not a sidebar.
 */
export const MAX_SIDEBAR_ROWS = 500;

/**
 * A custom type key: lowercase slug only. Narrow so a custom key can never
 * collide structurally with a code type, and can never smuggle markup into a
 * rendered section heading.
 */
const TYPE_KEY_PATTERN = /^[a-z0-9_]+$/;

export type SidebarTypeOverride = {
  typeKey: string;
  labelOverride: string | null;
  position: number;
  hidden: boolean;
};

export type SidebarItemOverride = {
  entryKey: string;
  /** The type this item is placed under; `null` keeps its code default. */
  typeKey: string | null;
  position: number;
  labelOverride: string | null;
  hidden: boolean;
};

export type SidebarArrangement = {
  types: SidebarTypeOverride[];
  items: SidebarItemOverride[];
};

export type SidebarValidationIssue = { field: string; message: string };

/**
 * Validate a submitted arrangement before it reaches the database.
 *
 * The CHECK constraints in `sql/071` are the floor; this layer can say WHICH
 * field is wrong. It also enforces two things SQL cannot express as cheaply:
 * intra-payload duplicate keys — the save path is a full DELETE-then-INSERT
 * replace, so a duplicate would otherwise trip a unique violation
 * mid-transaction and surface as a server error — and the total row ceiling.
 */
export function validateSidebarArrangement(
  input: SidebarArrangement
): SidebarValidationIssue[] {
  const issues: SidebarValidationIssue[] = [];

  if (input.types.length + input.items.length > MAX_SIDEBAR_ROWS) {
    issues.push({
      field: "arrangement",
      message: `At most ${MAX_SIDEBAR_ROWS} rows may be submitted in one save.`
    });
  }

  const seenTypes = new Set<string>();

  for (const [index, type] of input.types.entries()) {
    if (!TYPE_KEY_PATTERN.test(type.typeKey)) {
      issues.push({
        field: `types[${index}].typeKey`,
        message:
          "Type key must be a lowercase slug (letters, digits, underscore)."
      });
    }

    if (type.typeKey.length > MAX_TYPE_KEY_LENGTH) {
      issues.push({
        field: `types[${index}].typeKey`,
        message: `Type key must be at most ${MAX_TYPE_KEY_LENGTH} characters.`
      });
    }

    if (
      type.labelOverride !== null &&
      type.labelOverride.length > MAX_LABEL_OVERRIDE_LENGTH
    ) {
      issues.push({
        field: `types[${index}].labelOverride`,
        message: `Label must be at most ${MAX_LABEL_OVERRIDE_LENGTH} characters.`
      });
    }

    if (seenTypes.has(type.typeKey)) {
      issues.push({
        field: `types[${index}].typeKey`,
        message: `Duplicate type key "${type.typeKey}" in this payload.`
      });
    }

    seenTypes.add(type.typeKey);
  }

  const seenEntries = new Set<string>();

  for (const [index, item] of input.items.entries()) {
    if (item.entryKey === "" || item.entryKey.length > MAX_ENTRY_KEY_LENGTH) {
      issues.push({
        field: `items[${index}].entryKey`,
        message: `Entry key must be 1-${MAX_ENTRY_KEY_LENGTH} characters.`
      });
    }

    if (item.typeKey !== null && !TYPE_KEY_PATTERN.test(item.typeKey)) {
      issues.push({
        field: `items[${index}].typeKey`,
        message:
          "Type key must be a lowercase slug (letters, digits, underscore)."
      });
    }

    if (
      item.labelOverride !== null &&
      item.labelOverride.length > MAX_LABEL_OVERRIDE_LENGTH
    ) {
      issues.push({
        field: `items[${index}].labelOverride`,
        message: `Label must be at most ${MAX_LABEL_OVERRIDE_LENGTH} characters.`
      });
    }

    if (seenEntries.has(item.entryKey)) {
      issues.push({
        field: `items[${index}].entryKey`,
        message: `Duplicate entry key "${item.entryKey}" in this payload.`
      });
    }

    seenEntries.add(item.entryKey);
  }

  return issues;
}

/**
 * Apply a tenant's overrides on top of the default model.
 *
 * Returns a NEW default-entry list, so the existing `composeSidebarSections`
 * does the grouping, permission filtering and ordering unchanged — the override
 * layer changes what entries SAY, never how they are assembled or who may see
 * them.
 *
 * An override whose `entryKey` matches no default entry is IGNORED. That is the
 * injection boundary: the item set is build-time data, and a stored row can
 * only ever modify an entry the registry already produced.
 *
 * A hidden entry is dropped here rather than flagged, because
 * `composeSidebarSections` already drops empty groups and empty types — so
 * hiding the last item in a section removes the section too, with no extra
 * rule.
 */
export function applySidebarOverrides(
  defaultEntries: readonly SidebarDefaultEntry[],
  arrangement: SidebarArrangement
): SidebarDefaultEntry[] {
  const itemByKey = new Map(
    arrangement.items.map((item) => [item.entryKey, item])
  );
  const hiddenTypes = new Set(
    arrangement.types.filter((type) => type.hidden).map((type) => type.typeKey)
  );

  const applied: SidebarDefaultEntry[] = [];

  for (const entry of defaultEntries) {
    const override = itemByKey.get(entry.path);

    if (override?.hidden) {
      continue;
    }

    const typeKey = override?.typeKey ?? entry.typeKey;

    if (hiddenTypes.has(typeKey)) {
      continue;
    }

    applied.push({
      ...entry,
      typeKey,
      order: override ? override.position : entry.order,
      // A label override replaces the resolved label, carried as a pre-resolved
      // string through `labelKey` — `resolveSidebarLabel` falls back to the key
      // itself when it is not in the catalog, which is exactly what is wanted.
      labelKey: override?.labelOverride ?? entry.labelKey
    });
  }

  return applied;
}

/**
 * Section ordering and labelling after overrides.
 *
 * Separate from `applySidebarOverrides` because it operates on the COMPOSED
 * result: a type's position and label belong to the section, not to any entry,
 * so they cannot be folded into the entry list.
 */
export function applySidebarTypeOverrides(
  sections: readonly ComposedType[],
  arrangement: SidebarArrangement
): ComposedType[] {
  const byKey = new Map(
    arrangement.types.map((type) => [type.typeKey, type] as const)
  );

  return [...sections]
    .map((section) => {
      const override = byKey.get(section.typeKey);

      return {
        ...section,
        label: override?.labelOverride ?? section.label
      };
    })
    .sort((a, b) => {
      // A type with no override keeps its taxonomy position, expressed on the
      // same scale so overridden and default sections interleave predictably
      // instead of the overridden ones all jumping to the front.
      const aRank = byKey.get(a.typeKey)?.position ?? typeRank(a.typeKey);
      const bRank = byKey.get(b.typeKey)?.position ?? typeRank(b.typeKey);

      return aRank - bRank || a.typeKey.localeCompare(b.typeKey);
    });
}
