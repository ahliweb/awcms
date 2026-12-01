/**
 * Ledger of single-column foreign keys between tenant-scoped tables.
 *
 * A foreign key `child(col) -> parent(id)` where BOTH tables carry `tenant_id`
 * (and the parent is not `awcms_tenants`) enforces that the parent exists, but
 * not that it belongs to the same tenant as the child. Defense in depth wants
 * the database to enforce that too: a composite key `(tenant_id, col) ->
 * parent(tenant_id, id)` or a same-tenant trigger (precedent: `sql/327`).
 *
 * The entries below are the keys that exist today. Each is written only by
 * application paths that resolve the parent inside the caller's tenant first
 * ("app-lookup"); migrating them to composite keys is a separate, later phase.
 *
 * `tests/integration/tenant-scoped-foreign-keys.integration.test.ts` reads
 * `pg_constraint` after migrating and fails when:
 * - a NEW single-column key between tenant-scoped tables is absent from this
 *   ledger (use a composite `(tenant_id, id)` key or a same-tenant trigger
 *   instead, or - for a deliberate cross-tenant reference - add an entry
 *   classified "cross-tenant-by-design" with a written reason);
 * - an entry here no longer exists in the catalog (the ledger only shrinks:
 *   delete the entry in the same change that migrates the key).
 *
 * ## Keys that already have a composite twin (Issue #1640, phase 1)
 *
 * The single-column key is dropped one release AFTER its composite twin lands
 * (sql/540-542), so these nine entries stay until that later migration deletes
 * them. The gate does not read the twin; this list is the record:
 * awcms_abac_decision_logs.tenant_user_id, awcms_engagement_source_domains.
 * tenant_domain_id, awcms_hr_attendance_corrections.workflow_instance_id,
 * awcms_news_portal_ad_placements.media_object_id,
 * awcms_omes_ai_egress_approvals.requested_by_tenant_user_id and
 * .workflow_instance_id, awcms_omes_operation_requests.workflow_instance_id,
 * awcms_visit_events.identity_id, awcms_visitor_sessions.identity_id.
 * `tests/integration/tenant-scoped-composite-fk-phase1.integration.test.ts`
 * pins the twins.
 */
export type TenantScopedForeignKeyClassification =
  "app-lookup" | "cross-tenant-by-design";

export type TenantScopedForeignKeyEntry = {
  /** `child.column -> parent(referenced_column)`. */
  key: string;
  classification: TenantScopedForeignKeyClassification;
  /** Required for "cross-tenant-by-design". */
  note?: string;
};

export const TENANT_SCOPED_FOREIGN_KEY_LEDGER: readonly TenantScopedForeignKeyEntry[] =
  [
    {
      key: "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_access_assignments.role_id -> awcms_roles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_access_assignments.tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_ad_placements.ad_id -> awcms_blog_ads(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_menu_items.menu_id -> awcms_blog_menus(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_menu_items.parent_item_id -> awcms_blog_menu_items(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_pages.parent_page_id -> awcms_blog_pages(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_post_institutions.institution_id -> awcms_blog_institutions(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_post_institutions.post_id -> awcms_blog_posts(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_post_terms.post_id -> awcms_blog_posts(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_post_terms.term_id -> awcms_blog_terms(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_blog_terms.parent_id -> awcms_blog_terms(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_comments.parent_id -> awcms_comments_comments(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_comments.thread_id -> awcms_comments_threads(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_moderation_events.comment_id -> awcms_comments_comments(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_reply_subscriptions.comment_id -> awcms_comments_comments(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_reply_subscriptions.thread_id -> awcms_comments_threads(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_comments_reports.comment_id -> awcms_comments_comments(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_delegated_access_grants.partner_tenant_id -> awcms_partners(partner_tenant_id)",
      classification: "cross-tenant-by-design",
      note: "The partner tenant is a different tenant than the row owner by definition of the delegation; the reference is the point of the table."
    },
    {
      key: "awcms_domain_event_deliveries.event_id -> awcms_domain_events(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_domain_event_deliveries.replay_of_delivery_id -> awcms_domain_event_deliveries(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_domain_event_replays.original_delivery_id -> awcms_domain_event_deliveries(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_domain_event_replays.replay_delivery_id -> awcms_domain_event_deliveries(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_email_delivery_attempts.message_id -> awcms_email_messages(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_external_identities.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_identities.profile_id -> awcms_profiles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_identity_mfa_factors.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_identity_mfa_recovery_codes.factor_id -> awcms_identity_mfa_factors(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_identity_mfa_recovery_codes.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_mfa_challenges.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_object_sync_queue.node_id -> awcms_sync_nodes(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_oidc_auth_requests.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_omes_jobs.operation_request_id -> awcms_omes_operation_requests(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_partner_managed_tenants.partner_tenant_id -> awcms_partners(partner_tenant_id)",
      classification: "cross-tenant-by-design",
      note: "The partner tenant is a different tenant than the row owner by definition of the delegation; the reference is the point of the table."
    },
    {
      // ADR-0168 S2b (sql/472): the challenge's guard trigger refuses an
      // identity of another tenant at INSERT and the row is immutable after
      // (the sql/327 precedent). It moves to a composite key with the identity
      // phase of #1640, once awcms_identities carries UNIQUE (tenant_id, id).
      key: "awcms_passkey_challenges.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_password_reset_tokens.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_profile_entity_links.profile_id -> awcms_profiles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_profile_identifiers.profile_id -> awcms_profiles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_profiles.merged_into_profile_id -> awcms_profiles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_registration_requests.created_identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_registration_requests.reviewed_by_tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_reporting_export_runs.scheduled_export_id -> awcms_reporting_scheduled_exports(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_role_permissions.role_id -> awcms_roles(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_sessions.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_sync_conflicts.node_id -> awcms_sync_nodes(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_sync_inbox.node_id -> awcms_sync_nodes(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_sync_push_batches.node_id -> awcms_sync_nodes(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_tenant_users.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_theming_preview_sessions.version_id -> awcms_theming_config_versions(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_theming_tenant_state.active_version_id -> awcms_theming_config_versions(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_visit_events.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_visitor_sessions.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_workflow_decisions.workflow_task_id -> awcms_workflow_tasks(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_workflow_instances.workflow_definition_id -> awcms_workflow_definitions(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_workflow_join_arrivals.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_workflow_task_assignments.workflow_task_id -> awcms_workflow_tasks(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_workflow_tasks.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    }
  ];
