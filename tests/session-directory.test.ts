/**
 * Self-service session listing and revocation (Gelombang 2 of #423).
 *
 * The interesting properties are all about what the endpoints REFUSE, and all
 * of them are expressed in SQL — so the assertions run against a recording fake
 * and check which statement was issued with which predicate. What Postgres does
 * with a correct statement is not in question; whether the statement carries
 * the ownership predicate at all is.
 *
 * Pure: no database, no network.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SESSION_EPOCH_FRAGMENT_MARKER } from "../src/modules/identity-access/application/session-credential-epoch";

import {
  listOwnSessions,
  revokeOtherOwnSessions,
  revokeOwnSession,
  SELF_REVOKED_ALL_AUDIT_ACTION
} from "../src/modules/identity-access/application/session-directory";

type Call = { sql: string; values: unknown[] };

/** Answers each call from a queue, so a test can stage "caller resolves, then rows". */
function recordingTx(responses: unknown[][]) {
  const calls: Call[] = [];
  let index = 0;

  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join(" ? ");

    // A FRAGMENT, not a statement (`session-credential-epoch.ts`). Real
    // Bun.SQL splices it into the outer statement and runs ONE query; a
    // recording fake sees an indistinguishable call and would count two.
    // Recording it would make every `toHaveLength` below assert something
    // Postgres never does, which is worse than asserting nothing — so it is
    // skipped, and the marker comment exists to make skipping it honest
    // rather than a guess about the text.
    if (sql.includes(SESSION_EPOCH_FRAGMENT_MARKER)) {
      return { sql, values };
    }

    calls.push({ sql, values });

    return Promise.resolve(responses[index++] ?? []);
  }) as unknown as Bun.SQL;

  return { tx, calls };
}

const NOW = new Date("2026-08-10T00:00:00.000Z");
const TENANT = "tenant-1";
const TOKEN_HASH = "hash-of-the-calling-token";

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "session-1",
    token_hash: "hash-of-some-other-token",
    issued_at: NOW,
    expires_at: new Date(NOW.getTime() + 3_600_000),
    assurance_level: "aal1",
    origin_auth: "password",
    client_ip_hash: null,
    user_agent_summary: null,
    ...overrides
  };
}

describe("listing is scoped to the caller's own identity", () => {
  test("an unknown or dead token lists nothing at all", async () => {
    // `null`, not an empty array: the route turns this into the same 401 it
    // uses for a missing bearer. An empty list would tell an expired token that
    // its tenant exists and it simply has no sessions.
    const { tx, calls } = recordingTx([[]]);

    expect(await listOwnSessions(tx, TENANT, TOKEN_HASH, NOW)).toBeNull();
    // And it stops there — no second query runs on an unresolved caller.
    expect(calls).toHaveLength(1);
  });

  test("the caller is resolved from the TOKEN, and rows are filtered by that identity", async () => {
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [sessionRow()]
    ]);

    await listOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    expect(calls[0]!.sql).toContain("token_hash =");
    expect(calls[0]!.values).toContain(TOKEN_HASH);
    // The list query must key on the RESOLVED identity, never on a caller-named
    // one — there is no parameter for a caller to name one with, and this is
    // what keeps it that way.
    expect(calls[1]!.sql).toContain("identity_id =");
    expect(calls[1]!.values).toContain("identity-7");
    expect(calls[1]!.values).toContain(TENANT);
  });

  test("it never returns a token hash, and marks the current session by comparing it internally", async () => {
    const { tx } = recordingTx([
      [{ identity_id: "identity-7" }],
      [
        sessionRow({ id: "other", token_hash: "someone-elses" }),
        sessionRow({ id: "mine", token_hash: TOKEN_HASH })
      ]
    ]);

    const sessions = (await listOwnSessions(tx, TENANT, TOKEN_HASH, NOW))!;

    expect(sessions.map((session) => session.current)).toEqual([false, true]);
    // A hash that reached the client could be replayed as a bearer.
    expect(JSON.stringify(sessions)).not.toContain(TOKEN_HASH);
  });

  test("revoked and expired rows are excluded by the query, not by the caller", async () => {
    const { tx, calls } = recordingTx([[{ identity_id: "identity-7" }], []]);

    await listOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    expect(calls[1]!.sql).toContain("revoked_at IS NULL");
    expect(calls[1]!.sql).toContain("expires_at >");
  });
});

describe("revocation refuses in one shape", () => {
  test("ownership lives in the UPDATE's WHERE clause, not in a preceding read", async () => {
    // A read-then-compare pair leaves a window, and it grows branches that
    // report WHY it refused — which is how an endpoint becomes an oracle.
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [],
      [{ id: "session-2" }]
    ]);

    const result = await revokeOwnSession(
      tx,
      TENANT,
      TOKEN_HASH,
      "session-2",
      NOW
    );

    expect(result).toEqual({ outcome: "revoked" });

    const update = calls.find((call) =>
      call.sql.includes("UPDATE awcms_sessions")
    )!;

    expect(update.sql).toContain("UPDATE awcms_sessions");
    expect(update.sql).toContain("identity_id =");
    expect(update.sql).toContain("tenant_id =");
    expect(update.values).toContain("identity-7");
  });

  test("someone else's session is `not_found`, exactly like an unknown id", async () => {
    // The UPDATE matches nothing in both cases, and both must return the same
    // thing — a distinct answer would confirm the id exists.
    const { tx } = recordingTx([[{ identity_id: "identity-7" }], [], []]);

    expect(
      await revokeOwnSession(tx, TENANT, TOKEN_HASH, "not-mine", NOW)
    ).toEqual({ outcome: "not_found" });
  });

  test("the CURRENT session is refused separately, and no UPDATE is issued", async () => {
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [{ "?column?": 1 }]
    ]);

    expect(
      await revokeOwnSession(tx, TENANT, TOKEN_HASH, "session-1", NOW)
    ).toEqual({ outcome: "is_current" });

    // Returning `is_current` while still revoking would satisfy the assertion
    // above and leave the caller holding a dead cookie.
    expect(calls.some((call) => call.sql.includes("UPDATE"))).toBe(false);
  });

  test("an unresolved caller never reaches the UPDATE", async () => {
    const { tx, calls } = recordingTx([[]]);

    expect(
      await revokeOwnSession(tx, TENANT, TOKEN_HASH, "anything", NOW)
    ).toEqual({ outcome: "unauthenticated" });
    expect(calls).toHaveLength(1);
  });
});

describe("bulk revocation spares the session making the call", () => {
  test("the UPDATE excludes the caller's own token hash and nothing else can", async () => {
    // The exclusion is the whole endpoint. Without it this is a worse
    // `POST /auth/logout` — one that leaves the caller holding a dead cookie
    // because it cannot clear them.
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [{ id: "session-2" }, { id: "session-3" }]
    ]);

    expect(await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW)).toEqual({
      outcome: "revoked",
      revokedCount: 2
    });

    const update = calls.find((call) =>
      call.sql.includes("UPDATE awcms_sessions")
    )!;

    expect(update.sql).toContain("UPDATE awcms_sessions");
    expect(update.sql).toContain("token_hash <>");
    expect(update.sql).toContain("identity_id =");
    expect(update.values).toContain(TOKEN_HASH);
    expect(update.values).toContain("identity-7");
    // Restamping an already-revoked row would move the only timestamp an
    // investigation has for when that access actually ended.
    expect(update.sql).toContain("revoked_at IS NULL");
  });

  test("having nothing else to end is a success with zero, not a refusal", async () => {
    const { tx } = recordingTx([[{ identity_id: "identity-7" }], []]);

    expect(await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW)).toEqual({
      outcome: "revoked",
      revokedCount: 0
    });
  });

  test("an unresolved caller never reaches the UPDATE", async () => {
    const { tx, calls } = recordingTx([[]]);

    expect(await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW)).toEqual({
      outcome: "unauthenticated"
    });
    expect(calls).toHaveLength(1);
  });

  test("it touches no credential and no lockout counter", async () => {
    // A person ending stray sessions has proven nothing new about their
    // password. Clearing `failed_login_count` here would make session hygiene a
    // lockout-reset oracle.
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [{ id: "session-2" }]
    ]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    for (const call of calls) {
      expect(call.sql).not.toContain("awcms_identities");
      expect(call.sql).not.toContain("failed_login_count");
      expect(call.sql).not.toContain("locked_until");
      expect(call.sql).not.toContain("password_hash");
    }
  });
});

/** The single audit INSERT a staged bulk revocation issued, decoded. */
function auditRowsOf(calls: Call[]) {
  const inserts = calls.filter((call) =>
    call.sql.includes("INSERT INTO awcms_audit_events")
  );

  return inserts.map(
    (call) =>
      call.values[0] as {
        tenant_id: string;
        actor_tenant_user_id: string | null;
        module_key: string;
        action: string;
        resource_type: string;
        resource_id: string | null;
        severity: string;
        attributes: Record<string, unknown> | null;
      }[]
  );
}

describe("bulk self-revocation is audited (#1643)", () => {
  test("one entry, in the same transaction, naming the person as actor and subject", async () => {
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [{ id: "session-2" }, { id: "session-3" }],
      [{ id: "tenant-user-7" }],
      []
    ]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    const audits = auditRowsOf(calls);

    expect(audits).toHaveLength(1);
    expect(audits[0]).toHaveLength(1);

    const row = audits[0]![0]!;

    expect(row).toMatchObject({
      tenant_id: TENANT,
      actor_tenant_user_id: "tenant-user-7",
      module_key: "identity_access",
      action: SELF_REVOKED_ALL_AUDIT_ACTION,
      resource_type: "identity",
      resource_id: "identity-7",
      severity: "info"
    });
    expect(row.attributes).toEqual({
      revokedCount: 2,
      revokedSessionIds: ["session-2", "session-3"],
      revokedSessionIdsTruncated: false
    });

    // The audit follows the UPDATE: an entry never precedes the effect it
    // describes inside the transaction.
    const updateAt = calls.findIndex((call) =>
      call.sql.includes("UPDATE awcms_sessions")
    );
    const auditAt = calls.findIndex((call) =>
      call.sql.includes("INSERT INTO awcms_audit_events")
    );

    expect(updateAt).toBeGreaterThanOrEqual(0);
    expect(auditAt).toBeGreaterThan(updateAt);
  });

  test("ending nothing is still audited, with a zero count", async () => {
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [],
      [{ id: "tenant-user-7" }],
      []
    ]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    const audits = auditRowsOf(calls);

    expect(audits).toHaveLength(1);
    expect(audits[0]![0]!.attributes).toMatchObject({ revokedCount: 0 });
  });

  test("the entry carries ids and a count only: no token, hash, IP or User-Agent", async () => {
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      [{ id: "session-2" }],
      [{ id: "tenant-user-7" }],
      []
    ]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    const serialized = JSON.stringify(auditRowsOf(calls));

    expect(serialized).not.toContain(TOKEN_HASH);
    expect(serialized.toLowerCase()).not.toContain("token");
    expect(serialized.toLowerCase()).not.toContain("ip");
    expect(serialized.toLowerCase()).not.toContain("agent");
  });

  test("the id list is bounded while the count stays exact", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `s-${i}` }));
    const { tx, calls } = recordingTx([
      [{ identity_id: "identity-7" }],
      many,
      [{ id: "tenant-user-7" }],
      []
    ]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    const attributes = auditRowsOf(calls)[0]![0]!.attributes!;

    expect(attributes.revokedCount).toBe(150);
    expect(attributes.revokedSessionIds as string[]).toHaveLength(100);
    expect(attributes.revokedSessionIdsTruncated).toBe(true);
  });

  test("an unresolved caller writes no audit entry", async () => {
    const { tx, calls } = recordingTx([[]]);

    await revokeOtherOwnSessions(tx, TENANT, TOKEN_HASH, NOW);

    expect(auditRowsOf(calls)).toHaveLength(0);
  });
});

describe("the routes carry no permission, on purpose", () => {
  const list = readFileSync("src/pages/api/v1/auth/sessions/index.ts", "utf8");
  const revoke = readFileSync("src/pages/api/v1/auth/sessions/[id].ts", "utf8");
  const revokeAll = readFileSync(
    "src/pages/api/v1/auth/sessions/revoke-all.ts",
    "utf8"
  );

  test("the bulk route takes no caller-supplied flag", () => {
    // The program plan drafted `?exceptCurrent=true`. A parameter whose other
    // value duplicates `POST /auth/logout` — badly, since this route cannot
    // clear cookies — is better expressed as no parameter.
    //
    // Asserted against the CODE with comments stripped: the docblock explains
    // the rejection by name, and a prose mention must not be able to fail a
    // test about behaviour (nor to satisfy one).
    const code = revokeAll
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    expect(code).not.toContain("exceptCurrent");
    expect(code).not.toContain("searchParams");
    // `url` is destructured by nothing here; reading it is the only way a flag
    // could arrive, since the route accepts no body either.
    expect(code).not.toMatch(/\burl\b/);
    expect(code).not.toContain("readJsonBody");
  });

  test("all three use the self-service seam and never call the chokepoint", () => {
    // ADR-0049 §7. A permission for "your own sessions" would be a wall in
    // front of the feature AND a latent-authz trap: an action nothing seeds
    // denies everyone including the tenant owner (`awcms-abac-guard` skill).
    for (const source of [list, revoke, revokeAll]) {
      expect(source).toContain("defineSelfServiceTenantRoute");
      expect(source).not.toContain("authorizeInTransaction");
      expect(source).not.toContain("moduleKey:");
    }
  });

  test("none reads a caller-supplied subject — the identity comes from the token", () => {
    // The self-service seam hands the route a `tokenHash`, never a subject, and
    // each resolves the identity from it inside the transaction. A route that
    // accepted an id would be an admin surface with a friendly name.
    for (const source of [list, revoke, revokeAll]) {
      expect(source).toContain("tokenHash");
      expect(source).not.toMatch(/body\.\s*tenantUserId|params\.tenantUserId/);
    }
  });

  test("a machine credential is refused before any database work", () => {
    for (const source of [list, revoke, revokeAll]) {
      expect(source).toContain("isMachineCredentialToken");
      expect(source.indexOf("isMachineCredentialToken")).toBeLessThan(
        source.indexOf("handler:")
      );
    }
  });

  test("every response is uncacheable, including the failures", () => {
    for (const source of [list, revoke, revokeAll]) {
      expect(source).toContain('"cache-control": "private, no-store"');
    }
  });
});

describe("the persisted IP hash is null unless the key is stable", () => {
  test("session issuers use persistableClientIpHash, never hashClientIp", async () => {
    // `hashClientIp` falls back to a per-process random key. That is fine for
    // an audit attribute and wrong for a stored column: after a restart the
    // same device hashes differently, and the list a person uses to decide
    // "which of these is not me" shows one device as several.
    const issuers = [
      "src/pages/api/v1/auth/login.ts",
      "src/pages/api/v1/auth/mfa/totp/verify.ts",
      "src/pages/api/v1/auth/mfa/totp/enroll/verify.ts",
      "src/pages/api/v1/auth/sso/[providerKey]/callback.ts"
    ];

    for (const file of issuers) {
      const source = readFileSync(file, "utf8");

      expect(source).toContain("persistableClientIpHash(");
    }
  });

  test("a step-up rotation carries the original origin forward", async () => {
    // Rotating a session raises assurance; it does not re-authenticate. Stamping
    // `password` there would rewrite an SSO session's provenance at the exact
    // moment somebody proves a second factor.
    const source = readFileSync(
      "src/modules/identity-access/application/mfa-session-assurance.ts",
      "utf8"
    );

    expect(source).toContain(
      'originAuth: origin[0]?.origin_auth ?? "password"'
    );
  });
});
