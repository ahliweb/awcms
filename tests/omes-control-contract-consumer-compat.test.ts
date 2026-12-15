/**
 * Issue #1185 - consumer compatibility conformance for the vendored OMES
 * worker contract (`omes/contracts/control-center/v1`).
 *
 * Pins the vendored snapshot by commit and aggregate digest, declares the
 * supported worker range, and proves the consumer fails CLOSED on an unknown,
 * missing, future or mismatched version, and on an unknown capability. The
 * four signed worker routes are exercised with a synthetic Ed25519 worker.
 *
 * No network, no database. What this file does NOT prove (DB-backed FORCE RLS
 * and ABAC for the worker tables, nonce persistence, and any real tagged OMES
 * worker release) is listed in the omes-control README section "Worker
 * contract compatibility".
 */
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DECLARED_CONTRACT,
  DECLARED_PRODUCER_COMPAT,
  DECLARED_WORKER_EVIDENCE,
  PRODUCER_WORKER_DIGEST_AT_SOURCE_COMMIT,
  SUPERSEDED_V060_WORKER_DIGEST,
  DECLARED_WORKER_RANGE,
  OMES_WORKER_CONTRACT_FILES,
  omesWorkerContractDigest,
  SUPPORTED_WORKER_CAPABILITIES,
  aggregateContractDigest,
  evaluateWorkerCompatibility,
  parseStableSemver
} from "../src/modules/omes-control/domain/contracts/compatibility";
import {
  SUPPORTED_OMES_CONTRACT_VERSIONS,
  UnsupportedContractVersionError,
  validateOmesContract,
  validateOmesContractText
} from "../src/modules/omes-control/domain/contracts";
import {
  buildCanonicalEnvelope,
  checkEnvelopeFreshness,
  verifyEd25519Signature
} from "../src/modules/omes-control/domain/worker-identity";
import {
  REQUIRED_WORKER_PATHS,
  VENDORED_PRODUCER_COMPAT_DIR,
  checkProducerCompatPin,
  runOmesContractPreflight
} from "../scripts/omes-contract-preflight";
import {
  VENDORED_CONTRACTS_DIR,
  checkContractsDrift,
  syncContracts
} from "../scripts/sync-omes-contracts";

const ROOT = path.join(import.meta.dir, "..");
const PIN_FILE = path.join(ROOT, VENDORED_CONTRACTS_DIR, "PIN.json");
const pin = JSON.parse(readFileSync(PIN_FILE, "utf8")) as {
  sourceCommit: string;
  version: string;
  files: Record<string, string>;
  heldBack?: { sourceCommit: string; reason: string; files: string[] };
  notVendored?: { reason: string; files: string[] };
};

const GOOD_WORKER = {
  contract_version: "v1",
  omes_version: "0.6.0",
  contract_digest: DECLARED_CONTRACT.aggregateDigest,
  capabilities: ["status", "preflight"]
};

describe("pinned contract identity", () => {
  test("vendored PIN matches the release's hand-declared commit and digest", () => {
    expect(pin.version).toBe(DECLARED_CONTRACT.version);
    expect(pin.sourceCommit).toBe(DECLARED_CONTRACT.sourceCommit);
    expect(aggregateContractDigest(pin.files)).toBe(
      DECLARED_CONTRACT.aggregateDigest
    );
  });

  test("the aggregate digest is order independent and content sensitive", () => {
    const reversed = Object.fromEntries(Object.entries(pin.files).reverse());
    expect(aggregateContractDigest(reversed)).toBe(
      DECLARED_CONTRACT.aggregateDigest
    );
    const [first] = Object.keys(pin.files);
    expect(
      aggregateContractDigest({ ...pin.files, [first!]: "0".repeat(64) })
    ).not.toBe(DECLARED_CONTRACT.aggregateDigest);
    expect(aggregateContractDigest({})).not.toBe(
      DECLARED_CONTRACT.aggregateDigest
    );
  });

  test("the consumer only supports contract v1", () => {
    expect([...SUPPORTED_OMES_CONTRACT_VERSIONS]).toEqual(["v1"]);
  });

  test("future/unknown contract majors are rejected before any schema is read", async () => {
    for (const version of ["v2", "v0", "main", "", "V1"]) {
      await expect(
        validateOmesContract("worker-poll.request", {}, { version })
      ).rejects.toBeInstanceOf(UnsupportedContractVersionError);
    }
  });
});

describe("worker version range (fail closed)", () => {
  // Owner decision of 13 December 2026: the vendored contract comes from an
  // UNTAGGED producer commit, and the evidence says so rather than keeping a
  // `v0.6.0` label beside schemas that are ahead of that tag.
  test("the declared range records no release at all, and names the untagged commit instead", () => {
    expect(DECLARED_WORKER_EVIDENCE.releaseTag).toBeNull();
    expect(DECLARED_WORKER_RANGE.evidence).toContain("no release");
    expect(DECLARED_WORKER_RANGE.evidence).toContain(
      DECLARED_WORKER_EVIDENCE.sourceCommit.slice(0, 8)
    );
    expect(DECLARED_WORKER_RANGE.evidence).toContain("runtime-unverified");
    expect(DECLARED_WORKER_EVIDENCE.status).toContain("hybrid");
    expect(DECLARED_WORKER_EVIDENCE.status).toContain("held back");
    expect(DECLARED_WORKER_EVIDENCE.status).toContain("runtime-unverified");
    expect(DECLARED_WORKER_EVIDENCE.status).not.toContain("schema-identical");
    expect(DECLARED_WORKER_RANGE.evidence).toContain("digest of the vendored");
    // No release publishes a manifest covering these bytes, so no build may be
    // claimed verified and no manifest may be read as proof.
    expect(DECLARED_WORKER_EVIDENCE.verifiedBuilds).toEqual([]);
    expect(DECLARED_WORKER_EVIDENCE.requestSigning).toBe("unsigned-by-worker");
    expect(DECLARED_WORKER_EVIDENCE.producerManifest).toBe(
      "none-covers-this-contract"
    );
  });

  test("the vendored worker contract is a hybrid: its digest differs from the producer digest at the source commit", () => {
    expect(PRODUCER_WORKER_DIGEST_AT_SOURCE_COMMIT).toMatch(
      /^sha256:[0-9a-f]{64}$/
    );
    expect(DECLARED_WORKER_EVIDENCE.workerContractDigest).not.toBe(
      PRODUCER_WORKER_DIGEST_AT_SOURCE_COMMIT
    );
    // The difference is exactly the held-back worker file recorded in the PIN.
    const heldBack = new Set(pin.heldBack?.files ?? []);
    expect(heldBack.has("worker-enrollment.request.schema.json")).toBe(true);
    expect(
      pin.heldBack?.sourceCommit?.startsWith("a4026e63") &&
        pin.heldBack.sourceCommit !== pin.sourceCommit
    ).toBe(true);
    // Every held-back file is still pinned, with the hash of what is on disk.
    for (const f of heldBack) {
      expect(pin.files[f]).toMatch(/^[0-9a-f]{64}$/);
    }
    // Not-vendored files are absent from both the PIN map and the disk.
    expect(pin.notVendored?.files.length).toBe(24);
    for (const f of pin.notVendored?.files ?? []) {
      expect(f in pin.files).toBe(false);
    }
  });

  test("the recorded worker digest is recomputed from the vendored PIN with the producer's formula", () => {
    expect(omesWorkerContractDigest(pin.files)).toBe(
      DECLARED_WORKER_EVIDENCE.workerContractDigest
    );
    // A different byte in any one of the nine files changes it; a missing file refuses.
    for (const name of OMES_WORKER_CONTRACT_FILES) {
      const key = `${name}.schema.json`;
      expect(
        omesWorkerContractDigest({ ...pin.files, [key]: "0".repeat(64) })
      ).not.toBe(DECLARED_WORKER_EVIDENCE.workerContractDigest);
      const { [key]: _omitted, ...rest } = pin.files;
      expect(omesWorkerContractDigest(rest)).toBeNull();
    }
  });

  test("the vendored producer fixtures agree with the vendored worker contract (cross-check, not copied)", () => {
    const manifest = JSON.parse(
      readFileSync(
        path.join(
          ROOT,
          VENDORED_PRODUCER_COMPAT_DIR,
          "fixtures/worker-compatibility-manifest/valid-stable.json"
        ),
        "utf8"
      )
    ) as {
      control_contract: {
        digest: string;
        files: Array<{ path: string; sha256: string }>;
      };
      integrity: { signature_status: string };
      awcms_omes_control: { verified_builds: unknown[] };
    };
    // The fixture describes v0.6.0, and the vendored contract is AHEAD of it:
    // the widened `health_resources` operation changed three of the nine files.
    // The mismatch is asserted deliberately — reading this fixture as proof of
    // the vendored contract is exactly the mistake the evidence block refuses.
    expect(manifest.control_contract.digest).toBe(
      SUPERSEDED_V060_WORKER_DIGEST
    );
    expect(manifest.control_contract.digest).not.toBe(
      DECLARED_WORKER_EVIDENCE.workerContractDigest
    );

    const disagreeing = manifest.control_contract.files
      .filter((f) => pin.files[path.basename(f.path)] !== f.sha256)
      .map((f) => path.basename(f.path))
      .sort();

    expect(disagreeing).toEqual([
      "operation-request.schema.json",
      "worker-poll.response.schema.json",
      "worker-result.request.schema.json"
    ]);
    // The other six are still byte-identical, so this is a widening and not a
    // different contract wearing the same version.
    expect(manifest.control_contract.files.length - disagreeing.length).toBe(6);
    // The fixture is itself unsigned with no verified build: the gate must never read it as proof.
    expect(manifest.integrity.signature_status).toBe("unsigned");
    expect(manifest.awcms_omes_control.verified_builds).toEqual([]);
  });

  test("a worker inside the range with the declared digest is compatible", () => {
    expect(evaluateWorkerCompatibility(GOOD_WORKER).status).toBe("compatible");
    expect(
      evaluateWorkerCompatibility(
        { ...GOOD_WORKER, omes_version: "v0.6.9" },
        { requireDigest: true }
      ).status
    ).toBe("compatible");
  });

  test.each([
    ["below the range", { omes_version: "0.5.9" }],
    ["at the exclusive upper bound", { omes_version: "0.7.0" }],
    ["future major", { omes_version: "1.0.0" }],
    ["pre-release", { omes_version: "0.6.0-rc.1" }],
    ["build metadata", { omes_version: "0.6.0+abc" }],
    ["not a version", { omes_version: "latest" }],
    ["missing version", { omes_version: undefined }],
    ["numeric version", { omes_version: 0.6 }],
    ["unknown contract major", { contract_version: "v2" }],
    ["missing contract version", { contract_version: undefined }],
    ["wrong digest", { contract_digest: "f".repeat(64) }]
  ])("%s is incompatible", (_name, override) => {
    const verdict = evaluateWorkerCompatibility({
      ...GOOD_WORKER,
      ...override
    });
    expect(verdict.status).toBe("incompatible");
  });

  test("a missing digest is refused only when it is required", () => {
    const { contract_digest: _omit, ...noDigest } = GOOD_WORKER;
    expect(evaluateWorkerCompatibility(noDigest).status).toBe("compatible");
    expect(
      evaluateWorkerCompatibility(noDigest, { requireDigest: true }).status
    ).toBe("incompatible");
  });

  test.each([[null], [undefined], ["v1"], [1], [[]], [[GOOD_WORKER]]])(
    "a non-object descriptor (%p) is incompatible",
    (d) => {
      expect(evaluateWorkerCompatibility(d).status).toBe("incompatible");
    }
  );

  test("an unknown capability is unsupported_capability, never a guessed success", () => {
    const verdict = evaluateWorkerCompatibility({
      ...GOOD_WORKER,
      capabilities: ["status", "format-disk"]
    });
    expect(verdict.status).toBe("unsupported_capability");
    expect(
      evaluateWorkerCompatibility({ ...GOOD_WORKER, capabilities: "status" })
        .status
    ).toBe("incompatible");
    expect(
      evaluateWorkerCompatibility({ ...GOOD_WORKER, capabilities: [1] }).status
    ).toBe("incompatible");
    expect(SUPPORTED_WORKER_CAPABILITIES.has("format-disk")).toBe(false);
  });

  test("semver parsing is strict", () => {
    expect(parseStableSemver("0.6.0")).toEqual({
      major: 0,
      minor: 6,
      patch: 0
    });
    for (const bad of ["0.6", "01.6.0", "0.6.0.1", " ", "0.6.x", null]) {
      expect(parseStableSemver(bad)).toBeNull();
    }
  });
});

describe("worker round trip against a synthetic worker", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({
    type: "spki",
    format: "pem"
  }) as string;
  const sign = (data: string) =>
    cryptoSign(null, Buffer.from(data, "utf8"), privateKey).toString("base64");

  const tenantId = "11111111-1111-4111-8111-111111111111";
  const now = new Date("2026-10-27T00:00:00Z");
  const envelope = (route: string, rawBody: string, nonce: string) => ({
    method: "POST",
    path: `/api/v1/omes/worker/${route}`,
    tenantId,
    serverId: "srv-1",
    workerId: "worker_1",
    timestamp: now.toISOString(),
    nonce,
    rawBody
  });

  const fixture = (schema: string) =>
    readFileSync(
      path.join(
        ROOT,
        VENDORED_CONTRACTS_DIR,
        "fixtures",
        schema,
        "valid-01.json"
      ),
      "utf8"
    );

  const routes: Array<[string, string]> = [
    ["enroll", "worker-enrollment.request"],
    ["poll", "worker-poll.request"],
    ["result", "worker-result.request"],
    ["heartbeat", "worker-heartbeat.request"]
  ];

  test.each(routes)(
    "%s: the pinned valid fixture validates and its signature verifies",
    async (route, schema) => {
      const body = fixture(schema);
      expect(await validateOmesContractText(schema, body)).toEqual([]);
      const canonical = buildCanonicalEnvelope(
        envelope(route, body, "nonce_0123456789abcdef")
      );
      expect(
        verifyEd25519Signature(publicKeyPem, canonical, sign(canonical))
      ).toBe(true);
    }
  );

  test.each(routes)(
    "%s: a signature is bound to path, body, nonce, tenant and worker",
    (route, schema) => {
      const body = fixture(schema);
      const nonce = "nonce_0123456789abcdef";
      const sig = sign(buildCanonicalEnvelope(envelope(route, body, nonce)));
      const base = envelope(route, body, nonce);
      const tampered = [
        { ...base, path: "/api/v1/omes/worker/other" },
        { ...base, rawBody: `${body} ` },
        { ...base, nonce: "nonce_ffffffffffffffff" },
        { ...base, tenantId: "22222222-2222-4222-8222-222222222222" },
        { ...base, workerId: "worker_2" },
        { ...base, serverId: "srv-2" }
      ];
      for (const t of tampered) {
        expect(
          verifyEd25519Signature(publicKeyPem, buildCanonicalEnvelope(t), sig)
        ).toBe(false);
      }
    }
  );

  test("a replayed envelope outside the window is stale; a future one too", () => {
    expect(checkEnvelopeFreshness(now.toISOString(), now).fresh).toBe(true);
    const later = new Date(now.getTime() + 10 * 60 * 1000);
    expect(checkEnvelopeFreshness(now.toISOString(), later)).toEqual({
      fresh: false,
      reason: "outside_window"
    });
    expect(checkEnvelopeFreshness(later.toISOString(), now).fresh).toBe(false);
  });

  test("a worker sending an extra (unsigned-field) body property is rejected by the pinned schema", async () => {
    for (const [, schema] of routes) {
      const body = JSON.parse(fixture(schema)) as Record<string, unknown>;
      body.signature = "x".repeat(32);
      const errors = await validateOmesContract(schema, body as never);
      expect(errors.length).toBeGreaterThan(0);
    }
  });
});

describe("deploy preflight (scripts/omes-contract-preflight.ts)", () => {
  function scratchRoot(mutate?: (root: string) => void) {
    const root = mkdtempSync(path.join(tmpdir(), "omes-preflight-"));
    cpSync(
      path.join(ROOT, VENDORED_CONTRACTS_DIR),
      path.join(root, VENDORED_CONTRACTS_DIR),
      { recursive: true }
    );
    cpSync(
      path.join(ROOT, VENDORED_PRODUCER_COMPAT_DIR),
      path.join(root, VENDORED_PRODUCER_COMPAT_DIR),
      { recursive: true }
    );
    mutate?.(root);
    return root;
  }
  const openApiText = REQUIRED_WORKER_PATHS.map((p) => `  ${p}:\n`).join("");

  test("the real checkout passes", () => {
    const r = runOmesContractPreflight(ROOT, {});
    expect(r.failures).toEqual([]);
  });

  test("an untouched copy passes; a worker is evaluated with the same rules", () => {
    const root = scratchRoot();
    try {
      expect(runOmesContractPreflight(root, { openApiText }).failures).toEqual(
        []
      );
      const ok = runOmesContractPreflight(root, {
        openApiText,
        workerDescriptor: GOOD_WORKER
      });
      expect(ok.failures).toEqual([]);
      expect(ok.notes.join(" ")).toContain("build unverified");
      expect(ok.notes.join(" ")).toContain(
        DECLARED_WORKER_EVIDENCE.sourceCommit.slice(0, 8)
      );
      const bad = runOmesContractPreflight(root, {
        openApiText,
        workerDescriptor: { ...GOOD_WORKER, contract_version: "v2" }
      });
      expect(bad.failures.join(" ")).toContain("unsupported_contract_version");
      const cap = runOmesContractPreflight(root, {
        openApiText,
        workerDescriptor: { ...GOOD_WORKER, capabilities: ["wipe"] }
      });
      expect(cap.failures.join(" ")).toContain("unsupported_capability");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the producer-compatibility check is wired into the standalone preflight (drift fails runOmesContractPreflight)", () => {
    const root = scratchRoot((r) =>
      writeFileSync(
        path.join(
          r,
          VENDORED_PRODUCER_COMPAT_DIR,
          "fixtures/worker-compatibility-manifest/valid-stable.json"
        ),
        "{}\n"
      )
    );
    try {
      const r = runOmesContractPreflight(root, { openApiText });
      expect(r.failures.join("\n")).toContain("producer compatibility");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("no worker inherits a release evidence line, because no release is recorded", () => {
    // Before the 13 December 2026 decision a worker whose version equalled the
    // recorded tag DID inherit the evidence line. With `releaseTag: null` there
    // is no version that can, and the range alone accepts the worker.
    for (const omes_version of ["0.6.0", "0.6.1", "0.6.9"]) {
      expect(
        evaluateWorkerCompatibility({ ...GOOD_WORKER, omes_version }),
        omes_version
      ).toEqual({ status: "compatible", evidence: null });
    }
    const later = evaluateWorkerCompatibility({
      ...GOOD_WORKER,
      omes_version: "0.6.3"
    });
    expect(later).toEqual({ status: "compatible", evidence: null });
    const root = scratchRoot();
    try {
      const r = runOmesContractPreflight(root, {
        openApiText,
        workerDescriptor: { ...GOOD_WORKER, omes_version: "0.6.3" }
      });
      expect(r.failures).toEqual([]);
      expect(r.notes.join(" ")).toContain("no release evidence");
      expect(r.notes.join(" ")).not.toContain("equals the vendored copy");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a hand-edited vendored schema is refused (drift)", () => {
    const root = scratchRoot((r) =>
      writeFileSync(
        path.join(r, VENDORED_CONTRACTS_DIR, "worker-poll.request.schema.json"),
        "{}\n"
      )
    );
    try {
      const r = runOmesContractPreflight(root, { openApiText });
      expect(r.failures.join(" ")).toContain("does not match the PIN");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a re-synced PIN (new commit + rehashed files) is still refused until compatibility.ts is edited", () => {
    const root = scratchRoot((r) => {
      const pinPath = path.join(r, VENDORED_CONTRACTS_DIR, "PIN.json");
      const schemaPath = path.join(
        r,
        VENDORED_CONTRACTS_DIR,
        "worker-poll.request.schema.json"
      );
      const text = `${readFileSync(schemaPath, "utf8")}\n`;
      writeFileSync(schemaPath, text);
      const p = JSON.parse(readFileSync(pinPath, "utf8"));
      p.sourceCommit = "b".repeat(40);
      p.files["worker-poll.request.schema.json"] = new Bun.CryptoHasher(
        "sha256"
      )
        .update(text)
        .digest("hex");
      writeFileSync(pinPath, JSON.stringify(p, null, 2));
    });
    try {
      const r = runOmesContractPreflight(root, { openApiText });
      const joined = r.failures.join("\n");
      expect(joined).toContain("sourceCommit");
      expect(joined).toContain("aggregate contract digest");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a missing PIN or missing OpenAPI worker route is refused", () => {
    const root = scratchRoot((r) =>
      rmSync(path.join(r, VENDORED_CONTRACTS_DIR, "PIN.json"))
    );
    try {
      expect(
        runOmesContractPreflight(root, { openApiText }).failures.length
      ).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const r = runOmesContractPreflight(ROOT, { openApiText: "paths:\n" });
    expect(r.failures.length).toBe(REQUIRED_WORKER_PATHS.length);
  });
});

describe("vendored producer compatibility artifacts (mutation-proof)", () => {
  function scratch(mutate: (dir: string) => void) {
    const root = mkdtempSync(path.join(tmpdir(), "omes-producer-compat-"));
    cpSync(
      path.join(ROOT, VENDORED_PRODUCER_COMPAT_DIR),
      path.join(root, VENDORED_PRODUCER_COMPAT_DIR),
      { recursive: true }
    );
    mutate(path.join(root, VENDORED_PRODUCER_COMPAT_DIR));
    return root;
  }

  test("the real checkout is clean and anchored to the declared commit and digest", () => {
    expect(checkProducerCompatPin(ROOT)).toEqual([]);
    const p = JSON.parse(
      readFileSync(
        path.join(ROOT, VENDORED_PRODUCER_COMPAT_DIR, "PIN.json"),
        "utf8"
      )
    ) as { sourceCommit: string; files: Record<string, string> };
    expect(p.sourceCommit).toBe(DECLARED_PRODUCER_COMPAT.sourceCommit);
    expect(aggregateContractDigest(p.files)).toBe(
      DECLARED_PRODUCER_COMPAT.aggregateDigest
    );
  });

  test("a hand-edited vendored fixture is refused", () => {
    const root = scratch((d) =>
      writeFileSync(
        path.join(
          d,
          "fixtures/worker-compatibility-manifest/valid-stable.json"
        ),
        "{}\n"
      )
    );
    try {
      expect(checkProducerCompatPin(root).join(" ")).toContain("drift");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unpinned extra file and a missing pinned file are refused", () => {
    const extra = scratch((d) =>
      writeFileSync(path.join(d, "stray.json"), "{}")
    );
    const missing = scratch((d) =>
      rmSync(path.join(d, "consumer-scenarios.json"))
    );
    try {
      expect(checkProducerCompatPin(extra).join(" ")).toContain(
        "not listed in the PIN"
      );
      expect(checkProducerCompatPin(missing).join(" ")).toContain("is missing");
    } finally {
      rmSync(extra, { recursive: true, force: true });
      rmSync(missing, { recursive: true, force: true });
    }
  });

  test("a re-synced PIN (new commit, rehashed file) is refused until compatibility.ts is edited", () => {
    const root = scratch((d) => {
      const file = path.join(d, "consumer-scenarios.json");
      const text = `${readFileSync(file, "utf8")} `;
      writeFileSync(file, text);
      const pinPath = path.join(d, "PIN.json");
      const p = JSON.parse(readFileSync(pinPath, "utf8"));
      p.sourceCommit = "b".repeat(40);
      p.files["consumer-scenarios.json"] = new Bun.CryptoHasher("sha256")
        .update(text)
        .digest("hex");
      writeFileSync(pinPath, JSON.stringify(p, null, 2));
    });
    try {
      const joined = checkProducerCompatPin(root).join("\n");
      expect(joined).toContain("sourceCommit");
      expect(joined).toContain("aggregate digest");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a vendored worker contract re-synced without re-deriving the evidence is refused", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omes-evidence-"));
    try {
      cpSync(
        path.join(ROOT, VENDORED_CONTRACTS_DIR),
        path.join(root, VENDORED_CONTRACTS_DIR),
        { recursive: true }
      );
      cpSync(
        path.join(ROOT, VENDORED_PRODUCER_COMPAT_DIR),
        path.join(root, VENDORED_PRODUCER_COMPAT_DIR),
        { recursive: true }
      );
      const schemaPath = path.join(
        root,
        VENDORED_CONTRACTS_DIR,
        "operation-request.schema.json"
      );
      const text = `${readFileSync(schemaPath, "utf8")}\n`;
      writeFileSync(schemaPath, text);
      const pinPath = path.join(root, VENDORED_CONTRACTS_DIR, "PIN.json");
      const p = JSON.parse(readFileSync(pinPath, "utf8"));
      p.files["operation-request.schema.json"] = new Bun.CryptoHasher("sha256")
        .update(text)
        .digest("hex");
      writeFileSync(pinPath, JSON.stringify(p, null, 2));
      const r = runOmesContractPreflight(root, {
        openApiText: REQUIRED_WORKER_PATHS.map((x) => `  ${x}:\n`).join("")
      });
      expect(r.failures.join("\n")).toContain("OMES formula");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PIN hold-back provenance (contracts:omes:sync)", () => {
  function scratchRepo() {
    const root = mkdtempSync(path.join(tmpdir(), "omes-pin-holdback-"));
    cpSync(
      path.join(ROOT, VENDORED_CONTRACTS_DIR),
      path.join(root, VENDORED_CONTRACTS_DIR),
      { recursive: true }
    );
    return root;
  }

  /** A fake producer checkout: every vendored file with "new" bytes, plus a not-vendored file. */
  function fakeProducer() {
    const src = mkdtempSync(path.join(tmpdir(), "omes-fake-producer-"));
    const dir = path.join(src, "contracts", "control-center", "v1");
    for (const rel of [
      ...Object.keys(pin.files),
      ...(pin.notVendored?.files ?? [])
    ]) {
      const abs = path.join(dir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, `producer-bytes ${rel}\n`);
    }
    return src;
  }

  test("the real checkout passes the drift check with the hold-back recorded", () => {
    expect(checkContractsDrift(ROOT)).toEqual([]);
  });

  test("a re-sync keeps held-back files at their content and does not vendor the not-vendored files", () => {
    const root = scratchRepo();
    const src = fakeProducer();
    try {
      const target = path.join(root, VENDORED_CONTRACTS_DIR);
      const before = new Map(
        (pin.heldBack?.files ?? []).map((f) => [
          f,
          readFileSync(path.join(target, f), "utf8")
        ])
      );
      const manifest = syncContracts({
        rootDir: root,
        sourcePath: src,
        sourceCommit: "c".repeat(40)
      });
      for (const [f, text] of before) {
        expect(readFileSync(path.join(target, f), "utf8")).toBe(text);
        expect(manifest.files[f]).toBe(pin.files[f]);
      }
      expect(manifest.heldBack).toEqual(pin.heldBack);
      expect(manifest.notVendored).toEqual(pin.notVendored);
      for (const f of pin.notVendored?.files ?? []) {
        expect(existsSync(path.join(target, f))).toBe(false);
      }
      // A non-held-back file did take the producer's bytes.
      expect(
        readFileSync(path.join(target, "adjustment.schema.json"), "utf8")
      ).toContain("producer-bytes");
      expect(checkContractsDrift(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("a re-sync refuses loudly when a held-back file is missing", () => {
    const root = scratchRepo();
    const src = fakeProducer();
    try {
      rmSync(
        path.join(
          root,
          VENDORED_CONTRACTS_DIR,
          "worker-enrollment.request.schema.json"
        )
      );
      expect(() =>
        syncContracts({
          rootDir: root,
          sourcePath: src,
          sourceCommit: "c".repeat(40)
        })
      ).toThrow("held-back file");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("malformed hold-back fields and a vendored not-vendored file are refused by the check", () => {
    const root = scratchRepo();
    try {
      const pinPath = path.join(root, VENDORED_CONTRACTS_DIR, "PIN.json");
      const p = JSON.parse(readFileSync(pinPath, "utf8"));
      p.heldBack.sourceCommit = "a4026e63";
      p.heldBack.files.push("not-in-files.json");
      p.notVendored.files.push("adjustment.schema.json");
      writeFileSync(pinPath, JSON.stringify(p, null, 2));
      const joined = checkContractsDrift(root).join("\n");
      expect(joined).toContain("heldBack.sourceCommit");
      expect(joined).toContain("not-in-files.json");
      expect(joined).toContain("notVendored lists adjustment.schema.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
