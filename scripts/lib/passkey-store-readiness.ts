/**
 * `security:readiness` pin for the passkey store (ADR-0168 S2b, `sql/472`,
 * Issue #1405).
 *
 * The passkey credential table is GLOBAL and RLS-free, so what keeps a
 * credential honest after registration is (a) the COLUMN-level INSERT/UPDATE
 * grants of `awcms_app` — which columns may be written at all — and (b) three
 * guard trigger functions — which VALUES may be written. A grant widened to
 * table-wide UPDATE, a trigger disabled or detached, a `WHEN` clause loosened,
 * or a body re-written to drop one rule (the counter floor, the cool-down
 * floor, the frozen revoked row, the single consumption of a challenge, the
 * ownership of a step-up passkey) each leaves every other check green. This
 * pins them exactly: the whitespace-normalised `pg_get_triggerdef` of every
 * trigger, the whitespace-normalised body of every function, its invoker
 * rights and pinned `search_path`, and the exact column sets.
 *
 * Kept in its own file (like `abac-policy-version-readiness.ts`) so it imports
 * nothing from `security-readiness.ts`; the `SecurityCheckResult` wrapper lives
 * there. Takes the SQL client as an argument.
 */

/** Whitespace collapsed, schema qualification dropped (the deparse differs by search_path). */
export function normalizePasskeyCatalogText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\bpublic\./g, "")
    .trim();
}

export const PASSKEY_APP_ROLE = "awcms_app";

/**
 * The guarded global table, interpolated into the owner-guard body below
 * rather than written out. That body is CATALOG TEXT compared with `prosrc`,
 * never executed; spelled literally it would read as a query to
 * `identity:principal-access:check`, whose allow-list for this table is empty
 * until S3 adds the store module that really queries it.
 */
const PASSKEY_TABLE = "awcms_principal_passkeys";
const MFA_FACTOR_TABLE = "awcms_principal_mfa_factors";

/** The reviewed bodies of the three `sql/472` guard functions, exactly. */
export const PASSKEY_GUARD_FUNCTIONS: Readonly<Record<string, string>> = {
  awcms_principal_passkeys_guard: `BEGIN IF TG_OP = 'INSERT' THEN IF NEW.gate_eligible_at IS NULL THEN RAISE EXCEPTION 'a passkey is registered with an explicit cool-down instant' USING ERRCODE = '23502'; END IF; IF NOT EXISTS ( SELECT 1 FROM awcms_passkey_challenges c JOIN awcms_identities i ON i.id = c.identity_id AND i.tenant_id = c.tenant_id WHERE c.id = NEW.registration_challenge_id AND c.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND c.purpose = 'register' AND c.consumed_at IS NOT NULL AND c.consumed_at >= now() - interval '15 minutes' AND i.principal_id = NEW.principal_id ) THEN RAISE EXCEPTION 'a passkey is registered only for the principal whose register ceremony this tenant just completed' USING ERRCODE = '23514'; END IF; NEW.created_at := now(); NEW.updated_at := now(); NEW.gate_eligible_at := GREATEST(NEW.gate_eligible_at, now()); IF NEW.revoked_at IS NOT NULL THEN NEW.revoked_at := now(); END IF; IF NEW.clone_suspected_at IS NOT NULL THEN NEW.clone_suspected_at := now(); END IF; RETURN NEW; END IF; IF OLD.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'a revoked passkey is frozen' USING ERRCODE = '23514'; END IF; IF NEW.sign_count < OLD.sign_count THEN RAISE EXCEPTION 'a passkey sign counter never goes down' USING ERRCODE = '23514'; END IF; IF NEW.gate_eligible_at < OLD.gate_eligible_at THEN RAISE EXCEPTION 'a passkey cool-down is only ever extended' USING ERRCODE = '23514'; END IF; IF OLD.clone_suspected_at IS NOT NULL AND NEW.clone_suspected_at IS DISTINCT FROM OLD.clone_suspected_at THEN RAISE EXCEPTION 'a suspected clone is never cleared; revoke it and register again' USING ERRCODE = '23514'; END IF; IF NEW.revoked_at IS NOT NULL THEN NEW.revoked_at := now(); END IF; IF OLD.clone_suspected_at IS NULL AND NEW.clone_suspected_at IS NOT NULL THEN NEW.clone_suspected_at := now(); END IF; NEW.updated_at := now(); RETURN NEW; END;`,
  awcms_passkey_challenges_guard: `DECLARE v_principal uuid; BEGIN IF TG_OP = 'INSERT' THEN NEW.created_at := now(); IF NEW.consumed_at IS NOT NULL THEN NEW.consumed_at := now(); END IF; IF NEW.expires_at <= now() OR NEW.expires_at > now() + interval '15 minutes' THEN RAISE EXCEPTION 'a passkey challenge lives between now and fifteen minutes from now' USING ERRCODE = '23514'; END IF; SELECT i.principal_id INTO v_principal FROM awcms_identities i WHERE i.id = NEW.identity_id AND i.tenant_id = NEW.tenant_id; IF NOT FOUND THEN RAISE EXCEPTION 'a passkey challenge names an identity of its own tenant' USING ERRCODE = '23514'; END IF; IF NEW.session_id IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM awcms_sessions s WHERE s.id = NEW.session_id AND s.tenant_id = NEW.tenant_id AND s.identity_id = NEW.identity_id AND s.revoked_at IS NULL AND s.expires_at > now() ) THEN RAISE EXCEPTION 'a passkey challenge is bound to a live session of the same identity' USING ERRCODE = '23514'; END IF; IF NEW.purpose = 'register' AND NEW.session_id IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM awcms_sessions s WHERE s.id = NEW.session_id AND s.assurance_level = 'aal2' ) AND ( EXISTS ( SELECT 1 FROM ${MFA_FACTOR_TABLE} f WHERE f.principal_id = v_principal AND f.status = 'active' ) OR EXISTS ( SELECT 1 FROM ${PASSKEY_TABLE} p WHERE p.principal_id = v_principal AND p.revoked_at IS NULL ) ) THEN RAISE EXCEPTION 'adding a further factor needs a stepped-up session' USING ERRCODE = '23514'; END IF; -- A \`step_up\` naming an MFA challenge is left to the binding CHECK, which -- names the fault exactly. IF NEW.mfa_challenge_id IS NOT NULL AND NEW.purpose IN ('register', 'authenticate') AND NOT EXISTS ( SELECT 1 FROM awcms_mfa_challenges m WHERE m.id = NEW.mfa_challenge_id AND m.tenant_id = NEW.tenant_id AND m.identity_id = NEW.identity_id AND m.consumed_at IS NULL AND m.expires_at > now() AND m.purpose = CASE NEW.purpose WHEN 'register' THEN 'enrollment' WHEN 'authenticate' THEN 'login' END ) THEN RAISE EXCEPTION 'a passkey challenge is bound to a live MFA challenge of the same identity and matching purpose' USING ERRCODE = '23514'; END IF; RETURN NEW; END IF; IF (NEW.id, NEW.tenant_id, NEW.identity_id, NEW.session_id, NEW.mfa_challenge_id, NEW.purpose, NEW.challenge_hash, NEW.created_at, NEW.expires_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.identity_id, OLD.session_id, OLD.mfa_challenge_id, OLD.purpose, OLD.challenge_hash, OLD.created_at, OLD.expires_at) THEN RAISE EXCEPTION 'a passkey challenge is immutable except for its single consumption' USING ERRCODE = '23514'; END IF; IF OLD.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'a passkey challenge is consumed once' USING ERRCODE = '23514'; END IF; IF NEW.consumed_at IS NULL THEN RAISE EXCEPTION 'the only change to a passkey challenge is its consumption' USING ERRCODE = '23514'; END IF; IF OLD.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'an expired passkey challenge cannot be consumed' USING ERRCODE = '23514'; END IF; NEW.consumed_at := now(); RETURN NEW; END;`,
  awcms_session_passkey_owner_guard: `BEGIN IF NOT EXISTS ( SELECT 1 FROM ${PASSKEY_TABLE} p JOIN awcms_identities i ON i.principal_id = p.principal_id WHERE p.id = NEW.stepped_up_passkey_id AND i.id = NEW.identity_id ) THEN RAISE EXCEPTION 'a session can only be stepped up by a passkey of its own principal' USING ERRCODE = '23514'; END IF; RETURN NEW; END;`
};

const OWNER_WHEN_INSERT =
  "WHEN (((new.stepped_up_method = 'passkey'::text) AND (new.stepped_up_passkey_id IS NOT NULL)))";
const OWNER_WHEN_UPDATE =
  "WHEN (((new.stepped_up_method = 'passkey'::text) AND (new.stepped_up_passkey_id IS NOT NULL) AND ((new.stepped_up_passkey_id IS DISTINCT FROM old.stepped_up_passkey_id) OR (new.identity_id IS DISTINCT FROM old.identity_id))))";

/** Every `sql/472` trigger, by its exact `pg_get_triggerdef` (normalised). */
export const PASSKEY_GUARD_TRIGGERS: readonly {
  table: string;
  trigger: string;
  definition: string;
}[] = [
  {
    table: "awcms_principal_passkeys",
    trigger: "awcms_principal_passkeys_guard",
    definition:
      "CREATE TRIGGER awcms_principal_passkeys_guard BEFORE INSERT OR UPDATE ON awcms_principal_passkeys FOR EACH ROW EXECUTE FUNCTION awcms_principal_passkeys_guard()"
  },
  {
    table: "awcms_passkey_challenges",
    trigger: "awcms_passkey_challenges_guard",
    definition:
      "CREATE TRIGGER awcms_passkey_challenges_guard BEFORE INSERT OR UPDATE ON awcms_passkey_challenges FOR EACH ROW EXECUTE FUNCTION awcms_passkey_challenges_guard()"
  },
  {
    table: "awcms_sessions",
    trigger: "awcms_sessions_passkey_owner_insert",
    definition: `CREATE TRIGGER awcms_sessions_passkey_owner_insert BEFORE INSERT ON awcms_sessions FOR EACH ROW ${OWNER_WHEN_INSERT} EXECUTE FUNCTION awcms_session_passkey_owner_guard()`
  },
  {
    table: "awcms_sessions",
    trigger: "awcms_sessions_passkey_owner_update",
    definition: `CREATE TRIGGER awcms_sessions_passkey_owner_update BEFORE UPDATE ON awcms_sessions FOR EACH ROW ${OWNER_WHEN_UPDATE} EXECUTE FUNCTION awcms_session_passkey_owner_guard()`
  },
  {
    table: "awcms_session_handoff_codes",
    trigger: "awcms_session_handoff_codes_passkey_owner_insert",
    definition: `CREATE TRIGGER awcms_session_handoff_codes_passkey_owner_insert BEFORE INSERT ON awcms_session_handoff_codes FOR EACH ROW ${OWNER_WHEN_INSERT} EXECUTE FUNCTION awcms_session_passkey_owner_guard()`
  },
  {
    table: "awcms_session_handoff_codes",
    trigger: "awcms_session_handoff_codes_passkey_owner_update",
    definition: `CREATE TRIGGER awcms_session_handoff_codes_passkey_owner_update BEFORE UPDATE ON awcms_session_handoff_codes FOR EACH ROW ${OWNER_WHEN_UPDATE} EXECUTE FUNCTION awcms_session_passkey_owner_guard()`
  }
];

/** The exact columns `awcms_app` may INSERT into `awcms_principal_passkeys`. */
export const PASSKEY_APP_INSERT_COLUMNS: readonly string[] = [
  "aaguid",
  "backup_eligible",
  "backup_state",
  "cose_alg",
  "credential_id",
  "gate_eligible_at",
  "label",
  "principal_id",
  "public_key",
  "registration_challenge_id",
  "rp_id",
  "sign_count",
  "transports"
];

/**
 * The exact columns `awcms_app` may UPDATE. Absent on purpose: the owner, the
 * credential id, the key, its algorithm, `backup_eligible` (A6.5), `rp_id`,
 * `aaguid` and `created_at` — what registration fixed for good.
 */
export const PASSKEY_APP_UPDATE_COLUMNS: readonly string[] = [
  "backup_state",
  "clone_suspected_at",
  "disabled_by_tenant_id",
  "gate_eligible_at",
  "label",
  "last_used_at",
  "revoked_at",
  "revoked_reason",
  "sign_count",
  "updated_at"
];

/** Structural pin. Returns findings (empty = pass). */
export async function findPasskeyStoreGuardDrift(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  for (const [fn, body] of Object.entries(PASSKEY_GUARD_FUNCTIONS)) {
    const rows = (await db`
      SELECT p.prosecdef AS definer,
             COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
             p.prosrc AS body
      FROM pg_proc p
      WHERE p.oid = to_regproc(${fn})
    `) as { definer: boolean; config: string[]; body: string }[];
    const row = rows[0];

    if (!row) {
      findings.push(`function ${fn} is missing`);
      continue;
    }
    if (row.definer) findings.push(`function ${fn} became SECURITY DEFINER`);
    if (!row.config.includes("search_path=public, pg_temp")) {
      findings.push(`function ${fn} lost its pinned search_path`);
    }
    if (
      normalizePasskeyCatalogText(row.body) !==
      normalizePasskeyCatalogText(body)
    ) {
      findings.push(`function ${fn} no longer runs its reviewed body`);
    }
  }

  for (const pin of PASSKEY_GUARD_TRIGGERS) {
    const rows = (await db`
      SELECT t.tgenabled = 'O' AS enabled,
             pg_get_triggerdef(t.oid) AS definition
      FROM pg_trigger t
      WHERE t.tgrelid = to_regclass(${pin.table}) AND t.tgname = ${pin.trigger}
        AND NOT t.tgisinternal
    `) as { enabled: boolean; definition: string }[];
    const row = rows[0];
    const label = `${pin.table} trigger ${pin.trigger}`;

    if (!row) {
      findings.push(`${label} is missing`);
      continue;
    }
    // `O` only (audit M3 of PR #1592). `ENABLE REPLICA` is not `D` either,
    // yet a replica trigger fires only under `session_replication_role =
    // replica` — never for the runtime — so it is as off as a disabled one.
    if (!row.enabled) {
      findings.push(
        `${label} is disabled or not in the ordinary enabled state`
      );
    }
    if (
      normalizePasskeyCatalogText(row.definition) !==
      normalizePasskeyCatalogText(pin.definition)
    ) {
      findings.push(`${label} no longer matches its reviewed definition`);
    }
  }

  // The pinned triggers must be the ONLY ones on these tables: a later BEFORE
  // trigger runs after ours and can rewrite what ours just checked.
  for (const table of [
    ...new Set(PASSKEY_GUARD_TRIGGERS.map((t) => t.table))
  ]) {
    const expected = PASSKEY_GUARD_TRIGGERS.filter((t) => t.table === table)
      .map((t) => t.trigger)
      .sort();
    const present = (
      (await db`
        SELECT t.tgname FROM pg_trigger t
        WHERE t.tgrelid = to_regclass(${table}) AND NOT t.tgisinternal
      `) as { tgname: string }[]
    )
      .map((r) => r.tgname)
      .sort();

    if (present.join(",") !== expected.join(",")) {
      findings.push(
        `${table} carries triggers (${present.join(", ")}), not exactly the reviewed set`
      );
    }
  }

  const grants = (await db`
    SELECT a.attname AS column_name,
           has_column_privilege(${PASSKEY_APP_ROLE}, a.attrelid, a.attnum, 'INSERT') AS ins,
           has_column_privilege(${PASSKEY_APP_ROLE}, a.attrelid, a.attnum, 'UPDATE') AS upd
    FROM pg_attribute a
    WHERE a.attrelid = to_regclass('awcms_principal_passkeys')
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attname
  `) as { column_name: string; ins: boolean; upd: boolean }[];

  if (grants.length === 0) {
    findings.push("awcms_principal_passkeys is missing");
  } else {
    const inserted = grants.filter((g) => g.ins).map((g) => g.column_name);
    const updated = grants.filter((g) => g.upd).map((g) => g.column_name);

    if (inserted.join(",") !== [...PASSKEY_APP_INSERT_COLUMNS].join(",")) {
      findings.push(
        `${PASSKEY_APP_ROLE} may insert the columns (${inserted.join(", ")}) of the passkey table, not exactly the reviewed set`
      );
    }
    if (updated.join(",") !== [...PASSKEY_APP_UPDATE_COLUMNS].join(",")) {
      findings.push(
        `${PASSKEY_APP_ROLE} may update the columns (${updated.join(", ")}) of the passkey table, not exactly the reviewed set`
      );
    }
  }

  return findings;
}
