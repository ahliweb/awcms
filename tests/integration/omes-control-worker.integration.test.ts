/**
 * Worker enrollment/poll/result/heartbeat ingestion (ahliweb/omes#199)
 * against real PostgreSQL, driving the REAL HTTP route handlers (WORLD 2 —
 * see `tests/integration/harness.ts`'s header: these routes reach for
 * `getDatabaseClient()` internally, so they run against the migrated
 * `DATABASE_URL` database, seeded through `getHandlerAdminSql()`).
 *
 * Every exactly-once property here is raced with GENUINE concurrent
 * `invoke()` calls (two real HTTP handler invocations racing on the SAME
 * connection pool, each getting its own transaction) and asserted on the
 * resulting ROW COUNT / DB state, never on which HTTP status came back —
 * a sequential "call twice, expect 409 the second time" cannot distinguish
 * a real compare-and-set from a check that silently never ran (this
 * repository has hit exactly that failure mode before: `err.code ===
 * "23505"` never fires because the SQLSTATE is on `error.errno`).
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
  generateKeyPairSync,
  sign as cryptoSign,
  randomUUID
} from "node:crypto";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { hashEnrollmentChallenge } from "../../src/modules/omes-control/domain/server-registration";
import { validateOmesContractText } from "../../src/modules/omes-control/domain/contracts";
import { POST as enrollPOST } from "../../src/pages/api/v1/omes/worker/enroll";
import { POST as pollPOST } from "../../src/pages/api/v1/omes/worker/poll";
import { POST as resultPOST } from "../../src/pages/api/v1/omes/worker/result";
import { POST as heartbeatPOST } from "../../src/pages/api/v1/omes/worker/heartbeat";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT_A = "f1000000-0000-4000-8000-0000000000a1";
const TENANT_B = "f1000000-0000-4000-8000-0000000000b1";
const SERVER_ID = "srv-worker-1";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string
  };
}

function sign(privateKeyPem: string, data: string): string {
  return cryptoSign(null, Buffer.from(data, "utf8"), privateKeyPem).toString(
    "base64"
  );
}

function canonical(input: {
  method: string;
  path: string;
  tenantId: string;
  serverId: string;
  workerId: string;
  timestamp: string;
  nonce: string;
  rawBody: string;
}): string {
  const bodyHash = require("node:crypto")
    .createHash("sha256")
    .update(input.rawBody, "utf8")
    .digest("hex");

  return [
    input.method.toUpperCase(),
    input.path,
    input.tenantId,
    input.serverId,
    input.workerId,
    input.timestamp,
    input.nonce,
    bodyHash
  ].join("\n");
}

async function seedTenant(id: string, code: string): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${id}, ${code}, ${code})
    ON CONFLICT (id) DO NOTHING
  `;
}

async function seedServer(
  tenantId: string,
  serverId: string,
  status = "offline"
): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_omes_servers (tenant_id, server_id, hostname, status)
    VALUES (${tenantId}, ${serverId}, ${`${serverId}.example.test`}, ${status})
  `;
}

async function seedPendingChallenge(
  tenantId: string,
  serverId: string,
  workerId: string,
  rawChallenge: string,
  expiresInMs: number
): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_omes_enrollments
      (tenant_id, server_id, worker_id, status, enrollment_challenge_hash, challenge_expires_at)
    VALUES (
      ${tenantId}, ${serverId}, ${workerId}, 'pending',
      ${hashEnrollmentChallenge(rawChallenge)}, ${new Date(Date.now() + expiresInMs)}
    )
  `;
}

async function seedEnrolledWorker(
  tenantId: string,
  serverId: string,
  workerId: string,
  publicKeyPem: string
): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_omes_enrollments
      (tenant_id, server_id, worker_id, status, public_key, enrolled_at)
    VALUES (${tenantId}, ${serverId}, ${workerId}, 'enrolled', ${publicKeyPem}, now())
  `;
}

async function seedApprovedOperation(
  tenantId: string,
  serverId: string,
  operation: string
): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_omes_operation_requests
      (tenant_id, request_id, server_id, operation, parameters, status)
    VALUES (${tenantId}, ${randomUUID()}, ${serverId}, ${operation}, '{}'::jsonb, 'approved')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type EnvelopeHeaders = { headers: Record<string, string>; body: unknown };

function buildEnvelope(
  privateKeyPem: string,
  opts: {
    method: string;
    path: string;
    tenantId: string;
    serverId: string;
    workerId: string;
    timestamp?: string;
    nonce?: string;
    body: Record<string, unknown>;
    nonceInBody?: boolean;
    timestampInBody?: boolean;
  }
): EnvelopeHeaders {
  const timestamp = opts.timestamp ?? new Date().toISOString();
  const nonce = opts.nonce ?? `nonce_${randomUUID().replace(/-/g, "")}`;

  const body = { ...opts.body };
  if (opts.nonceInBody) body.nonce = nonce;
  if (opts.timestampInBody) body.timestamp = timestamp;

  const rawBody = JSON.stringify(body);
  const canonicalString = canonical({
    method: opts.method,
    path: opts.path,
    tenantId: opts.tenantId,
    serverId: opts.serverId,
    workerId: opts.workerId,
    timestamp,
    nonce,
    rawBody
  });
  const signature = sign(privateKeyPem, canonicalString);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-omes-worker-signature": signature
  };
  if (!opts.nonceInBody) headers["x-omes-nonce"] = nonce;
  if (!opts.timestampInBody) headers["x-omes-timestamp"] = timestamp;

  return { headers, body };
}

suite(
  "omes_control worker enrollment/poll/result/heartbeat (real PostgreSQL)",
  () => {
    let ready = false;

    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
    }, 120000);

    afterAll(async () => {
      await teardownHandlerDatabase();
    }, 60000);

    beforeEach(async () => {
      if (!ready) return;
      await resetHandlerDatabase();
      await seedTenant(TENANT_A, "omes-worker-tenant-a");
      await seedTenant(TENANT_B, "omes-worker-tenant-b");
    }, 30000);

    test("enrollment: valid challenge + proof-of-possession signature succeeds, and the row is really updated", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_pending",
        rawChallenge,
        15 * 60_000
      );

      const body = {
        tenant_id: TENANT_A,
        server_id: SERVER_ID,
        enrollment_challenge: rawChallenge,
        public_key: publicKeyPem,
        hostname: "srv-worker-1.example.test",
        platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
        capabilities: ["status"]
      };
      const signature = sign(privateKeyPem, rawChallenge);

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body,
        headers: {
          "content-type": "application/json",
          "x-omes-enrollment-signature": signature
        }
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe("enrolled");

      const rows = (await getHandlerAdminSql()`
      SELECT status, public_key FROM awcms_omes_enrollments
      WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string; public_key: string }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("enrolled");
      expect(rows[0]!.public_key).toBe(publicKeyPem);
    });

    test("enrollment: a signature from the WRONG key is rejected and the challenge stays pending", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem } = keypair();
      const attacker = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_pending",
        rawChallenge,
        15 * 60_000
      );

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          enrollment_challenge: rawChallenge,
          public_key: publicKeyPem,
          hostname: "srv-worker-1.example.test",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          capabilities: ["status"]
        },
        headers: {
          "content-type": "application/json",
          // Signed with a DIFFERENT private key than the one matching
          // `public_key` — proof of possession must fail.
          "x-omes-enrollment-signature": sign(
            attacker.privateKeyPem,
            rawChallenge
          )
        }
      });

      expect((result.body as { status: string }).status).toBe("rejected");

      const rows = (await getHandlerAdminSql()`
      SELECT status FROM awcms_omes_enrollments
      WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string }[];
      expect(rows[0]!.status).toBe("pending");
    });

    test("enrollment: a challenge presented under the WRONG tenant is rejected (cross-tenant substitution)", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_pending",
        rawChallenge,
        15 * 60_000
      );

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body: {
          // Real challenge value, but claiming TENANT_B.
          tenant_id: TENANT_B,
          server_id: SERVER_ID,
          enrollment_challenge: rawChallenge,
          public_key: publicKeyPem,
          hostname: "srv-worker-1.example.test",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          capabilities: ["status"]
        },
        headers: {
          "content-type": "application/json",
          "x-omes-enrollment-signature": sign(privateKeyPem, rawChallenge)
        }
      });

      expect((result.body as { status: string }).status).toBe("rejected");

      const rows = (await getHandlerAdminSql()`
      SELECT status FROM awcms_omes_enrollments WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string }[];
      expect(rows[0]!.status).toBe("pending");
    });

    test("enrollment: an expired challenge is refused and transitioned to expired", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      // Already expired.
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_pending",
        rawChallenge,
        -1000
      );

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          enrollment_challenge: rawChallenge,
          public_key: publicKeyPem,
          hostname: "srv-worker-1.example.test",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          capabilities: ["status"]
        },
        headers: {
          "content-type": "application/json",
          "x-omes-enrollment-signature": sign(privateKeyPem, rawChallenge)
        }
      });

      expect((result.body as { status: string }).status).toBe("token_expired");

      const rows = (await getHandlerAdminSql()`
      SELECT status FROM awcms_omes_enrollments WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string }[];
      expect(rows[0]!.status).toBe("expired");
    });

    test("enrollment: unknown contract version fails closed", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_pending",
        rawChallenge,
        15 * 60_000
      );

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          enrollment_challenge: rawChallenge,
          public_key: publicKeyPem,
          hostname: "srv-worker-1.example.test",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          capabilities: ["status"]
        },
        headers: {
          "content-type": "application/json",
          "x-omes-enrollment-signature": sign(privateKeyPem, rawChallenge),
          "x-omes-contract-version": "v99"
        }
      });

      expect((result.body as { status: string }).status).toBe("rejected");

      const rows = (await getHandlerAdminSql()`
      SELECT status FROM awcms_omes_enrollments WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string }[];
      // Untouched — the request never even reached DB redemption logic.
      expect(rows[0]!.status).toBe("pending");
    });

    test("enrollment challenge redemption is genuinely single-use under a REAL concurrent race", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await seedPendingChallenge(
        TENANT_A,
        SERVER_ID,
        "worker_race",
        rawChallenge,
        15 * 60_000
      );

      const body = {
        tenant_id: TENANT_A,
        server_id: SERVER_ID,
        enrollment_challenge: rawChallenge,
        public_key: publicKeyPem,
        hostname: "srv-worker-1.example.test",
        platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
        capabilities: ["status"]
      };
      const signature = sign(privateKeyPem, rawChallenge);
      const headers = {
        "content-type": "application/json",
        "x-omes-enrollment-signature": signature
      };

      // GENUINELY concurrent: both invocations start before either awaits,
      // each getting its own transaction from the shared connection pool.
      const [first, second] = await Promise.all([
        invoke(enrollPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/enroll",
          body,
          headers
        }),
        invoke(enrollPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/enroll",
          body,
          headers
        })
      ]);

      const statuses = [
        (first.body as { status: string }).status,
        (second.body as { status: string }).status
      ].sort();

      // Exactly one "enrolled", one "rejected" — never both enrolled.
      expect(statuses).toEqual(["enrolled", "rejected"]);

      // The side-effect assertion the coordinator's note insists on: count the
      // actual rows, don't trust the HTTP statuses alone.
      const enrolledRows = (await getHandlerAdminSql()`
      SELECT id FROM awcms_omes_enrollments
      WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID} AND status = 'enrolled'
    `) as unknown[];
      expect(enrolledRows).toHaveLength(1);
    });

    test("poll: wrong-tenant identity substitution is denied (worker enrolled under A, claims B)", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID);
      await seedServer(TENANT_B, SERVER_ID);
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(TENANT_A, SERVER_ID, "worker_x", publicKeyPem);

      const timestamp = new Date().toISOString();
      const nonce = `nonce_${randomUUID().replace(/-/g, "")}`;
      const body = {
        tenant_id: TENANT_B,
        server_id: SERVER_ID,
        worker_id: "worker_x",
        nonce,
        timestamp,
        capabilities: ["status"]
      };
      const rawBody = JSON.stringify(body);
      const canonicalString = canonical({
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: TENANT_B,
        serverId: SERVER_ID,
        workerId: "worker_x",
        timestamp,
        nonce,
        rawBody
      });

      const result = await invoke(pollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        body,
        headers: {
          "content-type": "application/json",
          "x-omes-worker-signature": sign(privateKeyPem, canonicalString)
        }
      });

      expect((result.body as { status: string }).status).toBe(
        "re-enroll_required"
      );
    });

    test("poll: a REPLAYED nonce is rejected under a real concurrent race — exactly one nonce row, exactly one success", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_poll",
        publicKeyPem
      );

      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_poll",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_poll",
          capabilities: ["status"]
        },
        nonceInBody: true,
        timestampInBody: true
      });

      const [first, second] = await Promise.all([
        invoke(pollPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/poll",
          body: envelope.body,
          headers: envelope.headers
        }),
        invoke(pollPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/poll",
          body: envelope.body,
          headers: envelope.headers
        })
      ]);

      const statuses = [
        (first.body as { status: string }).status,
        (second.body as { status: string }).status
      ].sort();

      expect(statuses).toEqual(["idle", "re-enroll_required"]);

      const nonceRows = (await getHandlerAdminSql()`
      SELECT id FROM awcms_omes_worker_nonces
      WHERE tenant_id = ${TENANT_A} AND worker_id = 'worker_poll'
    `) as unknown[];
      expect(nonceRows).toHaveLength(1);
    });

    test("poll: answers idle and queues nothing while an outbound hold is active (Issue #2437)", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_held",
        publicKeyPem
      );
      await seedApprovedOperation(TENANT_A, SERVER_ID, "status");

      const poll = async () => {
        const envelope = buildEnvelope(privateKeyPem, {
          method: "POST",
          path: "/api/v1/omes/worker/poll",
          tenantId: TENANT_A,
          serverId: SERVER_ID,
          workerId: "worker_held",
          body: {
            tenant_id: TENANT_A,
            server_id: SERVER_ID,
            worker_id: "worker_held",
            capabilities: ["status"]
          },
          nonceInBody: true,
          timestampInBody: true
        });
        const result = await invoke(pollPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/poll",
          body: envelope.body,
          headers: envelope.headers
        });
        return (result.body as { status: string }).status;
      };

      const [database] = (await getHandlerAdminSql()`
        SELECT quote_ident(current_database()) AS name
      `) as { name: string }[];
      const setHold = (clause: string) =>
        getHandlerAdminSql().unsafe(
          `ALTER DATABASE ${database!.name} ${clause}`
        );

      await setHold(
        `SET awcms.outbound_hold = '${new Date().toISOString()};open=0'`
      );
      try {
        expect(await poll()).toBe("idle");
        const jobs = (await getHandlerAdminSql()`
          SELECT id FROM awcms_omes_jobs WHERE tenant_id = ${TENANT_A}
        `) as unknown[];
        expect(jobs).toHaveLength(0);
      } finally {
        await setHold("RESET awcms.outbound_hold");
      }

      expect(await poll()).toBe("job_available");
    });

    test("poll: promotes an approved operation request and leases it, then result ingestion is idempotent under a REAL race and never marks the job reconciled", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_full",
        publicKeyPem
      );
      await seedApprovedOperation(TENANT_A, SERVER_ID, "status");

      const pollEnvelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_full",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_full",
          capabilities: ["status"]
        },
        nonceInBody: true,
        timestampInBody: true
      });

      const pollResult = await invoke(pollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        body: pollEnvelope.body,
        headers: pollEnvelope.headers
      });

      expect((pollResult.body as { status: string }).status).toBe(
        "job_available"
      );
      const job = (
        pollResult.body as {
          job: { idempotency_key: string; correlation_id: string };
        }
      ).job;
      expect(job.idempotency_key).toBeTruthy();

      const jobRowsBefore = (await getHandlerAdminSql()`
      SELECT state FROM awcms_omes_jobs WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
    `) as { state: string }[];
      expect(jobRowsBefore[0]!.state).toBe("leased");

      // Two concurrent result submissions, same idempotency_key, different
      // nonces (a realistic retry: the worker signs a fresh envelope each
      // attempt but reports the same job outcome).
      const resultBodyBase = {
        tenant_id: TENANT_A,
        server_id: SERVER_ID,
        worker_id: "worker_full",
        correlation_id: job.correlation_id,
        idempotency_key: job.idempotency_key,
        operation: "status",
        state: "succeeded",
        started_at: new Date(Date.now() - 1000).toISOString(),
        completed_at: new Date().toISOString(),
        evidence: { returncode: 0, output_summary: "ok" }
      };

      const envelope1 = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_full",
        body: resultBodyBase
      });
      const envelope2 = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_full",
        body: resultBodyBase
      });

      const [r1, r2] = await Promise.all([
        invoke(resultPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/result",
          body: envelope1.body,
          headers: envelope1.headers
        }),
        invoke(resultPOST, {
          method: "POST",
          path: "/api/v1/omes/worker/result",
          body: envelope2.body,
          headers: envelope2.headers
        })
      ]);

      const resultStatuses = [
        (r1.body as { status: string }).status,
        (r2.body as { status: string }).status
      ].sort();
      expect(resultStatuses).toEqual(["duplicate_ignored", "recorded"]);

      // `job_id` in a `recorded`/`duplicate_ignored` response is the
      // SERVER's own resolved `awcms_omes_jobs.id` (issue ahliweb/omes#221 —
      // the wire request no longer carries one at all), not a placeholder:
      // both concurrent responses must echo the SAME real row id, and it
      // must be the actual job row's id, not the literal "unknown" the
      // rejected path uses.
      const jobIdRows = (await getHandlerAdminSql()`
      SELECT id FROM awcms_omes_jobs WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
    `) as { id: string }[];
      const jobRowId = jobIdRows[0]!.id;
      const responseJobIds = [
        (r1.body as { job_id: string }).job_id,
        (r2.body as { job_id: string }).job_id
      ];
      expect(responseJobIds).toEqual([jobRowId, jobRowId]);
      expect(responseJobIds[0]).not.toBe("unknown");

      // The exactly-once assertion: count the ROWS, not the HTTP statuses.
      const resultRows = (await getHandlerAdminSql()`
      SELECT reported_state, source, reconciled FROM awcms_omes_worker_results
      WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
    `) as { reported_state: string; source: string; reconciled: boolean }[];
      expect(resultRows).toHaveLength(1);
      expect(resultRows[0]!.reported_state).toBe("succeeded");

      // A 2xx worker-reported "succeeded" is NEVER reconciled success.
      expect(resultRows[0]!.source).toBe("worker_reported");
      expect(resultRows[0]!.reconciled).toBe(false);

      const jobRowsAfter = (await getHandlerAdminSql()`
      SELECT state FROM awcms_omes_jobs WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
    `) as { state: string }[];
      expect(jobRowsAfter[0]!.state).toBe("completed");
    });

    /**
     * CONFIRMED MEDIUM (independent review of PR #823): result correlation
     * used to bind only `(tenant_id, server_id, idempotency_key)` — all
     * envelope-verified, so cross-TENANT substitution was never possible,
     * but `sql/154` makes `worker_id` unique only per `(tenant_id,
     * worker_id)`, with `server_id` NOT part of that uniqueness. Two
     * enrolled workers CAN legitimately share a `server_id` (key-rotation
     * window, or two worker processes per host); the non-leasing one could
     * previously submit a correctly-signed result for a job it never
     * leased, as long as it knew the `idempotency_key`. Fixed by binding
     * every read and write to `leased_by = ` the verified worker identity
     * (`application/worker-result-ingestion.ts`).
     */
    test("result: a co-enrolled but NON-leasing worker cannot submit a result for a job it never leased", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      const leasingWorker = keypair();
      const otherWorker = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_leasing",
        leasingWorker.publicKeyPem
      );
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_other",
        otherWorker.publicKeyPem
      );
      await seedApprovedOperation(TENANT_A, SERVER_ID, "status");

      const pollEnvelope = buildEnvelope(leasingWorker.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_leasing",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_leasing",
          capabilities: ["status"]
        },
        nonceInBody: true,
        timestampInBody: true
      });

      const pollResult = await invoke(pollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        body: pollEnvelope.body,
        headers: pollEnvelope.headers
      });

      expect((pollResult.body as { status: string }).status).toBe(
        "job_available"
      );
      const job = (
        pollResult.body as {
          job: { idempotency_key: string; correlation_id: string };
        }
      ).job;

      // The job is leased to "worker_leasing". "worker_other" — co-enrolled,
      // genuinely a different Ed25519 identity, correctly signing its OWN
      // envelope — submits a result for the SAME idempotency_key.
      const resultBody = {
        tenant_id: TENANT_A,
        server_id: SERVER_ID,
        worker_id: "worker_other",
        correlation_id: job.correlation_id,
        idempotency_key: job.idempotency_key,
        operation: "status",
        state: "succeeded",
        started_at: new Date(Date.now() - 1000).toISOString(),
        completed_at: new Date().toISOString(),
        evidence: { returncode: 0 }
      };
      const resultEnvelope = buildEnvelope(otherWorker.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_other",
        body: resultBody
      });

      const result = await invoke(resultPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        body: resultEnvelope.body,
        headers: resultEnvelope.headers
      });

      // Same answer as a nonexistent job — no oracle distinguishing
      // "wrong worker" from "unknown job". `job_id` is the fixed literal
      // "unknown", never the real (existing!) job row's id — echoing it
      // here would let a non-leasing caller confirm a job exists for a
      // guessed idempotency_key even though it can never touch it.
      expect((result.body as { status: string }).status).toBe("rejected");
      expect((result.body as { job_id: string }).job_id).toBe("unknown");

      const resultRows = (await getHandlerAdminSql()`
        SELECT id FROM awcms_omes_worker_results
        WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
      `) as unknown[];
      expect(resultRows).toHaveLength(0);

      const jobRows = (await getHandlerAdminSql()`
        SELECT state, leased_by FROM awcms_omes_jobs
        WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
      `) as { state: string; leased_by: string }[];
      expect(jobRows[0]!.state).toBe("leased");
      expect(jobRows[0]!.leased_by).toBe("worker_leasing");

      // The LEASING worker's own submission for the same job still works.
      const legitimateBody = { ...resultBody, worker_id: "worker_leasing" };
      const legitimateEnvelope = buildEnvelope(leasingWorker.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_leasing",
        body: legitimateBody
      });

      const legitimateResult = await invoke(resultPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        body: legitimateEnvelope.body,
        headers: legitimateEnvelope.headers
      });

      expect((legitimateResult.body as { status: string }).status).toBe(
        "recorded"
      );

      // The legitimate leasing worker's `recorded` response echoes the
      // real `awcms_omes_jobs.id` — never the "unknown" literal the
      // rejected path above used.
      const legitimateJobIdRows = (await getHandlerAdminSql()`
        SELECT id FROM awcms_omes_jobs
        WHERE tenant_id = ${TENANT_A} AND idempotency_key = ${job.idempotency_key}
      `) as { id: string }[];
      expect((legitimateResult.body as { job_id: string }).job_id).toBe(
        legitimateJobIdRows[0]!.id
      );
    });

    test("poll: the job_available body of a really leased job validates against the pinned worker-poll.response schema", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_schema",
        publicKeyPem
      );
      await seedApprovedOperation(TENANT_A, SERVER_ID, "status");

      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_schema",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_schema",
          capabilities: ["status"]
        },
        nonceInBody: true,
        timestampInBody: true
      });

      const polled = await invoke(pollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        body: envelope.body,
        headers: envelope.headers
      });
      expect(polled.status).toBe(200);
      expect((polled.body as { status: string }).status).toBe("job_available");

      const text = JSON.stringify(polled.body);
      expect(
        await validateOmesContractText("worker-poll.response", text),
        `poll answered ${text}`
      ).toEqual([]);

      // The same validator is not vacuous: a body with the job's
      // idempotency_key field renamed, or with an unknown operation, fails.
      expect(text).toContain('"idempotency_key"');
      expect(
        (
          await validateOmesContractText(
            "worker-poll.response",
            text.replace('"idempotency_key"', '"idempotencyKey"')
          )
        ).length
      ).toBeGreaterThan(0);
      expect(
        (
          await validateOmesContractText(
            "worker-poll.response",
            text.replace('"operation":"status"', '"operation":"format_disk"')
          )
        ).length
      ).toBeGreaterThan(0);
    });

    test("result: a worker enrolled under tenant A claiming tenant B (even with a colliding worker_id and a real leased job there) is rejected and tenant B is untouched", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "online");
      await seedServer(TENANT_B, SERVER_ID, "online");
      const attackerKey = keypair();
      const victimKey = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_x",
        attackerKey.publicKeyPem
      );
      await seedEnrolledWorker(
        TENANT_B,
        SERVER_ID,
        "worker_x",
        victimKey.publicKeyPem
      );

      // A real job leased to "worker_x" under tenant B.
      const opId = await seedApprovedOperation(TENANT_B, SERVER_ID, "status");
      const idem = `idem_${randomUUID().replace(/-/g, "")}`;
      await getHandlerAdminSql()`
        INSERT INTO awcms_omes_jobs
          (tenant_id, job_id, operation_request_id, server_id, operation,
           state, leased_by, leased_until, idempotency_key)
        VALUES (${TENANT_B}, ${`job_${randomUUID()}`}, ${opId}, ${SERVER_ID},
                'status', 'leased', 'worker_x', now() + interval '10 minutes', ${idem})
      `;

      const envelope = buildEnvelope(attackerKey.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_B,
        serverId: SERVER_ID,
        workerId: "worker_x",
        body: {
          tenant_id: TENANT_B,
          server_id: SERVER_ID,
          worker_id: "worker_x",
          correlation_id: `corr_${randomUUID()}`,
          idempotency_key: idem,
          operation: "status",
          state: "succeeded",
          started_at: new Date(Date.now() - 1000).toISOString(),
          completed_at: new Date().toISOString(),
          evidence: { returncode: 0 }
        }
      });

      const result = await invoke(resultPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        body: envelope.body,
        headers: envelope.headers
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe("rejected");
      expect((result.body as { job_id: string }).job_id).toBe("unknown");

      const results = (await getHandlerAdminSql()`
        SELECT id FROM awcms_omes_worker_results WHERE idempotency_key = ${idem}
      `) as unknown[];
      expect(results).toHaveLength(0);

      const jobs = (await getHandlerAdminSql()`
        SELECT state, leased_by FROM awcms_omes_jobs
        WHERE tenant_id = ${TENANT_B} AND idempotency_key = ${idem}
      `) as { state: string; leased_by: string }[];
      expect(jobs).toEqual([{ state: "leased", leased_by: "worker_x" }]);

      // Control: the legitimate tenant B worker (its own key) is accepted
      // for the very same job, so the rejection above is the identity check.
      const own = buildEnvelope(victimKey.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: TENANT_B,
        serverId: SERVER_ID,
        workerId: "worker_x",
        body: envelope.body as Record<string, unknown>
      });
      const accepted = await invoke(resultPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        body: own.body,
        headers: own.headers
      });
      expect((accepted.body as { status: string }).status).toBe("recorded");
    });

    test("heartbeat: a worker enrolled under tenant A claiming tenant B (colliding worker_id and server_id) is refused and neither tenant's server row is written", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "offline");
      await seedServer(TENANT_B, SERVER_ID, "offline");
      const attackerKey = keypair();
      await seedEnrolledWorker(
        TENANT_A,
        SERVER_ID,
        "worker_x",
        attackerKey.publicKeyPem
      );

      const envelope = buildEnvelope(attackerKey.privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        tenantId: TENANT_B,
        serverId: SERVER_ID,
        workerId: "worker_x",
        body: {
          tenant_id: TENANT_B,
          server_id: SERVER_ID,
          worker_id: "worker_x",
          status: "healthy",
          omes_version: "0.2.0",
          contract_version: "1.0.0",
          capability_registry_digest: "sha256:abcdef1234567890",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          uptime_seconds: 120
        },
        timestampInBody: true
      });

      const result = await invoke(heartbeatPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        body: envelope.body,
        headers: envelope.headers
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe(
        "re-enroll_required"
      );

      const rows = (await getHandlerAdminSql()`
        SELECT tenant_id, status, last_heartbeat_at, last_heartbeat_evidence
        FROM awcms_omes_servers WHERE server_id = ${SERVER_ID}
      `) as {
        tenant_id: string;
        status: string;
        last_heartbeat_at: Date | null;
        last_heartbeat_evidence: unknown;
      }[];
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.status, r.tenant_id).toBe("offline");
        expect(r.last_heartbeat_at, r.tenant_id).toBeNull();
        expect(r.last_heartbeat_evidence, r.tenant_id).toBeNull();
      }

      const nonces = (await getHandlerAdminSql()`
        SELECT id FROM awcms_omes_worker_nonces WHERE tenant_id = ${TENANT_B}
      `) as unknown[];
      expect(nonces).toHaveLength(0);
    });

    test("heartbeat: updates status/timestamp on success and never resurrects a decommissioned server", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "decommissioned");
      await getHandlerAdminSql()`
        UPDATE awcms_omes_servers SET updated_at = now() - interval '40 days'
        WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
      `;
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(TENANT_A, SERVER_ID, "worker_hb", publicKeyPem);

      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_hb",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_hb",
          status: "healthy",
          omes_version: "0.2.0",
          contract_version: "1.0.0",
          capability_registry_digest: "sha256:abcdef1234567890",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          uptime_seconds: 120
        },
        timestampInBody: true
      });

      const result = await invoke(heartbeatPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        body: envelope.body,
        headers: envelope.headers
      });

      expect((result.body as { status: string }).status).toBe(
        "re-enroll_required"
      );

      const rows = (await getHandlerAdminSql()`
      SELECT status, last_heartbeat_at,
             updated_at < now() - interval '39 days' AS retirement_date_kept
      FROM awcms_omes_servers
      WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as {
        status: string;
        last_heartbeat_at: Date | null;
        retirement_date_kept: boolean;
      }[];

      // Issue #2434: the retention period counts from the day it was retired, so
      // a host that keeps reporting must not keep the record for ever.
      expect(rows[0]!.retirement_date_kept).toBe(true);
      // Never resurrected to 'online' despite a "healthy" report.
      expect(rows[0]!.status).toBe("decommissioned");
      // Still authenticated and recorded the contact — never silently ignored.
      expect(rows[0]!.last_heartbeat_at).not.toBeNull();
    });

    test("heartbeat: healthy report flips an offline server online and staleness age is computed on read, not stored as a flag", async () => {
      if (!ready) return;
      await seedServer(TENANT_A, SERVER_ID, "offline");
      const { publicKeyPem, privateKeyPem } = keypair();
      await seedEnrolledWorker(TENANT_A, SERVER_ID, "worker_hb2", publicKeyPem);

      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        tenantId: TENANT_A,
        serverId: SERVER_ID,
        workerId: "worker_hb2",
        body: {
          tenant_id: TENANT_A,
          server_id: SERVER_ID,
          worker_id: "worker_hb2",
          status: "healthy",
          omes_version: "0.2.0",
          contract_version: "1.0.0",
          capability_registry_digest: "sha256:abcdef1234567890",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          uptime_seconds: 42
        },
        timestampInBody: true
      });

      const result = await invoke(heartbeatPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        body: envelope.body,
        headers: envelope.headers
      });

      expect((result.body as { status: string }).status).toBe("acknowledged");

      const rows = (await getHandlerAdminSql()`
      SELECT status FROM awcms_omes_servers WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER_ID}
    `) as { status: string }[];
      expect(rows[0]!.status).toBe("online");
    });
  }
);

/**
 * CONFIRMED HIGH (independent review of PR #823): `tenant_id` in every
 * pinned OMES wire schema is `^[A-Za-z0-9_.:-]{1,128}$` — deliberately NOT
 * constrained to a UUID. All four routes used to pass that attacker-
 * supplied, contract-VALID string straight to `runWorkerTenantWork`, whose
 * `withTenant` call's first line is `assertUuid(tenantId)`
 * (`lib/database/tenant-context.ts`) — a synchronous throw, before the
 * transaction opens and therefore before `verifyWorkerEnvelope` (or
 * `redeemEnrollmentChallenge`) ever runs. A schema-legal-but-non-UUID
 * `tenant_id` produced an UNHANDLED REJECTION instead of the documented
 * neutral response every other rejection path returns.
 *
 * Fixed by `InvalidWorkerTenantIdError` (`worker-route-runner.ts`) — every
 * route now validates UUID shape before opening a transaction and answers
 * the SAME neutral rejection as an unknown-worker/wrong-tenant/bad-signature
 * failure. These tests assert exactly that: same status field, same HTTP
 * 200, and (critically) that the handler does not throw at all.
 */
suite(
  "omes_control worker routes: non-UUID tenant_id fails closed, not uncaught (real PostgreSQL)",
  () => {
    let ready = false;

    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
    }, 120000);

    afterAll(async () => {
      await teardownHandlerDatabase();
    }, 60000);

    beforeEach(async () => {
      if (!ready) return;
      await resetHandlerDatabase();
    }, 30000);

    const NON_UUID_TENANT_ID = "not-a-uuid-but-matches-worker-schema";

    test("enroll: non-UUID tenant_id answers the same neutral rejection as an unknown one, never throws", async () => {
      if (!ready) return;

      const { publicKeyPem, privateKeyPem } = keypair();
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;

      const body = {
        tenant_id: NON_UUID_TENANT_ID,
        server_id: SERVER_ID,
        enrollment_challenge: rawChallenge,
        public_key: publicKeyPem,
        hostname: "srv-worker-1.example.test",
        platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
        capabilities: ["status"]
      };

      const result = await invoke(enrollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/enroll",
        body,
        headers: {
          "content-type": "application/json",
          "x-omes-enrollment-signature": sign(privateKeyPem, rawChallenge)
        }
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe("rejected");
    });

    test("poll: non-UUID tenant_id answers re-enroll_required, never throws", async () => {
      if (!ready) return;

      const { privateKeyPem } = keypair();
      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        tenantId: NON_UUID_TENANT_ID,
        serverId: SERVER_ID,
        workerId: "worker_nonuuid",
        body: {
          tenant_id: NON_UUID_TENANT_ID,
          server_id: SERVER_ID,
          worker_id: "worker_nonuuid",
          capabilities: ["status"]
        },
        nonceInBody: true,
        timestampInBody: true
      });

      const result = await invoke(pollPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/poll",
        body: envelope.body,
        headers: envelope.headers
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe(
        "re-enroll_required"
      );
    });

    test("result: non-UUID tenant_id answers rejected, never throws", async () => {
      if (!ready) return;

      const { privateKeyPem } = keypair();
      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        tenantId: NON_UUID_TENANT_ID,
        serverId: SERVER_ID,
        workerId: "worker_nonuuid",
        body: {
          tenant_id: NON_UUID_TENANT_ID,
          server_id: SERVER_ID,
          worker_id: "worker_nonuuid",
          correlation_id: `corr_${randomUUID()}`,
          idempotency_key: `idem_${randomUUID()}`,
          operation: "status",
          state: "succeeded",
          started_at: new Date(Date.now() - 1000).toISOString(),
          completed_at: new Date().toISOString(),
          evidence: { returncode: 0 }
        }
      });

      const result = await invoke(resultPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/result",
        body: envelope.body,
        headers: envelope.headers
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe("rejected");
    });

    test("heartbeat: non-UUID tenant_id answers re-enroll_required, never throws", async () => {
      if (!ready) return;

      const { privateKeyPem } = keypair();
      const envelope = buildEnvelope(privateKeyPem, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        tenantId: NON_UUID_TENANT_ID,
        serverId: SERVER_ID,
        workerId: "worker_nonuuid",
        body: {
          tenant_id: NON_UUID_TENANT_ID,
          server_id: SERVER_ID,
          worker_id: "worker_nonuuid",
          status: "healthy",
          omes_version: "0.2.0",
          contract_version: "1.0.0",
          capability_registry_digest: "sha256:abcdef1234567890",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          uptime_seconds: 1
        },
        timestampInBody: true
      });

      const result = await invoke(heartbeatPOST, {
        method: "POST",
        path: "/api/v1/omes/worker/heartbeat",
        body: envelope.body,
        headers: envelope.headers
      });

      expect(result.status).toBe(200);
      expect((result.body as { status: string }).status).toBe(
        "re-enroll_required"
      );
    });
  }
);
