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
 *
 * Issue #1608 (the S3 prerequisites, `sql/550` and `sql/551`) adds to the same
 * pin: the per-principal credential ceiling trigger, the owner guard's refusal
 * of a revoked or quarantined credential, the principal's WebAuthn user handle
 * (column, constraint, unique index, the two triggers that make it
 * database-generated and immutable, and who may read it), and the worker's
 * RESTRICTIVE purge floor on the challenge table — the last one both pinned to
 * its exact canonical expression AND probed in a rolled-back transaction.
 *
 * Kept in its own file (like `abac-policy-version-readiness.ts`) so it imports
 * nothing from `security-readiness.ts`; the `SecurityCheckResult` wrapper lives
 * there. Takes the SQL client as an argument.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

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
/** Interpolated for the same reason as `PASSKEY_TABLE`: catalog text, never run. */
const PRINCIPAL_TABLE = "awcms_principals";

/**
 * The reviewed bodies of the guard functions, exactly: the three of `sql/472`
 * (the owner guard as REPLACED by `sql/550`) and the two of `sql/550`/`sql/551`.
 */
export const PASSKEY_GUARD_FUNCTIONS: Readonly<Record<string, string>> = {
  awcms_principal_passkeys_guard: `BEGIN IF TG_OP = 'INSERT' THEN IF NEW.gate_eligible_at IS NULL THEN RAISE EXCEPTION 'a passkey is registered with an explicit cool-down instant' USING ERRCODE = '23502'; END IF; IF NOT EXISTS ( SELECT 1 FROM awcms_passkey_challenges c JOIN awcms_identities i ON i.id = c.identity_id AND i.tenant_id = c.tenant_id WHERE c.id = NEW.registration_challenge_id AND c.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND c.purpose = 'register' AND c.consumed_at IS NOT NULL AND c.consumed_at >= now() - interval '15 minutes' AND i.principal_id = NEW.principal_id ) THEN RAISE EXCEPTION 'a passkey is registered only for the principal whose register ceremony this tenant just completed' USING ERRCODE = '23514'; END IF; NEW.created_at := now(); NEW.updated_at := now(); NEW.gate_eligible_at := GREATEST(NEW.gate_eligible_at, now()); IF NEW.revoked_at IS NOT NULL THEN NEW.revoked_at := now(); END IF; IF NEW.clone_suspected_at IS NOT NULL THEN NEW.clone_suspected_at := now(); END IF; RETURN NEW; END IF; IF OLD.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'a revoked passkey is frozen' USING ERRCODE = '23514'; END IF; IF NEW.sign_count < OLD.sign_count THEN RAISE EXCEPTION 'a passkey sign counter never goes down' USING ERRCODE = '23514'; END IF; IF NEW.gate_eligible_at < OLD.gate_eligible_at THEN RAISE EXCEPTION 'a passkey cool-down is only ever extended' USING ERRCODE = '23514'; END IF; IF OLD.clone_suspected_at IS NOT NULL AND NEW.clone_suspected_at IS DISTINCT FROM OLD.clone_suspected_at THEN RAISE EXCEPTION 'a suspected clone is never cleared; revoke it and register again' USING ERRCODE = '23514'; END IF; IF NEW.revoked_at IS NOT NULL THEN NEW.revoked_at := now(); END IF; IF OLD.clone_suspected_at IS NULL AND NEW.clone_suspected_at IS NOT NULL THEN NEW.clone_suspected_at := now(); END IF; NEW.updated_at := now(); RETURN NEW; END;`,
  awcms_passkey_challenges_guard: `DECLARE v_principal uuid; BEGIN IF TG_OP = 'INSERT' THEN NEW.created_at := now(); IF NEW.consumed_at IS NOT NULL THEN NEW.consumed_at := now(); END IF; IF NEW.expires_at <= now() OR NEW.expires_at > now() + interval '15 minutes' THEN RAISE EXCEPTION 'a passkey challenge lives between now and fifteen minutes from now' USING ERRCODE = '23514'; END IF; SELECT i.principal_id INTO v_principal FROM awcms_identities i WHERE i.id = NEW.identity_id AND i.tenant_id = NEW.tenant_id; IF NOT FOUND THEN RAISE EXCEPTION 'a passkey challenge names an identity of its own tenant' USING ERRCODE = '23514'; END IF; IF NEW.session_id IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM awcms_sessions s WHERE s.id = NEW.session_id AND s.tenant_id = NEW.tenant_id AND s.identity_id = NEW.identity_id AND s.revoked_at IS NULL AND s.expires_at > now() ) THEN RAISE EXCEPTION 'a passkey challenge is bound to a live session of the same identity' USING ERRCODE = '23514'; END IF; IF NEW.purpose = 'register' AND NEW.session_id IS NOT NULL AND NOT EXISTS ( SELECT 1 FROM awcms_sessions s WHERE s.id = NEW.session_id AND s.assurance_level = 'aal2' ) AND ( EXISTS ( SELECT 1 FROM ${MFA_FACTOR_TABLE} f WHERE f.principal_id = v_principal AND f.status = 'active' ) OR EXISTS ( SELECT 1 FROM ${PASSKEY_TABLE} p WHERE p.principal_id = v_principal AND p.revoked_at IS NULL ) ) THEN RAISE EXCEPTION 'adding a further factor needs a stepped-up session' USING ERRCODE = '23514'; END IF; -- A \`step_up\` naming an MFA challenge is left to the binding CHECK, which -- names the fault exactly. IF NEW.mfa_challenge_id IS NOT NULL AND NEW.purpose IN ('register', 'authenticate') AND NOT EXISTS ( SELECT 1 FROM awcms_mfa_challenges m WHERE m.id = NEW.mfa_challenge_id AND m.tenant_id = NEW.tenant_id AND m.identity_id = NEW.identity_id AND m.consumed_at IS NULL AND m.expires_at > now() AND m.purpose = CASE NEW.purpose WHEN 'register' THEN 'enrollment' WHEN 'authenticate' THEN 'login' END ) THEN RAISE EXCEPTION 'a passkey challenge is bound to a live MFA challenge of the same identity and matching purpose' USING ERRCODE = '23514'; END IF; RETURN NEW; END IF; IF (NEW.id, NEW.tenant_id, NEW.identity_id, NEW.session_id, NEW.mfa_challenge_id, NEW.purpose, NEW.challenge_hash, NEW.created_at, NEW.expires_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.identity_id, OLD.session_id, OLD.mfa_challenge_id, OLD.purpose, OLD.challenge_hash, OLD.created_at, OLD.expires_at) THEN RAISE EXCEPTION 'a passkey challenge is immutable except for its single consumption' USING ERRCODE = '23514'; END IF; IF OLD.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'a passkey challenge is consumed once' USING ERRCODE = '23514'; END IF; IF NEW.consumed_at IS NULL THEN RAISE EXCEPTION 'the only change to a passkey challenge is its consumption' USING ERRCODE = '23514'; END IF; IF OLD.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'an expired passkey challenge cannot be consumed' USING ERRCODE = '23514'; END IF; NEW.consumed_at := now(); RETURN NEW; END;`,
  awcms_session_passkey_owner_guard: `DECLARE v_unusable boolean; BEGIN IF NOT EXISTS ( SELECT 1 FROM ${PASSKEY_TABLE} p JOIN awcms_identities i ON i.principal_id = p.principal_id WHERE p.id = NEW.stepped_up_passkey_id AND i.id = NEW.identity_id ) THEN RAISE EXCEPTION 'a session can only be stepped up by a passkey of its own principal' USING ERRCODE = '23514'; END IF; SELECT (p.revoked_at IS NOT NULL OR p.clone_suspected_at IS NOT NULL) INTO v_unusable FROM ${PASSKEY_TABLE} p WHERE p.id = NEW.stepped_up_passkey_id FOR SHARE; IF v_unusable IS TRUE THEN RAISE EXCEPTION 'a revoked or clone-suspected passkey cannot step up a session' USING ERRCODE = '23514'; END IF; RETURN NEW; END;`,
  awcms_principal_passkeys_limit_guard: `DECLARE v_active integer; BEGIN IF NEW.revoked_at IS NOT NULL THEN RETURN NEW; END IF; PERFORM 1 FROM ${PRINCIPAL_TABLE} WHERE id = NEW.principal_id FOR NO KEY UPDATE; SELECT count(*) INTO v_active FROM ${PASSKEY_TABLE} p WHERE p.principal_id = NEW.principal_id AND p.revoked_at IS NULL; IF v_active >= 10 THEN RAISE EXCEPTION 'a principal holds at most 10 active passkeys' USING ERRCODE = '23514'; END IF; RETURN NEW; END;`,
  awcms_principals_webauthn_user_handle_guard: `BEGIN IF TG_OP = 'INSERT' THEN NEW.webauthn_user_handle := sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())); RETURN NEW; END IF; RAISE EXCEPTION 'a principal WebAuthn user handle never changes' USING ERRCODE = '23514'; END;`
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
    // sql/550: the per-principal ceiling. A separate trigger, so it fires after
    // the ceremony check (BEFORE triggers run in name order).
    table: "awcms_principal_passkeys",
    trigger: "awcms_principal_passkeys_limit",
    definition:
      "CREATE TRIGGER awcms_principal_passkeys_limit BEFORE INSERT ON awcms_principal_passkeys FOR EACH ROW EXECUTE FUNCTION awcms_principal_passkeys_limit_guard()"
  },
  {
    // sql/551: the handle is database-generated at INSERT ...
    table: PRINCIPAL_TABLE,
    trigger: "awcms_principals_webauthn_user_handle_insert",
    definition: `CREATE TRIGGER awcms_principals_webauthn_user_handle_insert BEFORE INSERT ON ${PRINCIPAL_TABLE} FOR EACH ROW EXECUTE FUNCTION awcms_principals_webauthn_user_handle_guard()`
  },
  {
    // ... and never changes afterwards.
    table: PRINCIPAL_TABLE,
    trigger: "awcms_principals_webauthn_user_handle_update",
    definition: `CREATE TRIGGER awcms_principals_webauthn_user_handle_update BEFORE UPDATE ON ${PRINCIPAL_TABLE} FOR EACH ROW WHEN ((new.webauthn_user_handle IS DISTINCT FROM old.webauthn_user_handle)) EXECUTE FUNCTION awcms_principals_webauthn_user_handle_guard()`
  },
  {
    // sql/1370 (ADR-0209): AFTER, and it only records that the password changed.
    table: PRINCIPAL_TABLE,
    trigger: "awcms_principals_record_password_change",
    definition: `CREATE TRIGGER awcms_principals_record_password_change AFTER UPDATE OF password_hash ON ${PRINCIPAL_TABLE} FOR EACH ROW WHEN (((new.password_hash IS DISTINCT FROM old.password_hash) AND ((old.password_hash IS NOT NULL) OR (new.credential_epoch IS DISTINCT FROM old.credential_epoch)))) EXECUTE FUNCTION awcms_record_credential_change('password_changed')`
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

  findings.push(...(await findPrincipalHandleDrift(db)));
  findings.push(...(await findChallengePurgeFloorDrift(db)));

  return findings;
}

/** The exact canonical (`pg_get_expr`) text of the `sql/550` purge floor. */
export const PASSKEY_CHALLENGE_PURGE_FLOOR_EXPRESSION =
  "(expires_at < (now() - '1 day'::interval))";

export const PASSKEY_CHALLENGE_PURGE_FLOOR_POLICY =
  "awcms_passkey_challenges_worker_purge_floor";

const PASSKEY_WORKER_ROLE = "awcms_worker";

/**
 * The canonical (`pg_get_expr`) text of the handle's default AND the expression
 * the trigger writes: core `pg_catalog` functions only, so it resolves under any
 * `search_path` and needs no extension (see `sql/551`).
 */
export const PASSKEY_HANDLE_GENERATOR =
  "sha256(((uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())) || uuid_send(gen_random_uuid())))";

/**
 * An ALLOW-list, not a deny-list (audit of PR #1707, LOW-4): the only role that
 * may touch `webauthn_user_handle` is `awcms_app` (through its table-wide
 * grants), besides the table owner and superusers, who cannot be refused
 * anything. EVERY other role found in `pg_roles` (predefined `pg_*` roles
 * excluded: `pg_read_all_data` reads everything by design) must hold no SELECT,
 * INSERT or UPDATE on it, directly or through membership. A role added by a
 * later migration is therefore caught without anyone remembering to list it.
 */
export const PASSKEY_HANDLE_ALLOWED_ROLE = PASSKEY_APP_ROLE;

/**
 * `sql/551` (Issue #1608): the principal's WebAuthn user handle. Pins the
 * column (NOT NULL, database default), its CHECK and its unique index exactly,
 * and that no role beyond the runtime can touch it. The two triggers that make
 * it database-generated and immutable are pinned with the others above.
 */
export async function findPrincipalHandleDrift(db: Bun.SQL): Promise<string[]> {
  const findings: string[] = [];
  const column = (await db`
    SELECT a.attnotnull AS not_null,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass(${PRINCIPAL_TABLE})
      AND a.attname = 'webauthn_user_handle' AND NOT a.attisdropped
  `) as { not_null: boolean; default_expr: string | null }[];

  if (!column[0]) {
    return ["the principal WebAuthn user handle column is missing"];
  }
  if (!column[0].not_null) {
    findings.push("webauthn_user_handle is nullable");
  }
  if (
    normalizePasskeyCatalogText(column[0].default_expr ?? "") !==
    PASSKEY_HANDLE_GENERATOR
  ) {
    findings.push("webauthn_user_handle lost its database-generated default");
  } else {
    // The generator must RESOLVE under the search_path the trigger function
    // runs with (audit of PR #1707, LOW-2): a pgcrypto function living in
    // another schema would fail every principal INSERT. Nothing is written.
    try {
      const resolved = (await db.begin(async (tx) => {
        await tx`SET LOCAL search_path = public, pg_temp`;

        return tx.unsafe(
          `SELECT octet_length(${PASSKEY_HANDLE_GENERATOR}) AS n`
        );
      })) as { n: number }[];

      if (resolved[0]?.n !== 32) {
        findings.push(
          "the principal WebAuthn user handle generator does not yield 32 bytes"
        );
      }
    } catch (error) {
      findings.push(
        `the principal WebAuthn user handle generator does not resolve under search_path = public, pg_temp: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const check = (await db`
    SELECT pg_get_constraintdef(c.oid) AS def, c.convalidated AS validated
    FROM pg_constraint c
    WHERE c.conrelid = to_regclass(${PRINCIPAL_TABLE})
      AND c.conname = 'awcms_principals_webauthn_user_handle_length_check'
  `) as { def: string; validated: boolean }[];

  if (
    !check[0] ||
    !check[0].validated ||
    normalizePasskeyCatalogText(check[0].def) !==
      "CHECK (((octet_length(webauthn_user_handle) >= 32) AND (octet_length(webauthn_user_handle) <= 64)))"
  ) {
    findings.push(
      "webauthn_user_handle lost its 32 to 64 byte length check (A11)"
    );
  }

  const unique = (await db`
    SELECT 1
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = to_regclass(${PRINCIPAL_TABLE})
      AND i.indisunique AND i.indisvalid AND i.indnatts = 1
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND a.attname = 'webauthn_user_handle'
  `) as unknown[];

  if (unique.length === 0) {
    findings.push(
      "webauthn_user_handle is not covered by a valid, unconditional unique index"
    );
  }

  const others = (await db`
    SELECT r.rolname AS role
    FROM pg_roles r
    WHERE NOT r.rolsuper
      AND r.rolname <> ${PASSKEY_HANDLE_ALLOWED_ROLE}
      AND r.rolname NOT LIKE 'pg\_%'
      AND r.oid <> (SELECT c.relowner FROM pg_class c
                    WHERE c.oid = to_regclass(${PRINCIPAL_TABLE}))
    ORDER BY r.rolname
  `) as { role: string }[];

  for (const { role } of others) {
    for (const verb of ["SELECT", "INSERT", "UPDATE"]) {
      const held = (await db`
        SELECT has_column_privilege(
                 ${role}::name, to_regclass(${PRINCIPAL_TABLE})::oid,
                 'webauthn_user_handle', ${verb}::text) AS held
      `) as { held: boolean }[];

      if (held[0]?.held) {
        findings.push(
          `${role} holds ${verb} on the principal WebAuthn user handle`
        );
      }
    }
  }

  return findings;
}

class PurgeFloorProbeRollback extends Error {}

/**
 * `sql/550` (Issue #1608): the worker's DELETE on the challenge table is bound
 * by ONE restrictive policy, pinned here to its exact canonical expression
 * (command, restrictive, worker-only), then PROBED. The probe runs in ONE
 * transaction that is always rolled back: three challenges are seeded with
 * triggers and foreign keys suspended (`session_replication_role`, superuser
 * only — the INSERT guard would refuse a back-dated row, and the parents are
 * not needed to prove a row policy), then `SET LOCAL ROLE awcms_worker` tries to
 * delete each in its own savepoint. Exactly the challenge that expired two days
 * ago may go; never one that expired 23 hours ago (still inside the replay
 * window) or one that is live.
 *
 * Skipped (and said so by returning no finding) on a connection that is not a
 * superuser; the exact pin is then the guard.
 */
export async function findChallengePurgeFloorDrift(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const rows = (await db`
    SELECT NOT p.polpermissive AS restrictive,
           p.polcmd AS command,
           p.polroles = ARRAY[to_regrole(${PASSKEY_WORKER_ROLE})::oid] AS worker_only,
           pg_get_expr(p.polqual, p.polrelid) AS expression,
           p.polwithcheck IS NULL AS no_check
    FROM pg_policy p
    WHERE p.polrelid = to_regclass('awcms_passkey_challenges')
      AND p.polname = ${PASSKEY_CHALLENGE_PURGE_FLOOR_POLICY}
  `) as {
    restrictive: boolean;
    command: string;
    worker_only: boolean;
    expression: string | null;
    no_check: boolean;
  }[];
  const row = rows[0];

  if (!row) {
    findings.push(
      `policy ${PASSKEY_CHALLENGE_PURGE_FLOOR_POLICY} is missing: the worker may delete a live or just-consumed passkey challenge`
    );
  } else if (
    !row.restrictive ||
    row.command !== "d" ||
    !row.worker_only ||
    !row.no_check ||
    normalizePasskeyCatalogText(row.expression ?? "") !==
      PASSKEY_CHALLENGE_PURGE_FLOOR_EXPRESSION
  ) {
    findings.push(
      `policy ${PASSKEY_CHALLENGE_PURGE_FLOOR_POLICY} is no longer the reviewed restrictive worker-only DELETE floor (expires_at older than one day)`
    );
  }

  db = probeConnection(db);

  const can = (await db`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("findChallengePurgeFloorDrift", findings);
  }

  const tenant = crypto.randomUUID();
  const ids = { old: "", recent: "", live: "" };
  const gone = new Set<string>();

  try {
    await db.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const seed = async (expiresAgo: string, ttl: string): Promise<string> => {
        const inserted = (await tx`
          INSERT INTO awcms_passkey_challenges
            (tenant_id, identity_id, mfa_challenge_id, purpose, challenge_hash,
             created_at, expires_at)
          VALUES (${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
                  'authenticate',
                  ${crypto.getRandomValues(new Uint8Array(32))},
                  now() - ${expiresAgo}::interval - ${ttl}::interval,
                  now() - ${expiresAgo}::interval)
          RETURNING id
        `) as { id: string }[];

        return inserted[0]!.id;
      };

      ids.old = await seed("2 days", "5 minutes");
      // 23 hours: as close under the floor as a drift to a shorter one is caught.
      ids.recent = await seed("23 hours", "5 minutes");
      // A live challenge expires in the FUTURE: a negative "ago".
      ids.live = await seed("-5 minutes", "1 minute");

      await tx`SET LOCAL session_replication_role = origin`;
      await tx.unsafe(`SET LOCAL ROLE ${PASSKEY_WORKER_ROLE}`);

      for (const id of Object.values(ids)) {
        try {
          await tx.savepoint(async (sp) => {
            const deleted = (await sp`
              DELETE FROM awcms_passkey_challenges WHERE id = ${id}
              RETURNING id
            `) as { id: string }[];

            if (deleted.length > 0) gone.add(id);
          });
        } catch {
          // tx-swallow-ok: savepoint — a refused DELETE rolls back to the
          // savepoint only; the probe records "not gone".
        }
      }

      throw new PurgeFloorProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof PurgeFloorProbeRollback)) {
      findings.push(
        `the passkey challenge purge-floor probe could not run: ${error instanceof Error ? error.message : String(error)}`
      );

      return findings;
    }
  }

  if (!(gone.size === 1 && gone.has(ids.old))) {
    findings.push(
      `awcms_worker deleted ${gone.size} of 3 probe challenges where only the one expired two days ago was expected (the one-day purge floor no longer protects a live or recently expired passkey challenge, or the purge can no longer remove an expired one)`
    );
  }

  return findings;
}
