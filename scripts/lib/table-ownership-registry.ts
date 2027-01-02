/**
 * Table ownership registry: which module is accountable for each `awcms_*`
 * table (Issue #1747, gate G1 of the #1544 research, section 8).
 *
 * ## Why this file exists next to `modules:table-writes:check`
 *
 * That gate DERIVES a writer from literal `INSERT INTO`/`UPDATE`/`DELETE FROM`
 * statements, so it cannot name an owner for a table nobody writes literally
 * (seeded by migration, written by a trigger, a shared helper or the lifecycle
 * engine). The #1544 research listed 17 such tables. The owner decided on
 * 2026-12-06 that ownership is DECLARED per module in a registry; this is it.
 * `tests/integration/tenant-fk-catalogue.integration.test.ts` reads
 * `pg_class` and `pg_constraint` of a migrated database and fails when:
 * - a table has no owner here, or an entry names a table that no longer exists;
 * - an owner is not a registered module key (or one of the two named
 *   non-module owners below);
 * - for a table with a literal module writer, the registry disagrees with the
 *   writer (the `modules:table-writes:check` evidence is never overridden here).
 *
 * Owners are module KEYS (`ModuleDescriptor.key`), not directory names. The
 * two non-module owners reuse the literals of `modules:table-writes:check`.
 *
 * Every table is listed, global ones (no `tenant_id`) included: "who answers
 * for this table" does not depend on tenancy. A comment above an entry records
 * why the owner is what it is when no literal writer proves it.
 */
import {
  INFRASTRUCTURE_OWNER,
  TOOLING_OWNER
} from "../table-write-ownership-check";

export const TABLE_OWNERSHIP_REGISTRY: Readonly<
  Record<string, readonly string[]>
> = {
  blog_content: [
    "awcms_blog_ad_placements",
    "awcms_blog_ads",
    "awcms_blog_institutions",
    "awcms_blog_internal_tag_link_settings",
    "awcms_blog_menu_items",
    "awcms_blog_menus",
    "awcms_blog_pages",
    "awcms_blog_post_institutions",
    "awcms_blog_post_terms",
    "awcms_blog_posts",
    // declared by blog_content (dataLifecycle descriptor in its module.ts); no literal writer, rows go through the redirect admin path and the lifecycle engine
    "awcms_blog_redirects",
    "awcms_blog_revisions",
    "awcms_blog_settings",
    "awcms_blog_templates",
    "awcms_blog_terms",
    "awcms_blog_theme_settings",
    "awcms_blog_widgets",
    "awcms_news_portal_ad_placements",
    "awcms_news_portal_homepage_sections"
  ],
  booking: [
    "awcms_booking_reminder_intents",
    "awcms_booking_reservation_events",
    "awcms_booking_reservation_items",
    "awcms_booking_reservations",
    "awcms_booking_resource_allocations",
    "awcms_booking_resource_blocks",
    "awcms_booking_resource_pools",
    "awcms_booking_resource_units",
    "awcms_booking_resources",
    "awcms_booking_schedule_exceptions",
    "awcms_booking_schedules",
    "awcms_booking_service_offerings",
    "awcms_booking_settings",
    "awcms_booking_staff_assignments"
  ],
  channel_accounts: [
    "awcms_channel_account_assignments",
    "awcms_channel_account_capabilities",
    "awcms_channel_account_health",
    "awcms_channel_accounts",
    "awcms_channel_oauth_states",
    "awcms_channel_provider_apps",
    "awcms_channel_provider_connections",
    "awcms_channel_provider_risk_acknowledgements",
    "awcms_channel_secrets",
    "awcms_channel_webhook_subscription_accounts",
    "awcms_channel_webhook_subscriptions"
  ],
  comments: [
    "awcms_comments_abuse_events",
    "awcms_comments_comments",
    "awcms_comments_moderation_events",
    "awcms_comments_reply_subscriptions",
    "awcms_comments_reports",
    "awcms_comments_settings",
    "awcms_comments_threads"
  ],
  crm_follow_up: [
    "awcms_crm_follow_up_notifications",
    "awcms_crm_follow_up_rule_revisions",
    "awcms_crm_follow_up_rules",
    "awcms_crm_follow_up_settings",
    "awcms_crm_follow_up_stop_signals",
    "awcms_crm_follow_up_task_actions",
    "awcms_crm_follow_up_tasks"
  ],
  crm_leads: [
    "awcms_contact_link_evidence",
    "awcms_crm_lead_assignments",
    "awcms_crm_extension_fields",
    "awcms_crm_lead_contact_points",
    "awcms_crm_lead_contact_reveal_budgets",
    "awcms_crm_lead_conversions",
    "awcms_crm_lead_extensions",
    "awcms_crm_lead_funnel_daily",
    "awcms_crm_lead_funnel_state",
    "awcms_crm_lead_intake_rules",
    "awcms_crm_lead_merges",
    "awcms_crm_lead_milestones",
    "awcms_crm_lead_notes",
    "awcms_crm_lead_source_touches",
    "awcms_crm_lead_transitions",
    "awcms_crm_leads",
    "awcms_crm_leads_settings",
    "awcms_crm_milestone_types",
    "awcms_crm_pipeline_revisions",
    "awcms_crm_pipeline_stages",
    "awcms_crm_pipeline_transitions",
    "awcms_crm_pipelines"
  ],
  data_lifecycle: [
    "awcms_data_lifecycle_archive_manifests",
    "awcms_data_lifecycle_cursors",
    // written only by the SECURITY DEFINER functions of sql/1190 and sql/1192, called by the erasure jobs and the approval
    "awcms_data_lifecycle_erasure_notices",
    "awcms_data_lifecycle_legal_holds",
    "awcms_data_lifecycle_runs",
    "awcms_executed_erasures",
    "awcms_processing_restrictions",
    "awcms_subject_requests"
  ],
  domain_event_runtime: [
    "awcms_domain_event_activity_daily",
    "awcms_domain_event_consumer_effects",
    "awcms_domain_event_consumer_state",
    "awcms_domain_event_deliveries",
    "awcms_domain_event_replays",
    "awcms_domain_events",
    "awcms_idempotency_keys"
  ],
  email: [
    "awcms_email_delivery_attempts",
    "awcms_email_messages",
    "awcms_email_provider_events",
    "awcms_email_sender_dns_evidence",
    "awcms_email_sender_policies",
    "awcms_email_suppression_list",
    "awcms_email_templates",
    "awcms_email_test_recipients",
    // allow-list seeded by sql/410 (no runtime writer); the email module consumes it to bound the worker categories
    "awcms_email_worker_categories"
  ],
  form_drafts: ["awcms_form_drafts"],
  hr_commission: [
    "awcms_hr_commission_accruals",
    "awcms_hr_commission_intake_settings",
    "awcms_hr_commission_intents",
    "awcms_hr_commission_restriction_holds",
    "awcms_hr_commission_rules",
    // state-transition log of the commission accrual ledger (sql/188), written by the hr_commission accrual ledger code
    "awcms_hr_commission_transitions"
  ],
  hr_payroll: [
    "awcms_hr_compensation",
    "awcms_hr_pay_calculation_settings",
    "awcms_hr_pay_rule_set_retirements",
    "awcms_hr_pay_rule_sets",
    "awcms_hr_pay_rule_versions",
    "awcms_hr_payout_accounts",
    "awcms_hr_payroll_deduction_types",
    "awcms_hr_payroll_periods",
    "awcms_hr_payroll_recovery_approvals",
    "awcms_hr_payroll_rule_publications",
    "awcms_hr_payroll_rule_run_decisions",
    "awcms_hr_payroll_run_calculations",
    "awcms_hr_payroll_run_events",
    "awcms_hr_payroll_run_findings",
    "awcms_hr_payroll_run_lines",
    "awcms_hr_payroll_runs",
    "awcms_hr_payroll_settings",
    "awcms_hr_payslip_notes",
    "awcms_hr_payslips"
  ],
  hr_workforce: [
    "awcms_hr_attendance_corrections",
    "awcms_hr_attendance_events",
    "awcms_hr_attendance_location_evidence",
    "awcms_hr_employment_terms",
    "awcms_hr_employments",
    "awcms_hr_geofences",
    "awcms_hr_geolocation_notice_acknowledgements",
    "awcms_hr_geolocation_notices",
    "awcms_hr_geolocation_settings",
    "awcms_hr_shift_assignments",
    "awcms_hr_shift_templates",
    "awcms_hr_workforce_group_aggregates",
    "awcms_hr_workforce_settings"
  ],
  identity_access: [
    "awcms_abac_decision_logs",
    "awcms_abac_policies",
    // written only by the SECURITY DEFINER trigger function awcms_abac_policy_version_bump (sql/432), which fires on awcms_abac_policies, a table identity_access writes
    "awcms_abac_policy_versions",
    // role assignment is identity_access RBAC; the only other literal writer is the tenant_admin setup wizard (a documented exception in modules:table-writes:check)
    "awcms_access_assignments",
    "awcms_access_policies",
    "awcms_access_policy_events",
    "awcms_auth_providers",
    // BFF client registry of the session handoff (sql/088), administered through identity_access session-handoff-directory
    "awcms_bff_clients",
    "awcms_business_scope_assignment_events",
    "awcms_business_scope_assignments",
    "awcms_delegated_access_grants",
    // entitlement catalogue (sql/109, sql/111), seeded by migration and backfilled by the identity_access entitlement-backfill-job
    "awcms_entitlements",
    "awcms_external_identities",
    "awcms_identities",
    // MFA factors (sql/024), written through src/lib/auth/totp.ts helpers on behalf of identity_access (ADR-0087)
    "awcms_identity_mfa_factors",
    // MFA recovery codes (sql/024), same writer path as awcms_identity_mfa_factors
    "awcms_identity_mfa_recovery_codes",
    "awcms_invitation_policies",
    "awcms_invitations",
    "awcms_machine_credentials",
    "awcms_mfa_challenges",
    "awcms_oidc_auth_requests",
    "awcms_partner_managed_tenants",
    "awcms_partners",
    "awcms_passkey_challenges",
    "awcms_password_reset_tokens",
    // global permission catalogue seeded only by migrations (each module seeds its own rows); RBAC is identity_access and awcms_role_permissions points at it
    "awcms_permissions",
    // plan-to-entitlement mapping (sql/111), seeded by migration, read by identity_access auth-context
    "awcms_plan_entitlements",
    // plan catalogue (sql/109, sql/111), seeded by migration, read by identity_access auth-context
    "awcms_plans",
    "awcms_principal_mfa_factors",
    "awcms_principal_mfa_recovery_codes",
    // passkey credentials of a principal (sql/472), declared in identity_access module.ts
    "awcms_principal_passkeys",
    "awcms_principal_preferences",
    "awcms_principals",
    // written by src/lib/security/public-form-challenge-ledger.ts, but the lifecycle descriptor and the contract live in identity_access module.ts
    "awcms_public_form_challenge_burns",
    "awcms_registration_requests",
    "awcms_role_permissions",
    "awcms_roles",
    "awcms_session_handoff_codes",
    "awcms_sessions",
    "awcms_sod_conflict_evaluations",
    "awcms_sod_conflict_exceptions",
    "awcms_tenant_auth_policies",
    "awcms_tenant_entitlements",
    "awcms_tenant_mfa_policies",
    "awcms_tenant_subscriptions",
    "awcms_tenant_users",
    "awcms_user_group_members",
    "awcms_user_groups"
  ],
  idn_admin_regions: ["awcms_idn_admin_regions", "awcms_idn_region_datasets"],
  inventory: [
    "awcms_inventory_balances",
    "awcms_inventory_locations",
    "awcms_inventory_low_stock_signals",
    "awcms_inventory_movements",
    // written by the two SECURITY DEFINER functions of sql/950 (inventory:balances:reconcile); no literal TypeScript writer
    "awcms_inventory_reconciliation_verdicts",
    "awcms_inventory_settings"
  ],
  logging: ["awcms_audit_events", "awcms_sensitive_read_windows"],
  media_library: [
    "awcms_media_library_tenant_state",
    "awcms_news_media_objects",
    // written by the media_library purge (`application/media-registry-purge.ts`, sql/870); only a root key to awcms_tenants, so no composite key is owed
    "awcms_news_media_purge_tombstones"
  ],
  module_management: [
    "awcms_module_dependencies",
    "awcms_module_health_checks",
    "awcms_module_jobs",
    "awcms_module_navigation",
    "awcms_module_settings",
    "awcms_modules",
    "awcms_sidebar_menu_items",
    "awcms_sidebar_menu_types",
    "awcms_tenant_modules"
  ],
  newsletter: ["awcms_newsletter_subscribers"],
  omes_control: [
    "awcms_omes_ai_egress_approvals",
    "awcms_omes_ai_privacy_posture",
    "awcms_omes_audit_projections",
    "awcms_omes_backup_snapshots",
    "awcms_omes_deployments",
    "awcms_omes_enrollments",
    "awcms_omes_health_snapshots",
    "awcms_omes_hermes_orchestration_events",
    "awcms_omes_hermes_orchestration_trees",
    "awcms_omes_jobs",
    "awcms_omes_operation_requests",
    "awcms_omes_repository_progress",
    "awcms_omes_repository_progress_config",
    "awcms_omes_servers",
    "awcms_omes_worker_nonces",
    "awcms_omes_worker_results"
  ],
  omnichannel_inbox: [
    "awcms_inbox_activity",
    "awcms_inbox_conversation_tags",
    "awcms_inbox_conversations",
    "awcms_inbox_notes",
    "awcms_inbox_sla_policies",
    "awcms_inbox_sla_summaries",
    "awcms_inbox_tags",
    // seeded by migration only (sql/1520); no literal writer
    "awcms_inbox_worker_reply_sources"
  ],
  procurement: [
    "awcms_procurement_document_events",
    "awcms_procurement_document_lines",
    "awcms_procurement_document_movements",
    "awcms_procurement_documents",
    "awcms_procurement_settings",
    "awcms_procurement_supplier_identifiers",
    "awcms_procurement_supplier_labels",
    "awcms_procurement_suppliers"
  ],
  profile_identity: [
    // profile-to-entity link (sql/003), resolved by the profile_identity identifier-directory
    "awcms_profile_entity_links",
    "awcms_profile_identifiers",
    "awcms_profiles"
  ],
  push_delivery: [
    "awcms_push_delivery_attempts",
    "awcms_push_messages",
    "awcms_push_subscriptions"
  ],
  reporting: [
    "awcms_reporting_export_runs",
    "awcms_reporting_projection_cursors",
    "awcms_reporting_projection_metrics",
    "awcms_reporting_projection_state",
    "awcms_reporting_rebuild_runs",
    "awcms_reporting_reconciliation_runs",
    "awcms_reporting_scheduled_exports"
  ],
  seo_distribution: [
    "awcms_seo_not_found_observations",
    "awcms_seo_redirect_settings",
    "awcms_seo_redirects",
    "awcms_seo_tenant_settings"
  ],
  site_profile: ["awcms_site_profile"],
  site_search: [
    "awcms_site_search_documents",
    "awcms_site_search_index_failures",
    "awcms_site_search_index_runs",
    "awcms_site_search_query_log",
    "awcms_site_search_settings"
  ],
  social_publishing: [
    "awcms_social_publications",
    "awcms_social_publish_attempts",
    "awcms_social_publish_jobs",
    "awcms_social_publish_rules",
    "awcms_social_publishing_settings"
  ],
  sync_storage: [
    "awcms_object_sync_queue",
    "awcms_sync_aggregate_versions",
    "awcms_sync_conflicts",
    "awcms_sync_inbox",
    // sql/1560 (ADR-0200): no literal writer until keys can be issued
    "awcms_sync_node_keys",
    "awcms_sync_node_nonces",
    "awcms_sync_nodes",
    "awcms_sync_push_batches"
  ],
  tax: ["awcms_tax_rule_versions", "awcms_tax_snapshots"],
  telegram_delivery: [
    "awcms_telegram_bindings",
    "awcms_telegram_delivery_attempts",
    "awcms_telegram_link_codes",
    "awcms_telegram_messages",
    "awcms_telegram_settings"
  ],
  telegram_engagement: [
    "awcms_telegram_engagement_consents",
    "awcms_telegram_engagement_contacts",
    "awcms_telegram_engagement_endpoints",
    "awcms_telegram_engagement_inbound",
    "awcms_telegram_engagement_messages"
  ],
  tenant_admin: [
    "awcms_offices",
    "awcms_setup_state",
    "awcms_tenant_settings",
    "awcms_tenant_status_transitions",
    "awcms_tenants"
  ],
  tenant_domain: ["awcms_tenant_domains"],
  theming: [
    "awcms_theming_config_versions",
    "awcms_theming_preview_sessions",
    "awcms_theming_tenant_state"
  ],
  visitor_analytics: [
    "awcms_visit_events",
    "awcms_visitor_daily_rollups",
    "awcms_visitor_sessions"
  ],
  website_engagement: [
    "awcms_engagement_source_domains",
    "awcms_engagement_sources",
    "awcms_engagement_submissions"
  ],
  whatsapp_delivery: [
    "awcms_whatsapp_consents",
    "awcms_whatsapp_delivery_attempts",
    "awcms_whatsapp_media_requests",
    "awcms_whatsapp_messages",
    "awcms_whatsapp_meta_sender_signals",
    "awcms_whatsapp_meta_template_identities",
    "awcms_whatsapp_meta_templates",
    "awcms_whatsapp_sender_policies",
    "awcms_whatsapp_service_windows",
    "awcms_whatsapp_suppressions",
    "awcms_whatsapp_webhook_receipts"
  ],
  workflow: [
    "awcms_workflow_decisions",
    "awcms_workflow_definitions",
    "awcms_workflow_delegations",
    "awcms_workflow_instances",
    "awcms_workflow_join_arrivals",
    // written only by the purge definer function of Issue #1818 (ADR-0185, sql/757, owner role from S2); append-only, and only a root key to awcms_tenants, so no composite key is owed
    "awcms_workflow_purge_tombstones",
    // global, written only by migrations (sql/756); no application role holds a privilege on it
    "awcms_workflow_resource_retention",
    "awcms_workflow_task_assignments",
    "awcms_workflow_tasks"
  ],
  [TOOLING_OWNER]: [
    // written only by the migration runner; tooling, not a module table
    "awcms_schema_migrations"
  ],
  [INFRASTRUCTURE_OWNER]: [
    // purge queue owned by src/lib/edge-cache/purge-queue.ts; infrastructure with no module (ADR-0076 infrastructure lifecycle descriptor)
    "awcms_edge_cache_purges"
  ]
};

/** Table to owner, flattened. The gate's unit test rejects a table listed twice. */
export const TABLE_OWNERS: ReadonlyMap<string, string> = new Map(
  Object.entries(TABLE_OWNERSHIP_REGISTRY).flatMap(([owner, tables]) =>
    tables.map((table): [string, string] => [table, owner])
  )
);
