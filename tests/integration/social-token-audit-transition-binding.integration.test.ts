/**
 * Issue #1839 item 2: the audit rows of the token role `awcms_social_token`
 * are bound to the TRANSITION (`c.updated_at = now()`), not only to the state
 * the connection is in (sql/900, on top of sql/831). Proven on a REAL login as
 * the role (never a `SET ROLE` from a superuser).
 *
 * What the suite shows:
 *
 *  1. The real jobs still work. The token role runs the real
 *     `failRefresh` (backoff, then the grant ending), `failConnectionGrant`
 *     and the unclaimed sweep, writes the audit row in the same transaction,
 *     and the row is accepted: the moment is satisfied by the statement that
 *     moved the state.
 *  2. A state is not a moment. The same audit row written in a LATER
 *     transaction for the connection those jobs left behind (the "failed last
 *     week" case) is refused (42501), for every action that moves a state.
 *  3. The one named exception: `unclaimed_revoke_failed` (the state did not
 *     move) is still accepted for an old `active`/`expired` connection, and is
 *     still refused for any other state.
 *  4. Mutations. Each control, broken, turns `security:readiness` red BOTH by
 *     the exact pin AND by the behavioural probe, and restoring turns it green:
 *     the moment table dropped, one action loosened to `true`, the comparison
 *     relaxed to `<=`, the exception removed, and a forgotten-action `ELSE`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  failConnectionGrant,
  failRefresh,
  recordExchangeOutcome,
  recordRefreshOutcome,
  sweepUnclaimedConnections
} from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { checkWorkerSetupRoleGrants } from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";

const TENANT_A = "a1839c01-0000-4000-8000-00000000000a";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1839-fixture-password";
const POLICY_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
const POLICY_NAME = "awcms_audit_events_social_token_insert";

const MESSAGES = {
  exchange_completed:
    "A provider connection hand-off was exchanged and its tokens stored.",
  exchange_failed:
    "A provider connection hand-off could not be exchanged; the person must authorise again.",
  unclaimed_revoked:
    "A provider connection that no account claimed within 24 hours was revoked and its tokens erased.",
  unclaimed_revoke_failed:
    "An unclaimed provider connection could not be revoked; the next sweep retries it.",
  refresh_failed:
    "A provider connection token refresh failed; the next attempt follows after the retry interval.",
  reauthorisation_required:
    "A provider connection could not be refreshed and is no longer usable; the person must authorise again."
} as const;

type Action = keyof typeof MESSAGES;
type State = "active" | "expired" | "failed" | "revoked";

/** The five actions that move a state; the sixth is the named exception. */
const MOVING: Action[] = [
  "exchange_completed",
  "exchange_failed",
  "unclaimed_revoked",
  "refresh_failed",
  "reauthorisation_required"
];
/** The state each moving action leaves the connection in (sql/831). */
const LEAVES: Record<Action, State[]> = {
  exchange_completed: ["active", "revoked"],
  exchange_failed: ["failed"],
  unclaimed_revoked: ["revoked"],
  unclaimed_revoke_failed: ["active", "expired"],
  refresh_failed: ["active"],
  reauthorisation_required: ["expired"]
};

const severityOf = (action: Action) =>
  action === "exchange_completed" ? "info" : "warning";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 13) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(31)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store: SecretStorePort = createKeyRingSecretStore(() => ring);

let roleLogin: Bun.SQL | undefined;

function loginUrl(user: string, password: string, database: string): string {
  const url = new URL(process.env.DATABASE_URL!);

  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;

  return url.toString();
}

const asApp = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const asRole = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(roleLogin!, tenantId, fn);

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "error");
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }
}

async function putSecret(purpose: string, plaintext: string): Promise<string> {
  const stored = await asApp(TENANT_A, (tx) =>
    store.put(tx, {
      tenantId: TENANT_A,
      purpose: purpose as never,
      plaintext,
      createdBy: null
    })
  );

  return stored.secretId;
}

/** A youtube connection as the privileged side leaves it (an EARLIER transaction). */
async function seedConnection(
  state: "pending" | "active" | "expired" | "failed" | "revoked"
): Promise<string> {
  const holdsToken = state === "active" || state === "expired";
  const accessId = holdsToken
    ? await putSecret("provider_access_token", `TOK-${state}-0000000000000001`)
    : null;
  const codeId =
    state === "pending"
      ? await putSecret("oauth_authorization_code", "CODE-0000000000000001")
      : null;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       pending_code_secret_id, revoked_at)
    VALUES (${TENANT_A}, 'youtube', 'oauth2', ${state}, ${accessId},
            ${codeId},
            CASE WHEN ${state} = 'revoked' THEN now() ELSE NULL END)
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const insertAudit = (action: Action, resourceId: string) =>
  asRole(
    TENANT_A,
    (tx) => tx`
      INSERT INTO awcms_audit_events
        (tenant_id, module_key, action, resource_type, resource_id,
         severity, message, attributes)
      VALUES (${TENANT_A}, 'channel_accounts',
              ${`channel_accounts.connection.${action}`},
              'channel_provider_connection', ${resourceId},
              ${severityOf(action)}, ${MESSAGES[action]},
              ${{ provider: "youtube" }}::jsonb)`
  );

const auditCount = async (resourceId: string, action: Action) =>
  (
    (await getAdminSql()`
      SELECT 1 FROM awcms_audit_events
      WHERE tenant_id = ${TENANT_A} AND resource_id = ${resourceId}
        AND action = ${`channel_accounts.connection.${action}`}`) as unknown[]
  ).length;

/** Run `mutate`, read readiness and the probe, restore, read readiness again. */
async function readinessAround(
  mutate: string,
  restore: string
): Promise<{
  broken: { status: string; evidence: string };
  probeFindings: string[];
  restored: string;
}> {
  const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

  try {
    let broken: { status: string; evidence: string };
    let probeFindings: string[];

    await admin.unsafe(mutate);

    try {
      broken = await checkWorkerSetupRoleGrants();
      probeFindings = (await probeSocialTokenRole(admin)).findings;
    } finally {
      await admin.unsafe(restore);
    }

    return {
      broken,
      probeFindings,
      restored: (await checkWorkerSetupRoleGrants()).status
    };
  } finally {
    await admin.close({ timeout: 1 });
  }
}

async function policyStatement(): Promise<string> {
  const text = await Bun.file(POLICY_FILE).text();
  const head = `CREATE POLICY ${POLICY_NAME}\n`;
  const from = text.indexOf(head);
  const to = text.indexOf("\n  );", from);

  if (from < 0 || to < 0) throw new Error(`no ${head} in ${POLICY_FILE}`);

  return text.slice(from, to + "\n  );".length);
}

const swap = (original: string) => ({
  mutate: (mutated: string) =>
    `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
  restore: `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
});

const suite = integrationEnabled ? describe : describe.skip;

suite("Issue #1839: the token role's audit is bound to the transition", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;

    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    roleLogin = new Bun.SQL(loginUrl(ROLE, ROLE_PASSWORD, database), {
      max: 2
    });
  });

  afterAll(async () => {
    await roleLogin?.close({ timeout: 1 });
    roleLogin = undefined;
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'stk1839-a', 'stk1839-a')`;
  });

  describe("the real jobs, as the role, in ONE transaction with their audit row", () => {
    test("a refresh failure: backoff then the grant ending, each audited by the statement that moved it", async () => {
      const id = await seedConnection("active");

      // refresh_failed: failRefresh backs off (active -> active, stamps
      // updated_at), the audit row follows in the same transaction.
      await asRole(TENANT_A, async (tx) => {
        const failed = await failRefresh(
          tx,
          TENANT_A,
          id,
          1,
          {
            permanent: false,
            degradeAccounts: false,
            retryAfterSeconds: 60,
            maxFailures: 5
          },
          new Date()
        );

        expect(failed.outcome).toBe("backoff");
        await recordRefreshOutcome(tx, {
          tenantId: TENANT_A,
          connectionId: id,
          provider: "youtube",
          code: "PROVIDER_DOWN",
          reauthorisationRequired: false
        });
      });
      expect(await auditCount(id, "refresh_failed")).toBe(1);

      // reauthorisation_required: the grant ends (active -> expired), version 2.
      await asRole(TENANT_A, async (tx) => {
        const failed = await failRefresh(
          tx,
          TENANT_A,
          id,
          2,
          {
            permanent: true,
            degradeAccounts: false,
            retryAfterSeconds: 60,
            maxFailures: 5
          },
          new Date()
        );

        expect(failed.outcome).toBe("expired");
        await recordRefreshOutcome(tx, {
          tenantId: TENANT_A,
          connectionId: id,
          provider: "youtube",
          code: "INVALID_GRANT",
          reauthorisationRequired: true
        });
      });
      expect(await auditCount(id, "reauthorisation_required")).toBe(1);
    });

    test("a hand-off that fails: failConnectionGrant then exchange_failed", async () => {
      const id = await seedConnection("pending");

      await asRole(TENANT_A, async (tx) => {
        expect(await failConnectionGrant(tx, store, TENANT_A, id)).toBe(true);
        await recordExchangeOutcome(tx, {
          tenantId: TENANT_A,
          connectionId: id,
          provider: "youtube",
          completed: false,
          code: "HANDOFF_UNREADABLE"
        });
      });
      expect(await auditCount(id, "exchange_failed")).toBe(1);
    });

    test("an unclaimed Page connection revoked by the sweep is audited (unclaimed_revoked)", async () => {
      const accessId = await putSecret(
        "provider_access_token",
        "EAApage-0000000000000001"
      );
      const rows = (await getAdminSql()`
        INSERT INTO awcms_channel_provider_connections
          (tenant_id, provider, auth_mode, grant_state, access_secret_id,
           external_subject_id, created_at)
        VALUES (${TENANT_A}, 'facebook', 'oauth2', 'active', ${accessId},
                '7101', now() - interval '3 days')
        RETURNING id
      `) as { id: string }[];
      const page = rows[0]!.id;

      const swept = await asRole(TENANT_A, async (tx) => {
        const clock = (await tx`SELECT now() AS now`) as { now: Date }[];

        return sweepUnclaimedConnections(
          tx,
          store,
          TENANT_A,
          clock[0]!.now,
          10,
          { includeFailed: false }
        );
      });

      expect(swept).toEqual({ connectionsRevoked: 1, errors: 0 });
      expect(await auditCount(page, "unclaimed_revoked")).toBe(1);
    });
  });

  describe("a state is not a moment: the same row, written LATER, is refused", () => {
    test("for the connection the jobs left behind, every moving action is refused (42501) and nothing is written", async () => {
      // The states the jobs above leave behind, written by the privileged
      // side in an EARLIER transaction, so none is this transaction's write.
      const left: Record<State, string> = {
        active: await seedConnection("active"),
        expired: await seedConnection("expired"),
        failed: await seedConnection("failed"),
        revoked: await seedConnection("revoked")
      };

      for (const action of MOVING) {
        for (const state of LEAVES[action]) {
          expect(await sqlState(() => insertAudit(action, left[state]))).toBe(
            "42501"
          );
          expect(await auditCount(left[state], action)).toBe(0);
        }
      }
    });

    test("the reproduced case: exchange_failed for a hand-off that failed in an earlier transaction", async () => {
      const id = await seedConnection("pending");

      await asRole(TENANT_A, async (tx) => {
        await failConnectionGrant(tx, store, TENANT_A, id);
        await recordExchangeOutcome(tx, {
          tenantId: TENANT_A,
          connectionId: id,
          provider: "youtube",
          completed: false,
          code: "HANDOFF_UNREADABLE"
        });
      });
      // Last week's failure is now a `failed` row the role can SEE; a second
      // audit row for it, from a transaction that did not fail it, is refused.
      expect(await sqlState(() => insertAudit("exchange_failed", id))).toBe(
        "42501"
      );
      expect(await auditCount(id, "exchange_failed")).toBe(1);
    });

    test("a transition another actor made is not the role's to audit (a person revoked it by hand)", async () => {
      const id = await seedConnection("active");

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'revoked', revoked_at = now(), access_secret_id = NULL,
            updated_at = now(), version = version + 1
        WHERE id = ${id}`;
      expect(await sqlState(() => insertAudit("unclaimed_revoked", id))).toBe(
        "42501"
      );
    });
  });

  describe("the named exception: unclaimed_revoke_failed (the state did not move)", () => {
    test("accepted for an old active or expired connection, refused for every other state", async () => {
      const accepted: State[] = [];
      const refused: State[] = [];
      const pending = await seedConnection("pending");

      for (const state of ["active", "expired", "failed", "revoked"] as const) {
        const id = await seedConnection(state);
        const outcome = await sqlState(() =>
          insertAudit("unclaimed_revoke_failed", id)
        );

        if (outcome === null) accepted.push(state);
        else if (outcome === "42501") refused.push(state);
        else throw new Error(`${state}: unexpected ${outcome}`);
      }

      expect(accepted.sort()).toEqual(["active", "expired"]);
      expect(refused.sort()).toEqual(["failed", "revoked"]);
      expect(
        await sqlState(() => insertAudit("unclaimed_revoke_failed", pending))
      ).toBe("42501");
    });
  });

  describe("MUTATIONS: each moment control, broken, FAILS readiness by the pin AND by the probe", () => {
    const probeNamed = (findings: string[], action: Action) =>
      findings.some(
        (finding) =>
          finding.includes(`write a ${action} audit row for a`) &&
          finding.includes("this transaction did not write")
      );

    for (const action of MOVING) {
      test(`${action}: its moment loosened to true`, async () => {
        const original = await policyStatement();
        const from = `WHEN 'channel_accounts.connection.${action}'\n              THEN c.updated_at = now()`;

        expect(original).toContain(from);

        const mutated = original.replace(
          from,
          () =>
            `WHEN 'channel_accounts.connection.${action}'\n              THEN true`
        );
        const around = swap(original);
        const outcome = await readinessAround(
          around.mutate(mutated),
          around.restore
        );

        expect(outcome.broken.status).toBe("fail");
        expect(outcome.broken.evidence).toContain(POLICY_NAME);
        expect(probeNamed(outcome.probeFindings, action)).toBe(true);
        expect(outcome.restored).toBe("pass");
      });
    }

    test("the comparison relaxed from = now() to <= now() (every action)", async () => {
      const original = await policyStatement();
      const mutated = original.replaceAll(
        "THEN c.updated_at = now()",
        "THEN c.updated_at <= now()"
      );

      expect(mutated).not.toBe(original);

      const around = swap(original);
      const outcome = await readinessAround(
        around.mutate(mutated),
        around.restore
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(POLICY_NAME);
      for (const action of MOVING)
        expect(probeNamed(outcome.probeFindings, action)).toBe(true);
      expect(outcome.restored).toBe("pass");
    });

    test("the whole moment table dropped (the sql/831 shape) FAILS", async () => {
      const original = await policyStatement();
      const from = original.indexOf("        -- Every action that MOVES");
      const to = original.indexOf("\n    )\n  );", from);

      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);

      const mutated = original.slice(0, from) + original.slice(to + 1);
      const around = swap(original);
      const outcome = await readinessAround(
        around.mutate(mutated),
        around.restore
      );

      expect(outcome.broken.status).toBe("fail");
      for (const action of MOVING)
        expect(probeNamed(outcome.probeFindings, action)).toBe(true);
      expect(outcome.restored).toBe("pass");
    });

    test("the exception removed (unclaimed_revoke_failed has no entry): the legitimate row is refused, which the probe's positive control names", async () => {
      const original = await policyStatement();
      const from =
        "            WHEN 'channel_accounts.connection.unclaimed_revoke_failed'\n              THEN true\n";

      expect(original).toContain(from);

      const mutated = original.replace(from, () => "");
      const around = swap(original);
      const outcome = await readinessAround(
        around.mutate(mutated),
        around.restore
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.probeFindings.join(" | ")).toContain(
        "cannot write a unclaimed_revoke_failed audit row for an aged"
      );
      expect(outcome.restored).toBe("pass");
    });

    test("an ELSE true added for a forgotten action is caught by the exact pin", async () => {
      const original = await policyStatement();
      const from = "              THEN true\n          END";

      expect(original).toContain(from);

      const mutated = original.replace(
        from,
        () => "              THEN true\n            ELSE true\n          END"
      );
      const around = swap(original);
      const outcome = await readinessAround(
        around.mutate(mutated),
        around.restore
      );

      expect(outcome.broken.status).toBe("fail");
      expect(outcome.broken.evidence).toContain(POLICY_NAME);
      expect(outcome.restored).toBe("pass");
    });
  });
});
