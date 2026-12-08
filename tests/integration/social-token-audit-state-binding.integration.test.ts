/**
 * Issue #1825 (audit M-1 of PR #1824): every audit action of the token role
 * `awcms_social_token` is bound to the state of the connection it is about,
 * proven on a REAL login as that role (never a `SET ROLE` from a superuser).
 *
 * sql/830 bound two of the six actions; sql/831 binds all of them:
 *
 *   exchange_completed       -> active | revoked
 *   exchange_failed          -> failed
 *   unclaimed_revoked        -> revoked
 *   unclaimed_revoke_failed  -> active | expired
 *   refresh_failed           -> active
 *   reauthorisation_required -> expired
 *
 * The table below is the whole matrix (6 actions x 5 states); a state the
 * action does not name is refused (42501), one it names is accepted. The real
 * jobs write these rows in the same transaction right after the statement that
 * moves the state, so the legitimate paths are the existing suites
 * (`social-token-exchange`, `social-token-refresh`); this file is the forgery
 * side. Each control is also mutated: loosening one action's states, or
 * dropping the table, FAILS `security:readiness` by the exact pin AND by the
 * behavioural probe, and restoring passes.
 *
 * sql/900 (Issue #1839 item 2) then bound the five state-MOVING actions to the
 * transaction as well (`updated_at = now()`; see the sibling
 * `social-token-audit-transition-binding` suite). The fixtures below are seeded
 * by the privileged side in an EARLIER transaction, so their `updated_at` is
 * never the role's transaction clock: that is exactly the "a state is not a
 * moment" case, and it narrows what this file's matrix accepts to the one
 * action whose state does not move. The state axis in isolation (the full 30
 * pairs with the moment held true) is proven by the behavioural probe, which
 * seeds in the role's own transaction; this file runs it and mutates it.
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
import { sweepUnclaimedConnections } from "../../src/modules/channel-accounts/application/connection-directory";
import {
  createKeyRingSecretStore,
  type SecretStorePort
} from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { checkWorkerSetupRoleGrants } from "../../scripts/security-readiness";
import { probeSocialTokenRole } from "../../scripts/lib/social-token-probe";

const TENANT_A = "a1825c01-0000-4000-8000-00000000000a";
const ROLE = "awcms_social_token";
const ROLE_PASSWORD = "t1825-fixture-password";
const STATE_FILE = "sql/900_awcms_social_token_audit_transition_binding.sql";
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
type State = "pending" | "active" | "expired" | "failed" | "revoked";

const ACTIONS = Object.keys(MESSAGES) as Action[];
const STATES: State[] = ["pending", "active", "expired", "failed", "revoked"];

/** The reviewed mapping, spelled out here independently of the policy text. */
const ALLOWED: Record<Action, readonly State[]> = {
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
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(29)}`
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

/** One youtube connection in `state`, as the privileged side leaves it. */
async function seedConnection(state: State): Promise<string> {
  const holdsToken = state === "active" || state === "expired";
  const accessId = holdsToken
    ? await putSecret("provider_access_token", `TOK-${state}-0000000000000001`)
    : null;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       revoked_at)
    VALUES (${TENANT_A}, 'youtube', 'oauth2', ${state}, ${accessId},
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
  const text = await Bun.file(STATE_FILE).text();
  const head = `CREATE POLICY ${POLICY_NAME}\n`;
  const from = text.indexOf(head);
  const to = text.indexOf("\n  );", from);

  if (from < 0 || to < 0) throw new Error(`no ${head} in ${STATE_FILE}`);

  return text.slice(from, to + "\n  );".length);
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "Issue #1825: every audit action is bound to the connection's state",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();

      const admin = getAdminSql();
      const database = (
        (await admin`SELECT current_database() AS name`) as { name: string }[]
      )[0]!.name;

      await admin.unsafe(
        `ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`
      );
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
      VALUES (${TENANT_A}, 'stk1825-a', 'stk1825-a')
    `;
    });

    describe("the whole matrix: 6 actions x 5 states, on a real login as the role", () => {
      test("on a connection written long ago, only the action whose state does not move is accepted; every other pair is refused (42501)", async () => {
        const connections = {} as Record<State, string>;

        for (const state of STATES)
          connections[state] = await seedConnection(state);

        const accepted: string[] = [];
        const refused: string[] = [];

        for (const action of ACTIONS) {
          for (const state of STATES) {
            const outcome = await sqlState(() =>
              insertAudit(action, connections[state])
            );

            if (outcome === null) accepted.push(`${action}@${state}`);
            else if (outcome === "42501") refused.push(`${action}@${state}`);
            else throw new Error(`${action}@${state}: unexpected ${outcome}`);
          }
        }

        // sql/900: seeded earlier, so none of these was written by THIS
        // transaction; the state-moving actions are refused whatever the state.
        const expected = ALLOWED.unclaimed_revoke_failed.map(
          (state) => `unclaimed_revoke_failed@${state}`
        );

        expect(accepted.sort()).toEqual(expected.sort());
        expect(accepted.length + refused.length).toBe(30);
        // The four unbound actions are the ones the audit reproduced.
        expect(refused).toContain("unclaimed_revoked@active");
        expect(refused).toContain("unclaimed_revoke_failed@revoked");
        expect(refused).toContain("exchange_failed@active");
        expect(refused).toContain("exchange_completed@failed");
      });

      test("the row the audit reproduced: `tokens erased` for a healthy active connection is refused, and nothing is written", async () => {
        const healthy = await seedConnection("active");

        expect(
          await sqlState(() => insertAudit("unclaimed_revoked", healthy))
        ).toBe("42501");
        expect(
          (
            (await getAdminSql()`
            SELECT 1 FROM awcms_audit_events
            WHERE tenant_id = ${TENANT_A} AND resource_id = ${healthy}`) as unknown[]
          ).length
        ).toBe(0);
      });

      test("an action that is not in the table is refused whatever the state (fail-closed)", async () => {
        // The six actions are the only ones the policy's action list admits, so
        // the "forgotten entry" case is shown on the policy text itself: remove
        // one WHEN and its rows are refused for EVERY state, not admitted.
        const original = await policyStatement();
        const mutated = original.replace(
          /            WHEN 'channel_accounts\.connection\.unclaimed_revoked'\n              THEN ARRAY\['revoked'\]\n/,
          ""
        );

        expect(mutated).not.toBe(original);

        const revoked = await seedConnection("revoked");
        const active = await seedConnection("active");
        // The tests insert as the role into the harness's own database, so the
        // policy is changed there (`getAdminSql`), not in the DATABASE_URL one
        // the readiness mutations below run against.
        const admin = getAdminSql();

        await admin.unsafe(
          `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`
        );

        try {
          for (const id of [revoked, active]) {
            expect(
              await sqlState(() => insertAudit("unclaimed_revoked", id))
            ).toBe("42501");
          }
        } finally {
          await admin.unsafe(
            `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
          );
        }

        expect(
          await sqlState(() => insertAudit("unclaimed_revoke_failed", active))
        ).toBeNull();
      });

      test("the state axis with the moment held true: the behavioural probe (seeded in the role's own transaction) finds nothing", async () => {
        const admin = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });

        try {
          const probed = await probeSocialTokenRole(admin);

          expect(probed.ran).toBe(true);
          expect(probed.findings).toEqual([]);
        } finally {
          await admin.close({ timeout: 1 });
        }
      });
    });

    describe("a refused failure audit does not abort the sweep (the order of writes)", () => {
      test("a `failed` Page the role cannot erase is skipped and counted; the audit it may not write is not forced; the others are revoked", async () => {
        // `includeFailed` is the APP path; the token role cannot see a failed
        // grant's token, so revoking it throws, and the failure row the catch
        // would write names a `failed` connection, which the policy now refuses.
        // That refusal must stay inside its own savepoint: the batch goes on.
        const seedPage = async (
          subject: string,
          ago: string,
          state: string
        ) => {
          const accessId = await putSecret(
            "provider_access_token",
            `EAApage-${subject}-0000000001`
          );
          const rows = (await getAdminSql()`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, access_secret_id,
             external_subject_id, created_at)
          VALUES (${TENANT_A}, 'facebook', 'oauth2', ${state}, ${accessId},
                  ${subject}, now() - ${ago}::interval)
          RETURNING id
        `) as { id: string }[];

          return rows[0]!.id;
        };
        const stuck = await seedPage("7001", "5 days", "failed");
        const goodA = await seedPage("7002", "4 days", "active");
        const goodB = await seedPage("7003", "3 days", "active");

        const swept = await asRole(TENANT_A, async (tx) => {
          const clock = (await tx`SELECT now() AS now`) as { now: Date }[];

          return sweepUnclaimedConnections(
            tx,
            store,
            TENANT_A,
            clock[0]!.now,
            10,
            {
              includeFailed: true
            }
          );
        });

        expect(swept).toEqual({ connectionsRevoked: 2, errors: 1 });

        const rows = (await getAdminSql()`
        SELECT id, grant_state FROM awcms_channel_provider_connections
        WHERE tenant_id = ${TENANT_A}
      `) as { id: string; grant_state: string }[];
        const stateOf = (id: string) =>
          rows.find((row) => row.id === id)?.grant_state;

        expect(stateOf(stuck)).toBe("failed");
        expect(stateOf(goodA)).toBe("revoked");
        expect(stateOf(goodB)).toBe("revoked");

        const audit = (await getAdminSql()`
        SELECT action, resource_id FROM awcms_audit_events
        WHERE tenant_id = ${TENANT_A} AND module_key = 'channel_accounts'
      `) as { action: string; resource_id: string }[];

        expect(
          audit
            .filter((row) => row.action.endsWith(".unclaimed_revoked"))
            .map((row) => row.resource_id)
            .sort()
        ).toEqual([goodA, goodB].sort());
        expect(audit.some((row) => row.resource_id === stuck)).toBe(false);
      });
    });

    describe("MUTATIONS: each state binding, loosened or dropped, FAILS readiness by the pin AND by the probe", () => {
      const entries: [Action, string, string][] = [
        [
          "exchange_completed",
          "THEN ARRAY['active', 'revoked']",
          "THEN ARRAY['active', 'revoked', 'failed', 'expired', 'pending']"
        ],
        [
          "exchange_failed",
          "THEN ARRAY['failed']",
          "THEN ARRAY['failed', 'active', 'expired', 'pending', 'revoked']"
        ],
        [
          "unclaimed_revoked",
          "THEN ARRAY['revoked']",
          "THEN ARRAY['revoked', 'active', 'expired', 'pending', 'failed']"
        ],
        [
          "unclaimed_revoke_failed",
          "THEN ARRAY['active', 'expired']",
          "THEN ARRAY['active', 'expired', 'revoked', 'failed', 'pending']"
        ]
      ];

      for (const [action, from, to] of entries) {
        test(`${action}: its states loosened to every state`, async () => {
          const original = await policyStatement();
          const head = `WHEN 'channel_accounts.connection.${action}'\n              `;
          const at = original.indexOf(head);

          expect(at).toBeGreaterThan(0);

          const segment = original.slice(at, at + head.length + from.length);
          const mutated =
            original.slice(0, at) +
            segment.replace(from, () => to) +
            original.slice(at + head.length + from.length);

          expect(mutated).not.toBe(original);

          const outcome = await readinessAround(
            `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
            `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
          );

          expect(outcome.broken.status).toBe("fail");
          expect(outcome.broken.evidence).toContain(POLICY_NAME);
          expect(outcome.probeFindings.join(" | ")).toContain(
            `write a ${action} audit row for a connection in the wrong state`
          );
          expect(outcome.restored).toBe("pass");
        });
      }

      test("the whole state table dropped (the sql/830 shape, two actions bound; the moment table kept) FAILS", async () => {
        const original = await policyStatement();
        const from = original.indexOf("        AND c.grant_state = ANY (");
        const to = original.indexOf("        -- Every action that MOVES", from);

        expect(from).toBeGreaterThan(0);
        expect(to).toBeGreaterThan(from);

        const mutated = original.slice(0, from) + original.slice(to);
        const outcome = await readinessAround(
          `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${mutated}`,
          `DROP POLICY ${POLICY_NAME} ON awcms_audit_events; ${original}`
        );
        const joined = outcome.probeFindings.join(" | ");

        expect(outcome.broken.status).toBe("fail");
        expect(joined).toContain("write a unclaimed_revoked audit row");
        expect(joined).toContain("write a exchange_failed audit row");
        expect(outcome.restored).toBe("pass");
      });
    });
  }
);
