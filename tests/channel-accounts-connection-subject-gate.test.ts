/**
 * An account may only be registered against the connection whose token
 * actually belongs to it (Issue #2010, security audit M1 of PR #1952).
 *
 * Instagram claims by registration (`claimBasisFor: "registration"`, unverified
 * and global across tenants), so before this gate an operator holding one
 * active connection of their own could register another business's external id
 * and that business would then meet `ACCOUNT_ALREADY_REGISTERED` for its own
 * account.
 *
 * `createAccount` reads the connection once, under `FOR SHARE`, and the gate
 * returns on that read. So the number of statements the fake transaction sees
 * says precisely whether the gate stopped the registration (one) or let it
 * through to the claim (more than one), without needing a database.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { SUBJECT_IS_ACCOUNT_PROVIDERS } from "../src/modules/channel-accounts/application/connection-directory";

import {
  CHANNEL_CONNECTION_SUBJECT_SET_ONCE_TRIGGERS,
  CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS,
  SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS,
  DEFINER_OWNER_ROLES,
  definerOwnerRoleMatrices,
  SOCIAL_TOKEN_DEFINER_FUNCTIONS
} from "../scripts/security-readiness";
import { createAccount } from "../src/modules/channel-accounts/application/account-directory";
import type { CreateAccountInput } from "../src/modules/channel-accounts/domain/channel-accounts-validation";

type Call = { sql: string; values: unknown[] };

function recordingTx(responses: unknown[][]) {
  const calls: Call[] = [];
  let index = 0;

  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join(" ? "), values });

    return Promise.resolve(responses[index++] ?? []);
  }) as unknown as Bun.SQL;

  return { tx, calls };
}

const TENANT = "11111111-1111-1111-1111-111111111111";
const ACTOR = "22222222-2222-2222-2222-222222222222";
const CONNECTION = "33333333-3333-3333-3333-333333333333";
/** The Instagram professional account the connection's token belongs to. */
const TOKEN_OWNER = "17841400000000001";
/** Another business's account, which this operator does not hold a token for. */
const SOMEBODY_ELSE = "17841400000000002";

function registration(externalId: string): CreateAccountInput {
  return {
    provider: "instagram",
    accountKind: "professional_account",
    authMode: "oauth2",
    externalId,
    displayName: "A business",
    businessScope: null,
    connectionId: CONNECTION,
    parentAccountId: null
  };
}

function connectionRow(externalSubjectId: string | null) {
  return {
    provider: "instagram",
    auth_mode: "oauth2",
    grant_state: "active",
    external_subject_id: externalSubjectId
  };
}

/** The gate's answer, plus how far the registration got. */
async function register(
  externalId: string,
  subject: string | null
): Promise<{ outcome: unknown; statements: number }> {
  const { tx, calls } = recordingTx([[connectionRow(subject)]]);
  let outcome: unknown;

  try {
    outcome = await createAccount(tx, TENANT, ACTOR, registration(externalId));
  } catch (error) {
    // Past the gate the fake transaction runs out of staged answers, and what
    // happens then is the claim's business, not this test's.
    outcome = { threw: String(error) };
  }

  return { outcome, statements: calls.length };
}

describe("an account is registered only against its own connection", () => {
  // ── MUTATION-SENSITIVE: this is the gate itself. Deleting the
  // `external_subject_id` comparison in `createAccount` turns this test red
  // (verified); without it the squat of audit M1 is reachable again.
  test("another business's external id is refused on the connection read", async () => {
    const { outcome, statements } = await register(SOMEBODY_ELSE, TOKEN_OWNER);

    expect(outcome).toEqual({
      outcome: "refused",
      code: "CONNECTION_MISMATCH"
    });
    expect(statements).toBe(1);
  });

  test("the refusal does not disclose who the connection really is for", async () => {
    const { outcome } = await register(SOMEBODY_ELSE, TOKEN_OWNER);

    // The same generic code a provider or auth-mode mismatch gives, carrying
    // no owner id: the refusal must not be an oracle for other people's
    // accounts.
    expect(JSON.stringify(outcome)).not.toContain(TOKEN_OWNER);
  });

  test("the token's own account passes the gate", async () => {
    const { outcome, statements } = await register(TOKEN_OWNER, TOKEN_OWNER);

    expect(outcome).not.toEqual({
      outcome: "refused",
      code: "CONNECTION_MISMATCH"
    });
    expect(statements).toBeGreaterThan(1);
  });

  test("a connection that names no subject keeps its previous behaviour", async () => {
    // NULL for a provider whose grant names no separate subject, and for every
    // row written before sql/999. Those registrations are not gated here.
    const { outcome, statements } = await register(SOMEBODY_ELSE, null);

    expect(outcome).not.toEqual({
      outcome: "refused",
      code: "CONNECTION_MISMATCH"
    });
    expect(statements).toBeGreaterThan(1);
  });
});

/**
 * The database half of the control. The integration suite proves the binding
 * end to end against a real Postgres; these read the migrations themselves, so
 * the privilege invariant is guarded even in a run with no database.
 */
describe("the migrations keep the subject out of the token role's reach", () => {
  const ROOT = path.join(import.meta.dir, "..");
  const sqlDir = path.join(ROOT, "sql");
  const binder = readFileSync(
    path.join(sqlDir, "999_awcms_channel_connection_subject_binding.sql"),
    "utf8"
  );

  test("no migration grants awcms_social_token an UPDATE of external_subject_id", () => {
    const offenders = readdirSync(sqlDir)
      .filter((name) => name.endsWith(".sql"))
      .filter((name) => {
        const text = readFileSync(path.join(sqlDir, name), "utf8");

        return [...text.matchAll(/GRANT\s+UPDATE[^;]*;/gis)].some(
          (statement) =>
            statement[0].includes("external_subject_id") &&
            statement[0].includes("awcms_social_token")
        );
      });

    // sql/478's reason: the unclaimed-connection sweep rests on this column,
    // and a retention floor never depends on a column the bounded role can
    // write (slice S1 audit lesson 5).
    expect(offenders).toEqual([]);
  });

  test("the definer writes a subject once and can never clear or change one", () => {
    // NULL -> value only: the row can enter the sweep's predicate, never leave
    // it, so the retention floor still does not rest on a writable column.
    expect(binder).toContain(
      "a connection subject is set once and never changed"
    );
    expect(binder).toMatch(/ERRCODE = '23514'/);
    expect(binder).not.toMatch(/external_subject_id\s*=\s*NULL/i);
    expect(binder).toContain("AND c.grant_state = 'pending'");
  });

  test("the definer binds only where the subject IS the account", () => {
    // ── MUTATION-SENSITIVE. Inside a definer the caller's RESTRICTIVE policies
    // are silent, so the function needs a provider bound of its own. On review
    // of PR #2060 that bound is NARROWER than the six of sql/482: a bound
    // subject is only meaningful where the subject is the account, because
    // `createAccount` refuses a registration whose external id differs from it.
    expect(binder).toContain("v_provider <> 'instagram'");

    // The four providers whose token holder is NOT the account must not appear
    // as a bindable provider. Binding one of them would refuse every
    // legitimate registration for it, not only the squat (sql/318: one
    // connection can expose several accounts).
    const bindable = /IF v_provider <> '([a-z]+)' THEN/.exec(binder);

    expect(bindable?.[1]).toBe("instagram");

    for (const provider of ["facebook", "linkedin", "youtube", "tiktok"]) {
      expect(bindable?.[1]).not.toBe(provider);
    }
  });

  test("a provider with no subject to bind is not a refusal", () => {
    // ── MUTATION-SENSITIVE. Conflating the two answers is how this gate would
    // fail either open (activating an Instagram grant whose subject was never
    // bound) or closed (refusing every other provider's activation). The
    // function must name both, and the caller must refuse only one.
    expect(binder).toContain("RETURN 'NOT_APPLICABLE'");
    expect(binder).toContain("RETURN 'NOT_BINDABLE'");

    const caller = readFileSync(
      path.join(
        ROOT,
        "src/modules/channel-accounts/application/connection-directory.ts"
      ),
      "utf8"
    );

    expect(caller).toContain('bound[0]?.outcome === "NOT_BINDABLE"');
    expect(caller).not.toContain('outcome === "NOT_APPLICABLE"');
  });

  test("the owner's own privileges are pinned, not just the body", () => {
    // ── MUTATION-SENSITIVE (review of PR #2060, finding S2). The body runs with
    // the OWNER's privileges, so the owner's grants are the real boundary: a
    // later `GRANT UPDATE (grant_state)` to the binder would widen what the
    // body could be rewritten to do. Reading the grants out of the migration
    // and comparing them with the matrix means the two cannot drift apart
    // without this test failing, and no database is needed to prove it.
    const granted: Record<string, Set<string>> = {};

    for (const statement of binder.matchAll(
      /GRANT\s+(SELECT|UPDATE|INSERT|DELETE)\s*\(([^)]*)\)\s*ON\s+(\w+)\s+TO\s+awcms_channel_subject_binder/gis
    )) {
      const [, privilege, columns, table] = statement;

      expect(table).toBe("awcms_channel_provider_connections");

      granted[privilege!.toUpperCase()] = new Set(
        columns!.split(",").map((column) => column.trim())
      );
    }

    // Any table-level grant (no column list) would be a widening this parse
    // would miss, so it is refused outright.
    expect(binder).not.toMatch(
      /GRANT\s+(?:SELECT|UPDATE|INSERT|DELETE|ALL)\s+ON\s+\w+\s+TO\s+awcms_channel_subject_binder/is
    );

    expect(Object.keys(granted).sort()).toEqual(["SELECT", "UPDATE"]);

    const pinned =
      CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS.awcms_channel_provider_connections!;

    expect([...granted.SELECT!].sort()).toEqual([...pinned.SELECT!].sort());
    expect([...granted.UPDATE!].sort()).toEqual([...pinned.UPDATE!].sort());

    // The one column it may write is the one the issue is about, and the sweep
    // of sql/478 rests on it being unwritable by the token role itself.
    expect([...granted.UPDATE!]).toEqual(["external_subject_id"]);
  });

  test("the binder is declared a definer owner, so the role sweeps cover it", () => {
    // Without this the NOLOGIN / memberless / no-BYPASSRLS sweep and the
    // owner-documentation check would both skip the role entirely.
    expect(DEFINER_OWNER_ROLES).toContain("awcms_channel_subject_binder");
    expect(definerOwnerRoleMatrices()).toContain(
      CHANNEL_SUBJECT_BINDER_COLUMN_GRANTS
    );
  });

  test("the definer is least-privilege: pinned search_path, one caller, own owner", () => {
    expect(binder).toContain("SET search_path = public, pg_temp");
    expect(binder).toContain("NOLOGIN NOSUPERUSER NOBYPASSRLS");
    expect(binder).toMatch(/REVOKE ALL ON FUNCTION[^;]*FROM PUBLIC/s);
    expect(binder).toMatch(
      /GRANT EXECUTE ON FUNCTION[^;]*TO awcms_social_token/s
    );
    expect(binder).toMatch(/OWNER TO awcms_channel_subject_binder/s);
    // A definer that trusted its tenant argument would be a cross-tenant write.
    expect(binder).toMatch(/ERRCODE = '42501'/);
  });
});

/**
 * The readiness pin and the migration are two copies of one body, and a pin
 * that has drifted passes a function nobody reviewed. This derives the pin from
 * `sql/999` the same way `pinDefinerFunction` normalises what PostgreSQL
 * reports (`\s+` to one space, trimmed), so the two cannot diverge unnoticed.
 */
describe("the readiness pin is the migration's own body", () => {
  test("the pinned definer body matches sql/999 exactly", () => {
    const sqlText = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "sql",
        "999_awcms_channel_connection_subject_binding.sql"
      ),
      "utf8"
    );
    const between = /AS \$function\$\n([\s\S]*?)\n\$function\$;/.exec(sqlText);

    expect(between).not.toBeNull();

    const normalized = between![1]!.replace(/\s+/g, " ").trim();
    const pin = SOCIAL_TOKEN_DEFINER_FUNCTIONS.find(
      (entry) =>
        entry.signature ===
        "awcms_channel_connection_bind_subject(uuid,uuid,text)"
    );

    expect(pin).toBeDefined();
    expect(pin!.body).toBe(normalized);
  });

  test("the token role is pinned as the only executor, and the writer is VOLATILE", () => {
    const pin = SOCIAL_TOKEN_DEFINER_FUNCTIONS.find(
      (entry) =>
        entry.signature ===
        "awcms_channel_connection_bind_subject(uuid,uuid,text)"
    )!;

    expect(pin.executors).toEqual(["awcms_social_token"]);
    expect(pin.owner).toBe("awcms_channel_subject_binder");
    // It writes, so STABLE would be wrong and the pin would pass a read-only
    // impostor.
    expect(pin.volatility).toBe("v");
  });

  // MUTATION-SENSITIVE: add a provider to either list alone and this goes red.
  test("the caller's provider list and the definer's are the same list", () => {
    // The caller skips the definer where there is nothing to bind, so that an
    // activation of the other five providers needs no EXECUTE on it. That is a
    // convenience, not a boundary -- but if the two lists drift, the gate the
    // definer enforces stops matching the one the application believes in, and
    // a provider could be bound in SQL while the caller never asks, or asked
    // for while SQL answers NOT_APPLICABLE forever.
    const migration = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "sql",
        "999_awcms_channel_connection_subject_binding.sql"
      ),
      "utf8"
    );

    const guard = migration.match(/IF v_provider <> '([a-z_]+)' THEN/);

    expect(guard).not.toBeNull();
    expect([...SUBJECT_IS_ACCOUNT_PROVIDERS]).toEqual([guard![1]!]);
  });
});

/**
 * sql/480 (Issue #2063 item 4): the four guards of sql/479, sql/482, sql/670
 * and sql/830 act for `awcms_social_token` alone, so set-once was a property of
 * one ROLE. These read the migration itself, because the refusal it adds is
 * only as good as its shape: a trigger that lost `BEFORE`, or a function that
 * became a definer, would still exist and still be pinned.
 */
describe("set-once is a property of the column, not of one role (sql/480)", () => {
  const SET_ONCE_FILE = "480_awcms_channel_connection_subject_set_once.sql";
  const migration = () =>
    readFileSync(
      path.join(import.meta.dir, "..", "sql", SET_ONCE_FILE),
      "utf8"
    );
  const pin = () =>
    CHANNEL_CONNECTION_SUBJECT_SET_ONCE_TRIGGERS.find(
      (entry) =>
        entry.trigger === "awcms_channel_provider_connections_subject_set_once"
    );

  test("the pinned trigger body matches sql/480 exactly", () => {
    const between = /AS \$function\$\n([\s\S]*?)\n\$function\$;/.exec(
      migration()
    );

    expect(between).not.toBeNull();
    expect(pin()).toBeDefined();
    expect(pin()!.body).toBe(between![1]!.replace(/\s+/g, " ").trim());
  });

  // MUTATION-SENSITIVE: drop `BEFORE`, widen the event, or move the trigger to
  // another table, and this goes red.
  test("the trigger fires BEFORE UPDATE OF the subject column on the connections table", () => {
    expect(migration()).toContain(
      "CREATE TRIGGER awcms_channel_provider_connections_subject_set_once\n  BEFORE UPDATE OF external_subject_id ON awcms_channel_provider_connections\n  FOR EACH ROW\n  EXECUTE FUNCTION awcms_channel_connection_subject_set_once();"
    );
    // `events: "update"` is EXACT in `pinTriggerFunction`: the named event and
    // no other, so an INSERT or DELETE bit added later is a finding.
    expect(pin()!.events).toBe("update");
    expect(pin()!.table).toBe("awcms_channel_provider_connections");
    expect(pin()!.fn).toBe("awcms_channel_connection_subject_set_once");
  });

  test("the function stays SECURITY INVOKER with the pinned search_path", () => {
    const text = migration();

    // A definer here would run as its owner. This function only ever refuses,
    // so it needs no privileges of its own -- and the pin requires INVOKER
    // (`definerOwner` unset), so the two must agree.
    expect(text).not.toContain("SECURITY DEFINER");
    expect(text).toContain("SET search_path = public, pg_temp");
    expect(pin()!.definerOwner).toBeUndefined();
    expect(pin()!.searchPath).toBeUndefined();
  });

  // MUTATION-SENSITIVE: change `IS DISTINCT FROM` to `<>` and this goes red --
  // `<>` is NULL for a clear, so value -> NULL would stop being refused and a
  // row could be lifted out of the sweep's predicate.
  test("clearing a subject is refused, binding a NULL one is not", () => {
    const body = pin()!.body;

    expect(body).toContain("OLD.external_subject_id IS NOT NULL");
    expect(body).toContain(
      "NEW.external_subject_id IS DISTINCT FROM OLD.external_subject_id"
    );
    expect(body).toContain("ERRCODE = '23514'");
  });
});

/**
 * `security:readiness` closes the BEFORE UPDATE trigger set of the connections
 * in BOTH directions (audit L1 of PR #1609): a trigger the map does not name is
 * a finding, and a named one that is missing is a finding too. That check needs
 * a database, so adding a trigger to `sql/` and forgetting the map is a failure
 * that only CI could report -- which is exactly how sql/480 first went red.
 *
 * This derives the set from `sql/` instead, so the next one is caught here.
 */
describe("every BEFORE UPDATE trigger on the connections is in the reviewed set", () => {
  test("the map names exactly the triggers the migrations create", () => {
    const sqlDir = path.join(import.meta.dir, "..", "sql");
    const created = new Set<string>();

    for (const name of readdirSync(sqlDir)) {
      if (!name.endsWith(".sql")) continue;

      const text = readFileSync(path.join(sqlDir, name), "utf8");
      const pattern =
        /CREATE TRIGGER\s+(\w+)\s+BEFORE\s+UPDATE(?:\s+OF\s+[\w\s,]+?)?\s+ON\s+awcms_channel_provider_connections\b/g;

      for (const match of text.matchAll(pattern)) created.add(match[1]!);
    }

    // A guard that exists only in `sql/` is unreviewed; one that exists only in
    // the map makes readiness demand a trigger no migration writes.
    expect([...created].sort()).toEqual(
      Object.keys(SOCIAL_TOKEN_CONNECTION_UPDATE_TRIGGERS).sort()
    );
    expect(
      created.has("awcms_channel_provider_connections_subject_set_once")
    ).toBe(true);
  });
});
