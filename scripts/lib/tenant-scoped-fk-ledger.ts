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
 * ("app-lookup"); migrating them to composite keys is phased (#1640).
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
 * ## Keys that have a composite twin leave the ledger (Issue #1640)
 *
 * A single-column key that has a VALIDATED composite twin `(tenant_id, col) ->
 * parent (tenant_id, id)` is protected by the twin, which refuses every
 * cross-tenant row the single-column key would accept. Both gates therefore
 * stop asking for a ledger entry for it, and a leftover entry FAILS them ("the
 * ledger only shrinks"). The single-column key itself stays in the database for
 * one release after its twin lands (it is the fallback) and is dropped by a
 * later migration; dropping or un-validating a twin turns its single-column key
 * back into an unledgered unsafe key and turns the gate red.
 *
 * - Phase 1 (sql/540-542, 9 keys): awcms_abac_decision_logs.tenant_user_id,
 *   awcms_engagement_source_domains.tenant_domain_id,
 *   awcms_hr_attendance_corrections.workflow_instance_id,
 *   awcms_news_portal_ad_placements.media_object_id,
 *   awcms_omes_ai_egress_approvals.requested_by_tenant_user_id and
 *   .workflow_instance_id, awcms_omes_operation_requests.workflow_instance_id,
 *   awcms_visit_events.identity_id, awcms_visitor_sessions.identity_id.
 *   The two OMES `workflow_instance_id` keys left `ON DELETE SET NULL (col)` for
 *   NO ACTION in sql/796 (Issue #1818, ADR-0185): the workflow purge deletes
 *   instances, and a key that silently nulled the reference would hide it.
 * - Phase 2 (sql/780-782, 15 keys): every single-column key of the comments
 *   module (6) and of the blog_content module (9).
 * - Phase 3 (sql/700-702, 10 keys): sync_storage (4, every `node_id` ->
 *   awcms_sync_nodes), reporting (1, awcms_reporting_export_runs.
 *   scheduled_export_id), theming (2, awcms_theming_tenant_state.
 *   active_version_id and awcms_theming_preview_sessions.version_id) and
 *   profile_identity (3, awcms_profiles.merged_into_profile_id,
 *   awcms_profile_identifiers.profile_id, awcms_profile_entity_links.profile_id).
 * - Phase 4 (sql/703-705, 3 keys): identity_access (1,
 *   awcms_role_permissions.role_id), email (1,
 *   awcms_email_delivery_attempts.message_id) and omes (1,
 *   awcms_omes_jobs.operation_request_id, `SET NULL (col)`). The two keys of the
 *   retired legacy table `awcms_access_assignments` were left OUT on purpose
 *   and keep their entries below: that table is read-only history (ADR-0079,
 *   sql/103) and may hold rows naming another tenant's role or subject, which
 *   the backfill leaves behind (ADR-0078), so a composite key's VALIDATE would
 *   fail on a populated database until a reviewed cleanup is decided.
 * - Already twinned before #1640 (1 key, an older entry the ledger never
 *   dropped): awcms_workflow_task_assignments.workflow_task_id, twin
 *   `awcms_workflow_assignments_task_tenant_fkey (workflow_task_id, tenant_id)`.
 *
 * `tests/integration/tenant-scoped-composite-fk-phase1.integration.test.ts`,
 * `...-phase2.integration.test.ts`, `...-phase3.integration.test.ts` and
 * `...-phase4.integration.test.ts` pin the twins; what remains below (25) is the
 * identity phase (identities, sessions, mfa_*, oidc_*, password reset,
 * registration requests, tenant_users, passkey challenges, external identities,
 * `awcms_identities.profile_id`), the workflow group, the domain-events group
 * and the two retired `awcms_access_assignments` keys.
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
      key: "awcms_access_assignments.role_id -> awcms_roles(id)",
      classification: "app-lookup",
      note: "legacy rows left behind by the ADR-0078 backfill (sql/103) may name another tenant's role or subject; the table is retired read-only history and needs a reviewed cleanup of those rows before a composite key can be validated."
    },
    {
      key: "awcms_access_assignments.tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup",
      note: "legacy rows left behind by the ADR-0078 backfill (sql/103) may name another tenant's role or subject; the table is retired read-only history and needs a reviewed cleanup of those rows before a composite key can be validated."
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
      key: "awcms_external_identities.identity_id -> awcms_identities(id)",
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
      key: "awcms_oidc_auth_requests.identity_id -> awcms_identities(id)",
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
      key: "awcms_registration_requests.created_identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_registration_requests.reviewed_by_tenant_user_id -> awcms_tenant_users(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_sessions.identity_id -> awcms_identities(id)",
      classification: "app-lookup"
    },
    {
      key: "awcms_tenant_users.identity_id -> awcms_identities(id)",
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
      key: "awcms_workflow_tasks.workflow_instance_id -> awcms_workflow_instances(id)",
      classification: "app-lookup"
    }
  ];
