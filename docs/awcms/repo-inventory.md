# AWCMS Repository Inventory (generated)

> **GENERATED BLOCK — jangan edit tabel di bawah penanda secara manual.** Tabel
> di antara `<!-- BEGIN GENERATED: repo-inventory -->

### Summary

| Aspect                              | Value |
| ----------------------------------- | ----- |
| Registered modules                  | 41    |
| Migrations                          | 546   |
| `awcms_*` tables                    | 331   |
| Tables with `FORCE` RLS             | 308   |
| RLS-free tables (global, by design) | 23    |
| Test files                          | 1596  |
| Route files                         | 813   |
| ADR                                 | 424   |

### Modules

| Key                    | Version | Status       | Type   | Core | Dependencies                                                                                                                   |
| ---------------------- | ------- | ------------ | ------ | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| `logging`              | 1.0.0   | active       | —      | no   | `tenant_admin`                                                                                                                 |
| `tenant_admin`         | 1.0.0   | active       | —      | no   | —                                                                                                                              |
| `profile_identity`     | 1.0.0   | active       | —      | no   | `tenant_admin`                                                                                                                 |
| `identity_access`      | 1.0.0   | active       | —      | no   | `tenant_admin`, `profile_identity`                                                                                             |
| `module_management`    | 0.1.0   | active       | system | yes  | `tenant_admin`, `identity_access`                                                                                              |
| `domain_event_runtime` | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`                                                                                   |
| `sync_storage`         | 1.0.0   | active       | system | no   | `tenant_admin`                                                                                                                 |
| `workflow`             | 2.0.0   | active       | system | no   | `tenant_admin`, `identity_access`, `domain_event_runtime`                                                                      |
| `email`                | 0.6.0   | active       | —      | no   | `tenant_admin`, `profile_identity`, `identity_access`                                                                          |
| `reporting`            | 1.2.0   | active       | —      | no   | `tenant_admin`, `identity_access`, `sync_storage`, `email`, `domain_event_runtime`                                             |
| `theming`              | 1.0.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`                                                                         |
| `media_library`        | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`                                                                                              |
| `blog_content`         | 0.12.0  | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`, `logging`                                                              |
| `tenant_domain`        | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`                                                                                              |
| `visitor_analytics`    | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`, `data_lifecycle`, `module_management`                                            |
| `data_lifecycle`       | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`                                                                                   |
| `seo_distribution`     | 0.2.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`                                                                         |
| `form_drafts`          | 0.1.0   | active       | system | no   | `identity_access`                                                                                                              |
| `site_search`          | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`                                                                         |
| `newsletter`           | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`, `email`, `tenant_domain`, `profile_identity`                           |
| `site_profile`         | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `media_library`, `seo_distribution`                                                         |
| `tax`                  | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`, `domain_event_runtime`, `reporting`, `logging`                         |
| `comments`             | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `module_management`, `profile_identity`, `domain_event_runtime`                             |
| `idn_admin_regions`    | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`                                                                                              |
| `push_delivery`        | 0.1.0   | active       | —      | no   | `tenant_admin`, `logging`                                                                                                      |
| `omes_control`         | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `domain_event_runtime`                                                                      |
| `inventory`            | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `logging`, `domain_event_runtime`, `reporting`                                              |
| `procurement`          | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `profile_identity`, `logging`, `domain_event_runtime`, `reporting`, `inventory`             |
| `hr_workforce`         | 0.2.0   | active       | domain | no   | `tenant_admin`, `profile_identity`, `domain_event_runtime`                                                                     |
| `whatsapp_delivery`    | 0.1.0   | active       | system | no   | `tenant_admin`, `profile_identity`, `logging`, `domain_event_runtime`                                                          |
| `booking`              | 0.3.0   | active       | —      | no   | `tenant_admin`, `identity_access`, `logging`, `domain_event_runtime`                                                           |
| `hr_commission`        | 0.7.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `hr_workforce`, `domain_event_runtime`                                                      |
| `hr_payroll`           | 0.8.0   | experimental | domain | no   | `tenant_admin`, `identity_access`, `hr_workforce`                                                                              |
| `telegram_delivery`    | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`                                                                                   |
| `channel_accounts`     | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`                                                                                   |
| `website_engagement`   | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`, `module_management`, `tenant_domain`, `domain_event_runtime`, `profile_identity` |
| `social_publishing`    | 0.1.0   | experimental | system | no   | `tenant_admin`, `identity_access`, `logging`, `domain_event_runtime`                                                           |
| `crm_leads`            | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `logging`, `module_management`, `domain_event_runtime`, `profile_identity`                  |
| `telegram_engagement`  | 0.1.0   | experimental | system | no   | `tenant_admin`, `identity_access`, `logging`, `module_management`, `domain_event_runtime`, `channel_accounts`                  |
| `crm_follow_up`        | 0.1.0   | active       | domain | no   | `tenant_admin`, `identity_access`, `logging`, `module_management`, `domain_event_runtime`, `crm_leads`                         |
| `omnichannel_inbox`    | 0.1.0   | active       | system | no   | `tenant_admin`, `identity_access`, `logging`, `module_management`, `domain_event_runtime`, `channel_accounts`                  |

### Migrations

| #   | File                                                                      |
| --- | ------------------------------------------------------------------------- |
| 1   | `sql/001_awcms_foundation_schema.sql`                                     |
| 2   | `sql/002_awcms_tenant_office_schema.sql`                                  |
| 3   | `sql/003_awcms_central_profile_schema.sql`                                |
| 4   | `sql/004_awcms_identity_login_schema.sql`                                 |
| 5   | `sql/005_awcms_abac_access_control_schema.sql`                            |
| 6   | `sql/006_awcms_setup_wizard_schema.sql`                                   |
| 7   | `sql/007_awcms_audit_logging_schema.sql`                                  |
| 8   | `sql/008_awcms_module_management_schema.sql`                              |
| 9   | `sql/009_awcms_domain_event_runtime_schema.sql`                           |
| 10  | `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`                      |
| 11  | `sql/011_awcms_sync_storage_conflict_schema.sql`                          |
| 12  | `sql/012_awcms_object_sync_queue_schema.sql`                              |
| 13  | `sql/013_awcms_workflow_approval_schema.sql`                              |
| 14  | `sql/014_awcms_email_schema.sql`                                          |
| 15  | `sql/015_awcms_reporting_projections_schema.sql`                          |
| 16  | `sql/016_awcms_reporting_permissions.sql`                                 |
| 17  | `sql/017_awcms_enforce_rls_force.sql`                                     |
| 18  | `sql/018_awcms_workflow_concurrency.sql`                                  |
| 19  | `sql/019_awcms_db_role_separation.sql`                                    |
| 20  | `sql/020_awcms_offices_tenant_scoped_fk.sql`                              |
| 21  | `sql/021_awcms_db_role_grants_narrow.sql`                                 |
| 22  | `sql/022_awcms_db_worker_setup_roles.sql`                                 |
| 23  | `sql/023_awcms_seed_office_management_delete_permission.sql`              |
| 24  | `sql/024_awcms_mfa_totp_schema.sql`                                       |
| 25  | `sql/025_awcms_oidc_sso_schema.sql`                                       |
| 26  | `sql/026_awcms_seed_sso_permissions.sql`                                  |
| 27  | `sql/027_awcms_business_scope_assignments_schema.sql`                     |
| 28  | `sql/028_awcms_business_scope_permissions.sql`                            |
| 29  | `sql/029_awcms_sod_schema.sql`                                            |
| 30  | `sql/030_awcms_sod_permissions.sql`                                       |
| 31  | `sql/031_awcms_abac_policy_dsl_schema.sql`                                |
| 32  | `sql/032_awcms_abac_policy_admin_permissions.sql`                         |
| 33  | `sql/033_awcms_theming_config_schema.sql`                                 |
| 34  | `sql/034_awcms_theming_permissions.sql`                                   |
| 35  | `sql/035_awcms_blog_content_schema.sql`                                   |
| 36  | `sql/036_awcms_blog_content_permissions.sql`                              |
| 37  | `sql/037_awcms_blog_content_presentation_schema.sql`                      |
| 38  | `sql/038_awcms_blog_content_presentation_permissions.sql`                 |
| 39  | `sql/039_awcms_blog_content_internal_tag_links_schema.sql`                |
| 40  | `sql/040_awcms_blog_content_internal_tag_links_permissions.sql`           |
| 41  | `sql/041_awcms_news_media_object_registry_schema.sql`                     |
| 42  | `sql/042_awcms_news_media_permissions.sql`                                |
| 43  | `sql/043_awcms_news_portal_tenant_state_schema.sql`                       |
| 44  | `sql/044_awcms_news_portal_homepage_sections_schema.sql`                  |
| 45  | `sql/045_awcms_news_portal_ad_placements_schema.sql`                      |
| 46  | `sql/046_awcms_tenant_domain_schema.sql`                                  |
| 47  | `sql/047_awcms_tenant_domain_permissions.sql`                             |
| 48  | `sql/048_awcms_tenant_domain_lookup_function.sql`                         |
| 49  | `sql/049_awcms_visitor_analytics_permissions.sql`                         |
| 50  | `sql/050_awcms_visitor_analytics_schema.sql`                              |
| 51  | `sql/051_awcms_visitor_analytics_session_lookup_index.sql`                |
| 52  | `sql/052_awcms_media_library_permission_ownership.sql`                    |
| 53  | `sql/053_awcms_media_library_tenant_state_schema.sql`                     |
| 54  | `sql/054_awcms_media_library_enforcement_permissions.sql`                 |
| 55  | `sql/055_awcms_data_lifecycle_schema.sql`                                 |
| 56  | `sql/056_awcms_data_lifecycle_permissions.sql`                            |
| 57  | `sql/057_awcms_seo_distribution_config_schema.sql`                        |
| 58  | `sql/058_awcms_seo_distribution_config_permissions.sql`                   |
| 59  | `sql/059_awcms_seo_distribution_feed_config_schema.sql`                   |
| 60  | `sql/060_awcms_seo_distribution_redirect_schema.sql`                      |
| 61  | `sql/061_awcms_seo_distribution_redirect_permissions.sql`                 |
| 62  | `sql/062_awcms_form_drafts_schema.sql`                                    |
| 63  | `sql/063_awcms_form_drafts_permissions.sql`                               |
| 64  | `sql/064_awcms_site_search_schema.sql`                                    |
| 65  | `sql/065_awcms_site_search_permissions.sql`                               |
| 66  | `sql/066_awcms_comments_schema.sql`                                       |
| 67  | `sql/067_awcms_comments_permissions.sql`                                  |
| 68  | `sql/068_awcms_edge_cache_purge_queue.sql`                                |
| 69  | `sql/069_awcms_tenant_domains_worker_read.sql`                            |
| 70  | `sql/070_awcms_edge_cache_purges_tenant_guc_fix.sql`                      |
| 71  | `sql/071_awcms_sidebar_menu_schema.sql`                                   |
| 72  | `sql/072_awcms_sidebar_menu_permissions.sql`                              |
| 73  | `sql/073_awcms_identity_password_reset_schema.sql`                        |
| 74  | `sql/074_awcms_identity_self_registration_schema.sql`                     |
| 75  | `sql/075_awcms_identity_self_registration_permissions.sql`                |
| 76  | `sql/076_awcms_blog_content_absorbs_news_portal_permissions.sql`          |
| 77  | `sql/077_awcms_drop_inert_news_portal_tenant_state.sql`                   |
| 78  | `sql/078_awcms_ad_placement_targeting.sql`                                |
| 79  | `sql/079_awcms_legacy_ad_ingest_provenance.sql`                           |
| 80  | `sql/080_awcms_idn_admin_regions_schema.sql`                              |
| 81  | `sql/081_awcms_idn_admin_regions_permissions.sql`                         |
| 82  | `sql/082_awcms_identity_machine_credentials_schema.sql`                   |
| 83  | `sql/083_awcms_identity_machine_credentials_permissions.sql`              |
| 84  | `sql/084_awcms_idn_admin_regions_revoke_lifecycle_permissions.sql`        |
| 85  | `sql/085_awcms_platform_scoped_permissions.sql`                           |
| 86  | `sql/086_awcms_tenant_provisioning_permissions.sql`                       |
| 87  | `sql/087_awcms_media_library_revoke_attach_detach_permissions.sql`        |
| 88  | `sql/088_awcms_session_handoff_schema.sql`                                |
| 89  | `sql/089_awcms_blog_content_revoke_seo_export_permissions.sql`            |
| 90  | `sql/090_awcms_foreign_key_indexes.sql`                                   |
| 91  | `sql/091_awcms_abac_decision_log_retention.sql`                           |
| 92  | `sql/092_awcms_tenant_lifecycle.sql`                                      |
| 93  | `sql/093_awcms_push_delivery_schema.sql`                                  |
| 94  | `sql/094_awcms_push_delivery_permissions.sql`                             |
| 95  | `sql/095_awcms_email_retention.sql`                                       |
| 96  | `sql/096_awcms_object_sync_queue_retention.sql`                           |
| 97  | `sql/097_awcms_domain_event_deliveries_retention.sql`                     |
| 98  | `sql/098_awcms_sync_outbox_not_connected_comment.sql`                     |
| 99  | `sql/099_awcms_sync_outbox_retire.sql`                                    |
| 100 | `sql/100_awcms_session_fingerprint.sql`                                   |
| 101 | `sql/101_awcms_identity_user_sessions_permissions.sql`                    |
| 102 | `sql/102_awcms_access_policies_schema.sql`                                |
| 103 | `sql/103_awcms_access_assignments_backfill_retire.sql`                    |
| 104 | `sql/104_awcms_user_groups_schema.sql`                                    |
| 105 | `sql/105_awcms_user_groups_permissions.sql`                               |
| 106 | `sql/106_awcms_identity_invitations_schema.sql`                           |
| 107 | `sql/107_awcms_identity_invitation_permissions.sql`                       |
| 108 | `sql/108_awcms_identity_invitations_worker_grants.sql`                    |
| 109 | `sql/109_awcms_entitlement_schema.sql`                                    |
| 110 | `sql/110_awcms_subscription_lifecycle_worker_grants.sql`                  |
| 111 | `sql/111_awcms_entitlement_catalogue_and_subscriptions.sql`               |
| 112 | `sql/112_awcms_principals.sql`                                            |
| 113 | `sql/113_awcms_principal_lockout.sql`                                     |
| 114 | `sql/114_awcms_principal_mfa.sql`                                         |
| 115 | `sql/115_awcms_tenant_selection.sql`                                      |
| 116 | `sql/116_awcms_partners.sql`                                              |
| 117 | `sql/117_awcms_delegated_access.sql`                                      |
| 118 | `sql/118_awcms_two_sided_attribution.sql`                                 |
| 119 | `sql/119_awcms_partner_surface.sql`                                       |
| 120 | `sql/120_awcms_grant_outlives_engagement.sql`                             |
| 121 | `sql/121_awcms_machine_credential_write_class.sql`                        |
| 122 | `sql/122_awcms_identity_machine_credential_write_permissions.sql`         |
| 123 | `sql/123_awcms_partner_registry_permissions.sql`                          |
| 124 | `sql/124_awcms_partner_suspension.sql`                                    |
| 125 | `sql/125_awcms_subject_requests.sql`                                      |
| 126 | `sql/126_awcms_subject_request_permissions.sql`                           |
| 127 | `sql/127_awcms_worker_on_conflict_select_grants.sql`                      |
| 128 | `sql/128_awcms_principal_preferences.sql`                                 |
| 129 | `sql/129_awcms_worker_lifecycle_purge_grants.sql`                         |
| 130 | `sql/130_awcms_principal_time_zone.sql`                                   |
| 131 | `sql/131_awcms_blog_content_classification_dimensions.sql`                |
| 132 | `sql/132_awcms_blog_content_institution_permissions.sql`                  |
| 133 | `sql/133_awcms_blog_content_scheduled_unpublish.sql`                      |
| 134 | `sql/134_awcms_blog_portable_text_body.sql`                               |
| 135 | `sql/135_awcms_site_profile_schema.sql`                                   |
| 136 | `sql/136_awcms_blog_pages_worker_select.sql`                              |
| 137 | `sql/137_awcms_media_rights_metadata.sql`                                 |
| 138 | `sql/138_awcms_blog_legacy_provenance.sql`                                |
| 139 | `sql/139_awcms_newsletter_schema.sql`                                     |
| 140 | `sql/140_awcms_site_search_term_facets.sql`                               |
| 141 | `sql/141_awcms_repair_jsonb_string_bodies.sql`                            |
| 142 | `sql/142_awcms_delegated_access_expiry_sweep.sql`                         |
| 143 | `sql/143_awcms_blog_list_ordering_indexes.sql`                            |
| 144 | `sql/144_awcms_credential_epoch.sql`                                      |
| 145 | `sql/145_awcms_subject_actor_indexes.sql`                                 |
| 146 | `sql/146_awcms_identity_public_byline.sql`                                |
| 147 | `sql/147_awcms_blog_pages_drop_legacy_provenance.sql`                     |
| 148 | `sql/148_awcms_permission_description_resync.sql`                         |
| 149 | `sql/149_awcms_idn_admin_regions_rejection_reason.sql`                    |
| 150 | `sql/150_awcms_idn_admin_regions_dataset_diff_indexes.sql`                |
| 151 | `sql/151_awcms_ad_placement_content_class.sql`                            |
| 152 | `sql/152_awcms_media_rights_adjudication_permission.sql`                  |
| 153 | `sql/153_awcms_blog_institution_logo.sql`                                 |
| 154 | `sql/154_awcms_omes_control_schema.sql`                                   |
| 155 | `sql/155_awcms_omes_control_permissions.sql`                              |
| 156 | `sql/156_awcms_omes_control_worker_grant_narrow.sql`                      |
| 157 | `sql/157_awcms_omes_control_operation_workflow_link.sql`                  |
| 158 | `sql/158_awcms_omes_control_enrollment_challenges.sql`                    |
| 159 | `sql/159_awcms_omes_control_worker_ingestion.sql`                         |
| 160 | `sql/160_awcms_omes_ai_privacy_schema.sql`                                |
| 161 | `sql/161_awcms_omes_ai_privacy_permissions.sql`                           |
| 162 | `sql/162_awcms_omes_worker_results_job_id_optional.sql`                   |
| 163 | `sql/163_awcms_omes_hermes_orchestration_schema.sql`                      |
| 164 | `sql/164_awcms_omes_hermes_orchestration_permissions.sql`                 |
| 165 | `sql/165_awcms_omes_architecture_permissions.sql`                         |
| 166 | `sql/166_awcms_omes_repository_progress_schema.sql`                       |
| 167 | `sql/167_awcms_omes_repository_progress_permissions.sql`                  |
| 168 | `sql/168_awcms_omes_mission_control_replay_indexes.sql`                   |
| 169 | `sql/169_awcms_inventory_schema.sql`                                      |
| 170 | `sql/170_awcms_inventory_permissions.sql`                                 |
| 171 | `sql/171_awcms_tax_rule_versions_schema.sql`                              |
| 172 | `sql/172_awcms_tax_snapshots_schema.sql`                                  |
| 173 | `sql/173_awcms_tax_permissions.sql`                                       |
| 174 | `sql/174_awcms_procurement_schema.sql`                                    |
| 175 | `sql/175_awcms_procurement_permissions.sql`                               |
| 176 | `sql/176_awcms_hr_workforce_schema.sql`                                   |
| 177 | `sql/177_awcms_hr_workforce_permissions.sql`                              |
| 178 | `sql/178_awcms_whatsapp_delivery_schema.sql`                              |
| 179 | `sql/179_awcms_whatsapp_delivery_permissions.sql`                         |
| 180 | `sql/180_awcms_booking_schema.sql`                                        |
| 181 | `sql/181_awcms_booking_permissions.sql`                                   |
| 182 | `sql/182_awcms_hr_commission_rules_schema.sql`                            |
| 183 | `sql/183_awcms_hr_commission_permissions.sql`                             |
| 184 | `sql/184_awcms_hr_shifts_schema.sql`                                      |
| 185 | `sql/185_awcms_hr_shifts_permissions.sql`                                 |
| 186 | `sql/186_awcms_booking_availability.sql`                                  |
| 187 | `sql/187_awcms_hr_commission_rules_backdated.sql`                         |
| 188 | `sql/188_awcms_hr_commission_accruals_schema.sql`                         |
| 189 | `sql/189_awcms_hr_commission_accrual_permissions.sql`                     |
| 190 | `sql/190_awcms_app_worker_transaction_timeouts.sql`                       |
| 191 | `sql/191_awcms_reporting_export_retention.sql`                            |
| 192 | `sql/192_awcms_reporting_export_runs_expiry_guard.sql`                    |
| 193 | `sql/198_awcms_hr_attendance_schema.sql`                                  |
| 194 | `sql/199_awcms_hr_attendance_permissions.sql`                             |
| 195 | `sql/200_awcms_booking_hold_expiry_sweep.sql`                             |
| 196 | `sql/201_awcms_procurement_documents_finalised_idx.sql`                   |
| 197 | `sql/204_awcms_booking_stay_blocks.sql`                                   |
| 198 | `sql/208_awcms_booking_reschedule_lineage.sql`                            |
| 199 | `sql/209_awcms_booking_expiry_event_facts.sql`                            |
| 200 | `sql/216_awcms_telegram_delivery_schema.sql`                              |
| 201 | `sql/217_awcms_telegram_delivery_bootstrap.sql`                           |
| 202 | `sql/218_awcms_telegram_delivery_permissions.sql`                         |
| 203 | `sql/224_awcms_sensitive_read_windows.sql`                                |
| 204 | `sql/228_awcms_hr_employment_link_guard.sql`                              |
| 205 | `sql/236_awcms_hr_commission_beneficiary_snapshot.sql`                    |
| 206 | `sql/237_awcms_hr_commission_sod_fail_closed.sql`                         |
| 207 | `sql/240_awcms_booking_block_unit_coverage.sql`                           |
| 208 | `sql/241_awcms_booking_block_release_one_timestamp.sql`                   |
| 209 | `sql/244_awcms_booking_reporting_facts.sql`                               |
| 210 | `sql/252_awcms_workflow_approval_immutability.sql`                        |
| 211 | `sql/256_awcms_idempotency_actor_scope.sql`                               |
| 212 | `sql/260_awcms_mfa_pending_factor_binding.sql`                            |
| 213 | `sql/261_awcms_principal_other_tenant_identity.sql`                       |
| 214 | `sql/262_awcms_mfa_enrollment_grant_origin.sql`                           |
| 215 | `sql/276_awcms_idempotency_keys_worker_purge_grant.sql`                   |
| 216 | `sql/280_awcms_hr_attendance_settle_worker_grants.sql`                    |
| 217 | `sql/281_awcms_hr_attendance_correction_decider_nullable.sql`             |
| 218 | `sql/284_awcms_booking_reminder_intents.sql`                              |
| 219 | `sql/285_awcms_booking_reminder_functions.sql`                            |
| 220 | `sql/288_awcms_telegram_binding_pin_proof.sql`                            |
| 221 | `sql/296_awcms_trigger_function_search_path_pin.sql`                      |
| 222 | `sql/300_awcms_procurement_approval_binding.sql`                          |
| 223 | `sql/301_awcms_workflow_engine_binding.sql`                               |
| 224 | `sql/302_awcms_hr_attendance_notice_worker_grants.sql`                    |
| 225 | `sql/303_awcms_lifecycle_delegated_count_functions.sql`                   |
| 226 | `sql/304_awcms_worker_credential_column_revoke.sql`                       |
| 227 | `sql/305_awcms_booking_staff_assignments.sql`                             |
| 228 | `sql/306_awcms_hr_geolocation_evidence.sql`                               |
| 229 | `sql/308_awcms_hr_workforce_metrics_permissions.sql`                      |
| 230 | `sql/310_awcms_setup_role_credential_column_revoke.sql`                   |
| 231 | `sql/311_awcms_payroll_boundary_markers.sql`                              |
| 232 | `sql/313_awcms_hr_self_service_permissions.sql`                           |
| 233 | `sql/314_awcms_push_subscription_auth_secret_ciphertext.sql`              |
| 234 | `sql/315_awcms_push_messages_recipient.sql`                               |
| 235 | `sql/316_awcms_hr_commission_intake.sql`                                  |
| 236 | `sql/317_awcms_hr_commission_intake_permissions.sql`                      |
| 237 | `sql/318_awcms_channel_accounts_schema.sql`                               |
| 238 | `sql/319_awcms_channel_accounts_permissions.sql`                          |
| 239 | `sql/320_awcms_channel_accounts_integrity_guards.sql`                     |
| 240 | `sql/321_awcms_hr_commission_intake_cap_and_fairness.sql`                 |
| 241 | `sql/322_awcms_whatsapp_sender_routing.sql`                               |
| 242 | `sql/323_awcms_whatsapp_sender_routing_permissions.sql`                   |
| 243 | `sql/324_awcms_whatsapp_sender_routing_hardening.sql`                     |
| 244 | `sql/325_awcms_website_engagement_schema.sql`                             |
| 245 | `sql/326_awcms_website_engagement_permissions.sql`                        |
| 246 | `sql/327_awcms_website_engagement_integrity_guards.sql`                   |
| 247 | `sql/328_awcms_whatsapp_sender_secret_visibility.sql`                     |
| 248 | `sql/329_awcms_whatsapp_sender_guard_shape.sql`                           |
| 249 | `sql/330_awcms_social_publishing_schema.sql`                              |
| 250 | `sql/331_awcms_social_publishing_permissions.sql`                         |
| 251 | `sql/340_awcms_channel_provider_risk_acknowledgements.sql`                |
| 252 | `sql/341_awcms_channel_provider_risk_acknowledgements_permissions.sql`    |
| 253 | `sql/342_awcms_crm_leads_schema.sql`                                      |
| 254 | `sql/343_awcms_crm_leads_permissions.sql`                                 |
| 255 | `sql/344_awcms_crm_leads_integrity_guards.sql`                            |
| 256 | `sql/346_awcms_email_sender_routing.sql`                                  |
| 257 | `sql/347_awcms_email_sender_routing_permissions.sql`                      |
| 258 | `sql/348_awcms_email_sender_worker_visibility.sql`                        |
| 259 | `sql/350_awcms_telegram_engagement_schema.sql`                            |
| 260 | `sql/351_awcms_telegram_engagement_permissions.sql`                       |
| 261 | `sql/352_awcms_telegram_engagement_integrity_guards.sql`                  |
| 262 | `sql/353_awcms_telegram_engagement_dispatch_role.sql`                     |
| 263 | `sql/354_awcms_whatsapp_consent_business_scope.sql`                       |
| 264 | `sql/357_awcms_social_publishing_retention.sql`                           |
| 265 | `sql/358_awcms_social_dispatch_credential_role.sql`                       |
| 266 | `sql/359_awcms_social_publish_external_post_id_shape.sql`                 |
| 267 | `sql/360_awcms_whatsapp_sender_progress_stream.sql`                       |
| 268 | `sql/365_awcms_whatsapp_meta_sender_binding.sql`                          |
| 269 | `sql/366_awcms_whatsapp_meta_sender_binding_permissions.sql`              |
| 270 | `sql/369_awcms_crm_follow_up_schema.sql`                                  |
| 271 | `sql/370_awcms_crm_follow_up_permissions.sql`                             |
| 272 | `sql/371_awcms_crm_follow_up_email_categories.sql`                        |
| 273 | `sql/373_awcms_social_dispatch_runtime_grants.sql`                        |
| 274 | `sql/374_awcms_telegram_dispatch_outbox_bounds.sql`                       |
| 275 | `sql/379_awcms_email_provider_events_quarantine.sql`                      |
| 276 | `sql/380_awcms_email_webhook_permissions.sql`                             |
| 277 | `sql/382_awcms_omnichannel_inbox_schema.sql`                              |
| 278 | `sql/383_awcms_omnichannel_inbox_permissions.sql`                         |
| 279 | `sql/384_awcms_omnichannel_inbox_integrity_guards.sql`                    |
| 280 | `sql/386_awcms_social_dispatch_source_recheck.sql`                        |
| 281 | `sql/388_awcms_booking_worker_transitions.sql`                            |
| 282 | `sql/392_awcms_whatsapp_worker_queue_column_grants.sql`                   |
| 283 | `sql/393_awcms_whatsapp_meta_webhook_clock_and_replay.sql`                |
| 284 | `sql/394_awcms_whatsapp_worker_queue_insert_and_delete_floor.sql`         |
| 285 | `sql/397_awcms_blog_revisions_worker_grant.sql`                           |
| 286 | `sql/398_awcms_channel_accounts_access_mode.sql`                          |
| 287 | `sql/399_awcms_channel_accounts_last_owner_guard.sql`                     |
| 288 | `sql/408_awcms_audit_events_append_only_for_app_role.sql`                 |
| 289 | `sql/409_awcms_append_only_ledgers_for_app_role.sql`                      |
| 290 | `sql/410_awcms_email_worker_categories_allow_list.sql`                    |
| 291 | `sql/413_awcms_inbox_status_progress_stream.sql`                          |
| 292 | `sql/414_awcms_omes_workflow_verdict_worker_grants.sql`                   |
| 293 | `sql/415_awcms_email_messages_worker_update_columns.sql`                  |
| 294 | `sql/416_awcms_channel_accounts_claim_on_verify.sql`                      |
| 295 | `sql/418_awcms_realtime_wake_hint_notify.sql`                             |
| 296 | `sql/420_awcms_catalog_boundary_audit_role.sql`                           |
| 297 | `sql/426_awcms_social_dispatch_credential_report_function.sql`            |
| 298 | `sql/427_awcms_social_dispatch_secret_view_and_value_bounds.sql`          |
| 299 | `sql/428_awcms_social_dispatch_session_timeouts.sql`                      |
| 300 | `sql/430_awcms_crm_leads_deleted_list_index.sql`                          |
| 301 | `sql/432_awcms_abac_policy_version_counter.sql`                           |
| 302 | `sql/436_awcms_telegram_dispatch_health_report_function.sql`              |
| 303 | `sql/437_awcms_telegram_dispatch_session_timeouts.sql`                    |
| 304 | `sql/442_awcms_principal_recovery_codes_factor_independent.sql`           |
| 305 | `sql/443_awcms_session_step_up_method.sql`                                |
| 306 | `sql/446_awcms_session_handoff_step_up_freshness.sql`                     |
| 307 | `sql/460_awcms_email_senders_verify_role.sql`                             |
| 308 | `sql/461_awcms_email_sender_dns_evidence.sql`                             |
| 309 | `sql/464_awcms_contact_link_evidence_schema.sql`                          |
| 310 | `sql/465_awcms_contact_link_evidence_permissions.sql`                     |
| 311 | `sql/466_awcms_crm_follow_up_retention.sql`                               |
| 312 | `sql/468_awcms_email_test_send.sql`                                       |
| 313 | `sql/470_awcms_public_form_challenge_burns.sql`                           |
| 314 | `sql/472_awcms_principal_passkeys.sql`                                    |
| 315 | `sql/474_awcms_inbox_sla_daily_summaries.sql`                             |
| 316 | `sql/478_awcms_channel_connection_external_subject.sql`                   |
| 317 | `sql/479_awcms_social_token_role.sql`                                     |
| 318 | `sql/480_awcms_channel_connection_subject_set_once.sql`                   |
| 319 | `sql/482_awcms_social_token_exchange_writes.sql`                          |
| 320 | `sql/484_awcms_session_last_seen_at.sql`                                  |
| 321 | `sql/485_awcms_end_own_sessions_everywhere.sql`                           |
| 322 | `sql/486_awcms_session_reauth_failure_budget.sql`                         |
| 323 | `sql/490_awcms_email_test_recipients_manage.sql`                          |
| 324 | `sql/495_awcms_push_delivery_progress_stream.sql`                         |
| 325 | `sql/500_awcms_omes_enrollments_signature_scheme.sql`                     |
| 326 | `sql/520_awcms_telegram_delivery_progress_stream.sql`                     |
| 327 | `sql/540_awcms_tenant_scoped_fk_parent_keys.sql`                          |
| 328 | `sql/541_awcms_tenant_scoped_fk_composite_keys.sql`                       |
| 329 | `sql/542_awcms_tenant_scoped_fk_composite_validate.sql`                   |
| 330 | `sql/550_awcms_passkey_s3_prerequisites.sql`                              |
| 331 | `sql/551_awcms_principal_webauthn_user_handle.sql`                        |
| 332 | `sql/570_awcms_social_dispatch_telegram_channel.sql`                      |
| 333 | `sql/580_awcms_end_everywhere_idle_check.sql`                             |
| 334 | `sql/590_awcms_email_delivery_progress_stream.sql`                        |
| 335 | `sql/600_awcms_inbox_notes.sql`                                           |
| 336 | `sql/601_awcms_inbox_notes_permissions.sql`                               |
| 337 | `sql/610_awcms_visitor_sessions_retention.sql`                            |
| 338 | `sql/660_awcms_channel_accounts_publish_authorization.sql`                |
| 339 | `sql/661_awcms_social_dispatch_require_bot_publish_authorization.sql`     |
| 340 | `sql/670_awcms_social_token_refresh_swap.sql`                             |
| 341 | `sql/690_awcms_profile_identifier_protection_expand.sql`                  |
| 342 | `sql/691_awcms_procurement_identifier_protection_expand.sql`              |
| 343 | `sql/700_awcms_composite_fk_phase3_parent_keys.sql`                       |
| 344 | `sql/701_awcms_composite_fk_phase3_keys.sql`                              |
| 345 | `sql/702_awcms_composite_fk_phase3_validate.sql`                          |
| 346 | `sql/703_awcms_composite_fk_phase4_parent_keys.sql`                       |
| 347 | `sql/704_awcms_composite_fk_phase4_keys.sql`                              |
| 348 | `sql/705_awcms_composite_fk_phase4_validate.sql`                          |
| 349 | `sql/706_awcms_composite_fk_phase5_parent_keys.sql`                       |
| 350 | `sql/707_awcms_composite_fk_phase5_keys.sql`                              |
| 351 | `sql/708_awcms_composite_fk_phase5_validate.sql`                          |
| 352 | `sql/710_awcms_legal_hold_integrity.sql`                                  |
| 353 | `sql/715_awcms_procurement_draft_unbound.sql`                             |
| 354 | `sql/720_awcms_crm_lead_website_intake.sql`                               |
| 355 | `sql/721_awcms_crm_lead_consistency_guard_definer.sql`                    |
| 356 | `sql/735_awcms_email_test_recipients_retention.sql`                       |
| 357 | `sql/740_awcms_crm_leads_pipeline_scope_immutable.sql`                    |
| 358 | `sql/750_awcms_crm_follow_up_pipeline_scope.sql`                          |
| 359 | `sql/755_awcms_workflow_instances_completed_at.sql`                       |
| 360 | `sql/756_awcms_workflow_resource_retention.sql`                           |
| 361 | `sql/757_awcms_workflow_purge_tombstones.sql`                             |
| 362 | `sql/758_awcms_workflow_instance_referencer_indexes.sql`                  |
| 363 | `sql/759_awcms_workflow_instance_purge_eligibility.sql`                   |
| 364 | `sql/768_awcms_crm_follow_up_scope_reader.sql`                            |
| 365 | `sql/769_awcms_crm_follow_up_notice_permission_missing.sql`               |
| 366 | `sql/775_awcms_social_dispatch_instagram.sql`                             |
| 367 | `sql/780_awcms_comments_blog_composite_fk_parent_keys.sql`                |
| 368 | `sql/781_awcms_comments_blog_composite_fk_keys.sql`                       |
| 369 | `sql/782_awcms_comments_blog_composite_fk_validate.sql`                   |
| 370 | `sql/790_awcms_crm_lead_notes.sql`                                        |
| 371 | `sql/791_awcms_crm_lead_notes_permissions.sql`                            |
| 372 | `sql/792_awcms_workflow_purge_roles.sql`                                  |
| 373 | `sql/793_awcms_workflow_purge_delete_exemptions.sql`                      |
| 374 | `sql/794_awcms_workflow_purge_floors.sql`                                 |
| 375 | `sql/795_awcms_workflow_purge_functions.sql`                              |
| 376 | `sql/796_awcms_workflow_referencer_fks_no_action.sql`                     |
| 377 | `sql/797_awcms_workflow_referencer_fks_validate.sql`                      |
| 378 | `sql/800_awcms_crm_milestones.sql`                                        |
| 379 | `sql/801_awcms_crm_milestones_permissions.sql`                            |
| 380 | `sql/810_awcms_crm_extensions.sql`                                        |
| 381 | `sql/811_awcms_crm_extensions_permissions.sql`                            |
| 382 | `sql/820_awcms_crm_leads_unassigned_index.sql`                            |
| 383 | `sql/821_awcms_crm_milestones_evidence_erasure.sql`                       |
| 384 | `sql/822_awcms_crm_extensions_no_text_type.sql`                           |
| 385 | `sql/830_awcms_social_token_refresh_hardening.sql`                        |
| 386 | `sql/831_awcms_social_token_audit_state_binding.sql`                      |
| 387 | `sql/840_awcms_email_provider_events_keyed_recipient_hash.sql`            |
| 388 | `sql/860_awcms_temporary_credentials_retention.sql`                       |
| 389 | `sql/870_awcms_media_registry_retention.sql`                              |
| 390 | `sql/880_awcms_account_deactivation_clock.sql`                            |
| 391 | `sql/881_awcms_retention_anonymization_proposals.sql`                     |
| 392 | `sql/890_awcms_news_media_objects_visibility.sql`                         |
| 393 | `sql/891_awcms_media_library_media_download_permission.sql`               |
| 394 | `sql/892_awcms_media_visibility_set_once.sql`                             |
| 395 | `sql/893_awcms_social_source_media_state_private.sql`                     |
| 396 | `sql/900_awcms_social_token_audit_transition_binding.sql`                 |
| 397 | `sql/920_awcms_media_registry_worker_guard_age.sql`                       |
| 398 | `sql/940_awcms_retained_profile_anonymization.sql`                        |
| 399 | `sql/941_awcms_profile_entity_links_evidence.sql`                         |
| 400 | `sql/942_awcms_crm_leads_profile_links_permissions.sql`                   |
| 401 | `sql/943_awcms_crm_follow_up_tasks_pipeline_due_idx.sql`                  |
| 402 | `sql/945_awcms_crm_lead_inbound_message_intake.sql`                       |
| 403 | `sql/946_awcms_hr_workforce_group_aggregates.sql`                         |
| 404 | `sql/947_awcms_workflow_purge_job_slice.sql`                              |
| 405 | `sql/948_awcms_reporting_export_runs_app_no_delete.sql`                   |
| 406 | `sql/950_awcms_inventory_reconciliation_verdicts.sql`                     |
| 407 | `sql/951_awcms_crm_leads_consent_reference.sql`                           |
| 408 | `sql/952_awcms_crm_leads_export_permission.sql`                           |
| 409 | `sql/953_awcms_crm_lead_funnel_projection.sql`                            |
| 410 | `sql/954_awcms_crm_lead_contact_rekey_role.sql`                           |
| 411 | `sql/955_awcms_crm_leads_subject_export_permission.sql`                   |
| 412 | `sql/956_awcms_workflow_purge_delegations_and_hold_grace.sql`             |
| 413 | `sql/957_awcms_workflow_purge_dry_run_breakdown.sql`                      |
| 414 | `sql/960_awcms_crm_leads_anonymize_permission.sql`                        |
| 415 | `sql/970_awcms_crm_follow_up_contact_reply_stop.sql`                      |
| 416 | `sql/971_awcms_crm_follow_up_consent_stop.sql`                            |
| 417 | `sql/972_awcms_crm_follow_up_consent_hold.sql`                            |
| 418 | `sql/980_awcms_crm_leads_retention_clocks.sql`                            |
| 419 | `sql/981_awcms_crm_leads_retention_sweep.sql`                             |
| 420 | `sql/982_awcms_crm_leads_lifecycle_count.sql`                             |
| 421 | `sql/983_awcms_domain_event_deliveries_pending_due_idx.sql`               |
| 422 | `sql/985_awcms_comments_reports_retention.sql`                            |
| 423 | `sql/990_awcms_sync_retention.sql`                                        |
| 424 | `sql/991_awcms_sync_retention_app_no_delete.sql`                          |
| 425 | `sql/993_awcms_domain_events_retention_floor.sql`                         |
| 426 | `sql/997_awcms_sync_inbox_app_no_update.sql`                              |
| 427 | `sql/998_awcms_sync_conflicts_resolve_guard.sql`                          |
| 428 | `sql/999_awcms_channel_connection_subject_binding.sql`                    |
| 429 | `sql/1000_awcms_crm_lead_intake_rule_activation_restart.sql`              |
| 430 | `sql/1001_awcms_tenants_app_column_update.sql`                            |
| 431 | `sql/1002_awcms_whatsapp_delivery_policy.sql`                             |
| 432 | `sql/1003_awcms_whatsapp_clear_content_at_end.sql`                        |
| 433 | `sql/1004_awcms_whatsapp_attachment.sql`                                  |
| 434 | `sql/1005_awcms_channel_reply_role.sql`                                   |
| 435 | `sql/1006_awcms_channel_app_webhook_accounts.sql`                         |
| 436 | `sql/1007_awcms_contact_link_evidence_staff_methods.sql`                  |
| 437 | `sql/1008_awcms_crm_leads_converted_identity_retention.sql`               |
| 438 | `sql/1020_awcms_crm_follow_up_consent_ledgers.sql`                        |
| 439 | `sql/1021_awcms_crm_lead_contact_reveal_budgets.sql`                      |
| 440 | `sql/1022_awcms_crm_leads_contact_reveal_permission.sql`                  |
| 441 | `sql/1023_awcms_crm_follow_up_staff_tasks.sql`                            |
| 442 | `sql/1024_awcms_crm_follow_up_task_create_permission.sql`                 |
| 443 | `sql/1025_awcms_website_engagement_system_withdrawal.sql`                 |
| 444 | `sql/1040_awcms_tenant_domains_verified_hostname_unique.sql`              |
| 445 | `sql/1050_awcms_website_engagement_consent_mode.sql`                      |
| 446 | `sql/1051_awcms_crm_lead_intake_notice_is_not_consent.sql`                |
| 447 | `sql/1052_awcms_website_engagement_consent_mode_validate.sql`             |
| 448 | `sql/1055_awcms_email_message_locale.sql`                                 |
| 449 | `sql/1060_awcms_whatsapp_meta_template_identities.sql`                    |
| 450 | `sql/1065_awcms_whatsapp_recipient_kind.sql`                              |
| 451 | `sql/1070_awcms_whatsapp_media_requests.sql`                              |
| 452 | `sql/1080_awcms_crm_leads_erasure_notice_due.sql`                         |
| 453 | `sql/1081_awcms_crm_leads_identity_erased.sql`                            |
| 454 | `sql/1085_awcms_channel_webhook_secret_reader.sql`                        |
| 455 | `sql/1086_awcms_channel_secret_rekey_role.sql`                            |
| 456 | `sql/1110_awcms_channel_connection_purpose.sql`                           |
| 457 | `sql/1111_awcms_channel_authorization_end.sql`                            |
| 458 | `sql/1130_awcms_tax_snapshots_retention_floor.sql`                        |
| 459 | `sql/1140_awcms_end_webhook_subscriptions_of_revoked_accounts.sql`        |
| 460 | `sql/1150_awcms_hr_payroll_permissions.sql`                               |
| 461 | `sql/1151_awcms_hr_payroll_foundation_schema.sql`                         |
| 462 | `sql/1152_awcms_hr_payroll_run_permissions.sql`                           |
| 463 | `sql/1153_awcms_hr_payroll_runs_schema.sql`                               |
| 464 | `sql/1154_awcms_hr_payroll_reversal_schema.sql`                           |
| 465 | `sql/1160_awcms_hr_location_evidence_subject_erasure.sql`                 |
| 466 | `sql/1161_awcms_hr_geolocation_switch_off_once.sql`                       |
| 467 | `sql/1162_awcms_hr_clock_in_answers_without_verdict.sql`                  |
| 468 | `sql/1170_awcms_subject_export_stored_answers_removed.sql`                |
| 469 | `sql/1171_awcms_tenant_service_end.sql`                                   |
| 470 | `sql/1172_awcms_tenant_service_end_permission.sql`                        |
| 471 | `sql/1180_awcms_executed_erasures.sql`                                    |
| 472 | `sql/1181_awcms_executed_erasures_backfill.sql`                           |
| 473 | `sql/1190_awcms_profile_erasure_notices.sql`                              |
| 474 | `sql/1191_awcms_retained_profile_erasure_waits_for_the_notice.sql`        |
| 475 | `sql/1192_awcms_account_erasure_notices.sql`                              |
| 476 | `sql/1193_awcms_account_erasure_waits_for_the_notice.sql`                 |
| 477 | `sql/1200_awcms_blog_posts_schedule_held.sql`                             |
| 478 | `sql/1201_awcms_media_switch_worker_read.sql`                             |
| 479 | `sql/1202_awcms_edge_cache_purges_worker_enqueue.sql`                     |
| 480 | `sql/1210_awcms_age_purge_spares_live_rows.sql`                           |
| 481 | `sql/1230_awcms_newsletter_period_and_removal.sql`                        |
| 482 | `sql/1231_awcms_newsletter_subscriber_delete_permission.sql`              |
| 483 | `sql/1232_awcms_inbox_conversation_sources.sql`                           |
| 484 | `sql/1233_awcms_processing_restrictions.sql`                              |
| 485 | `sql/1234_awcms_processing_restriction_permissions.sql`                   |
| 486 | `sql/1240_awcms_hr_pay_rules_schema.sql`                                  |
| 487 | `sql/1250_awcms_automatic_erasure_waits_for_a_processing_restriction.sql` |
| 488 | `sql/1260_awcms_hr_commission_restriction_holds.sql`                      |
| 489 | `sql/1270_awcms_hr_correction_reason_release.sql`                         |
| 490 | `sql/1271_awcms_hr_correction_reason_release_permission.sql`              |
| 491 | `sql/1280_awcms_email_purge_reads_email_identifiers.sql`                  |
| 492 | `sql/1290_awcms_invitation_purge_reads_the_accepting_account.sql`         |
| 493 | `sql/1300_awcms_invitation_purge_reads_the_invited_address.sql`           |
| 494 | `sql/1310_awcms_record_purges_read_who_a_row_is_about.sql`                |
| 495 | `sql/1311_awcms_lead_retention_waits_for_a_processing_restriction.sql`    |
| 496 | `sql/1320_awcms_subject_requests_archive_mark.sql`                        |
| 497 | `sql/1321_awcms_lead_retention_holds_the_surviving_lead.sql`              |
| 498 | `sql/1330_awcms_executed_erasures_revocations.sql`                        |
| 499 | `sql/1331_awcms_executed_erasures_revocations_backfill.sql`               |
| 500 | `sql/1340_awcms_channel_secrets_web_reads_no_ciphertext.sql`              |
| 501 | `sql/1350_awcms_hr_payroll_line_rule_version.sql`                         |
| 502 | `sql/1351_awcms_hr_payroll_run_figures_rule_version.sql`                  |
| 503 | `sql/1360_awcms_inbox_source_projection_grants.sql`                       |
| 504 | `sql/1370_awcms_executed_erasures_credential_changes.sql`                 |
| 505 | `sql/1371_awcms_inbox_source_module.sql`                                  |
| 506 | `sql/1372_awcms_identities_link_remaining_principals.sql`                 |
| 507 | `sql/1380_awcms_hr_pay_rule_permissions.sql`                              |
| 508 | `sql/1381_awcms_hr_payroll_rule_publication.sql`                          |
| 509 | `sql/1390_awcms_hr_payout_account_permissions.sql`                        |
| 510 | `sql/1391_awcms_hr_payout_accounts_schema.sql`                            |
| 511 | `sql/1400_awcms_hr_payroll_run_lifecycle.sql`                             |
| 512 | `sql/1410_awcms_channel_provider_apps.sql`                                |
| 513 | `sql/1420_awcms_principals_mfa_reenrollment.sql`                          |
| 514 | `sql/1430_awcms_operational_history_retention.sql`                        |
| 515 | `sql/1440_awcms_mfa_challenge_origin_auth.sql`                            |
| 516 | `sql/1450_awcms_content_history_retention.sql`                            |
| 517 | `sql/1460_awcms_hr_payroll_reversal_calculation.sql`                      |
| 518 | `sql/1470_awcms_hr_payroll_payout_account_change.sql`                     |
| 519 | `sql/1480_awcms_workflow_history_retention_1825_days.sql`                 |
| 520 | `sql/1490_awcms_hr_pay_rule_set_element.sql`                              |
| 521 | `sql/1510_awcms_hr_pay_calculation_declarations.sql`                      |
| 522 | `sql/1511_awcms_hr_pay_rule_retire_permission.sql`                        |
| 523 | `sql/1520_awcms_inbox_worker_reply_source_guard.sql`                      |
| 524 | `sql/1530_awcms_hr_payroll_run_calculation.sql`                           |
| 525 | `sql/1531_awcms_hr_payroll_calculate_permission_text.sql`                 |
| 526 | `sql/1540_awcms_worker_write_limits.sql`                                  |
| 527 | `sql/1550_awcms_inbox_website_withdrawal_aggregate_type.sql`              |
| 528 | `sql/1560_awcms_sync_node_keys_schema.sql`                                |
| 529 | `sql/1580_awcms_executed_erasures_stops.sql`                              |
| 530 | `sql/1581_awcms_executed_erasures_stops_backfill.sql`                     |
| 531 | `sql/1590_awcms_append_only_history_archive.sql`                          |
| 532 | `sql/1600_awcms_hr_payroll_retired_payout_account_purge.sql`              |
| 533 | `sql/1610_awcms_definer_retention_purges.sql`                             |
| 534 | `sql/1620_awcms_external_identity_retention_purge.sql`                    |
| 535 | `sql/1630_awcms_external_identity_identity_holds.sql`                     |
| 536 | `sql/1700_awcms_executed_erasures_suppressions.sql`                       |
| 537 | `sql/1701_awcms_executed_erasures_suppressions_backfill.sql`              |
| 538 | `sql/1710_awcms_sync_node_nonces_schema.sql`                              |
| 539 | `sql/1900_awcms_executed_erasures_telegram.sql`                           |
| 540 | `sql/1901_awcms_executed_erasures_telegram_backfill.sql`                  |
| 541 | `sql/1910_awcms_sync_node_keys_issue.sql`                                 |
| 542 | `sql/1911_awcms_sync_node_keys_permissions.sql`                           |
| 543 | `sql/2000_awcms_hr_payroll_payslips_schema.sql`                           |
| 544 | `sql/2001_awcms_hr_payroll_payslip_permissions.sql`                       |
| 545 | `sql/2200_awcms_executed_erasures_push_crm_bot.sql`                       |
| 546 | `sql/2201_awcms_executed_erasures_push_crm_bot_backfill.sql`              |

### Tables & Row-Level Security

| Table                                          | Created in                                                 | RLS | FORCE |
| ---------------------------------------------- | ---------------------------------------------------------- | --- | ----- |
| `awcms_abac_decision_logs`                     | `sql/005_awcms_abac_access_control_schema.sql`             | yes | yes   |
| `awcms_abac_policies`                          | `sql/005_awcms_abac_access_control_schema.sql`             | yes | yes   |
| `awcms_abac_policy_versions`                   | `sql/432_awcms_abac_policy_version_counter.sql`            | yes | yes   |
| `awcms_access_assignments`                     | `sql/005_awcms_abac_access_control_schema.sql`             | yes | yes   |
| `awcms_access_policies`                        | `sql/102_awcms_access_policies_schema.sql`                 | yes | yes   |
| `awcms_access_policy_events`                   | `sql/102_awcms_access_policies_schema.sql`                 | yes | yes   |
| `awcms_audit_events`                           | `sql/007_awcms_audit_logging_schema.sql`                   | yes | yes   |
| `awcms_auth_providers`                         | `sql/025_awcms_oidc_sso_schema.sql`                        | yes | yes   |
| `awcms_bff_clients`                            | `sql/088_awcms_session_handoff_schema.sql`                 | yes | yes   |
| `awcms_blog_ad_placements`                     | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_ads`                               | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_institutions`                      | `sql/131_awcms_blog_content_classification_dimensions.sql` | yes | yes   |
| `awcms_blog_internal_tag_link_settings`        | `sql/039_awcms_blog_content_internal_tag_links_schema.sql` | yes | yes   |
| `awcms_blog_menu_items`                        | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_menus`                             | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_pages`                             | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_post_institutions`                 | `sql/131_awcms_blog_content_classification_dimensions.sql` | yes | yes   |
| `awcms_blog_post_terms`                        | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_posts`                             | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_redirects`                         | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_revisions`                         | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_settings`                          | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_templates`                         | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_terms`                             | `sql/035_awcms_blog_content_schema.sql`                    | yes | yes   |
| `awcms_blog_theme_settings`                    | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_blog_widgets`                           | `sql/037_awcms_blog_content_presentation_schema.sql`       | yes | yes   |
| `awcms_booking_reminder_intents`               | `sql/284_awcms_booking_reminder_intents.sql`               | yes | yes   |
| `awcms_booking_reservation_events`             | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_reservation_items`              | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_reservations`                   | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_resource_allocations`           | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_resource_blocks`                | `sql/186_awcms_booking_availability.sql`                   | yes | yes   |
| `awcms_booking_resource_pools`                 | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_resource_units`                 | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_resources`                      | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_schedule_exceptions`            | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_schedules`                      | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_service_offerings`              | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_settings`                       | `sql/180_awcms_booking_schema.sql`                         | yes | yes   |
| `awcms_booking_staff_assignments`              | `sql/305_awcms_booking_staff_assignments.sql`              | yes | yes   |
| `awcms_business_scope_assignment_events`       | `sql/027_awcms_business_scope_assignments_schema.sql`      | yes | yes   |
| `awcms_business_scope_assignments`             | `sql/027_awcms_business_scope_assignments_schema.sql`      | yes | yes   |
| `awcms_channel_account_assignments`            | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_account_capabilities`           | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_account_health`                 | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_accounts`                       | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_oauth_states`                   | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_provider_apps`                  | `sql/1410_awcms_channel_provider_apps.sql`                 | yes | yes   |
| `awcms_channel_provider_connections`           | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_provider_risk_acknowledgements` | `sql/340_awcms_channel_provider_risk_acknowledgements.sql` | yes | yes   |
| `awcms_channel_secrets`                        | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_channel_webhook_subscription_accounts`  | `sql/1006_awcms_channel_app_webhook_accounts.sql`          | yes | yes   |
| `awcms_channel_webhook_subscriptions`          | `sql/318_awcms_channel_accounts_schema.sql`                | yes | yes   |
| `awcms_comments_abuse_events`                  | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_comments`                      | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_moderation_events`             | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_reply_subscriptions`           | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_reports`                       | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_settings`                      | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_comments_threads`                       | `sql/066_awcms_comments_schema.sql`                        | yes | yes   |
| `awcms_contact_link_evidence`                  | `sql/464_awcms_contact_link_evidence_schema.sql`           | yes | yes   |
| `awcms_crm_extension_fields`                   | `sql/810_awcms_crm_extensions.sql`                         | yes | yes   |
| `awcms_crm_follow_up_notifications`            | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_rule_revisions`           | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_rules`                    | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_settings`                 | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_stop_signals`             | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_task_actions`             | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_follow_up_tasks`                    | `sql/369_awcms_crm_follow_up_schema.sql`                   | yes | yes   |
| `awcms_crm_lead_assignments`                   | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_lead_contact_points`                | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_lead_contact_reveal_budgets`        | `sql/1021_awcms_crm_lead_contact_reveal_budgets.sql`       | yes | yes   |
| `awcms_crm_lead_conversions`                   | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_lead_extensions`                    | `sql/810_awcms_crm_extensions.sql`                         | yes | yes   |
| `awcms_crm_lead_funnel_daily`                  | `sql/953_awcms_crm_lead_funnel_projection.sql`             | yes | yes   |
| `awcms_crm_lead_funnel_state`                  | `sql/953_awcms_crm_lead_funnel_projection.sql`             | yes | yes   |
| `awcms_crm_lead_intake_rules`                  | `sql/720_awcms_crm_lead_website_intake.sql`                | yes | yes   |
| `awcms_crm_lead_merges`                        | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_lead_milestones`                    | `sql/800_awcms_crm_milestones.sql`                         | yes | yes   |
| `awcms_crm_lead_notes`                         | `sql/790_awcms_crm_lead_notes.sql`                         | yes | yes   |
| `awcms_crm_lead_source_touches`                | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_lead_transitions`                   | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_leads`                              | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_leads_settings`                     | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_milestone_types`                    | `sql/800_awcms_crm_milestones.sql`                         | yes | yes   |
| `awcms_crm_pipeline_revisions`                 | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_pipeline_stages`                    | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_pipeline_transitions`               | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_crm_pipelines`                          | `sql/342_awcms_crm_leads_schema.sql`                       | yes | yes   |
| `awcms_data_lifecycle_archive_manifests`       | `sql/055_awcms_data_lifecycle_schema.sql`                  | yes | yes   |
| `awcms_data_lifecycle_cursors`                 | `sql/055_awcms_data_lifecycle_schema.sql`                  | yes | yes   |
| `awcms_data_lifecycle_erasure_notices`         | `sql/1190_awcms_profile_erasure_notices.sql`               | yes | yes   |
| `awcms_data_lifecycle_legal_holds`             | `sql/055_awcms_data_lifecycle_schema.sql`                  | yes | yes   |
| `awcms_data_lifecycle_runs`                    | `sql/055_awcms_data_lifecycle_schema.sql`                  | yes | yes   |
| `awcms_delegated_access_grants`                | `sql/117_awcms_delegated_access.sql`                       | yes | yes   |
| `awcms_domain_event_activity_daily`            | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_domain_event_consumer_effects`          | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_domain_event_consumer_state`            | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_domain_event_deliveries`                | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_domain_event_replays`                   | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_domain_events`                          | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_edge_cache_purges`                      | `sql/068_awcms_edge_cache_purge_queue.sql`                 | yes | yes   |
| `awcms_email_delivery_attempts`                | `sql/014_awcms_email_schema.sql`                           | yes | yes   |
| `awcms_email_messages`                         | `sql/014_awcms_email_schema.sql`                           | yes | yes   |
| `awcms_email_provider_events`                  | `sql/379_awcms_email_provider_events_quarantine.sql`       | yes | yes   |
| `awcms_email_sender_dns_evidence`              | `sql/461_awcms_email_sender_dns_evidence.sql`              | yes | yes   |
| `awcms_email_sender_policies`                  | `sql/346_awcms_email_sender_routing.sql`                   | yes | yes   |
| `awcms_email_suppression_list`                 | `sql/014_awcms_email_schema.sql`                           | yes | yes   |
| `awcms_email_templates`                        | `sql/014_awcms_email_schema.sql`                           | yes | yes   |
| `awcms_email_test_recipients`                  | `sql/468_awcms_email_test_send.sql`                        | yes | yes   |
| `awcms_email_worker_categories`                | `sql/410_awcms_email_worker_categories_allow_list.sql`     | no  | no    |
| `awcms_engagement_source_domains`              | `sql/325_awcms_website_engagement_schema.sql`              | yes | yes   |
| `awcms_engagement_sources`                     | `sql/325_awcms_website_engagement_schema.sql`              | yes | yes   |
| `awcms_engagement_submissions`                 | `sql/325_awcms_website_engagement_schema.sql`              | yes | yes   |
| `awcms_entitlements`                           | `sql/109_awcms_entitlement_schema.sql`                     | no  | no    |
| `awcms_executed_erasures`                      | `sql/1180_awcms_executed_erasures.sql`                     | yes | yes   |
| `awcms_external_identities`                    | `sql/025_awcms_oidc_sso_schema.sql`                        | yes | yes   |
| `awcms_form_drafts`                            | `sql/062_awcms_form_drafts_schema.sql`                     | yes | yes   |
| `awcms_hr_attendance_corrections`              | `sql/198_awcms_hr_attendance_schema.sql`                   | yes | yes   |
| `awcms_hr_attendance_events`                   | `sql/198_awcms_hr_attendance_schema.sql`                   | yes | yes   |
| `awcms_hr_attendance_location_evidence`        | `sql/306_awcms_hr_geolocation_evidence.sql`                | yes | yes   |
| `awcms_hr_commission_accruals`                 | `sql/188_awcms_hr_commission_accruals_schema.sql`          | yes | yes   |
| `awcms_hr_commission_intake_settings`          | `sql/316_awcms_hr_commission_intake.sql`                   | yes | yes   |
| `awcms_hr_commission_intents`                  | `sql/316_awcms_hr_commission_intake.sql`                   | yes | yes   |
| `awcms_hr_commission_restriction_holds`        | `sql/1260_awcms_hr_commission_restriction_holds.sql`       | yes | yes   |
| `awcms_hr_commission_rules`                    | `sql/182_awcms_hr_commission_rules_schema.sql`             | yes | yes   |
| `awcms_hr_commission_transitions`              | `sql/188_awcms_hr_commission_accruals_schema.sql`          | yes | yes   |
| `awcms_hr_compensation`                        | `sql/1151_awcms_hr_payroll_foundation_schema.sql`          | yes | yes   |
| `awcms_hr_employment_terms`                    | `sql/176_awcms_hr_workforce_schema.sql`                    | yes | yes   |
| `awcms_hr_employments`                         | `sql/176_awcms_hr_workforce_schema.sql`                    | yes | yes   |
| `awcms_hr_geofences`                           | `sql/306_awcms_hr_geolocation_evidence.sql`                | yes | yes   |
| `awcms_hr_geolocation_notice_acknowledgements` | `sql/306_awcms_hr_geolocation_evidence.sql`                | yes | yes   |
| `awcms_hr_geolocation_notices`                 | `sql/306_awcms_hr_geolocation_evidence.sql`                | yes | yes   |
| `awcms_hr_geolocation_settings`                | `sql/306_awcms_hr_geolocation_evidence.sql`                | yes | yes   |
| `awcms_hr_pay_calculation_settings`            | `sql/1510_awcms_hr_pay_calculation_declarations.sql`       | yes | yes   |
| `awcms_hr_pay_rule_set_retirements`            | `sql/1510_awcms_hr_pay_calculation_declarations.sql`       | yes | yes   |
| `awcms_hr_pay_rule_sets`                       | `sql/1240_awcms_hr_pay_rules_schema.sql`                   | yes | yes   |
| `awcms_hr_pay_rule_versions`                   | `sql/1240_awcms_hr_pay_rules_schema.sql`                   | yes | yes   |
| `awcms_hr_payout_accounts`                     | `sql/1391_awcms_hr_payout_accounts_schema.sql`             | yes | yes   |
| `awcms_hr_payroll_deduction_types`             | `sql/1153_awcms_hr_payroll_runs_schema.sql`                | yes | yes   |
| `awcms_hr_payroll_periods`                     | `sql/1151_awcms_hr_payroll_foundation_schema.sql`          | yes | yes   |
| `awcms_hr_payroll_recovery_approvals`          | `sql/1154_awcms_hr_payroll_reversal_schema.sql`            | yes | yes   |
| `awcms_hr_payroll_rule_publications`           | `sql/1381_awcms_hr_payroll_rule_publication.sql`           | yes | yes   |
| `awcms_hr_payroll_rule_run_decisions`          | `sql/1381_awcms_hr_payroll_rule_publication.sql`           | yes | yes   |
| `awcms_hr_payroll_run_calculations`            | `sql/1530_awcms_hr_payroll_run_calculation.sql`            | yes | yes   |
| `awcms_hr_payroll_run_events`                  | `sql/1153_awcms_hr_payroll_runs_schema.sql`                | yes | yes   |
| `awcms_hr_payroll_run_findings`                | `sql/1530_awcms_hr_payroll_run_calculation.sql`            | yes | yes   |
| `awcms_hr_payroll_run_lines`                   | `sql/1153_awcms_hr_payroll_runs_schema.sql`                | yes | yes   |
| `awcms_hr_payroll_runs`                        | `sql/1153_awcms_hr_payroll_runs_schema.sql`                | yes | yes   |
| `awcms_hr_payroll_settings`                    | `sql/1151_awcms_hr_payroll_foundation_schema.sql`          | yes | yes   |
| `awcms_hr_payslip_notes`                       | `sql/2000_awcms_hr_payroll_payslips_schema.sql`            | yes | yes   |
| `awcms_hr_payslips`                            | `sql/2000_awcms_hr_payroll_payslips_schema.sql`            | yes | yes   |
| `awcms_hr_shift_assignments`                   | `sql/184_awcms_hr_shifts_schema.sql`                       | yes | yes   |
| `awcms_hr_shift_templates`                     | `sql/184_awcms_hr_shifts_schema.sql`                       | yes | yes   |
| `awcms_hr_workforce_group_aggregates`          | `sql/946_awcms_hr_workforce_group_aggregates.sql`          | yes | yes   |
| `awcms_hr_workforce_settings`                  | `sql/176_awcms_hr_workforce_schema.sql`                    | yes | yes   |
| `awcms_idempotency_keys`                       | `sql/009_awcms_domain_event_runtime_schema.sql`            | yes | yes   |
| `awcms_identities`                             | `sql/004_awcms_identity_login_schema.sql`                  | yes | yes   |
| `awcms_identity_mfa_factors`                   | `sql/024_awcms_mfa_totp_schema.sql`                        | yes | yes   |
| `awcms_identity_mfa_recovery_codes`            | `sql/024_awcms_mfa_totp_schema.sql`                        | yes | yes   |
| `awcms_idn_admin_regions`                      | `sql/080_awcms_idn_admin_regions_schema.sql`               | no  | no    |
| `awcms_idn_region_datasets`                    | `sql/080_awcms_idn_admin_regions_schema.sql`               | no  | no    |
| `awcms_inbox_activity`                         | `sql/382_awcms_omnichannel_inbox_schema.sql`               | yes | yes   |
| `awcms_inbox_conversation_tags`                | `sql/382_awcms_omnichannel_inbox_schema.sql`               | yes | yes   |
| `awcms_inbox_conversations`                    | `sql/382_awcms_omnichannel_inbox_schema.sql`               | yes | yes   |
| `awcms_inbox_notes`                            | `sql/600_awcms_inbox_notes.sql`                            | yes | yes   |
| `awcms_inbox_sla_policies`                     | `sql/382_awcms_omnichannel_inbox_schema.sql`               | yes | yes   |
| `awcms_inbox_sla_summaries`                    | `sql/474_awcms_inbox_sla_daily_summaries.sql`              | yes | yes   |
| `awcms_inbox_tags`                             | `sql/382_awcms_omnichannel_inbox_schema.sql`               | yes | yes   |
| `awcms_inbox_worker_reply_sources`             | `sql/1520_awcms_inbox_worker_reply_source_guard.sql`       | no  | no    |
| `awcms_inventory_balances`                     | `sql/169_awcms_inventory_schema.sql`                       | yes | yes   |
| `awcms_inventory_locations`                    | `sql/169_awcms_inventory_schema.sql`                       | yes | yes   |
| `awcms_inventory_low_stock_signals`            | `sql/169_awcms_inventory_schema.sql`                       | yes | yes   |
| `awcms_inventory_movements`                    | `sql/169_awcms_inventory_schema.sql`                       | yes | yes   |
| `awcms_inventory_reconciliation_verdicts`      | `sql/950_awcms_inventory_reconciliation_verdicts.sql`      | yes | yes   |
| `awcms_inventory_settings`                     | `sql/169_awcms_inventory_schema.sql`                       | yes | yes   |
| `awcms_invitation_policies`                    | `sql/106_awcms_identity_invitations_schema.sql`            | yes | yes   |
| `awcms_invitations`                            | `sql/106_awcms_identity_invitations_schema.sql`            | yes | yes   |
| `awcms_machine_credentials`                    | `sql/082_awcms_identity_machine_credentials_schema.sql`    | yes | yes   |
| `awcms_media_library_tenant_state`             | `sql/053_awcms_media_library_tenant_state_schema.sql`      | yes | yes   |
| `awcms_mfa_challenges`                         | `sql/024_awcms_mfa_totp_schema.sql`                        | yes | yes   |
| `awcms_module_dependencies`                    | `sql/008_awcms_module_management_schema.sql`               | no  | no    |
| `awcms_module_health_checks`                   | `sql/008_awcms_module_management_schema.sql`               | no  | no    |
| `awcms_module_jobs`                            | `sql/008_awcms_module_management_schema.sql`               | no  | no    |
| `awcms_module_navigation`                      | `sql/008_awcms_module_management_schema.sql`               | no  | no    |
| `awcms_module_settings`                        | `sql/008_awcms_module_management_schema.sql`               | yes | yes   |
| `awcms_modules`                                | `sql/001_awcms_foundation_schema.sql`                      | no  | no    |
| `awcms_news_media_objects`                     | `sql/041_awcms_news_media_object_registry_schema.sql`      | yes | yes   |
| `awcms_news_media_purge_tombstones`            | `sql/870_awcms_media_registry_retention.sql`               | yes | yes   |
| `awcms_news_portal_ad_placements`              | `sql/045_awcms_news_portal_ad_placements_schema.sql`       | yes | yes   |
| `awcms_news_portal_homepage_sections`          | `sql/044_awcms_news_portal_homepage_sections_schema.sql`   | yes | yes   |
| `awcms_newsletter_subscribers`                 | `sql/139_awcms_newsletter_schema.sql`                      | yes | yes   |
| `awcms_object_sync_queue`                      | `sql/012_awcms_object_sync_queue_schema.sql`               | yes | yes   |
| `awcms_offices`                                | `sql/002_awcms_tenant_office_schema.sql`                   | yes | yes   |
| `awcms_oidc_auth_requests`                     | `sql/025_awcms_oidc_sso_schema.sql`                        | yes | yes   |
| `awcms_omes_ai_egress_approvals`               | `sql/160_awcms_omes_ai_privacy_schema.sql`                 | yes | yes   |
| `awcms_omes_ai_privacy_posture`                | `sql/160_awcms_omes_ai_privacy_schema.sql`                 | yes | yes   |
| `awcms_omes_audit_projections`                 | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_backup_snapshots`                  | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_deployments`                       | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_enrollments`                       | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_health_snapshots`                  | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_hermes_orchestration_events`       | `sql/163_awcms_omes_hermes_orchestration_schema.sql`       | yes | yes   |
| `awcms_omes_hermes_orchestration_trees`        | `sql/163_awcms_omes_hermes_orchestration_schema.sql`       | yes | yes   |
| `awcms_omes_jobs`                              | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_operation_requests`                | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_repository_progress`               | `sql/166_awcms_omes_repository_progress_schema.sql`        | yes | yes   |
| `awcms_omes_repository_progress_config`        | `sql/166_awcms_omes_repository_progress_schema.sql`        | yes | yes   |
| `awcms_omes_servers`                           | `sql/154_awcms_omes_control_schema.sql`                    | yes | yes   |
| `awcms_omes_worker_nonces`                     | `sql/159_awcms_omes_control_worker_ingestion.sql`          | yes | yes   |
| `awcms_omes_worker_results`                    | `sql/159_awcms_omes_control_worker_ingestion.sql`          | yes | yes   |
| `awcms_partner_managed_tenants`                | `sql/116_awcms_partners.sql`                               | yes | yes   |
| `awcms_partners`                               | `sql/116_awcms_partners.sql`                               | yes | yes   |
| `awcms_passkey_challenges`                     | `sql/472_awcms_principal_passkeys.sql`                     | yes | yes   |
| `awcms_password_reset_tokens`                  | `sql/073_awcms_identity_password_reset_schema.sql`         | yes | yes   |
| `awcms_permissions`                            | `sql/005_awcms_abac_access_control_schema.sql`             | no  | no    |
| `awcms_plan_entitlements`                      | `sql/109_awcms_entitlement_schema.sql`                     | no  | no    |
| `awcms_plans`                                  | `sql/109_awcms_entitlement_schema.sql`                     | no  | no    |
| `awcms_principal_mfa_factors`                  | `sql/114_awcms_principal_mfa.sql`                          | no  | no    |
| `awcms_principal_mfa_recovery_codes`           | `sql/114_awcms_principal_mfa.sql`                          | no  | no    |
| `awcms_principal_passkeys`                     | `sql/472_awcms_principal_passkeys.sql`                     | no  | no    |
| `awcms_principal_preferences`                  | `sql/128_awcms_principal_preferences.sql`                  | no  | no    |
| `awcms_principals`                             | `sql/112_awcms_principals.sql`                             | no  | no    |
| `awcms_processing_restrictions`                | `sql/1233_awcms_processing_restrictions.sql`               | yes | yes   |
| `awcms_procurement_document_events`            | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_document_lines`             | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_document_movements`         | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_documents`                  | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_settings`                   | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_supplier_identifiers`       | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_supplier_labels`            | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_procurement_suppliers`                  | `sql/174_awcms_procurement_schema.sql`                     | yes | yes   |
| `awcms_profile_entity_links`                   | `sql/003_awcms_central_profile_schema.sql`                 | yes | yes   |
| `awcms_profile_identifiers`                    | `sql/003_awcms_central_profile_schema.sql`                 | yes | yes   |
| `awcms_profiles`                               | `sql/003_awcms_central_profile_schema.sql`                 | yes | yes   |
| `awcms_public_form_challenge_burns`            | `sql/470_awcms_public_form_challenge_burns.sql`            | no  | no    |
| `awcms_push_delivery_attempts`                 | `sql/093_awcms_push_delivery_schema.sql`                   | yes | yes   |
| `awcms_push_messages`                          | `sql/093_awcms_push_delivery_schema.sql`                   | yes | yes   |
| `awcms_push_subscriptions`                     | `sql/093_awcms_push_delivery_schema.sql`                   | yes | yes   |
| `awcms_registration_requests`                  | `sql/074_awcms_identity_self_registration_schema.sql`      | yes | yes   |
| `awcms_reporting_export_runs`                  | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_projection_cursors`           | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_projection_metrics`           | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_projection_state`             | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_rebuild_runs`                 | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_reconciliation_runs`          | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_reporting_scheduled_exports`            | `sql/015_awcms_reporting_projections_schema.sql`           | yes | yes   |
| `awcms_role_permissions`                       | `sql/005_awcms_abac_access_control_schema.sql`             | yes | yes   |
| `awcms_roles`                                  | `sql/005_awcms_abac_access_control_schema.sql`             | yes | yes   |
| `awcms_schema_migrations`                      | `sql/001_awcms_foundation_schema.sql`                      | no  | no    |
| `awcms_sensitive_read_windows`                 | `sql/224_awcms_sensitive_read_windows.sql`                 | yes | yes   |
| `awcms_seo_not_found_observations`             | `sql/060_awcms_seo_distribution_redirect_schema.sql`       | yes | yes   |
| `awcms_seo_redirect_settings`                  | `sql/060_awcms_seo_distribution_redirect_schema.sql`       | yes | yes   |
| `awcms_seo_redirects`                          | `sql/060_awcms_seo_distribution_redirect_schema.sql`       | yes | yes   |
| `awcms_seo_tenant_settings`                    | `sql/057_awcms_seo_distribution_config_schema.sql`         | yes | yes   |
| `awcms_session_handoff_codes`                  | `sql/088_awcms_session_handoff_schema.sql`                 | yes | yes   |
| `awcms_sessions`                               | `sql/004_awcms_identity_login_schema.sql`                  | yes | yes   |
| `awcms_setup_state`                            | `sql/006_awcms_setup_wizard_schema.sql`                    | no  | no    |
| `awcms_sidebar_menu_items`                     | `sql/071_awcms_sidebar_menu_schema.sql`                    | yes | yes   |
| `awcms_sidebar_menu_types`                     | `sql/071_awcms_sidebar_menu_schema.sql`                    | yes | yes   |
| `awcms_site_profile`                           | `sql/135_awcms_site_profile_schema.sql`                    | yes | yes   |
| `awcms_site_search_documents`                  | `sql/064_awcms_site_search_schema.sql`                     | yes | yes   |
| `awcms_site_search_index_failures`             | `sql/064_awcms_site_search_schema.sql`                     | yes | yes   |
| `awcms_site_search_index_runs`                 | `sql/064_awcms_site_search_schema.sql`                     | yes | yes   |
| `awcms_site_search_query_log`                  | `sql/064_awcms_site_search_schema.sql`                     | yes | yes   |
| `awcms_site_search_settings`                   | `sql/064_awcms_site_search_schema.sql`                     | yes | yes   |
| `awcms_social_publications`                    | `sql/330_awcms_social_publishing_schema.sql`               | yes | yes   |
| `awcms_social_publish_attempts`                | `sql/330_awcms_social_publishing_schema.sql`               | yes | yes   |
| `awcms_social_publish_jobs`                    | `sql/330_awcms_social_publishing_schema.sql`               | yes | yes   |
| `awcms_social_publish_rules`                   | `sql/330_awcms_social_publishing_schema.sql`               | yes | yes   |
| `awcms_social_publishing_settings`             | `sql/330_awcms_social_publishing_schema.sql`               | yes | yes   |
| `awcms_sod_conflict_evaluations`               | `sql/029_awcms_sod_schema.sql`                             | yes | yes   |
| `awcms_sod_conflict_exceptions`                | `sql/029_awcms_sod_schema.sql`                             | yes | yes   |
| `awcms_subject_requests`                       | `sql/125_awcms_subject_requests.sql`                       | yes | yes   |
| `awcms_sync_aggregate_versions`                | `sql/011_awcms_sync_storage_conflict_schema.sql`           | yes | yes   |
| `awcms_sync_conflicts`                         | `sql/011_awcms_sync_storage_conflict_schema.sql`           | yes | yes   |
| `awcms_sync_inbox`                             | `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`       | yes | yes   |
| `awcms_sync_node_keys`                         | `sql/1560_awcms_sync_node_keys_schema.sql`                 | yes | yes   |
| `awcms_sync_node_nonces`                       | `sql/1710_awcms_sync_node_nonces_schema.sql`               | yes | yes   |
| `awcms_sync_nodes`                             | `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`       | yes | yes   |
| `awcms_sync_push_batches`                      | `sql/010_awcms_sync_storage_outbox_inbox_schema.sql`       | yes | yes   |
| `awcms_tax_rule_versions`                      | `sql/171_awcms_tax_rule_versions_schema.sql`               | yes | yes   |
| `awcms_tax_snapshots`                          | `sql/172_awcms_tax_snapshots_schema.sql`                   | yes | yes   |
| `awcms_telegram_bindings`                      | `sql/216_awcms_telegram_delivery_schema.sql`               | yes | yes   |
| `awcms_telegram_delivery_attempts`             | `sql/216_awcms_telegram_delivery_schema.sql`               | yes | yes   |
| `awcms_telegram_engagement_consents`           | `sql/350_awcms_telegram_engagement_schema.sql`             | yes | yes   |
| `awcms_telegram_engagement_contacts`           | `sql/350_awcms_telegram_engagement_schema.sql`             | yes | yes   |
| `awcms_telegram_engagement_endpoints`          | `sql/350_awcms_telegram_engagement_schema.sql`             | yes | yes   |
| `awcms_telegram_engagement_inbound`            | `sql/350_awcms_telegram_engagement_schema.sql`             | yes | yes   |
| `awcms_telegram_engagement_messages`           | `sql/350_awcms_telegram_engagement_schema.sql`             | yes | yes   |
| `awcms_telegram_link_codes`                    | `sql/216_awcms_telegram_delivery_schema.sql`               | yes | yes   |
| `awcms_telegram_messages`                      | `sql/216_awcms_telegram_delivery_schema.sql`               | yes | yes   |
| `awcms_telegram_settings`                      | `sql/216_awcms_telegram_delivery_schema.sql`               | yes | yes   |
| `awcms_tenant_auth_policies`                   | `sql/025_awcms_oidc_sso_schema.sql`                        | yes | yes   |
| `awcms_tenant_domains`                         | `sql/046_awcms_tenant_domain_schema.sql`                   | yes | yes   |
| `awcms_tenant_entitlements`                    | `sql/109_awcms_entitlement_schema.sql`                     | yes | yes   |
| `awcms_tenant_mfa_policies`                    | `sql/024_awcms_mfa_totp_schema.sql`                        | yes | yes   |
| `awcms_tenant_modules`                         | `sql/008_awcms_module_management_schema.sql`               | yes | yes   |
| `awcms_tenant_settings`                        | `sql/002_awcms_tenant_office_schema.sql`                   | yes | yes   |
| `awcms_tenant_status_transitions`              | `sql/092_awcms_tenant_lifecycle.sql`                       | yes | yes   |
| `awcms_tenant_subscriptions`                   | `sql/109_awcms_entitlement_schema.sql`                     | yes | yes   |
| `awcms_tenant_users`                           | `sql/004_awcms_identity_login_schema.sql`                  | yes | yes   |
| `awcms_tenants`                                | `sql/002_awcms_tenant_office_schema.sql`                   | no  | no    |
| `awcms_theming_config_versions`                | `sql/033_awcms_theming_config_schema.sql`                  | yes | yes   |
| `awcms_theming_preview_sessions`               | `sql/033_awcms_theming_config_schema.sql`                  | yes | yes   |
| `awcms_theming_tenant_state`                   | `sql/033_awcms_theming_config_schema.sql`                  | yes | yes   |
| `awcms_user_group_members`                     | `sql/104_awcms_user_groups_schema.sql`                     | yes | yes   |
| `awcms_user_groups`                            | `sql/104_awcms_user_groups_schema.sql`                     | yes | yes   |
| `awcms_visit_events`                           | `sql/050_awcms_visitor_analytics_schema.sql`               | yes | yes   |
| `awcms_visitor_daily_rollups`                  | `sql/050_awcms_visitor_analytics_schema.sql`               | yes | yes   |
| `awcms_visitor_sessions`                       | `sql/050_awcms_visitor_analytics_schema.sql`               | yes | yes   |
| `awcms_whatsapp_consents`                      | `sql/178_awcms_whatsapp_delivery_schema.sql`               | yes | yes   |
| `awcms_whatsapp_delivery_attempts`             | `sql/178_awcms_whatsapp_delivery_schema.sql`               | yes | yes   |
| `awcms_whatsapp_media_requests`                | `sql/1070_awcms_whatsapp_media_requests.sql`               | yes | yes   |
| `awcms_whatsapp_messages`                      | `sql/178_awcms_whatsapp_delivery_schema.sql`               | yes | yes   |
| `awcms_whatsapp_meta_sender_signals`           | `sql/365_awcms_whatsapp_meta_sender_binding.sql`           | yes | yes   |
| `awcms_whatsapp_meta_template_identities`      | `sql/1060_awcms_whatsapp_meta_template_identities.sql`     | yes | yes   |
| `awcms_whatsapp_meta_templates`                | `sql/365_awcms_whatsapp_meta_sender_binding.sql`           | yes | yes   |
| `awcms_whatsapp_sender_policies`               | `sql/322_awcms_whatsapp_sender_routing.sql`                | yes | yes   |
| `awcms_whatsapp_service_windows`               | `sql/365_awcms_whatsapp_meta_sender_binding.sql`           | yes | yes   |
| `awcms_whatsapp_suppressions`                  | `sql/178_awcms_whatsapp_delivery_schema.sql`               | yes | yes   |
| `awcms_whatsapp_webhook_receipts`              | `sql/365_awcms_whatsapp_meta_sender_binding.sql`           | yes | yes   |
| `awcms_workflow_decisions`                     | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_definitions`                   | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_delegations`                   | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_instances`                     | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_join_arrivals`                 | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_purge_tombstones`              | `sql/757_awcms_workflow_purge_tombstones.sql`              | yes | yes   |
| `awcms_workflow_resource_retention`            | `sql/756_awcms_workflow_resource_retention.sql`            | no  | no    |
| `awcms_workflow_task_assignments`              | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |
| `awcms_workflow_tasks`                         | `sql/013_awcms_workflow_approval_schema.sql`               | yes | yes   |

### Tests

| Directory     | Test files |
| ------------- | ---------- |
| `(root)`      | 1045       |
| `e2e`         | 67         |
| `integration` | 482        |
| `unit`        | 2          |

### Routes

| Surface         | Files |
| --------------- | ----- |
| `/api/v1/**`    | 668   |
| `/admin/**`     | 113   |
| publik / anonim | 32    |

<!-- END GENERATED: repo-inventory -->

## Catatan non-generated

- **Penomoran migrasi** sekuensial mulai `001`. Namespace `900+` untuk jalur
  aplikasi-turunan **sudah dicabut** ([ADR-0034](../adr/0034-awcms-family-direct-use-templates-and-derived-pathway-removal.md)):
  modul domain/website ditambahkan langsung ke `src/modules/` dan migrasinya
  melanjutkan penomoran yang sama.
- **Tabel RLS-free** di tabel di atas (kolom `RLS` = tidak) adalah tabel GLOBAL
  by design — ledger migrasi, registry modul, katalog permission, registry
  tenant, singleton setup state, dan dataset wilayah global. Daftar berikut
  otoritatifnya ada di `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`
  (`scripts/security-readiness.ts`), yang juga menyatakan privilege mana yang
  DILARANG dipegang `awcms_app` atas masing-masing. Tak ada tabel bisnis yang
  boleh masuk ke sana.
- **Snapshot GitHub** (issue/label/milestone) **tidak ada** di repo ini —
  `docs/awcms/github/` belum pernah dikomit. Untuk state tracker, query `gh`
  langsung; lihat skill `awcms-github-snapshot`, yang berupa spesifikasi
  target, bukan tugas yang bisa dijalankan.

## Lihat juga

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — penjelasan per-subsistem atas apa yang ada di kode.
- [`../PROJECT_STATE.md`](../PROJECT_STATE.md) — state proyek + backlog (titik-lanjut).
- [`deployment-profiles.md`](deployment-profiles.md) — model dua-peran basis data dan penegakan RLS.
