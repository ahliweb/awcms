/**
 * `security:readiness` pins of the notices about the automatic erasure of a profile
 * (Issue #2405, sql/1190, ADR-0188): the three functions, their owner role
 * `awcms_erasure_notifier` with its column privileges and floors, and the trigger that
 * keeps the two mail categories for that role. The floors of sql/1191, which make the
 * erasure wait, are pinned with the other floors of the erasing role in
 * `../security-readiness.ts`.
 *
 * At the end four checks of the state, for the warning: people whose erasure is
 * overdue, organizations that give no contact, addresses that stayed in the queue, and
 * mails to erased people that still wait to be sent.
 *
 * Read-only: nothing here writes a table. The behaviour is proved by
 * `tests/integration/profile-erasure-notices.integration.test.ts`.
 */
import type {
  DigestPinnedDefinerFunction,
  PinnedDefinerFunction,
  PinnedPolicy,
  PinnedTrigger
} from "../security-readiness";
import { checkDefinerOwner } from "./crm-lead-erasure-notice-readiness";

export const ERASURE_NOTIFIER_ROLE = "awcms_erasure_notifier";

export const ERASURE_NOTICE_FUNCTIONS: readonly (
  PinnedDefinerFunction | DigestPinnedDefinerFunction
)[] = [
  {
    signature: "awcms_profile_erasure_notice_candidates(uuid,text,integer)",
    owner: ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_worker"],
    returns: "set",
    body: "DECLARE v_context text := nullif(current_setting('app.current_tenant_id', true), ''); BEGIN IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN RAISE EXCEPTION 'erasure notices are read only for the transaction tenant' USING ERRCODE = '42501'; END IF; IF p_phase IS NULL OR p_phase NOT IN ('before', 'after') THEN RAISE EXCEPTION 'unknown phase' USING ERRCODE = '22023'; END IF; RETURN QUERY SELECT p.id, a.id, a.normalized_value, coalesce(n.before_outcome = 'queued', false), p.profile_type = 'person' FROM awcms_profiles p LEFT JOIN awcms_data_lifecycle_erasure_notices n ON n.tenant_id = p.tenant_id AND n.profile_id = p.id AND n.episode_started_at = p.deleted_at LEFT JOIN LATERAL ( SELECT i.id, i.normalized_value FROM awcms_profile_identifiers i WHERE i.tenant_id = p.tenant_id AND i.profile_id = p.id ORDER BY i.is_primary DESC, (i.verification_status = 'verified') DESC, i.created_at DESC, i.id LIMIT 1 ) a ON true WHERE p.tenant_id = p_tenant_id AND (p.display_name IS DISTINCT FROM '[erased]' OR p.legal_name IS DISTINCT FROM '[erased]') -- Issue #2463: a restricted person is not told and not erased. AND NOT EXISTS ( SELECT 1 FROM awcms_processing_restrictions pr WHERE pr.tenant_id = p_tenant_id AND pr.profile_id = p.id AND pr.status IN ('requested', 'applied') ) AND CASE p_phase -- Somebody who could not be told is asked again, once per daily run. WHEN 'before' THEN n.before_outcome IS NULL OR (n.before_outcome <> 'queued' AND n.before_recorded_at <= now() - interval '12 hours') -- Everybody whose 90 days are over, without those still in their 72 hours. ELSE p.deleted_at <= now() - interval '90 days' AND (n.before_outcome IS DISTINCT FROM 'queued' OR n.before_recorded_at <= now() - interval '72 hours') END ORDER BY p.deleted_at, p.id LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000); END;"
  },
  {
    signature:
      "awcms_record_profile_erasure_notice(uuid,uuid,text,text,uuid,text)",
    owner: ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_worker"],
    volatility: "v",
    returns: "text",
    // Reviewed in sql/1190.
    body: {
      sha256: "33e1b45ca02fa2e7e9d602d1b4af1d2ec0b7cc3783fcf66f42957799b6e5511b"
    }
  },
  {
    signature: "awcms_clear_erasure_notice_mail(uuid,integer)",
    owner: ERASURE_NOTIFIER_ROLE,
    executors: ["awcms_worker"],
    volatility: "v",
    returns: "set",
    // Reviewed in sql/1190.
    body: {
      sha256: "0af19a1c1bdd208a6efb578777518086e3cea69c30831c0874ff6b19040eaee7"
    }
  }
];

/**
 * `awcms_app` and the worker may put no mail of the notice categories in the queue. Its
 * body is that of sql/1192, which adds the two categories of the accounts.
 */
export const ERASURE_NOTICE_MAIL_TRIGGER: PinnedTrigger = {
  table: "awcms_email_messages",
  trigger: "awcms_email_messages_erasure_notice_guard",
  fn: "awcms_email_guard_erasure_notice",
  body: "DECLARE v_profile constant text[] := ARRAY['system.erasure_notice_before', 'system.erasure_notice_after']; v_account constant text[] := ARRAY['system.account_erasure_notice_before', 'system.account_erasure_notice_after']; v_keys text[] := ARRAY[NEW.category, NEW.template_key]; BEGIN IF TG_OP = 'UPDATE' THEN v_keys := v_keys || ARRAY[OLD.category, OLD.template_key]; END IF; IF v_keys && (v_profile || v_account) THEN -- An owner of the functions does two things to a mail: it cancels one that still -- waits and leaves its text, or it removes the text and leaves the status. IF TG_OP = 'UPDATE' AND current_user IN ('awcms_erasure_notifier', 'awcms_account_erasure_notifier') AND NOT ( (NEW.status = 'cancelled' AND OLD.status IN ('queued', 'retry_wait', 'sending') AND NEW.to_address IS NOT DISTINCT FROM OLD.to_address AND NEW.to_address_masked IS NOT DISTINCT FROM OLD.to_address_masked AND NEW.variables IS NOT DISTINCT FROM OLD.variables) OR (NEW.status = OLD.status AND NEW.to_address = '[erased]' AND NEW.to_address_masked = '[erased]' AND NEW.variables = '{}'::jsonb) ) THEN RAISE EXCEPTION 'awcms_email: EMAIL_ERASURE_NOTICE_CANCEL_OR_CLEAR' USING ERRCODE = '42501'; END IF; -- The dispatcher writes the status columns only, and those stay free. IF TG_OP = 'UPDATE' AND NEW.category IS NOT DISTINCT FROM OLD.category AND NEW.template_key IS NOT DISTINCT FROM OLD.template_key AND NEW.to_address IS NOT DISTINCT FROM OLD.to_address AND NEW.to_address_hash IS NOT DISTINCT FROM OLD.to_address_hash AND NEW.subject IS NOT DISTINCT FROM OLD.subject AND NEW.variables IS NOT DISTINCT FROM OLD.variables AND NEW.purpose IS NOT DISTINCT FROM OLD.purpose AND NEW.locale IS NOT DISTINCT FROM OLD.locale THEN RETURN NEW; END IF; IF NOT (current_user = 'awcms_erasure_notifier' AND v_keys <@ v_profile) AND NOT (current_user = 'awcms_account_erasure_notifier' AND v_keys <@ v_account) AND NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RAISE EXCEPTION 'awcms_email: EMAIL_ERASURE_NOTICE_RESERVED' USING ERRCODE = '42501'; END IF; END IF; RETURN NEW; END;"
};

export const ERASURE_NOTIFIER_FLOOR_POLICIES: readonly PinnedPolicy[] = [
  {
    table: "awcms_profiles",
    policy: "awcms_profiles_erasure_notifier_floor",
    role: ERASURE_NOTIFIER_ROLE,
    command: "r",
    expression:
      "(((display_name = '[erased]'::text) AND (legal_name = '[erased]'::text)) OR ((deleted_at IS NOT NULL) AND (deleted_at <= (now() - '83 days'::interval)) AND (NOT (EXISTS ( SELECT 1 FROM awcms_identities ri WHERE ((ri.tenant_id = awcms_profiles.tenant_id) AND (ri.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_procurement_suppliers rs WHERE ((rs.tenant_id = awcms_profiles.tenant_id) AND (rs.profile_id = awcms_profiles.id) AND (rs.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_hr_employments re WHERE ((re.tenant_id = awcms_profiles.tenant_id) AND (re.profile_id = awcms_profiles.id) AND (re.deleted_at IS NULL))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_whatsapp_messages rm WHERE ((rm.tenant_id = awcms_profiles.tenant_id) AND (rm.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_profile_entity_links rl WHERE ((rl.tenant_id = awcms_profiles.tenant_id) AND (rl.profile_id = awcms_profiles.id))))) AND (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_profiles.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key ~~ 'profile\\_identity.%'::text))))))))"
  },
  {
    table: "awcms_profile_identifiers",
    policy: "awcms_profile_identifiers_erasure_notifier_floor",
    role: ERASURE_NOTIFIER_ROLE,
    command: "r",
    expression:
      "((identifier_type = 'email'::text) AND (deleted_at IS NULL) AND (char_length(normalized_value) <= 254) AND (normalized_value ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$'::text) AND (EXISTS ( SELECT 1 FROM awcms_profiles p WHERE ((p.tenant_id = awcms_profile_identifiers.tenant_id) AND (p.id = awcms_profile_identifiers.profile_id)))))"
  },
  {
    table: "awcms_email_messages",
    policy: "awcms_email_messages_erasure_notifier_floor",
    role: ERASURE_NOTIFIER_ROLE,
    command: "a",
    expression: "",
    withCheck:
      "((category = ANY (ARRAY['system.erasure_notice_before'::text, 'system.erasure_notice_after'::text])) AND (template_key = category) AND (purpose = 'security'::text) AND (status = 'queued'::text) AND (sender_account_id IS NULL))"
  },
  {
    table: "awcms_email_messages",
    policy: "awcms_email_messages_erasure_notifier_read_floor",
    role: ERASURE_NOTIFIER_ROLE,
    command: "r",
    expression:
      "((category = ANY (ARRAY['system.erasure_notice_before'::text, 'system.erasure_notice_after'::text])) AND (EXISTS ( SELECT 1 FROM (awcms_data_lifecycle_erasure_notices n JOIN awcms_profiles p ON (((p.tenant_id = n.tenant_id) AND (p.id = n.profile_id)))) WHERE ((n.tenant_id = awcms_email_messages.tenant_id) AND ((awcms_email_messages.id = n.before_message_id) OR (awcms_email_messages.id = n.after_message_id)) AND (p.display_name = '[erased]'::text) AND (p.legal_name = '[erased]'::text)))))"
  },
  {
    table: "awcms_email_messages",
    policy: "awcms_email_messages_erasure_notifier_clear_floor",
    role: ERASURE_NOTIFIER_ROLE,
    command: "w",
    expression:
      "((category = ANY (ARRAY['system.erasure_notice_before'::text, 'system.erasure_notice_after'::text])) AND (EXISTS ( SELECT 1 FROM (awcms_data_lifecycle_erasure_notices n JOIN awcms_profiles p ON (((p.tenant_id = n.tenant_id) AND (p.id = n.profile_id)))) WHERE ((n.tenant_id = awcms_email_messages.tenant_id) AND ((awcms_email_messages.id = n.before_message_id) OR (awcms_email_messages.id = n.after_message_id)) AND (p.display_name = '[erased]'::text) AND (p.legal_name = '[erased]'::text)))) AND CASE WHEN (status = ANY (ARRAY['queued'::text, 'retry_wait'::text])) THEN true WHEN (status = 'sending'::text) THEN ((next_attempt_at IS NULL) OR (next_attempt_at <= now())) ELSE (NOT (EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds h WHERE ((h.tenant_id = awcms_email_messages.tenant_id) AND (h.status = 'active'::text) AND ((h.descriptor_key IS NULL) OR (h.descriptor_key = 'email.messages'::text)))))) END)",
    withCheck:
      "((status = 'cancelled'::text) OR ((status = ANY (ARRAY['sent'::text, 'failed'::text, 'suppressed'::text])) AND (to_address = '[erased]'::text) AND (to_address_masked = '[erased]'::text) AND (variables = '{}'::jsonb)))"
  }
];

/** The worker deletes a notice only when its retention is over. */
export const ERASURE_NOTICE_RETENTION_FLOOR: PinnedPolicy = {
  table: "awcms_data_lifecycle_erasure_notices",
  policy: "awcms_data_lifecycle_erasure_notices_worker_retention_floor",
  role: "awcms_worker",
  command: "d",
  expression:
    "(GREATEST(created_at, before_recorded_at) < (now() - '730 days'::interval))"
};

/** EVERY privilege the role holds, as columns. */
export const ERASURE_NOTIFIER_COLUMN_GRANTS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  awcms_data_lifecycle_erasure_notices: {
    INSERT: [
      "before_message_id",
      "before_outcome",
      "before_recorded_at",
      "episode_started_at",
      "profile_id",
      "tenant_id"
    ],
    SELECT: [
      "after_message_id",
      "after_outcome",
      "after_recorded_at",
      "before_message_id",
      "before_outcome",
      "before_recorded_at",
      "episode_started_at",
      "profile_id",
      "tenant_id"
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
  awcms_email_worker_categories: { SELECT: ["category"] },
  awcms_hr_employments: { SELECT: ["deleted_at", "profile_id", "tenant_id"] },
  awcms_identities: { SELECT: ["profile_id", "tenant_id"] },
  awcms_procurement_suppliers: {
    SELECT: ["deleted_at", "profile_id", "tenant_id"]
  },
  // sql/1250 (Issue #2463): a restricted person is not told.
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"]
  },
  awcms_profile_entity_links: { SELECT: ["profile_id", "tenant_id"] },
  awcms_profile_identifiers: {
    SELECT: [
      "created_at",
      "deleted_at",
      "id",
      "identifier_type",
      "is_primary",
      "masked_value",
      "normalized_value",
      "profile_id",
      "tenant_id",
      "verification_status"
    ]
  },
  awcms_profiles: {
    SELECT: [
      "deleted_at",
      "display_name",
      "id",
      "legal_name",
      "profile_type",
      "tenant_id"
    ]
  },
  awcms_site_profile: {
    SELECT: ["contact_email", "contact_phone", "tenant_id"]
  },
  awcms_tenants: { SELECT: ["default_locale", "id", "status", "tenant_name"] },
  awcms_whatsapp_messages: { SELECT: ["profile_id", "tenant_id"] }
};

export const checkErasureNotifier = (db: Bun.SQL): Promise<string[]> =>
  checkDefinerOwner(db, {
    role: ERASURE_NOTIFIER_ROLE,
    grants: ERASURE_NOTIFIER_COLUMN_GRANTS,
    floors: ERASURE_NOTIFIER_FLOOR_POLICIES,
    signatures: ERASURE_NOTICE_FUNCTIONS.map((pin) => pin.signature),
    globalTables: ["awcms_tenants", "awcms_email_worker_categories"]
  });

/** STATE: counts over every active organization, for the warning. */
export type ErasureNoticeState = {
  /** Deleted more than 91 days ago, nothing keeps the profile, and it is still there. */
  overdue: number;
  /** Accounts whose 90 days are over, without any record of an attempt to tell the holder. */
  accountsNotTold: number;
  /** Organizations with a profile or an account that will be erased and no contact in their site profile. */
  tenantsWithoutContact: number;
  /** Mails of erased people that kept the address for more than 7 days; a legal hold is a reason. */
  mailsNotCleared: number;
  /** Mails to erased people that were neither sent nor cancelled 7 days after the erasure. */
  mailsWaiting: number;
};

export async function readErasureNoticeState(
  db: Bun.SQL
): Promise<ErasureNoticeState> {
  // The floor is a constant of this file, and the check above holds it to the database.
  const due = ERASURE_NOTIFIER_FLOOR_POLICIES[0]!.expression;
  const tenants = (await db`
    SELECT id FROM awcms_tenants WHERE status = 'active' ORDER BY id
  `) as { id: string }[];
  const state: ErasureNoticeState = {
    overdue: 0,
    accountsNotTold: 0,
    tenantsWithoutContact: 0,
    mailsNotCleared: 0,
    mailsWaiting: 0
  };

  for (const { id } of tenants) {
    await db.begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${id}, true)`;
      const rows = (await tx.unsafe(
        `SELECT
           (SELECT count(*)::int FROM awcms_profiles
            WHERE tenant_id = $1 AND deleted_at <= now() - interval '91 days'
              AND (display_name IS DISTINCT FROM '[erased]'
                   OR legal_name IS DISTINCT FROM '[erased]')
              AND ${due}
              -- Waiting on a restriction is not overdue (Issue #2463).
              AND NOT EXISTS (
                SELECT 1 FROM awcms_processing_restrictions pr
                WHERE pr.tenant_id = $1 AND pr.profile_id = awcms_profiles.id
                  AND pr.status IN ('requested', 'applied'))) AS overdue,
           (SELECT count(*)::int
            FROM awcms_retention_anonymization_eligible($1, NULL, false, 1000) e
            WHERE NOT EXISTS (
              SELECT 1 FROM awcms_data_lifecycle_erasure_notices n
              WHERE n.tenant_id = $1 AND n.tenant_user_id = e.tenant_user_id
                AND n.episode_started_at = e.deactivated_at
            )
            -- A rejected proposal is not made again, so nobody is told.
            AND NOT EXISTS (
              SELECT 1 FROM awcms_subject_requests r
              WHERE r.tenant_id = $1 AND r.subject_tenant_user_id = e.tenant_user_id
                AND r.origin = 'retention_sweep' AND r.status = 'rejected'
                AND r.requested_at >= e.deactivated_at
            )) AS accounts_not_told,
           (EXISTS (SELECT 1 FROM awcms_profiles
                    WHERE tenant_id = $1 AND deleted_at IS NOT NULL
                      AND profile_type = 'person'
                      AND display_name IS DISTINCT FROM '[erased]')
            OR EXISTS (SELECT 1 FROM awcms_tenant_users u
                       WHERE u.tenant_id = $1 AND u.status = 'inactive'
                         AND NOT EXISTS (
                           SELECT 1 FROM awcms_subject_requests r
                           WHERE r.tenant_id = $1 AND r.subject_tenant_user_id = u.id
                             AND r.request_type = 'erasure' AND r.status = 'completed'
                         )))
           AND NOT EXISTS (
             SELECT 1 FROM awcms_site_profile s
             WHERE s.tenant_id = $1
               AND (nullif(btrim(s.contact_email), '') IS NOT NULL
                    OR nullif(btrim(s.contact_phone), '') IS NOT NULL)
           ) AS without_contact,
           (SELECT count(*)::int
            FROM awcms_data_lifecycle_erasure_notices n
            JOIN awcms_email_messages m ON m.tenant_id = n.tenant_id
             AND m.id IN (n.before_message_id, n.after_message_id)
            WHERE n.tenant_id = $1 AND m.to_address <> '[erased]'
              AND m.status IN ('sent', 'failed', 'cancelled', 'suppressed')
              AND coalesce(m.sent_at, m.updated_at) < now() - interval '7 days'
              AND CASE WHEN n.tenant_user_id IS NULL
                       THEN n.after_recorded_at < now() - interval '7 days'
                         AND EXISTS (
                           SELECT 1 FROM awcms_profiles p
                           WHERE p.tenant_id = $1 AND p.id = n.profile_id
                             AND p.display_name = '[erased]'
                             AND p.legal_name = '[erased]')
                       ELSE EXISTS (
                         SELECT 1 FROM awcms_subject_requests r
                         WHERE r.tenant_id = $1
                           AND r.subject_tenant_user_id = n.tenant_user_id
                           AND r.request_type = 'erasure' AND r.status = 'completed'
                           AND r.decided_at < now() - interval '7 days')
                  END) AS not_cleared,
           (SELECT count(*)::int
            FROM awcms_data_lifecycle_erasure_notices n
            JOIN awcms_email_messages m ON m.tenant_id = n.tenant_id
             AND m.id IN (n.before_message_id, n.after_message_id)
            WHERE n.tenant_id = $1
              AND m.status IN ('queued', 'retry_wait', 'sending')
              AND CASE WHEN n.tenant_user_id IS NULL
                       THEN coalesce(n.after_recorded_at, n.before_recorded_at)
                              < now() - interval '7 days'
                         AND EXISTS (
                           SELECT 1 FROM awcms_profiles p
                           WHERE p.tenant_id = $1 AND p.id = n.profile_id
                             AND p.display_name = '[erased]'
                             AND p.legal_name = '[erased]')
                       ELSE EXISTS (
                         SELECT 1 FROM awcms_subject_requests r
                         WHERE r.tenant_id = $1
                           AND r.subject_tenant_user_id = n.tenant_user_id
                           AND r.request_type = 'erasure' AND r.status = 'completed'
                           AND r.decided_at < now() - interval '7 days')
                  END) AS waiting`,
        [id]
      )) as {
        overdue: number;
        accounts_not_told: number;
        without_contact: boolean;
        not_cleared: number;
        waiting: number;
      }[];

      state.overdue += rows[0]!.overdue;
      state.accountsNotTold += rows[0]!.accounts_not_told;
      state.mailsNotCleared += rows[0]!.not_cleared;
      state.mailsWaiting += rows[0]!.waiting;
      if (rows[0]!.without_contact) state.tenantsWithoutContact += 1;
    });
  }

  return state;
}
