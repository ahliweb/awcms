/**
 * `security:readiness` pins of the notices about the erasure of an inactive account
 * (Issue #2405, sql/1192 and sql/1193, ADR-0184): the functions, their owner role
 * `awcms_account_erasure_notifier` with its column privileges and floors, and the trigger
 * that lets an approval pass only for somebody who was told. The trigger that keeps the
 * mail categories is pinned in `erasure-notice-readiness.ts`, and the rule "this account
 * is due" with the other functions of its owner in `../security-readiness.ts`.
 *
 * Read-only: nothing here writes a table. The behaviour is proved by
 * `tests/integration/account-erasure-notices.integration.test.ts`.
 */
import type {
  DigestPinnedDefinerFunction,
  PinnedDefinerFunction,
  PinnedPolicy,
  PinnedTrigger
} from "../security-readiness";
import { checkDefinerOwner } from "./crm-lead-erasure-notice-readiness";

export const ACCOUNT_ERASURE_NOTIFIER_ROLE = "awcms_account_erasure_notifier";

export const ACCOUNT_ERASURE_NOTICE_FUNCTIONS: readonly (
  PinnedDefinerFunction | DigestPinnedDefinerFunction
)[] = [
  {
    signature: "awcms_account_erasure_notice_address(uuid,uuid)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_app"],
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); v_login text; v_profile_id uuid; BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'erasure notices are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; SELECT lower(btrim(i.login_identifier)), i.profile_id INTO v_login, v_profile_id FROM awcms_tenant_users tu JOIN awcms_identities i ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id WHERE tu.tenant_id = p_tenant_id AND tu.id = p_tenant_user_id; IF char_length(v_login) <= 254 AND v_login ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$' THEN RETURN v_login; END IF; -- The login is no e-mail address: the best one of the profile, or NULL. RETURN ( SELECT i.normalized_value FROM awcms_profile_identifiers i WHERE i.tenant_id = p_tenant_id AND i.profile_id = v_profile_id ORDER BY i.is_primary DESC, (i.verification_status = 'verified') DESC, i.created_at DESC, i.id LIMIT 1 ); END;"
  },
  {
    signature: "awcms_account_erasure_notice_candidates(uuid,integer)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_worker"],
    returns: "set",
    body: "BEGIN -- The rule function refuses another tenant than that of the transaction. RETURN QUERY WITH page AS ( SELECT d.tenant_user_id AS id, d.deactivated_at AS since FROM awcms_retention_anonymization_due(p_tenant_id, NULL, false, 7) d LEFT JOIN awcms_data_lifecycle_erasure_notices n ON n.tenant_id = p_tenant_id AND n.tenant_user_id = d.tenant_user_id AND n.episode_started_at = d.deactivated_at -- Somebody who could not be told is asked again, once per daily run. WHERE (n.before_outcome IS NULL OR (n.before_outcome <> 'queued' AND n.before_recorded_at <= now() - interval '12 hours')) -- A rejected proposal is not made again before the next deactivation. AND NOT EXISTS ( SELECT 1 FROM awcms_subject_requests sr WHERE sr.tenant_id = p_tenant_id AND sr.subject_tenant_user_id = d.tenant_user_id AND sr.origin = 'retention_sweep' AND sr.status = 'rejected' AND sr.requested_at >= d.deactivated_at ) ORDER BY d.deactivated_at, d.tenant_user_id LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000) ) SELECT page.id, awcms_account_erasure_notice_address(p_tenant_id, page.id) FROM page ORDER BY page.since, page.id; END;"
  },
  {
    signature:
      "awcms_queue_account_erasure_notice(uuid,uuid,text,uuid,text,text,timestamp with time zone)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: [],
    volatility: "v",
    returns: "void",
    // Reviewed in sql/1192.
    body: {
      sha256: "9c13d73564eada0d013e0b1f532d98b0b1fe682cc76fb5832bbd76a9bb2d5b5d"
    }
  },
  {
    signature: "awcms_check_account_erasure_notice(uuid,uuid,text,text,text)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: [],
    body: "DECLARE v_address text; BEGIN IF p_outcome IS NULL OR p_outcome NOT IN ('queued', 'no_address', 'suppressed', 'email_off') THEN RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023'; END IF; IF p_outcome = 'queued' AND coalesce(p_address_hash, '') !~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$' THEN RAISE EXCEPTION 'a queued notice needs the keyed hash of its address' USING ERRCODE = '22023'; END IF; IF NOT EXISTS ( SELECT 1 FROM awcms_tenants t WHERE t.id = p_tenant_id AND t.status = 'active' ) THEN RETURN 'tenant_inactive'; END IF; v_address := awcms_account_erasure_notice_address(p_tenant_id, p_tenant_user_id); IF (p_outcome = 'no_address' AND v_address IS NOT NULL) OR (p_outcome = 'queued' AND v_address IS DISTINCT FROM p_address) THEN RETURN NULL; END IF; RETURN p_outcome; END;"
  },
  {
    signature:
      "awcms_record_account_erasure_notice_before(uuid,uuid,text,text,text)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_worker"],
    volatility: "v",
    // Reviewed in sql/1192.
    body: {
      sha256: "dfdbcabfcb581da5040533775360cf222e0d03e1f4cfbda1ee2d7b494712f185"
    }
  },
  {
    signature:
      "awcms_record_account_erasure_notice_after(uuid,uuid,text,text,text)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_app"],
    volatility: "v",
    // Reviewed in sql/1192.
    body: {
      sha256: "0fbdd46857c2c475266a8167386adfe7fd31a9410fd5c5477515088f6a8683ae"
    }
  },
  {
    signature: "awcms_clear_account_erasure_notice_mail(uuid,uuid,integer)",
    owner: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_app", "awcms_worker"],
    volatility: "v",
    returns: "set",
    // Reviewed in sql/1192.
    body: {
      sha256: "69ee736a4dd66a69a263c918ae57b122741c63ccd391ee3d3264a6c225099399"
    }
  }
];

/** A retention proposal is completed only for somebody who was told, or cannot be. */
export const ACCOUNT_ERASURE_GATE_TRIGGER: PinnedTrigger = {
  table: "awcms_subject_requests",
  trigger: "awcms_subject_requests_erasure_notice_guard",
  fn: "awcms_subject_requests_erasure_notice_guard",
  // sql/1320 (Issue #2463): the worker's archive mark does not fire the guard.
  columns: ["status", "origin", "tenant_id", "subject_tenant_user_id"],
  body: "BEGIN IF TG_OP = 'INSERT' THEN IF NEW.origin = 'retention_sweep' AND NEW.status <> 'pending_approval' THEN RAISE EXCEPTION 'a retention proposal starts pending' USING ERRCODE = '42501'; END IF; RETURN NEW; END IF; IF OLD.origin <> 'retention_sweep' THEN RETURN NEW; END IF; -- Otherwise a proposal could become a request of a person, or be about somebody else. IF NEW.origin IS DISTINCT FROM OLD.origin OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.subject_tenant_user_id IS DISTINCT FROM OLD.subject_tenant_user_id THEN RAISE EXCEPTION 'the origin and the subject of a retention proposal do not change' USING ERRCODE = '42501'; END IF; -- Issue #2463: nothing is erased while the processing of the person is restricted, -- or asked to be. IF NEW.status = 'completed' AND OLD.status <> 'completed' AND EXISTS ( SELECT 1 FROM awcms_tenant_users tu JOIN awcms_identities i ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id JOIN awcms_processing_restrictions pr ON pr.tenant_id = i.tenant_id AND pr.profile_id = i.profile_id WHERE tu.tenant_id = NEW.tenant_id AND tu.id = NEW.subject_tenant_user_id AND pr.status IN ('requested', 'applied') ) THEN RAISE EXCEPTION 'awcms_data_lifecycle: PROCESSING_RESTRICTED' USING ERRCODE = '23514'; END IF; IF NEW.status = 'completed' AND OLD.status <> 'completed' AND NOT EXISTS ( SELECT 1 FROM awcms_data_lifecycle_erasure_notices n JOIN awcms_tenant_users tu ON tu.tenant_id = n.tenant_id AND tu.id = n.tenant_user_id AND tu.deactivated_at = n.episode_started_at WHERE n.tenant_id = NEW.tenant_id AND n.tenant_user_id = NEW.subject_tenant_user_id AND n.after_recorded_at = now() AND CASE WHEN n.before_outcome = 'queued' THEN n.before_recorded_at <= now() - interval '72 hours' ELSE n.after_outcome <> 'queued' END ) THEN RAISE EXCEPTION 'awcms_data_lifecycle: ERASURE_NOTICE_REQUIRED' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
};

export const ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES: readonly PinnedPolicy[] =
  [
    {
      table: "awcms_email_messages",
      policy: "awcms_email_messages_account_erasure_notifier_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "a",
      expression: "",
      withCheck:
        "((category = ANY (ARRAY['system.account_erasure_notice_before'::text, 'system.account_erasure_notice_after'::text])) AND (template_key = category) AND (purpose = 'security'::text) AND (status = 'queued'::text) AND (sender_account_id IS NULL))"
    },
    {
      table: "awcms_email_messages",
      policy: "awcms_email_messages_account_erasure_notifier_read_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "r",
      expression:
        "((category = ANY (ARRAY['system.account_erasure_notice_before'::text, 'system.account_erasure_notice_after'::text])) AND (EXISTS ( SELECT 1 FROM (awcms_data_lifecycle_erasure_notices n JOIN awcms_subject_requests sr ON (((sr.tenant_id = n.tenant_id) AND (sr.subject_tenant_user_id = n.tenant_user_id)))) WHERE ((n.tenant_id = awcms_email_messages.tenant_id) AND ((awcms_email_messages.id = n.before_message_id) OR (awcms_email_messages.id = n.after_message_id)) AND (sr.request_type = 'erasure'::text) AND (sr.status = 'completed'::text)))))"
    },
    {
      table: "awcms_email_messages",
      policy: "awcms_email_messages_account_erasure_notifier_clear_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "w",
      expression:
        "((category = ANY (ARRAY['system.account_erasure_notice_before'::text, 'system.account_erasure_notice_after'::text])) AND (EXISTS ( SELECT 1 FROM (awcms_data_lifecycle_erasure_notices n JOIN awcms_subject_requests sr ON (((sr.tenant_id = n.tenant_id) AND (sr.subject_tenant_user_id = n.tenant_user_id)))) WHERE ((n.tenant_id = awcms_email_messages.tenant_id) AND ((awcms_email_messages.id = n.before_message_id) OR (awcms_email_messages.id = n.after_message_id)) AND (sr.request_type = 'erasure'::text) AND (sr.status = 'completed'::text)))) AND CASE WHEN (status = ANY (ARRAY['queued'::text, 'retry_wait'::text])) THEN true WHEN (status = 'sending'::text) THEN ((next_attempt_at IS NULL) OR (next_attempt_at <= now())) ELSE (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_email_messages.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key = 'email.messages'::text)))))) END)",
      withCheck:
        "((status = 'cancelled'::text) OR ((status = ANY (ARRAY['sent'::text, 'failed'::text, 'suppressed'::text])) AND (to_address = '[erased]'::text) AND (to_address_masked = '[erased]'::text) AND (variables = '{}'::jsonb)))"
    },
    {
      table: "awcms_identities",
      policy: "awcms_identities_account_erasure_notifier_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "r",
      expression:
        "(EXISTS ( SELECT 1 FROM awcms_tenant_users tu WHERE ((tu.tenant_id = awcms_identities.tenant_id) AND (tu.identity_id = awcms_identities.id))))"
    },
    {
      table: "awcms_profile_identifiers",
      policy: "awcms_profile_identifiers_account_erasure_notifier_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "r",
      expression:
        "((identifier_type = 'email'::text) AND (deleted_at IS NULL) AND (char_length(normalized_value) <= 254) AND (normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$'::text) AND (EXISTS ( SELECT 1 FROM awcms_identities i WHERE ((i.tenant_id = awcms_profile_identifiers.tenant_id) AND (i.profile_id = awcms_profile_identifiers.profile_id)))))"
    },
    {
      table: "awcms_tenant_users",
      policy: "awcms_tenant_users_account_erasure_notifier_floor",
      role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
      command: "r",
      expression:
        "((status = 'inactive'::text) AND (deactivated_at <= (now() - '83 days'::interval)))"
    }
  ];

/** EVERY privilege the role holds, as columns. */
export const ACCOUNT_ERASURE_NOTIFIER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  awcms_data_lifecycle_erasure_notices: {
    INSERT: [
      "before_message_id",
      "before_outcome",
      "before_recorded_at",
      "episode_started_at",
      "tenant_id",
      "tenant_user_id"
    ],
    SELECT: [
      "after_message_id",
      "after_outcome",
      "after_recorded_at",
      "before_message_id",
      "before_outcome",
      "before_recorded_at",
      "episode_started_at",
      "tenant_id",
      "tenant_user_id"
    ],
    UPDATE: [
      "after_message_id",
      "after_outcome",
      "after_recorded_at",
      "before_message_id",
      "before_outcome",
      "before_recorded_at"
    ]
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"]
  },
  awcms_email_messages: {
    INSERT: [
      "category",
      "id",
      "locale",
      "purpose",
      "subject",
      "template_key",
      "tenant_id",
      "to_address",
      "to_address_hash",
      "to_address_masked",
      "variables"
    ],
    SELECT: [
      "category",
      "id",
      "next_attempt_at",
      "status",
      "tenant_id",
      "to_address"
    ],
    UPDATE: [
      "next_attempt_at",
      "status",
      "to_address",
      "to_address_masked",
      "variables"
    ]
  },
  awcms_email_worker_categories: {
    SELECT: ["category"]
  },
  awcms_identities: {
    SELECT: [
      "id",
      "login_identifier",
      "principal_id",
      "profile_id",
      "tenant_id"
    ]
  },
  awcms_principal_preferences: {
    SELECT: ["locale", "principal_id"]
  },
  awcms_profile_identifiers: {
    SELECT: [
      "created_at",
      "deleted_at",
      "id",
      "identifier_type",
      "is_primary",
      "normalized_value",
      "profile_id",
      "tenant_id",
      "verification_status"
    ]
  },
  awcms_site_profile: {
    SELECT: ["contact_email", "contact_phone", "tenant_id"]
  },
  awcms_subject_requests: {
    SELECT: [
      "origin",
      "request_type",
      "requested_at",
      "status",
      "subject_tenant_user_id",
      "tenant_id"
    ]
  },
  awcms_tenant_users: {
    SELECT: ["deactivated_at", "id", "identity_id", "status", "tenant_id"]
  },
  awcms_tenants: {
    SELECT: ["default_locale", "id", "status", "tenant_name"]
  }
};

export const checkAccountErasureNotifier = (db: Bun.SQL): Promise<string[]> =>
  checkDefinerOwner(db, {
    role: ACCOUNT_ERASURE_NOTIFIER_ROLE,
    grants: ACCOUNT_ERASURE_NOTIFIER_COLUMN_GRANTS,
    floors: ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES,
    signatures: ACCOUNT_ERASURE_NOTICE_FUNCTIONS.map((pin) => pin.signature),
    globalTables: [
      "awcms_tenants",
      "awcms_email_worker_categories",
      "awcms_principal_preferences"
    ]
  });
