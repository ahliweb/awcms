/**
 * The shared single-use burn ledger of the public-form challenge seam against a
 * real PostgreSQL, as the real `awcms_app` runtime role (Issue #1524, follow-up
 * of #1353; table `sql/470`).
 *
 * The seam's per-process burn cannot span replicas. A provider whose own
 * `verify` does NOT refuse a second use (modelled here by a fixture that never
 * consumes a token) is replayable across replicas until the ledger exists; with
 * `sharedBurnLedger: true` a token burned on one "replica" (a process-local burn
 * that was reset) is refused on another WITHOUT reaching the verifier.
 *
 * Proved here, each with a mutation that turns a test red (recorded in the PR):
 *
 *   * the claim is atomic across connections (N parallel claims, one winner);
 *   * the seam refuses a replay across replicas, and the verifier is not asked;
 *   * a ledger that cannot answer refuses (fail-closed), and a provider that did
 *     not opt in never touches the ledger (default behaviour unchanged);
 *   * the table is swept: a claim removes a bounded batch of EXPIRED burns,
 *     oldest first, never a live one, and a backlog above the batch drains;
 *   * the role that writes burns cannot choose the window, cannot UPDATE, and
 *     cannot delete a live burn (so it cannot un-burn one);
 *   * a failing sweep does not refuse a valid request.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  enforcePublicFormCaptcha,
  resetPublicFormChallengeForTests
} from "../../src/lib/security/public-form-challenge";
import {
  awaitPublicFormChallengeSweepsForTests,
  createDatabasePublicFormChallengeBurnLedger,
  PUBLIC_FORM_CHALLENGE_SWEEP_BATCH,
  type PublicFormChallengeBurnLedger
} from "../../src/lib/security/public-form-challenge-ledger";
import {
  installExtensionPointSource,
  uninstallExtensionPointSourceForTests
} from "../../src/modules/_shared/extension-point-source";
import type { ModuleDescriptor } from "../../src/modules/_shared/module-contract";
import type { ModulePublicFormChallengeProvider } from "../../src/modules/_shared/public-form-challenge-contract";
import { listModules } from "../../src/modules";

const suite = integrationEnabled ? describe : describe.skip;
const TABLE = "awcms_public_form_challenge_burns";

const hex = (seed: number) =>
  seed.toString(16).padStart(8, "0").repeat(8).slice(0, 64);

/** A provider whose verifier is NOT single-use: it accepts a known token any number of times. */
function makeProvider(
  sharedBurnLedger: boolean | undefined,
  key = "self_hosted_fixture"
) {
  const state = { verifyCalls: 0 };
  const provider: ModulePublicFormChallengeProvider = {
    key,
    description: "fixture without its own single-use guarantee",
    isEnabled: () => true,
    sharedBurnLedger,
    async issue() {
      return { challengeId: "id", prompt: "2+2" };
    },
    async verify(input) {
      state.verifyCalls += 1;

      return input.token === "good"
        ? { ok: true }
        : { ok: false, reason: "no" };
    }
  };

  return { provider, state };
}

function install(provider: ModulePublicFormChallengeProvider): void {
  installExtensionPointSource(() => [
    {
      key: "fixture_module",
      name: "Fixture",
      version: "1.0.0",
      status: "active",
      description: "fixture",
      dependencies: [],
      publicFormChallengeProviders: [provider]
    } as unknown as ModuleDescriptor
  ]);
}

const request = () =>
  new Request("http://localhost/api/v1/auth/password/forgot", {
    method: "POST"
  });

const rows = async () =>
  (await getAdminSql()`
    SELECT burn_hash, burned_at, expires_at FROM ${getAdminSql()(TABLE)}
    ORDER BY expires_at, burn_hash
  `) as { burn_hash: string; burned_at: Date; expires_at: Date }[];

/** Seeds `count` burns that are already past their expiry (a superuser UPDATE; the INSERT trigger would otherwise set the window). */
async function seedExpired(
  count: number,
  startSeed = 1_000
): Promise<string[]> {
  const hashes: string[] = [];

  for (let i = 0; i < count; i += 1) {
    hashes.push(hex(startSeed + i));
  }

  await getAdminSql()`
    INSERT INTO awcms_public_form_challenge_burns (burn_hash)
    SELECT unnest(${getAdminSql().array(hashes, "text")}::text[])
  `;
  // Oldest first by construction: the i-th hash expired i seconds after the first.
  await getAdminSql()`
    UPDATE awcms_public_form_challenge_burns AS b
    SET burned_at = now() - interval '2 hours' + (t.n * interval '1 second'),
        expires_at = now() - interval '1 hour' + (t.n * interval '1 second')
    FROM (
      SELECT h, (row_number() OVER (ORDER BY h) - 1) AS n
      FROM unnest(${getAdminSql().array(hashes, "text")}::text[]) AS u(h)
    ) AS t
    WHERE b.burn_hash = t.h
  `;

  return hashes;
}

suite("public-form challenge shared burn ledger (Issue #1524)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetPublicFormChallengeForTests();
  });

  afterEach(() => {
    uninstallExtensionPointSourceForTests();
    installExtensionPointSource(listModules);
  });

  const runtimeLedger = () =>
    createDatabasePublicFormChallengeBurnLedger(() => getRuntimeSql());

  test("the claim is atomic: parallel claims of one token have exactly one winner, other tokens are independent", async () => {
    const ledger = runtimeLedger();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ledger.claim(hex(1)))
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await ledger.claim(hex(2))).toBe(true);
    expect(await ledger.claim(hex(1))).toBe(false);
    expect((await rows()).map((row) => row.burn_hash).sort()).toEqual(
      [hex(1), hex(2)].sort()
    );
  });

  test("two ledgers over two connections (two replicas) see one burn", async () => {
    const replicaA = runtimeLedger();
    const replicaB = createDatabasePublicFormChallengeBurnLedger(() =>
      getAdminSql()
    );

    expect(await replicaA.claim(hex(7))).toBe(true);
    expect(await replicaB.claim(hex(7))).toBe(false);
  });

  test("a value that is not a SHA-256 hex digest throws and writes nothing", async () => {
    const ledger = runtimeLedger();

    for (const bad of [
      "",
      "abc",
      "A".repeat(64),
      `${hex(1)}x`,
      "token-in-clear"
    ]) {
      await expect(ledger.claim(bad)).rejects.toThrow();
    }

    expect(await rows()).toHaveLength(0);
  });

  test("seam: a token burned on one replica is refused on another WITHOUT reaching the verifier", async () => {
    const { provider, state } = makeProvider(true);

    install(provider);

    const body = { challengeId: "id", challengeToken: "good" };
    const first = await enforcePublicFormCaptcha(
      request(),
      "password_reset",
      body,
      {
        tenantId: null,
        burnLedger: runtimeLedger()
      }
    );

    expect(first).toBeNull();
    expect(state.verifyCalls).toBe(1);

    // "Another replica": the per-process burn is empty, the ledger is shared.
    resetPublicFormChallengeForTests();

    const replay = await enforcePublicFormCaptcha(
      request(),
      "password_reset",
      body,
      {
        tenantId: null,
        burnLedger: createDatabasePublicFormChallengeBurnLedger(() =>
          getAdminSql()
        )
      }
    );

    expect(replay?.status).toBe(400);
    expect(state.verifyCalls).toBe(1);
  });

  test("seam: without the ledger the same provider IS replayable across replicas (what the ledger closes)", async () => {
    const { provider, state } = makeProvider(undefined);

    install(provider);

    const body = { challengeId: "id", challengeToken: "good" };
    const options = { tenantId: null, burnLedger: runtimeLedger() };

    expect(
      await enforcePublicFormCaptcha(request(), "f", body, options)
    ).toBeNull();
    resetPublicFormChallengeForTests();
    expect(
      await enforcePublicFormCaptcha(request(), "f", body, options)
    ).toBeNull();
    expect(state.verifyCalls).toBe(2);
    // And the ledger was never consulted: default behaviour unchanged.
    expect(await rows()).toHaveLength(0);
  });

  test("seam: a ledger that cannot answer refuses, the verifier is not asked, and a provider that did not opt in never calls the ledger", async () => {
    const broken: PublicFormChallengeBurnLedger = {
      async claim() {
        throw new Error("database unavailable canary-secret");
      }
    };
    const body = { challengeId: "id", challengeToken: "good" };
    const opted = makeProvider(true);

    install(opted.provider);

    const refused = await enforcePublicFormCaptcha(request(), "f", body, {
      tenantId: null,
      burnLedger: broken
    });

    expect(refused?.status).toBe(400);
    expect(JSON.stringify(await refused?.json())).not.toContain(
      "canary-secret"
    );
    expect(opted.state.verifyCalls).toBe(0);

    uninstallExtensionPointSourceForTests();
    resetPublicFormChallengeForTests();

    const plain = makeProvider(undefined);

    install(plain.provider);

    expect(
      await enforcePublicFormCaptcha(request(), "f", body, {
        tenantId: null,
        burnLedger: broken
      })
    ).toBeNull();
    expect(plain.state.verifyCalls).toBe(1);
  });

  test("the refusal of a ledger replay is the same answer as any other invalid challenge", async () => {
    const { provider } = makeProvider(true);

    install(provider);

    const options = { tenantId: null, burnLedger: runtimeLedger() };
    const ok = { challengeId: "id", challengeToken: "good" };

    await enforcePublicFormCaptcha(request(), "f", ok, options);
    resetPublicFormChallengeForTests();

    const replay = await enforcePublicFormCaptcha(request(), "f", ok, options);
    const wrong = await enforcePublicFormCaptcha(
      request(),
      "f",
      { challengeId: "id2", challengeToken: "bad" },
      options
    );

    expect(await replay?.json()).toEqual(await wrong?.json());
    expect(replay?.status).toBe(wrong?.status);
  });

  test("a claim sweeps a bounded batch of EXPIRED burns, oldest first, and never a live one; a backlog above the batch drains", async () => {
    const backlog = PUBLIC_FORM_CHALLENGE_SWEEP_BATCH * 2 + 20;
    const expired = await seedExpired(backlog);
    const ledger = runtimeLedger();

    expect(await ledger.claim(hex(9_001))).toBe(true);
    await awaitPublicFormChallengeSweepsForTests();

    // Exactly one batch went, and it was the oldest ones.
    const afterFirst = await rows();
    const live = afterFirst.filter((row) => row.expires_at > new Date());

    expect(live.map((row) => row.burn_hash)).toEqual([hex(9_001)]);
    expect(afterFirst).toHaveLength(
      backlog - PUBLIC_FORM_CHALLENGE_SWEEP_BATCH + 1
    );
    expect(
      afterFirst.some((row) =>
        expired
          .slice(0, PUBLIC_FORM_CHALLENGE_SWEEP_BATCH)
          .includes(row.burn_hash)
      )
    ).toBe(false);
    expect(
      expired
        .slice(PUBLIC_FORM_CHALLENGE_SWEEP_BATCH)
        .every((hash) => afterFirst.some((row) => row.burn_hash === hash))
    ).toBe(true);

    // The next claims finish the job: no starvation above the batch.
    await ledger.claim(hex(9_002));
    await awaitPublicFormChallengeSweepsForTests();
    await ledger.claim(hex(9_003));
    await awaitPublicFormChallengeSweepsForTests();

    const drained = await rows();

    expect(drained.map((row) => row.burn_hash).sort()).toEqual(
      [hex(9_001), hex(9_002), hex(9_003)].sort()
    );
  });

  test("a failing sweep does not refuse a valid request, and the burn is recorded", async () => {
    await seedExpired(3);
    await getAdminSql()`REVOKE DELETE ON awcms_public_form_challenge_burns FROM awcms_app`;

    try {
      expect(await runtimeLedger().claim(hex(5))).toBe(true);
      // The failing sweep settles quietly: no unhandled rejection, no refusal.
      await awaitPublicFormChallengeSweepsForTests();
      expect(await runtimeLedger().claim(hex(5))).toBe(false);
    } finally {
      await getAdminSql()`GRANT DELETE ON awcms_public_form_challenge_burns TO awcms_app`;
    }

    expect((await rows()).some((row) => row.burn_hash === hex(5))).toBe(true);
  });

  test("the writing role cannot choose the window, cannot UPDATE, and cannot delete a live burn", async () => {
    const app = getRuntimeSql();

    // It names an expiry in the past and a burn time in the far past: the
    // database's clock wins, so the row is live for the full window.
    await app`
      INSERT INTO awcms_public_form_challenge_burns (burn_hash, burned_at, expires_at)
      VALUES (${hex(11)}, now() - interval '1 day', now() - interval '1 hour')
    `;

    const [stored] = (await getAdminSql()`
      SELECT (expires_at - burned_at) = interval '15 minutes' AS exact_window,
             expires_at > now() AS live,
             burned_at > now() - interval '1 minute' AS fresh
      FROM awcms_public_form_challenge_burns WHERE burn_hash = ${hex(11)}
    `) as { exact_window: boolean; live: boolean; fresh: boolean }[];

    expect(stored!.live).toBe(true);
    expect(stored!.fresh).toBe(true);
    expect(stored!.exact_window).toBe(true);

    const update = (await assertRejected(
      app`UPDATE awcms_public_form_challenge_burns SET expires_at = now() - interval '1 hour'`,
      "the runtime role updating a burn"
    )) as Error & { errno?: unknown };

    expect(String(update.errno)).toBe("42501");

    const del = (await assertRejected(
      app`DELETE FROM awcms_public_form_challenge_burns WHERE burn_hash = ${hex(11)}`,
      "the runtime role deleting a live burn"
    )) as Error & { errno?: unknown };

    expect(String(del.errno)).toBe("23514");
    expect(await rows()).toHaveLength(1);

    // An EXPIRED burn is deletable by the role (that is the sweep), and a
    // non-hex key is refused by the table itself.
    await getAdminSql()`
      UPDATE awcms_public_form_challenge_burns
      SET burned_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
    `;
    await app`DELETE FROM awcms_public_form_challenge_burns WHERE expires_at <= now()`;
    expect(await rows()).toHaveLength(0);

    await assertRejected(
      app`INSERT INTO awcms_public_form_challenge_burns (burn_hash) VALUES ('not-a-hash')`,
      "a non-hash burn key"
    );
  });

  test("a claim does not wait for its sweep: the request returns while the sweep is still pending", async () => {
    await seedExpired(5);

    const ledger = runtimeLedger();
    const settled = await ledger.claim(hex(77));

    expect(settled).toBe(true);
    // Whatever the sweep is doing, it can be awaited and it never rejects.
    await expect(
      awaitPublicFormChallengeSweepsForTests()
    ).resolves.toBeUndefined();
    expect((await rows()).map((row) => row.burn_hash)).toEqual([hex(77)]);
  });

  test("a ledger that HANGS (never answers) refuses at the deadline, the verifier is not asked", async () => {
    const { provider, state } = makeProvider(true);

    install(provider);

    const hanging: PublicFormChallengeBurnLedger = {
      claim: () => new Promise<boolean>(() => undefined)
    };
    const started = Date.now();
    const refused = await enforcePublicFormCaptcha(
      request(),
      "f",
      { challengeId: "id", challengeToken: "good" },
      { tenantId: null, burnLedger: hanging, ledgerTimeoutMs: 50 }
    );

    expect(refused?.status).toBe(400);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(state.verifyCalls).toBe(0);
  });
});
