/**
 * ADR-0177 option C (ahliweb/awcms#1630) and #1657 against real PostgreSQL,
 * driving the REAL worker route handlers (WORLD 2 of `harness.ts`).
 *
 * Every refusal here is asserted on observable state, not only on the status
 * the route answered: a refused request must not leave a consumed nonce row, and
 * a refused enrollment must leave the challenge `pending`. Each negative case is
 * paired with a positive control built by the SAME helper, so a helper that
 * produced an invalid request for an unrelated reason cannot make a "denied"
 * assertion pass vacuously.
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
import type { APIContext, APIRoute } from "astro";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { hashEnrollmentChallenge } from "../../src/modules/omes-control/domain/server-registration";
import {
  buildCanonicalEnvelope,
  buildCanonicalEnvelopeV1,
  buildCanonicalEnvelopeV2,
  buildEnrollmentProofMessage,
  type WorkerSignatureScheme
} from "../../src/modules/omes-control/domain/worker-identity";
import {
  OMES_ENROLLMENT_SCHEME_TRIGGERS,
  pinTriggerFunction
} from "../../scripts/security-readiness";
import { issueEnrollmentChallengeForServer } from "../../src/modules/omes-control/application/enrollment-management";
import { POST as enrollPOST } from "../../src/pages/api/v1/omes/worker/enroll";
import { POST as pollPOST } from "../../src/pages/api/v1/omes/worker/poll";
import { POST as resultPOST } from "../../src/pages/api/v1/omes/worker/result";
import { POST as heartbeatPOST } from "../../src/pages/api/v1/omes/worker/heartbeat";
import { POST as aiPrivacyPOST } from "../../src/pages/api/v1/omes/worker/ai-privacy-posture";
import { POST as hermesTreePOST } from "../../src/pages/api/v1/omes/worker/hermes-orchestration-tree";
import { POST as hermesEventPOST } from "../../src/pages/api/v1/omes/worker/hermes-orchestration-event";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT_A = "f2000000-0000-4000-8000-0000000000a1";
const TENANT_B = "f2000000-0000-4000-8000-0000000000b1";
const SERVER = "srv-scheme-1";
const POLL_PATH = "/api/v1/omes/worker/poll";
const RESULT_PATH = "/api/v1/omes/worker/result";

type Keys = { privateKeyPem: string; publicKeyPem: string; rawB64: string };

function keypair(): Keys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
    privateKeyPem: privateKey.export({
      type: "pkcs8",
      format: "pem"
    }) as string,
    rawB64: der.subarray(der.length - 32).toString("base64")
  };
}

function sign(privateKeyPem: string, data: string): string {
  return cryptoSign(null, Buffer.from(data, "utf8"), privateKeyPem).toString(
    "base64"
  );
}

const strictNow = (offsetMs = 0) =>
  new Date(Date.now() + offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");
const newNonce = () => `nonce_${randomUUID().replace(/-/g, "")}`;

async function call(
  handler: APIRoute,
  path: string,
  bytes: Uint8Array | string,
  headers: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(`http://integration.test${path}`);
  const request = new Request(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof bytes === "string" ? bytes : Buffer.from(bytes)
  });
  const response = await handler({
    request,
    url,
    params: {},
    locals: {},
    cookies: {},
    clientAddress: "127.0.0.1"
  } as unknown as APIContext);
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

async function seedTenant(id: string, code: string): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${id}, ${code}, ${code})
    ON CONFLICT (id) DO NOTHING
  `;
}

async function seedServer(tenantId: string, serverId: string): Promise<void> {
  await getHandlerAdminSql()`
    INSERT INTO awcms_omes_servers (tenant_id, server_id, hostname, status)
    VALUES (${tenantId}, ${serverId}, ${`${serverId}.example.test`}, 'offline')
  `;
}

async function seedEnrolled(
  tenantId: string,
  workerId: string,
  publicKeyPem: string,
  scheme?: WorkerSignatureScheme
): Promise<void> {
  if (scheme === undefined) {
    // The shape of every row written before sql/500: no scheme column named.
    await getHandlerAdminSql()`
      INSERT INTO awcms_omes_enrollments
        (tenant_id, server_id, worker_id, status, public_key, enrolled_at)
      VALUES (${tenantId}, ${SERVER}, ${workerId}, 'enrolled', ${publicKeyPem}, now())
    `;
    return;
  }
  await getHandlerAdminSql()`
    INSERT INTO awcms_omes_enrollments
      (tenant_id, server_id, worker_id, status, public_key, enrolled_at, signature_scheme)
    VALUES (${tenantId}, ${SERVER}, ${workerId}, 'enrolled', ${publicKeyPem}, now(), ${scheme})
  `;
}

async function nonceCount(): Promise<number> {
  const rows = (await getHandlerAdminSql()`
    SELECT count(*)::int AS n FROM awcms_omes_worker_nonces
  `) as { n: number }[];
  return rows[0]!.n;
}

type PollOptions = {
  tenantId?: string;
  workerId?: string;
  timestamp?: string;
  nonce?: string;
  /** The scheme the SIGNER uses (not the one stored). */
  signAs: WorkerSignatureScheme;
  signingKey: Keys;
  /** Overrides for the signed identifiers / path (to forge a swap). */
  signedTenantId?: string;
  signedServerId?: string;
  signedWorkerId?: string;
  signedPath?: string;
  headerWorkerId?: string | null;
  headerNonce?: string;
  /** Values the BODY carries when they differ from the signed header values. */
  bodyNonce?: string;
  bodyTimestamp?: string;
  headerTimestamp?: string;
  extraHeaders?: Record<string, string>;
};

/** Builds a poll request exactly as a worker of `signAs` would send it. */
function pollRequest(o: PollOptions): {
  bytes: Uint8Array;
  headers: Record<string, string>;
} {
  const tenantId = o.tenantId ?? TENANT_A;
  const workerId = o.workerId ?? "worker_a";
  const nonce = o.nonce ?? newNonce();
  const timestamp =
    o.timestamp ??
    (o.signAs === "omes-worker-legacy"
      ? new Date().toISOString()
      : strictNow());
  const bytes = Buffer.from(
    JSON.stringify({
      tenant_id: tenantId,
      server_id: SERVER,
      worker_id: workerId,
      nonce: o.bodyNonce ?? nonce,
      timestamp: o.bodyTimestamp ?? timestamp,
      capabilities: []
    }),
    "utf8"
  );
  const common = {
    method: "POST",
    path: o.signedPath ?? POLL_PATH,
    timestamp,
    nonce,
    rawBody: bytes
  };
  const ids = {
    tenantId: o.signedTenantId ?? tenantId,
    serverId: o.signedServerId ?? SERVER,
    workerId: o.signedWorkerId ?? workerId
  };

  if (o.signAs === "omes-worker-legacy") {
    return {
      bytes,
      headers: {
        "x-omes-worker-signature": sign(
          o.signingKey.privateKeyPem,
          buildCanonicalEnvelope({ ...common, ...ids })
        ),
        ...(o.extraHeaders ?? {})
      }
    };
  }

  const canonical =
    o.signAs === "omes-worker-sig-v1"
      ? buildCanonicalEnvelopeV1(common)
      : buildCanonicalEnvelopeV2({ ...common, ...ids });
  const headers: Record<string, string> = {
    "x-omes-signature": sign(o.signingKey.privateKeyPem, canonical),
    "x-omes-timestamp": o.headerTimestamp ?? timestamp,
    "x-omes-nonce": o.headerNonce ?? nonce,
    ...(o.extraHeaders ?? {})
  };
  if (o.headerWorkerId !== null) {
    headers["x-omes-worker-id"] = o.headerWorkerId ?? workerId;
  }

  return { bytes, headers };
}

async function poll(o: PollOptions) {
  const { bytes, headers } = pollRequest(o);
  const result = await call(pollPOST, POLL_PATH, bytes, headers);
  return { ...result, status_: result.body.status as string };
}

const ACCEPTED = "idle"; // an authenticated poll with an empty queue
const DENIED = "re-enroll_required";

suite("omes_control worker signature schemes (real PostgreSQL)", () => {
  let ready = false;
  const A = keypair();
  const B = keypair();

  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
  }, 120000);

  afterAll(async () => {
    await teardownHandlerDatabase();
  }, 60000);

  beforeEach(async () => {
    if (!ready) return;
    await resetHandlerDatabase();
    await seedTenant(TENANT_A, "omes-scheme-a");
    await seedTenant(TENANT_B, "omes-scheme-b");
    await seedServer(TENANT_A, SERVER);
    await seedServer(TENANT_B, SERVER);
  }, 30000);

  describe("the stored scheme drives verification", () => {
    test("a row written without the column is legacy, and a legacy worker keeps verifying", async () => {
      if (!ready) return;
      await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem);

      const rows = (await getHandlerAdminSql()`
        SELECT signature_scheme FROM awcms_omes_enrollments WHERE worker_id = 'worker_a'
      `) as { signature_scheme: string }[];
      expect(rows[0]!.signature_scheme).toBe("omes-worker-legacy");

      const ok = await poll({
        signAs: "omes-worker-legacy",
        signingKey: A
      });
      expect(ok.status_).toBe(ACCEPTED);
    });

    for (const scheme of [
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ] as const) {
      test(`${scheme}: a correctly signed request is accepted`, async () => {
        if (!ready) return;
        await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem, scheme);
        const ok = await poll({ signAs: scheme, signingKey: A });
        expect(ok.status_).toBe(ACCEPTED);
        expect(await nonceCount()).toBe(1);
      });
    }

    test("a request cannot choose its scheme: every cross-scheme combination is refused", async () => {
      if (!ready) return;
      const schemes: WorkerSignatureScheme[] = [
        "omes-worker-legacy",
        "omes-worker-sig-v1",
        "omes-worker-sig-v2"
      ];
      let n = 0;
      for (const stored of schemes) {
        for (const presented of schemes) {
          n += 1;
          const workerId = `worker_x${n}`;
          await seedEnrolled(TENANT_A, workerId, A.publicKeyPem, stored);
          const result = await poll({
            workerId,
            signAs: presented,
            signingKey: A,
            // Headers a caller might add to ask for a particular scheme.
            extraHeaders: {
              "x-omes-signature-scheme": presented,
              "x-omes-contract-version": "v1"
            }
          });
          expect(
            result.status_,
            `stored=${stored} presented=${presented}`
          ).toBe(stored === presented ? ACCEPTED : DENIED);
        }
      }
    });

    test("a legacy row with BOTH header sets present verifies only the legacy signature", async () => {
      if (!ready) return;
      await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem);
      const legacy = pollRequest({
        signAs: "omes-worker-legacy",
        signingKey: A,
        nonce: "nonce_legacyfirstaaaaaaaa"
      });
      // Garbage in the producer header must not matter for a legacy row.
      const ok = await call(pollPOST, POLL_PATH, legacy.bytes, {
        ...legacy.headers,
        "x-omes-signature": "garbage"
      });
      expect(ok.body.status).toBe(ACCEPTED);
    });
  });

  describe("negative cases, per producer-form scheme", () => {
    for (const scheme of [
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ] as const) {
      describe(scheme, () => {
        beforeEach(async () => {
          if (!ready) return;
          await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem, scheme);
          await seedEnrolled(TENANT_A, "worker_b", B.publicKeyPem, scheme);
        });

        test("wrong route: a signature made for /result is refused at /poll", async () => {
          if (!ready) return;
          const result = await poll({
            signAs: scheme,
            signingKey: A,
            signedPath: RESULT_PATH
          });
          expect(result.status_).toBe(DENIED);
          expect(await nonceCount()).toBe(0);
          expect((await poll({ signAs: scheme, signingKey: A })).status_).toBe(
            ACCEPTED
          );
        });

        test("worker swapped: body worker_id differs from the signing key's worker", async () => {
          if (!ready) return;
          // worker_b's body, worker_a's key.
          const swapped = await poll({
            workerId: "worker_b",
            signAs: scheme,
            signingKey: A
          });
          expect(swapped.status_).toBe(DENIED);
          expect(
            (
              await poll({
                workerId: "worker_b",
                signAs: scheme,
                signingKey: B
              })
            ).status_
          ).toBe(ACCEPTED);
        });

        test("X-OMES-Worker-Id must equal the body worker_id (compensation a)", async () => {
          if (!ready) return;
          // Valid signature by worker_b over worker_b's body, but the header
          // names worker_a.
          const mismatch = await poll({
            workerId: "worker_b",
            signAs: scheme,
            signingKey: B,
            headerWorkerId: "worker_a"
          });
          expect(mismatch.status_).toBe(DENIED);

          const missing = await poll({
            workerId: "worker_b",
            signAs: scheme,
            signingKey: B,
            headerWorkerId: null
          });
          expect(missing.status_).toBe(DENIED);
          expect(await nonceCount()).toBe(0);
        });

        test("identifiers come only from the body: a header cannot supply or override tenant/server", async () => {
          if (!ready) return;
          const result = await poll({
            signAs: scheme,
            signingKey: A,
            extraHeaders: {
              "x-omes-tenant-id": TENANT_B,
              "x-omes-server-id": "srv-other"
            }
          });
          expect(result.status_).toBe(ACCEPTED);
        });

        test("tenant swapped: the same worker id in another tenant is another key", async () => {
          if (!ready) return;
          await seedEnrolled(TENANT_B, "worker_a", B.publicKeyPem, scheme);
          // Body claims tenant B for worker_a, signed with tenant A's key.
          const cross = await poll({
            tenantId: TENANT_B,
            signAs: scheme,
            signingKey: A
          });
          expect(cross.status_).toBe(DENIED);
          expect(
            (
              await poll({
                tenantId: TENANT_B,
                signAs: scheme,
                signingKey: B
              })
            ).status_
          ).toBe(ACCEPTED);
        });

        test("replayed nonce is refused and consumed only once", async () => {
          if (!ready) return;
          const request = pollRequest({ signAs: scheme, signingKey: A });
          const first = await call(
            pollPOST,
            POLL_PATH,
            request.bytes,
            request.headers
          );
          const second = await call(
            pollPOST,
            POLL_PATH,
            request.bytes,
            request.headers
          );
          expect(first.body.status).toBe(ACCEPTED);
          expect(second.body.status).toBe(DENIED);
          expect(await nonceCount()).toBe(1);
        });

        test("stale and future timestamps are refused (300 s window)", async () => {
          if (!ready) return;
          for (const offset of [-330_000, 330_000]) {
            const result = await poll({
              signAs: scheme,
              signingKey: A,
              timestamp: strictNow(offset)
            });
            expect(result.status_, `offset ${offset}`).toBe(DENIED);
          }
          expect(await nonceCount()).toBe(0);
          for (const offset of [-290_000, 290_000]) {
            const result = await poll({
              signAs: scheme,
              signingKey: A,
              timestamp: strictNow(offset)
            });
            expect(result.status_, `offset ${offset}`).toBe(ACCEPTED);
          }
        });

        test("timestamp must be YYYY-MM-DDTHH:MM:SSZ (#1657 INFO-2)", async () => {
          if (!ready) return;
          const now = new Date();
          for (const [label, stamp] of [
            ["milliseconds", now.toISOString()],
            ["numeric offset", strictNow().replace("Z", "+00:00")],
            ["rfc1123", now.toUTCString()]
          ] as const) {
            const result = await poll({
              signAs: scheme,
              signingKey: A,
              timestamp: stamp
            });
            expect(result.status_, label).toBe(DENIED);
          }
          expect(await nonceCount()).toBe(0);
        });

        test("header nonce/timestamp must equal the body's on poll", async () => {
          if (!ready) return;
          // Both requests are VALIDLY signed over their own bytes and headers;
          // only the body/header equality (producer contract) can refuse them.
          const nonceMismatch = await poll({
            signAs: scheme,
            signingKey: A,
            bodyNonce: newNonce()
          });
          expect(nonceMismatch.status_).toBe(DENIED);
          const tsMismatch = await poll({
            signAs: scheme,
            signingKey: A,
            bodyTimestamp: strictNow(-5_000)
          });
          expect(tsMismatch.status_).toBe(DENIED);
          expect(await nonceCount()).toBe(0);
          expect((await poll({ signAs: scheme, signingKey: A })).status_).toBe(
            ACCEPTED
          );
        });

        test("signature must be canonical base64 of 64 bytes (#1657 INFO-2)", async () => {
          if (!ready) return;
          const request = pollRequest({ signAs: scheme, signingKey: A });
          const good = request.headers["x-omes-signature"]!;
          for (const bad of [
            good.replace(/=+$/, ""),
            // (Headers trims leading/trailing space, so use an inner one.)
            `${good.slice(0, 40)} ${good.slice(40)}`,
            `${good.slice(0, 85)}${good[85] === "A" ? "B" : "A"}==`,
            Buffer.alloc(63).toString("base64")
          ]) {
            const result = await call(pollPOST, POLL_PATH, request.bytes, {
              ...request.headers,
              "x-omes-signature": bad
            });
            expect(result.body.status).toBe(DENIED);
          }
          expect(await nonceCount()).toBe(0);
          const ok = await call(
            pollPOST,
            POLL_PATH,
            request.bytes,
            request.headers
          );
          expect(ok.body.status).toBe(ACCEPTED);
        });

        test("a body altered after signing is refused", async () => {
          if (!ready) return;
          const request = pollRequest({ signAs: scheme, signingKey: A });
          const altered = Buffer.from(
            Buffer.from(request.bytes)
              .toString("utf8")
              .replace('"capabilities":[]', '"capabilities":["x"]')
          );
          const result = await call(
            pollPOST,
            POLL_PATH,
            altered,
            request.headers
          );
          expect(result.body.status).toBe(DENIED);
        });

        test("a revoked worker is refused", async () => {
          if (!ready) return;
          await getHandlerAdminSql()`
            UPDATE awcms_omes_enrollments SET status = 'revoked' WHERE worker_id = 'worker_a'
          `;
          expect((await poll({ signAs: scheme, signingKey: A })).status_).toBe(
            DENIED
          );
        });
      });
    }

    test("v2: tenant/server/worker lines are signed (a string with another tenant line is refused)", async () => {
      if (!ready) return;
      await seedEnrolled(
        TENANT_A,
        "worker_a",
        A.publicKeyPem,
        "omes-worker-sig-v2"
      );
      for (const forged of [
        { signedTenantId: TENANT_B },
        { signedServerId: "srv-other" },
        { signedWorkerId: "worker_zzz" }
      ]) {
        const result = await poll({
          signAs: "omes-worker-sig-v2",
          signingKey: A,
          ...forged
        });
        expect(result.status_, JSON.stringify(forged)).toBe(DENIED);
      }
      expect(await nonceCount()).toBe(0);
    });

    test("v1: the same forged identifier lines are NOT part of the string, so the body hash is what binds them", async () => {
      if (!ready) return;
      await seedEnrolled(
        TENANT_A,
        "worker_a",
        A.publicKeyPem,
        "omes-worker-sig-v1"
      );
      // For v1 the identifier "lines" are never built; this documents that the
      // forged-override options are inert and the request still verifies.
      const result = await poll({
        signAs: "omes-worker-sig-v1",
        signingKey: A,
        signedTenantId: TENANT_B
      });
      expect(result.status_).toBe(ACCEPTED);
    });
  });

  describe("legacy scheme keeps its form but takes the stricter parsing", () => {
    beforeEach(async () => {
      if (!ready) return;
      await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem);
    });

    test("RFC 1123 and numeric-offset timestamps are refused; millisecond ISO is accepted", async () => {
      if (!ready) return;
      for (const stamp of [
        new Date().toUTCString(),
        strictNow().replace("Z", "+00:00")
      ]) {
        expect(
          (
            await poll({
              signAs: "omes-worker-legacy",
              signingKey: A,
              timestamp: stamp
            })
          ).status_
        ).toBe(DENIED);
      }
      expect(
        (
          await poll({
            signAs: "omes-worker-legacy",
            signingKey: A,
            timestamp: new Date().toISOString()
          })
        ).status_
      ).toBe(ACCEPTED);
    });

    test("wrong route and replay are refused", async () => {
      if (!ready) return;
      expect(
        (
          await poll({
            signAs: "omes-worker-legacy",
            signingKey: A,
            signedPath: RESULT_PATH
          })
        ).status_
      ).toBe(DENIED);
      const request = pollRequest({
        signAs: "omes-worker-legacy",
        signingKey: A
      });
      expect(
        (await call(pollPOST, POLL_PATH, request.bytes, request.headers)).body
          .status
      ).toBe(ACCEPTED);
      expect(
        (await call(pollPOST, POLL_PATH, request.bytes, request.headers)).body
          .status
      ).toBe(DENIED);
    });
  });

  describe("#1657 LOW-1: the received bytes are hashed, UTF-8 is strict", () => {
    for (const scheme of [
      "omes-worker-legacy",
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ] as const) {
      test(`${scheme}: a signature over the TEXT-equivalent bytes does not verify for a BOM-prefixed body, and non-UTF-8 never reaches the verifier`, async () => {
        if (!ready) return;
        await seedEnrolled(TENANT_A, "worker_a", A.publicKeyPem, scheme);
        const good = pollRequest({ signAs: scheme, signingKey: A });

        // BOM + the SAME JSON: the old text reader dropped the BOM so the text
        // (and hash) were identical to the signed one. Now the bytes differ.
        const bom = Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          good.bytes
        ]);
        const withBom = await call(pollPOST, POLL_PATH, bom, good.headers);
        expect(withBom.body.status).toBe(DENIED);

        // Invalid UTF-8 inside a JSON string the schema accepts (a capability
        // name), signed correctly OVER THOSE BYTES with valid nonce/timestamp.
        // The old non-fatal reader turned the bytes into U+FFFD, the schema
        // passed, and the verifier accepted it; now it must never get that far.
        const nonce = newNonce();
        const timestamp =
          scheme === "omes-worker-legacy"
            ? new Date().toISOString()
            : strictNow();
        const invalid = Buffer.concat([
          Buffer.from(
            `{"tenant_id":"${TENANT_A}","server_id":"${SERVER}","worker_id":"worker_a","nonce":"${nonce}","timestamp":"${timestamp}","capabilities":["cap`
          ),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(`"]}`)
        ]);
        const invalidHeaders = signRaw(scheme, A, invalid, nonce, timestamp);
        const refused = await call(
          pollPOST,
          POLL_PATH,
          invalid,
          invalidHeaders
        );
        expect(refused.body.status).toBe(DENIED);
        expect(await nonceCount()).toBe(0);

        // Control: the same request with the invalid bytes replaced by valid
        // ones, signed the same way, is accepted (the helper is sound).
        const valid = Buffer.from(
          invalid.toString("latin1").replace("\u00ff\u00fe", "ok"),
          "latin1"
        );
        const validNonce = newNonce();
        const validBody = Buffer.from(
          valid.toString("latin1").replace(nonce, validNonce),
          "latin1"
        );
        const accepted = await call(
          pollPOST,
          POLL_PATH,
          validBody,
          signRaw(scheme, A, validBody, validNonce, timestamp)
        );
        expect(accepted.body.status).toBe(ACCEPTED);

        // Positive control: the untouched request still works.
        expect(
          (await call(pollPOST, POLL_PATH, good.bytes, good.headers)).body
            .status
        ).toBe(ACCEPTED);
      });
    }

    test("every worker route answers invalid UTF-8 exactly as it answers malformed JSON", async () => {
      if (!ready) return;
      const routes: [string, APIRoute][] = [
        ["poll", pollPOST],
        ["result", resultPOST],
        ["heartbeat", heartbeatPOST],
        ["ai-privacy-posture", aiPrivacyPOST],
        ["hermes-orchestration-tree", hermesTreePOST],
        ["hermes-orchestration-event", hermesEventPOST],
        ["enroll", enrollPOST]
      ];
      for (const [name, handler] of routes) {
        const path = `/api/v1/omes/worker/${name}`;
        const invalid = await call(
          handler,
          path,
          Buffer.from([0x7b, 0xff, 0x7d]),
          {}
        );
        const malformed = await call(handler, path, "{not json", {});
        expect(invalid.status, name).toBe(malformed.status);
        // Bodies carry server timestamps (received_at/recorded_at, ms), so
        // compare the status and the key set, not the values.
        expect(Object.keys(invalid.body).sort(), name).toEqual(
          Object.keys(malformed.body).sort()
        );
        expect(invalid.body.status, name).toBe(malformed.body.status);
      }
    });
  });

  describe("sql/500: scheme column, immutability, grants", () => {
    test("the scheme cannot be changed after the row exists", async () => {
      if (!ready) return;
      await seedEnrolled(
        TENANT_A,
        "worker_a",
        A.publicKeyPem,
        "omes-worker-sig-v1"
      );
      let error: unknown;
      try {
        await getHandlerAdminSql()`
          UPDATE awcms_omes_enrollments SET signature_scheme = 'omes-worker-legacy'
          WHERE worker_id = 'worker_a'
        `;
      } catch (e) {
        error = e;
      }
      expect(error).toBeDefined();
      const rows = (await getHandlerAdminSql()`
        SELECT signature_scheme FROM awcms_omes_enrollments WHERE worker_id = 'worker_a'
      `) as { signature_scheme: string }[];
      expect(rows[0]!.signature_scheme).toBe("omes-worker-sig-v1");
      // An UPDATE that does not touch the scheme still works (status change).
      await getHandlerAdminSql()`
        UPDATE awcms_omes_enrollments SET status = 'revoked' WHERE worker_id = 'worker_a'
      `;
    });

    test("security:readiness pins the immutability trigger exactly: present passes; dropped, disabled and reshaped each fail", async () => {
      if (!ready) return;
      const sql = getHandlerAdminSql();
      const pin = OMES_ENROLLMENT_SCHEME_TRIGGERS[0]!;
      expect(await pinTriggerFunction(sql, pin)).toBeNull();

      const inRollback = async (ddl: (tx: Bun.SQL) => Promise<void>) => {
        let finding: string | null = "not run";
        try {
          await sql.begin(async (tx) => {
            await ddl(tx as unknown as Bun.SQL);
            finding = await pinTriggerFunction(tx as unknown as Bun.SQL, pin);
            throw new Error("rollback");
          });
        } catch (e) {
          if ((e as Error).message !== "rollback") throw e;
        }
        return finding;
      };

      expect(
        await inRollback(async (tx) => {
          await tx`DROP TRIGGER awcms_omes_enrollments_scheme_immutable ON awcms_omes_enrollments`;
        })
      ).toContain("is missing");
      expect(
        await inRollback(async (tx) => {
          await tx`ALTER TABLE awcms_omes_enrollments DISABLE TRIGGER awcms_omes_enrollments_scheme_immutable`;
        })
      ).toContain("disabled, reshaped");
      expect(
        await inRollback(async (tx) => {
          await tx.unsafe(
            `CREATE OR REPLACE FUNCTION awcms_omes_enrollments_scheme_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN NEW; END; $$`
          );
        })
      ).toContain("disabled, reshaped");
      // Reshaped to also fire on INSERT (not the reviewed BEFORE UPDATE only).
      expect(
        await inRollback(async (tx) => {
          await tx`DROP TRIGGER awcms_omes_enrollments_scheme_immutable ON awcms_omes_enrollments`;
          await tx.unsafe(
            `CREATE TRIGGER awcms_omes_enrollments_scheme_immutable BEFORE INSERT OR UPDATE ON awcms_omes_enrollments FOR EACH ROW EXECUTE FUNCTION awcms_omes_enrollments_scheme_immutable()`
          );
        })
      ).toContain("disabled, reshaped");
    });

    test("an unknown scheme value is refused by the CHECK constraint", async () => {
      if (!ready) return;
      let error: unknown;
      try {
        await seedEnrolled(
          TENANT_A,
          "worker_a",
          A.publicKeyPem,
          "omes-worker-sig-v9" as WorkerSignatureScheme
        );
      } catch (e) {
        error = e;
      }
      expect(error).toBeDefined();
    });

    test("the worker role can neither read nor write the column", async () => {
      if (!ready) return;
      const rows = (await getHandlerAdminSql()`
        SELECT
          has_column_privilege('awcms_worker', 'awcms_omes_enrollments', 'signature_scheme', 'SELECT') AS can_select,
          has_column_privilege('awcms_worker', 'awcms_omes_enrollments', 'signature_scheme', 'UPDATE') AS can_update,
          has_column_privilege('awcms_worker', 'awcms_omes_enrollments', 'signature_scheme', 'INSERT') AS can_insert
      `) as { can_select: boolean; can_update: boolean; can_insert: boolean }[];
      expect(rows[0]).toEqual({
        can_select: false,
        can_update: false,
        can_insert: false
      });
    });

    test("issuing a challenge records the scheme chosen server-side; default is omes-worker-sig-v2 (#1664)", async () => {
      if (!ready) return;
      const sql = getHandlerAdminSql();
      const serverRows = (await sql`
        SELECT id FROM awcms_omes_servers WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER}
      `) as { id: string }[];

      // 1. No scheme named: the default.
      const byDefault = await sql.begin(async (tx) =>
        issueEnrollmentChallengeForServer(
          tx,
          TENANT_A,
          serverRows[0]!.id,
          new Date()
        )
      );
      expect(byDefault.outcome).toBe("issued");
      if (byDefault.outcome !== "issued") return;
      expect(byDefault.signatureScheme).toBe("omes-worker-sig-v2");
      const afterDefault = (await sql`
        SELECT worker_id, status, signature_scheme FROM awcms_omes_enrollments
        WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER}
        ORDER BY created_at
      `) as { worker_id: string; status: string; signature_scheme: string }[];
      expect(afterDefault.map((r) => [r.status, r.signature_scheme])).toEqual([
        ["pending", "omes-worker-sig-v2"]
      ]);

      // 2. An explicit legacy choice is still honoured (no sunset yet), and
      //    issuing it never rewrites the scheme of the earlier row: that row
      //    is only superseded (expired), keeping its own scheme.
      const legacy = await sql.begin(async (tx) =>
        issueEnrollmentChallengeForServer(
          tx,
          TENANT_A,
          serverRows[0]!.id,
          new Date(),
          "omes-worker-legacy"
        )
      );
      expect(legacy.outcome).toBe("issued");
      if (legacy.outcome !== "issued") return;
      expect(legacy.signatureScheme).toBe("omes-worker-legacy");
      const afterLegacy = (await sql`
        SELECT worker_id, status, signature_scheme FROM awcms_omes_enrollments
        WHERE tenant_id = ${TENANT_A} AND server_id = ${SERVER}
        ORDER BY created_at
      `) as { worker_id: string; status: string; signature_scheme: string }[];
      expect(
        afterLegacy.map((r) => [r.worker_id, r.status, r.signature_scheme])
      ).toEqual([
        [byDefault.workerId, "expired", "omes-worker-sig-v2"],
        [legacy.workerId, "pending", "omes-worker-legacy"]
      ]);

      // 3. Explicit v1 (the shipped producer's form) and the default again.
      const v1 = await sql.begin(async (tx) =>
        issueEnrollmentChallengeForServer(
          tx,
          TENANT_A,
          serverRows[0]!.id,
          new Date(),
          "omes-worker-sig-v1"
        )
      );
      expect(v1.outcome).toBe("issued");
      const again = await sql.begin(async (tx) =>
        issueEnrollmentChallengeForServer(
          tx,
          TENANT_A,
          serverRows[0]!.id,
          new Date()
        )
      );
      expect(again.outcome).toBe("issued");
      const latest = (await sql`
        SELECT signature_scheme FROM awcms_omes_enrollments
        WHERE tenant_id = ${TENANT_A} AND status = 'pending'
      `) as { signature_scheme: string }[];
      expect(latest.map((r) => r.signature_scheme)).toEqual([
        "omes-worker-sig-v2"
      ]);
    });

    test("an enrollment that pre-dates the default keeps its scheme (the scheme is immutable per row)", async () => {
      if (!ready) return;
      const sql = getHandlerAdminSql();
      // A pre-sql/500 shaped row (no scheme named) is `omes-worker-legacy`, and
      // changing the default for NEW challenges must not move it.
      await seedEnrolled(TENANT_A, "worker_old_row", A.publicKeyPem);
      const before = (await sql`
        SELECT signature_scheme FROM awcms_omes_enrollments WHERE worker_id = 'worker_old_row'
      `) as { signature_scheme: string }[];
      expect(before[0]!.signature_scheme).toBe("omes-worker-legacy");
      await expect(
        (async () => {
          await sql`UPDATE awcms_omes_enrollments SET signature_scheme = 'omes-worker-sig-v2' WHERE worker_id = 'worker_old_row'`;
        })()
      ).rejects.toThrow();
      const after = (await sql`
        SELECT signature_scheme FROM awcms_omes_enrollments WHERE worker_id = 'worker_old_row'
      `) as { signature_scheme: string }[];
      expect(after[0]!.signature_scheme).toBe("omes-worker-legacy");
    });
  });

  describe("#1657 LOW-3: the enrollment proof binds its context", () => {
    async function seedChallenge(
      scheme: WorkerSignatureScheme,
      tenantId = TENANT_A,
      expiresInMs = 600_000
    ) {
      const rawChallenge = `chal_${randomUUID().replace(/-/g, "")}`;
      await getHandlerAdminSql()`
        INSERT INTO awcms_omes_enrollments
          (tenant_id, server_id, worker_id, status, enrollment_challenge_hash, challenge_expires_at, signature_scheme)
        VALUES (${tenantId}, ${SERVER}, 'worker_pending', 'pending',
          ${hashEnrollmentChallenge(rawChallenge)}, ${new Date(Date.now() + expiresInMs)}, ${scheme})
      `;
      return rawChallenge;
    }

    async function enroll(
      keys: Keys,
      rawChallenge: string,
      publicKey: string,
      signedData: string,
      tenantId = TENANT_A
    ) {
      return call(
        enrollPOST,
        "/api/v1/omes/worker/enroll",
        JSON.stringify({
          tenant_id: tenantId,
          server_id: SERVER,
          enrollment_challenge: rawChallenge,
          public_key: publicKey,
          hostname: "srv-1.example.test",
          platform: { os: "ubuntu", version: "24.04", arch: "amd64" },
          capabilities: ["status"]
        }),
        { "x-omes-enrollment-signature": sign(keys.privateKeyPem, signedData) }
      );
    }

    const status = async () =>
      (
        (await getHandlerAdminSql()`
        SELECT status, public_key FROM awcms_omes_enrollments WHERE worker_id = 'worker_pending'
      `) as { status: string; public_key: string | null }[]
      )[0]!;

    for (const scheme of [
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ] as const) {
      test(`${scheme}: the context-binding proof over a base64 raw key enrolls, and the key is stored as PEM`, async () => {
        if (!ready) return;
        const challenge = await seedChallenge(scheme);
        const result = await enroll(
          A,
          challenge,
          A.rawB64,
          buildEnrollmentProofMessage({
            challenge,
            tenantId: TENANT_A,
            serverId: SERVER,
            publicKey: A.rawB64
          })
        );
        expect(result.body.status).toBe("enrolled");
        const row = await status();
        expect(row.status).toBe("enrolled");
        expect(row.public_key).toBe(A.publicKeyPem);

        // End to end: the freshly enrolled worker polls under its scheme.
        expect(
          (
            await poll({
              workerId: "worker_pending",
              signAs: scheme,
              signingKey: A
            })
          ).status_
        ).toBe(ACCEPTED);
      });

      test(`${scheme}: the pre-ADR proof (raw challenge only) is refused and the challenge stays pending`, async () => {
        if (!ready) return;
        const challenge = await seedChallenge(scheme);
        const result = await enroll(A, challenge, A.rawB64, challenge);
        expect(result.body.status).toBe("rejected");
        expect((await status()).status).toBe("pending");
      });

      test(`${scheme}: a proof made for another tenant/server/key is refused`, async () => {
        if (!ready) return;
        const challenge = await seedChallenge(scheme);
        for (const forged of [
          { tenantId: TENANT_B, serverId: SERVER, publicKey: A.rawB64 },
          { tenantId: TENANT_A, serverId: "srv-other", publicKey: A.rawB64 },
          { tenantId: TENANT_A, serverId: SERVER, publicKey: B.rawB64 }
        ]) {
          const result = await enroll(
            A,
            challenge,
            A.rawB64,
            buildEnrollmentProofMessage({ challenge, ...forged })
          );
          expect(result.body.status, JSON.stringify(forged)).toBe("rejected");
        }
        expect((await status()).status).toBe("pending");
      });

      test(`${scheme}: a PEM public key is refused (the producer encoding is required)`, async () => {
        if (!ready) return;
        const challenge = await seedChallenge(scheme);
        const result = await enroll(A, challenge, A.publicKeyPem, challenge);
        expect(result.body.status).toBe("rejected");
        expect((await status()).status).toBe("pending");
      });
    }

    for (const scheme of [
      "omes-worker-legacy",
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ] as const) {
      test(`${scheme}: an EXPIRED challenge with a WRONG proof stays pending and answers rejected (no write before the proof verifies)`, async () => {
        if (!ready) return;
        const challenge = await seedChallenge(scheme, TENANT_A, -60_000);
        const legacy = scheme === "omes-worker-legacy";
        const presented = legacy ? A.publicKeyPem : A.rawB64;
        // Signed with the WRONG key, so the proof cannot verify.
        const wrong = await enroll(
          B,
          challenge,
          presented,
          legacy
            ? challenge
            : buildEnrollmentProofMessage({
                challenge,
                tenantId: TENANT_A,
                serverId: SERVER,
                publicKey: A.rawB64
              })
        );
        expect(wrong.body.status).toBe("rejected");
        expect((await status()).status).toBe("pending");

        // Control: with a VALID proof the same expired challenge is refused
        // as token_expired and only then transitions to expired.
        const valid = await enroll(
          A,
          challenge,
          presented,
          legacy
            ? challenge
            : buildEnrollmentProofMessage({
                challenge,
                tenantId: TENANT_A,
                serverId: SERVER,
                publicKey: A.rawB64
              })
        );
        expect(valid.body.status).toBe("token_expired");
        expect((await status()).status).toBe("expired");
      });
    }

    test("legacy: the raw-challenge proof over a PEM key still enrolls, the context proof does not", async () => {
      if (!ready) return;
      const challenge = await seedChallenge("omes-worker-legacy");
      const wrongForm = await enroll(
        A,
        challenge,
        A.publicKeyPem.replace(/\n/g, "\n"),
        buildEnrollmentProofMessage({
          challenge,
          tenantId: TENANT_A,
          serverId: SERVER,
          publicKey: A.rawB64
        })
      );
      expect(wrongForm.body.status).toBe("rejected");
      expect((await status()).status).toBe("pending");

      const ok = await enroll(A, challenge, A.publicKeyPem, challenge);
      expect(ok.body.status).toBe("enrolled");
    });
  });
});

/** Signs arbitrary request bytes as a worker of `scheme` (the caller supplies the nonce/timestamp the body carries). */
function signRaw(
  scheme: WorkerSignatureScheme,
  keys: Keys,
  bytes: Uint8Array,
  nonce: string,
  timestamp: string
): Record<string, string> {
  const common = {
    method: "POST",
    path: POLL_PATH,
    timestamp,
    nonce,
    rawBody: bytes
  };
  const ids = { tenantId: TENANT_A, serverId: SERVER, workerId: "worker_a" };

  if (scheme === "omes-worker-legacy") {
    return {
      "x-omes-worker-signature": sign(
        keys.privateKeyPem,
        buildCanonicalEnvelope({ ...common, ...ids })
      )
    };
  }
  const canonical =
    scheme === "omes-worker-sig-v1"
      ? buildCanonicalEnvelopeV1(common)
      : buildCanonicalEnvelopeV2({ ...common, ...ids });

  return {
    "x-omes-signature": sign(keys.privateKeyPem, canonical),
    "x-omes-worker-id": "worker_a",
    "x-omes-nonce": nonce,
    "x-omes-timestamp": timestamp
  };
}
