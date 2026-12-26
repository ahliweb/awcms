/**
 * Reader text still written inside a browser script, counted per file
 * (Issue #2223). `bun run i18n:screens:check` compares it with the tree.
 *
 * Every one of these is English for every reader, whatever language they chose:
 * a script cannot translate. Most are the sentence shown when saving fails, the
 * question before a delete, and the label of a button while it works.
 *
 * **The numbers may only SHRINK.** More text in a file than its number fails the
 * gate, and so does less: a number that is not lowered with the work would let
 * new text take the place of the old. A file that is not listed may write none.
 *
 * To take text off this list, render it with `t()` into a `data-msg-*` attribute
 * and read it in the script (`/admin/users` and `/admin/media` show how).
 */
export const SCRIPT_TEXT_AWAITING_TRANSLATION: Readonly<
  Record<string, number>
> = {
  "src/layouts/AdminLayout.astro": 1,
  "src/pages/admin/abac-policies.astro": 6,
  "src/pages/admin/access-policies.astro": 5,
  "src/pages/admin/approvals.astro": 23,
  "src/pages/admin/blog-ads.astro": 11,
  "src/pages/admin/blog-homepage.astro": 10,
  "src/pages/admin/blog-institutions.astro": 19,
  "src/pages/admin/blog-pages.astro": 28,
  "src/pages/admin/blog-presentation.astro": 13,
  "src/pages/admin/blog-settings.astro": 3,
  "src/pages/admin/blog-taxonomy.astro": 10,
  "src/pages/admin/blog.astro": 42,
  "src/pages/admin/business-scope.astro": 17,
  "src/pages/admin/comments.astro": 10,
  "src/pages/admin/crm-follow-up/[id].astro": 7,
  "src/pages/admin/crm-follow-up/rules.astro": 7,
  "src/pages/admin/data-lifecycle.astro": 12,
  "src/pages/admin/domain-events.astro": 2,
  "src/pages/admin/email-suppression.astro": 6,
  "src/pages/admin/email-templates.astro": 1,
  "src/pages/admin/form-drafts.astro": 4,
  "src/pages/admin/idn-regions.astro": 10,
  "src/pages/admin/inventory.astro": 1,
  "src/pages/admin/invitations.astro": 14,
  "src/pages/admin/machine-credentials.astro": 7,
  "src/pages/admin/media.astro": 14,
  "src/pages/admin/modules.astro": 1,
  "src/pages/admin/modules/[moduleKey].astro": 7,
  "src/pages/admin/offices.astro": 10,
  "src/pages/admin/omes/ai-privacy.astro": 5,
  "src/pages/admin/omes/backups.astro": 4,
  "src/pages/admin/omes/enrollments.astro": 8,
  "src/pages/admin/omes/jobs.astro": 6,
  "src/pages/admin/omes/operations.astro": 3,
  "src/pages/admin/omes/orkestrasi-langsung.astro": 3,
  "src/pages/admin/omes/progres-hermes.astro": 5,
  "src/pages/admin/omes/servers.astro": 6,
  "src/pages/admin/omnichannel-inbox/[id].astro": 7,
  "src/pages/admin/omnichannel-inbox/settings.astro": 12,
  "src/pages/admin/partner-registry.astro": 12,
  "src/pages/admin/partners.astro": 10,
  "src/pages/admin/procurement.astro": 2,
  "src/pages/admin/profiles.astro": 2,
  "src/pages/admin/push-notifications.astro": 14,
  "src/pages/admin/registrations.astro": 3,
  "src/pages/admin/reporting.astro": 17,
  "src/pages/admin/roles.astro": 11,
  "src/pages/admin/security.astro": 3,
  "src/pages/admin/seo.astro": 33,
  "src/pages/admin/sidebar-menu.astro": 5,
  "src/pages/admin/site-profile.astro": 13,
  "src/pages/admin/site-search.astro": 8,
  "src/pages/admin/social-publishing/new.astro": 1,
  "src/pages/admin/subject-requests.astro": 18,
  "src/pages/admin/sync.astro": 11,
  "src/pages/admin/telegram.astro": 18,
  "src/pages/admin/tenant/domains.astro": 9,
  "src/pages/admin/tenants.astro": 4,
  "src/pages/admin/theming.astro": 19,
  "src/pages/admin/user-groups.astro": 6,
  "src/pages/admin/users.astro": 4,
  "src/pages/admin/whatsapp.astro": 13
};
