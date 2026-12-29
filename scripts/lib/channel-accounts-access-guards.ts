/**
 * The readiness pins and the behavioural probe of the channel-account access
 * guards (Issue #1215 M-c, `sql/398` and `sql/399`), used by
 * `scripts/security-readiness.ts`.
 *
 * What they protect: an account is `assigned` unless an administrator chose
 * otherwise, an assigned account is never left ownerless by a demotion, an
 * erasure that does orphan one leaves an audit row, and an account's business
 * scope and identity cannot be rewritten. The pins say the guards are the
 * reviewed ones; the probe says they DO what the review assumed, whatever the
 * text. Its own file, like the other probes, because it is readiness code that
 * opens a transaction (always rolled back).
 *
 * The pinned bodies below are the bodies of the migrations, verbatim.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

const AWCMS_CHANNEL_ACCOUNTS_IDENTITY_GUARD_BODY = `
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.account_kind IS DISTINCT FROM OLD.account_kind
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'a channel account identity (tenant, provider, kind, external id) is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.business_scope_type IS DISTINCT FROM OLD.business_scope_type
     OR NEW.business_scope_id IS DISTINCT FROM OLD.business_scope_id THEN
    RAISE EXCEPTION 'a channel account business scope is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted channel account is terminal'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
`;

const AWCMS_CHANNEL_ACCOUNTS_ACCESS_MODE_GUARD_BODY = `
BEGIN
  IF NEW.access_mode = 'assigned'
     AND OLD.access_mode IS DISTINCT FROM 'assigned' THEN
    -- The owner rows are SHARE-locked, not merely read: a concurrent DELETE of
    -- the only owner (a data-subject erasure takes no account lock) then waits
    -- for this transaction, and its orphan-audit trigger sees the account as
    -- 'assigned' and writes the trace. A plain read let both succeed unseen.
    PERFORM 1
    FROM awcms_channel_account_assignments AS a
    WHERE a.tenant_id = NEW.tenant_id
      AND a.account_id = NEW.id
      AND a.kind = 'owner'
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'an account can only become assigned when it has an owner'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
`;

const AWCMS_CHANNEL_ACCOUNT_ASSIGNMENTS_GUARD_BODY = `
DECLARE
  v_mode text;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.tenant_user_id IS DISTINCT FROM OLD.tenant_user_id
     OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'a channel account assignment tenant, account, person and id are immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.kind = 'owner' AND NEW.kind <> 'owner' THEN
    SELECT access_mode INTO v_mode
    FROM awcms_channel_accounts
    WHERE tenant_id = OLD.tenant_id AND id = OLD.account_id
      AND deleted_at IS NULL
    FOR UPDATE;

    IF v_mode = 'assigned' THEN
      -- SHARE-locked, so a concurrent erasure of "the other owner" waits for
      -- this transaction instead of both seeing the other remain.
      PERFORM 1
      FROM awcms_channel_account_assignments AS a
      WHERE a.tenant_id = OLD.tenant_id
        AND a.account_id = OLD.account_id
        AND a.kind = 'owner'
        AND a.id <> OLD.id
      FOR SHARE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'the last owner of an assigned channel account cannot be demoted'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
`;

const AWCMS_CHANNEL_ACCOUNT_ASSIGNMENTS_ORPHAN_AUDIT_BODY = `
BEGIN
  IF OLD.kind = 'owner'
     AND EXISTS (
       SELECT 1 FROM awcms_channel_accounts AS acc
       WHERE acc.tenant_id = OLD.tenant_id
         AND acc.id = OLD.account_id
         AND acc.deleted_at IS NULL
         AND acc.access_mode = 'assigned'
     )
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_account_assignments AS a
       WHERE a.tenant_id = OLD.tenant_id
         AND a.account_id = OLD.account_id
         AND a.kind = 'owner'
     ) THEN
    INSERT INTO awcms_audit_events
      (tenant_id, module_key, action, resource_type, resource_id, severity,
       message, attributes)
    VALUES
      (OLD.tenant_id, 'channel_accounts',
       'channel_accounts.account.owner_orphaned', 'channel_account',
       OLD.account_id::text, 'warning',
       'An assigned channel account lost its last owner; only its remaining assignees and the tenant administrators can reach it.',
       jsonb_build_object('accountId', OLD.account_id));
  END IF;

  RETURN NULL;
END;
`;

/** `sql/416` (Issue #1215, ADR-0170): the claim basis is chosen at INSERT and never changes. */
const AWCMS_CHANNEL_ACCOUNTS_CLAIM_BASIS_GUARD_BODY = `
BEGIN
  IF NEW.claim_basis IS DISTINCT FROM OLD.claim_basis THEN
    RAISE EXCEPTION 'the claim basis of a channel account is immutable'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
`;

/**
 * `sql/660` (Issue #1712): the "may publish" marker of a Telegram bot is never
 * CREATED set by a role that is not a superuser, is raised only on a connected
 * Telegram bot, and is cleared whenever the credential reference changes or the
 * account becomes terminal, so a re-enabled, restored or re-keyed bot must be
 * authorised again.
 */
const AWCMS_CHANNEL_ACCOUNTS_PUBLISH_AUTHORIZATION_GUARD_BODY = `
BEGIN
  -- An account is never CREATED already authorised by a role that is not a
  -- superuser: the application writes the marker only through the audited
  -- route, as an UPDATE of a connected bot. Without this an INSERT bypassed
  -- every rule below (a pending bot, a Page of another provider, no person).
  IF TG_OP = 'INSERT' THEN
    IF NEW.publish_authorized
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolsuper) THEN
      RAISE EXCEPTION 'a channel account is never created already authorised to publish'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  -- The person authorised THAT token: a credential reference that changed (a
  -- token swapped in, or taken away) carries no authorisation, whichever code
  -- wrote it.
  IF NEW.publish_authorized
     AND NEW.secret_id IS DISTINCT FROM OLD.secret_id THEN
    NEW.publish_authorized := false;
    NEW.publish_authorized_at := NULL;
  END IF;

  -- A terminal account carries no authorisation: reviving it (re-enabling a
  -- disabled bot, restoring a deleted one) is a new decision for a person.
  IF NEW.publish_authorized
     AND (
       NEW.deleted_at IS NOT NULL
       OR NEW.status IN ('revoked', 'disabled', 'deleted')
     ) THEN
    NEW.publish_authorized := false;
    NEW.publish_authorized_at := NULL;
  END IF;

  -- Raising it is allowed on a connected Telegram bot only: the person
  -- authorises a token that is in use, not one that is pending, degraded or
  -- retired, and not an account of another provider or kind.
  IF NEW.publish_authorized
     AND NOT OLD.publish_authorized
     AND (
       NEW.status IS DISTINCT FROM 'connected'
       OR NEW.provider IS DISTINCT FROM 'telegram'
       OR NEW.account_kind IS DISTINCT FROM 'bot'
       OR NEW.auth_mode IS DISTINCT FROM 'bot_token'
     ) THEN
    RAISE EXCEPTION 'only a connected Telegram bot can be authorised to publish'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
`;

/** Whitespace- and case-insensitive: the shape of `normalizePolicyExpression`, local so this file does not import the readiness script back. */
function normalise(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

type PinnedGuard = {
  table: string;
  trigger: string;
  fn: string;
  /** `pg_trigger.tgtype` exactly: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE (AFTER has no bit). */
  tgtype: number;
  /** Set when the trigger fires only on an UPDATE of this column (`UPDATE OF`). */
  updateOf: string | null;
  body: string;
};

export const CHANNEL_ACCOUNTS_ACCESS_GUARDS: readonly PinnedGuard[] = [
  {
    table: "awcms_channel_accounts",
    trigger: "awcms_channel_accounts_identity_guard",
    fn: "awcms_channel_accounts_identity_guard",
    tgtype: 1 | 2 | 16,
    updateOf: null,
    body: AWCMS_CHANNEL_ACCOUNTS_IDENTITY_GUARD_BODY
  },
  {
    table: "awcms_channel_accounts",
    trigger: "awcms_channel_accounts_access_mode_guard",
    fn: "awcms_channel_accounts_access_mode_guard",
    tgtype: 1 | 2 | 16,
    updateOf: "access_mode",
    body: AWCMS_CHANNEL_ACCOUNTS_ACCESS_MODE_GUARD_BODY
  },
  {
    table: "awcms_channel_accounts",
    trigger: "awcms_channel_accounts_claim_basis_guard",
    fn: "awcms_channel_accounts_claim_basis_guard",
    tgtype: 1 | 2 | 16,
    updateOf: "claim_basis",
    body: AWCMS_CHANNEL_ACCOUNTS_CLAIM_BASIS_GUARD_BODY
  },
  {
    table: "awcms_channel_accounts",
    trigger: "awcms_channel_accounts_publish_authorization_guard",
    fn: "awcms_channel_accounts_publish_authorization_guard",
    tgtype: 1 | 2 | 4 | 16,
    updateOf: null,
    body: AWCMS_CHANNEL_ACCOUNTS_PUBLISH_AUTHORIZATION_GUARD_BODY
  },
  {
    table: "awcms_channel_account_assignments",
    trigger: "awcms_channel_account_assignments_guard",
    fn: "awcms_channel_account_assignments_guard",
    tgtype: 1 | 2 | 16,
    updateOf: null,
    body: AWCMS_CHANNEL_ACCOUNT_ASSIGNMENTS_GUARD_BODY
  },
  {
    table: "awcms_channel_account_assignments",
    trigger: "awcms_channel_account_assignments_orphan_audit",
    fn: "awcms_channel_account_assignments_orphan_audit",
    tgtype: 1 | 8,
    updateOf: null,
    body: AWCMS_CHANNEL_ACCOUNT_ASSIGNMENTS_ORPHAN_AUDIT_BODY
  }
];

/** The `CHECK` that keeps `access_mode` to the two reviewed values, as `pg_get_constraintdef` prints it, normalised. */
const ACCESS_MODE_CHECK = normalise(
  "CHECK ((access_mode = ANY (ARRAY['assigned'::text, 'tenant_wide'::text])))"
);

/** `sql/660`: the instant is present exactly when the marker is, as `pg_get_constraintdef` prints it, normalised. */
const PUBLISH_AUTHORIZED_AT_CHECK = normalise(
  "CHECK ((publish_authorized = (publish_authorized_at IS NOT NULL)))"
);

/**
 * The exact pins (#1215 M-c, sql/398 and sql/399): the column is `text NOT NULL`
 * defaulting to the CLOSED mode, the `CHECK` admits exactly the two modes, and
 * each guard trigger exists, is enabled for ordinary sessions, fires on the
 * reviewed events, is `SECURITY INVOKER` with a pinned `search_path`, and runs
 * the reviewed body. A widening (a default of `tenant_wide`, a dropped or
 * disabled guard, a body that no longer refuses) is a finding. Substring tests
 * (`LIKE '%last owner%'`) are deliberately not used: a hollowed-out function
 * that still names its message would pass them.
 */
export async function pinChannelAccountsAccessGuards(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const column = (await sql`
    SELECT a.attnotnull AS not_null,
           format_type(a.atttypid, a.atttypmod) AS type,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr,
           (SELECT pg_get_constraintdef(c.oid)
              FROM pg_constraint c
              WHERE c.conrelid = a.attrelid
                AND c.conname = 'awcms_channel_accounts_access_mode_check'
                AND c.convalidated) AS check_def
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass('awcms_channel_accounts')
      AND a.attname = 'access_mode' AND NOT a.attisdropped
  `) as {
    not_null: boolean;
    type: string;
    default_expr: string | null;
    check_def: string | null;
  }[];
  const col = column[0];

  if (!col) {
    findings.push("awcms_channel_accounts.access_mode is missing");
  } else {
    if (!col.not_null || col.type !== "text") {
      findings.push("awcms_channel_accounts.access_mode is not text NOT NULL");
    }
    if (col.default_expr !== "'assigned'::text") {
      findings.push(
        `awcms_channel_accounts.access_mode defaults to ${col.default_expr ?? "nothing"}, not the closed mode 'assigned' (a new account would open to the tenant)`
      );
    }
    if (!col.check_def || normalise(col.check_def) !== ACCESS_MODE_CHECK) {
      findings.push(
        "awcms_channel_accounts_access_mode_check is missing or no longer admits exactly assigned and tenant_wide"
      );
    }
  }

  // Issue #1712 (sql/660): the "may publish" marker is `boolean NOT NULL`
  // defaulting to the CLOSED value, and its instant is tied to it by a CHECK.
  const marker = (await sql`
    SELECT a.attnotnull AS not_null,
           format_type(a.atttypid, a.atttypmod) AS type,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr,
           (SELECT pg_get_constraintdef(c.oid)
              FROM pg_constraint c
              WHERE c.conrelid = a.attrelid
                AND c.conname = 'awcms_channel_accounts_publish_authorized_at_check'
                AND c.convalidated) AS check_def
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass('awcms_channel_accounts')
      AND a.attname = 'publish_authorized' AND NOT a.attisdropped
  `) as {
    not_null: boolean;
    type: string;
    default_expr: string | null;
    check_def: string | null;
  }[];

  if (!marker[0]) {
    findings.push("awcms_channel_accounts.publish_authorized is missing");
  } else {
    if (!marker[0].not_null || marker[0].type !== "boolean") {
      findings.push(
        "awcms_channel_accounts.publish_authorized is not boolean NOT NULL"
      );
    }
    if (marker[0].default_expr !== "false") {
      findings.push(
        `awcms_channel_accounts.publish_authorized defaults to ${marker[0].default_expr ?? "nothing"}, not the closed value false (a new bot would be authorised to publish)`
      );
    }
    if (
      !marker[0].check_def ||
      normalise(marker[0].check_def) !== PUBLISH_AUTHORIZED_AT_CHECK
    ) {
      findings.push(
        "awcms_channel_accounts_publish_authorized_at_check is missing or no longer ties the marker to its instant"
      );
    }
  }

  for (const pin of CHANNEL_ACCOUNTS_ACCESS_GUARDS) {
    const rows = (await sql`
      SELECT t.tgenabled AS enabled,
             t.tgtype AS tgtype,
             t.tgfoid = to_regproc(${pin.fn}) AS fn_ok,
             ARRAY(
               SELECT att.attname FROM unnest(t.tgattr) AS k(attnum)
               JOIN pg_attribute att
                 ON att.attrelid = t.tgrelid AND att.attnum = k.attnum
               ORDER BY att.attname) AS update_of,
             p.prosecdef AS definer,
             p.proconfig AS config,
             p.prosrc AS body
      FROM pg_trigger t
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = to_regclass(${pin.table})
        AND t.tgname = ${pin.trigger} AND NOT t.tgisinternal
    `) as {
      enabled: string;
      tgtype: number;
      fn_ok: boolean;
      update_of: string[];
      definer: boolean;
      config: string[] | null;
      body: string;
    }[];
    const row = rows[0];
    const label = `${pin.table} trigger ${pin.trigger}`;

    if (!row) {
      findings.push(`${label} is missing`);
      continue;
    }

    const differences: string[] = [];

    // 'O' only (issue #1613): 'D' and 'R' do not fire for an ordinary session,
    // and no migration declares ENABLE ALWAYS for these guards, so 'A' is as
    // unreviewed as any other change to the trigger's mode.
    if (row.enabled !== "O") {
      differences.push("not enabled for ordinary sessions");
    }
    if (row.tgtype !== pin.tgtype) differences.push("fires on other events");
    if (!row.fn_ok) differences.push("runs another function");
    if (
      (pin.updateOf === null ? [] : [pin.updateOf]).join() !==
      row.update_of.join()
    ) {
      differences.push("its UPDATE OF column list changed");
    }
    if (row.definer) differences.push("SECURITY DEFINER");
    if (
      !row.config ||
      row.config.length !== 1 ||
      row.config[0] !== "search_path=public, pg_temp"
    ) {
      differences.push(`search_path is not exactly "public, pg_temp"`);
    }
    if (normalise(row.body) !== normalise(pin.body)) {
      differences.push("its body is no longer the reviewed one");
    }

    if (differences.length > 0) {
      findings.push(
        `${label} differs from its reviewed definition (${differences.join("; ")}): an account could be opened, left ownerless or re-scoped`
      );
    }
  }

  return findings;
}

class ProbeRollback extends Error {}

type DbError = { errno?: string; code?: string };

/**
 * One person of a throwaway tenant: the profile, the sign-in and the membership.
 * ONLY inside a transaction the caller always rolls back. The token-role probe
 * (`social-token-probe.ts`) calls it too, so that these identity tables are
 * written from this one probe file and no other (#1215 audit L4).
 */
export async function seedProbePerson(
  tx: Bun.SQL,
  tenantId: string,
  label: string
): Promise<string> {
  const [profile] = (await tx`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`probe ${label}`})
    RETURNING id
  `) as { id: string }[];
  const [identity] = (await tx`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile!.id},
            ${`caa-${tenantId.slice(0, 8)}-${label}@probe.invalid`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await tx`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity!.id})
    RETURNING id
  `) as { id: string }[];

  return user!.id;
}

/**
 * The behavioural half (#1215 M-c): in ONE transaction that is always rolled
 * back, seed a throwaway tenant, two people and an account, and require what
 * the pins only promise: a new account is `assigned`; the last owner cannot be
 * demoted but any other owner or assignee can; an unowned switch to `assigned`
 * is refused and an owned one is not; the scope, identity and an assignment's
 * account/person cannot be rewritten; and deleting the last owner of an assigned
 * account (what an erasure does) succeeds and leaves exactly ONE audit row,
 * while deleting a non-last owner or a tenant-wide account's owner leaves none.
 * The positive controls make a guard that refuses EVERYTHING fail too.
 */
export async function probeChannelAccountsAccessGuards(
  sql: Bun.SQL
): Promise<string[] | null> {
  // The probe seeds a throwaway tenant, so it needs a connection that may. The
  // runtime role (`awcms_app`) is not meant to create tenants: it skips, and
  // the exact pins stand alone, exactly as the other rolled-back probes do.
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           OR (
             has_table_privilege(current_user, 'awcms_tenants', 'INSERT')
             AND has_table_privilege(current_user, 'awcms_profiles', 'INSERT')
             AND has_table_privilege(current_user, 'awcms_identities', 'INSERT')
             AND has_table_privilege(current_user, 'awcms_tenant_users', 'INSERT')
           ) AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeChannelAccountsAccessGuards", null);
  }

  // Issue #1712 (sql/660): two of its checks need more than the seed above: the
  // application's role to assume (the INSERT refusal is for every role but a
  // superuser, so it can only be seen AS a role that is not one), and a secret
  // row to point an account at.
  const reach = (await sql`
    SELECT (to_regrole('awcms_app') IS NOT NULL
            AND ((SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
                 OR pg_has_role(current_user, 'awcms_app', 'SET'))) AS app,
           has_table_privilege(current_user, 'awcms_channel_secrets', 'INSERT') AS secrets
  `) as { app: boolean; secrets: boolean }[];
  const canAssumeApp = reach[0]?.app === true;
  const canSeedSecret = reach[0]?.secrets === true;

  // Two halves of the probe need more than the seed above; a connection that
  // lacks either has skipped them, and the register says so (Issue #1837).
  if (!canAssumeApp) {
    skipProbe(
      "probeChannelAccountsAccessGuards (awcms_app refusal half)",
      null
    );
  }

  if (!canSeedSecret) {
    skipProbe("probeChannelAccountsAccessGuards (secret-row half)", null);
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const tenant = crypto.randomUUID();
      const code = `caa-${tenant.slice(0, 8)}`;

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;

      const person = (label: string) => seedProbePerson(tx, tenant, label);
      const newAccount = async (label: string) =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode)
            VALUES (${tenant}, 'telegram', 'bot', ${`probe-${label}-${crypto.randomUUID()}`},
                    'probe', 'bot_token')
            RETURNING id, access_mode
          `) as { id: string; access_mode: string }[]
        )[0]!;
      const assign = (accountId: string, userId: string, kind: string) =>
        tx`
          INSERT INTO awcms_channel_account_assignments
            (tenant_id, account_id, tenant_user_id, kind)
          VALUES (${tenant}, ${accountId}, ${userId}, ${kind})
        `;
      /** SQLSTATE 23514 expected: anything else (or success) is a finding. */
      const refuses = async (
        label: string,
        statement: () => Promise<unknown>
      ) => {
        try {
          await tx.savepoint(async () => {
            await statement();
          });
          findings.push(`${label}: the database accepted it`);
        } catch (error) {
          const state = (error as DbError).errno ?? (error as DbError).code;

          if (state !== "23514") {
            findings.push(
              `${label}: refused for another reason (${String(state)})`
            );
          }
        }
      };
      const allows = async (
        label: string,
        statement: () => Promise<unknown>
      ) => {
        try {
          await tx.savepoint(async () => {
            await statement();
          });
        } catch {
          findings.push(`${label}: the database refused a legitimate change`);
        }
      };
      const orphanRows = async (accountId: string) =>
        (
          (await tx`
            SELECT count(*)::int AS n FROM awcms_audit_events
            WHERE tenant_id = ${tenant}
              AND action = 'channel_accounts.account.owner_orphaned'
              AND resource_id = ${accountId}::text
          `) as { n: number }[]
        )[0]!.n;

      const alice = await person("a");
      const bob = await person("b");
      const account = await newAccount("main");

      if (account.access_mode !== "assigned") {
        findings.push(
          `a new account is ${account.access_mode}, not assigned: the default is open`
        );
      }

      await assign(account.id, alice, "owner");

      await refuses(
        "demoting the last owner",
        () =>
          tx`UPDATE awcms_channel_account_assignments SET kind = 'viewer'
           WHERE tenant_id = ${tenant} AND account_id = ${account.id}`
      );
      await refuses(
        "re-pointing an assignment at another person",
        () =>
          tx`UPDATE awcms_channel_account_assignments SET tenant_user_id = ${bob}
           WHERE tenant_id = ${tenant} AND account_id = ${account.id}`
      );

      await assign(account.id, bob, "owner");
      await allows(
        "demoting one of two owners",
        () =>
          tx`UPDATE awcms_channel_account_assignments SET kind = 'operator'
           WHERE tenant_id = ${tenant} AND account_id = ${account.id}
             AND tenant_user_id = ${alice}`
      );
      await refuses(
        "demoting the owner that became the last",
        () =>
          tx`UPDATE awcms_channel_account_assignments SET kind = 'viewer'
           WHERE tenant_id = ${tenant} AND account_id = ${account.id}
             AND tenant_user_id = ${bob}`
      );

      // Two owners again: deleting one of them leaves no trace.
      await tx`
        UPDATE awcms_channel_account_assignments SET kind = 'owner'
        WHERE tenant_id = ${tenant} AND account_id = ${account.id}
          AND tenant_user_id = ${alice}
      `;
      await tx`
        DELETE FROM awcms_channel_account_assignments
        WHERE tenant_id = ${tenant} AND account_id = ${account.id}
          AND tenant_user_id = ${alice}
      `;

      if ((await orphanRows(account.id)) !== 0) {
        findings.push("deleting a non-last owner wrote an owner_orphaned row");
      }

      // The last owner goes: succeeds, exactly one audit row, no person in it.
      await tx`
        DELETE FROM awcms_channel_account_assignments
        WHERE tenant_id = ${tenant} AND account_id = ${account.id}
      `;

      if ((await orphanRows(account.id)) !== 1) {
        findings.push(
          "deleting the last owner of an assigned account did not leave exactly one owner_orphaned audit row"
        );
      }

      // Switching to assigned without an owner is refused; with one, allowed.
      await tx`UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide'
               WHERE tenant_id = ${tenant} AND id = ${account.id}`;
      await refuses(
        "switching an ownerless account to assigned",
        () =>
          tx`UPDATE awcms_channel_accounts SET access_mode = 'assigned'
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );
      await refuses(
        "an access mode outside the two reviewed values",
        () =>
          tx`UPDATE awcms_channel_accounts SET access_mode = 'open'
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );
      await assign(account.id, alice, "owner");
      await allows(
        "switching an owned account to assigned",
        () =>
          tx`UPDATE awcms_channel_accounts SET access_mode = 'assigned'
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );

      // tenant_wide has no owner rule and no audit.
      const wide = await newAccount("wide");

      await assign(wide.id, alice, "owner");
      await tx`UPDATE awcms_channel_accounts SET access_mode = 'tenant_wide'
               WHERE tenant_id = ${tenant} AND id = ${wide.id}`;
      await tx`
        DELETE FROM awcms_channel_account_assignments
        WHERE tenant_id = ${tenant} AND account_id = ${wide.id}
      `;

      if ((await orphanRows(wide.id)) !== 0) {
        findings.push(
          "a tenant_wide account's owner delete wrote an audit row"
        );
      }

      await refuses(
        "rewriting an account's business scope",
        () =>
          tx`UPDATE awcms_channel_accounts
           SET business_scope_type = 'office',
               business_scope_id = ${crypto.randomUUID()}
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );
      await refuses(
        "rewriting an account's claim basis",
        () =>
          tx`UPDATE awcms_channel_accounts SET claim_basis = 'verification'
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );
      await refuses(
        "rewriting an account's provider identity",
        () =>
          tx`UPDATE awcms_channel_accounts SET external_id = 'rewritten'
           WHERE tenant_id = ${tenant} AND id = ${account.id}`
      );

      // Issue #1712 (sql/660): the "may publish" marker of a Telegram bot.
      const marker = async (accountId: string) =>
        (
          (await tx`
            SELECT publish_authorized AS on, publish_authorized_at AS at
            FROM awcms_channel_accounts
            WHERE tenant_id = ${tenant} AND id = ${accountId}
          `) as { on: boolean; at: Date | null }[]
        )[0]!;
      const bot = await newAccount("marker");
      const page = (await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status)
        VALUES (${tenant}, 'facebook', 'page', ${`probe-page-${crypto.randomUUID()}`},
                'probe', 'oauth2', 'connected')
        RETURNING id
      `) as { id: string }[];

      if ((await marker(bot.id)).on) {
        findings.push(
          "a new bot is authorised to publish: the default is open"
        );
      }

      await refuses(
        "authorising a bot that is only pending",
        () =>
          tx`UPDATE awcms_channel_accounts
           SET publish_authorized = true, publish_authorized_at = now()
           WHERE tenant_id = ${tenant} AND id = ${bot.id}`
      );
      await tx`UPDATE awcms_channel_accounts SET status = 'connected'
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;
      await refuses(
        "authorising a bot without recording when",
        () =>
          tx`UPDATE awcms_channel_accounts SET publish_authorized = true
           WHERE tenant_id = ${tenant} AND id = ${bot.id}`
      );
      await refuses(
        "authorising an account that is not a Telegram bot",
        () =>
          tx`UPDATE awcms_channel_accounts
           SET publish_authorized = true, publish_authorized_at = now()
           WHERE tenant_id = ${tenant} AND id = ${page[0]!.id}`
      );
      await allows(
        "authorising a connected Telegram bot",
        () =>
          tx`UPDATE awcms_channel_accounts
           SET publish_authorized = true, publish_authorized_at = now()
           WHERE tenant_id = ${tenant} AND id = ${bot.id}`
      );
      await tx`UPDATE awcms_channel_accounts
               SET publish_authorized = true, publish_authorized_at = now()
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;

      // It survives a degradation (the policies still need `connected`), and
      // is cleared by every terminal state: revoked, disabled, deleted.
      await tx`UPDATE awcms_channel_accounts SET status = 'degraded'
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;

      if (!(await marker(bot.id)).on) {
        findings.push("a degraded bot lost its publish authorisation");
      }

      for (const next of ["revoked", "disabled"]) {
        await tx`UPDATE awcms_channel_accounts SET status = 'connected'
                 WHERE tenant_id = ${tenant} AND id = ${bot.id}`;
        await tx`UPDATE awcms_channel_accounts
                 SET publish_authorized = true, publish_authorized_at = now()
                 WHERE tenant_id = ${tenant} AND id = ${bot.id}`;
        await tx`UPDATE awcms_channel_accounts SET status = ${next}
                 WHERE tenant_id = ${tenant} AND id = ${bot.id}`;

        const after = await marker(bot.id);

        if (after.on || after.at !== null) {
          findings.push(
            `a ${next} bot kept its publish authorisation (a revived bot must be authorised again)`
          );
        }
      }

      await tx`UPDATE awcms_channel_accounts SET status = 'connected'
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;
      await tx`UPDATE awcms_channel_accounts
               SET publish_authorized = true, publish_authorized_at = now()
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;
      await tx`UPDATE awcms_channel_accounts
               SET status = 'deleted', deleted_at = now()
               WHERE tenant_id = ${tenant} AND id = ${bot.id}`;

      if ((await marker(bot.id)).on) {
        findings.push("a deleted bot kept its publish authorisation");
      }

      // The INSERT half of the guard: the application's role creates every
      // account unmarked, so a CREATE that arrives already marked (any shape)
      // is refused for it; the seeds above, made as the connection (a
      // superuser, or an operator), are not.
      if (canAssumeApp) {
        for (const [provider, kind, authMode, status] of [
          ["telegram", "bot", "bot_token", "connected"],
          ["facebook", "page", "oauth2", "connected"]
        ] as const) {
          await refuses(
            `an account (${provider} ${kind}) created already authorised to publish, as the application's role`,
            async () => {
              await tx`SET LOCAL ROLE awcms_app`;
              await tx`
                INSERT INTO awcms_channel_accounts
                  (tenant_id, provider, account_kind, external_id, display_name,
                   auth_mode, status, publish_authorized, publish_authorized_at)
                VALUES (${tenant}, ${provider}, ${kind},
                        ${`probe-ins-${crypto.randomUUID()}`}, 'probe',
                        ${authMode}, ${status}, true, now())
              `;
            }
          );
        }

        await tx`RESET ROLE`;
      }

      // The credential half: a bot whose credential reference changes (a token
      // swapped in, or taken away) loses the authorisation, whichever code wrote
      // the change; an unrelated update keeps it.
      if (canSeedSecret) {
        const keyed = await newAccount("keyed");
        const secret = (await tx`
          INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
          VALUES (${tenant}, 'bot_token', 'v2:k1:AA:AA:AA', 'k1')
          RETURNING id
        `) as { id: string }[];
        const reauthorise = async () => {
          await tx`UPDATE awcms_channel_accounts SET status = 'connected'
                   WHERE tenant_id = ${tenant} AND id = ${keyed.id}`;
          await tx`UPDATE awcms_channel_accounts
                   SET publish_authorized = true, publish_authorized_at = now()
                   WHERE tenant_id = ${tenant} AND id = ${keyed.id}`;
        };

        await reauthorise();
        await tx`UPDATE awcms_channel_accounts SET display_name = 'renamed'
                 WHERE tenant_id = ${tenant} AND id = ${keyed.id}`;

        if (!(await marker(keyed.id)).on) {
          findings.push(
            "an unrelated update withdrew the publish authorisation of a bot"
          );
        }

        await tx`UPDATE awcms_channel_accounts SET secret_id = ${secret[0]!.id}
                 WHERE tenant_id = ${tenant} AND id = ${keyed.id}`;

        const swapped = await marker(keyed.id);

        if (swapped.on || swapped.at !== null) {
          findings.push(
            "a bot kept its publish authorisation when its credential reference changed"
          );
        }

        await reauthorise();
        await tx`UPDATE awcms_channel_accounts SET secret_id = NULL
                 WHERE tenant_id = ${tenant} AND id = ${keyed.id}`;

        if ((await marker(keyed.id)).on) {
          findings.push(
            "a bot kept its publish authorisation when its credential was taken away"
          );
        }
      }

      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) {
      findings.push(
        `the behavioural probe could not run: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }

  return findings;
}
