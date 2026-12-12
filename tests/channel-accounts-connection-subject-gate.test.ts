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

import { SOCIAL_TOKEN_DEFINER_FUNCTIONS } from "../scripts/security-readiness";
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

  test("the definer is bounded to the six providers of the sql/482 policies", () => {
    // Inside a definer the caller's RESTRICTIVE policies are silent, so without
    // this bound the token role could push an unrelated provider's unclaimed
    // connection into the 24-hour revoking sweep.
    for (const provider of [
      "facebook",
      "instagram",
      "threads",
      "tiktok",
      "youtube",
      "linkedin"
    ]) {
      expect(binder).toContain(`'${provider}'`);
    }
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
});
