/**
 * Unit tests for the modular OpenAPI pipeline (Issue #182, epic #177):
 *
 * - the `$ref`/fragment resolver merges every fragment's paths+schemas into one
 *   bundle (nothing lost);
 * - the bundle is deterministic (build twice → byte-identical);
 * - a merge conflict (duplicate path or schema across fragments) throws
 *   `BundleConflictError`;
 * - the generated bundle is CONTRACT-EQUIVALENT to the pre-migration monolith
 *   snapshot (guards against an accidental API change during the split);
 * - duplicate `operationId` and non-standard error responses are rejected by
 *   the exported gate functions.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import {
  BundleConflictError,
  buildBundledDocument,
  bundleOpenApi,
  listModuleFragmentFiles,
  TruncatedScalarError
} from "../scripts/openapi-bundle";
import {
  collectFragmentOwnershipProblems,
  collectOperationIdProblems,
  collectPathParameterProblems,
  collectStandardErrorSchemaProblems,
  collectTagCatalogProblems
} from "../scripts/api-spec-check";

const ROOT = process.cwd();

type AnyRecord = Record<string, unknown>;

/**
 * ADR-0129 (Issue #896): the `Idempotency-Key` header parameter moved from 93
 * inline declarations to the shared `components.parameters.IdempotencyKey`, and
 * gained the runtime bound (`minLength`/`maxLength`/`pattern`). That is the ONE
 * reviewed change to the frozen pre-migration contract, so the equivalence
 * checks below set that single parameter aside on BOTH sides (the inline
 * declaration in the snapshot, the `$ref` in the bundle) instead of editing the
 * snapshot. The component itself is pinned in
 * `tests/openapi-idempotency-key-component.test.ts`.
 */
const IDEMPOTENCY_KEY_REF = "#/components/parameters/IdempotencyKey";

/**
 * Issue #1727: an acknowledged evolution may add NEW OPTIONAL operation
 * parameters (search and paging query parameters). `isAdditiveSuperset`
 * compares arrays position by position, so a longer `parameters` array would
 * read as a change even though every frozen parameter is still there. For an
 * INTENTIONALLY_EVOLVED_PATHS entry only, drop from the CURRENT operation the
 * inline parameters that the frozen operation does not name and that are not
 * `required: true`; the frozen parameters are then compared as before. A new
 * REQUIRED parameter is never dropped, so it still fails the comparison.
 */
function withoutNewOptionalParameters(
  frozenPath: unknown,
  currentPath: unknown
): unknown {
  if (!frozenPath || typeof frozenPath !== "object") return currentPath;
  if (!currentPath || typeof currentPath !== "object") return currentPath;
  const out: AnyRecord = { ...(currentPath as AnyRecord) };
  for (const [method, operation] of Object.entries(out)) {
    const frozenOp = (frozenPath as AnyRecord)[method] as AnyRecord | undefined;
    if (!operation || typeof operation !== "object" || !frozenOp) continue;
    const current = (operation as AnyRecord).parameters;
    if (!Array.isArray(current)) continue;
    const frozenParams = Array.isArray(frozenOp.parameters)
      ? (frozenOp.parameters as AnyRecord[])
      : [];
    const known = (entry: AnyRecord) =>
      frozenParams.some((f) =>
        entry.$ref !== undefined
          ? f.$ref === entry.$ref
          : f.in === entry.in && f.name === entry.name
      );
    out[method] = {
      ...(operation as AnyRecord),
      parameters: (current as AnyRecord[]).filter(
        (entry) =>
          known(entry) || entry.$ref !== undefined || entry.required === true
      )
    };
  }
  return out;
}

function withoutIdempotencyKeyParameter(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((entry) => {
        const e = entry as AnyRecord | null;
        return !(
          e &&
          typeof e === "object" &&
          (e.$ref === IDEMPOTENCY_KEY_REF ||
            (e.in === "header" && e.name === "Idempotency-Key"))
        );
      })
      .map(withoutIdempotencyKeyParameter);
  }
  if (value && typeof value === "object") {
    const out: AnyRecord = {};
    for (const [k, v] of Object.entries(value as AnyRecord)) {
      out[k] = withoutIdempotencyKeyParameter(v);
    }
    // Issue #1385: a `429` response gained its `headers` (`Retry-After`, the
    // shared `components.headers.RetryAfter`) where the handler sends it. Set
    // aside on both sides, like the Idempotency-Key parameter above, so the
    // frozen snapshot is not edited. Pinned in
    // `tests/openapi-rate-limit-and-idempotency-declared.test.ts`.
    const status = (value as AnyRecord)["429"];
    if (status && typeof status === "object" && "headers" in status) {
      const rest = { ...(out["429"] as AnyRecord) };
      delete rest.headers;
      out["429"] = rest;
    }
    return out;
  }
  return value;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out: AnyRecord = {};
    for (const key of Object.keys(value as AnyRecord).sort()) {
      out[key] = sortDeep((value as AnyRecord)[key]);
    }
    return out;
  }
  return value;
}

/**
 * True iff `subset` is fully contained in `superset`: every leaf value in the
 * pre-migration contract is present and equal in the current one, with NEW keys
 * allowed only in `superset`. Removing or changing a pre-existing field returns
 * false. Arrays must match length + element-wise (adding an optional property
 * to a schema touches `properties` — an object — not `required`/`parameters`
 * arrays, so a genuinely additive change stays a subset here).
 */
function isAdditiveSuperset(subset: unknown, superset: unknown): boolean {
  if (Array.isArray(subset)) {
    return (
      Array.isArray(superset) &&
      subset.length === superset.length &&
      subset.every((v, i) => isAdditiveSuperset(v, superset[i]))
    );
  }
  if (subset && typeof subset === "object") {
    if (!superset || typeof superset !== "object" || Array.isArray(superset)) {
      return false;
    }
    const sup = superset as AnyRecord;
    return Object.entries(subset as AnyRecord).every(
      ([k, v]) => k in sup && isAdditiveSuperset(v, sup[k])
    );
  }
  return subset === superset;
}

// Each test below builds the whole bundle from every fragment, some twice. That
// takes about 5 s on a loaded CI host, right at bun:test's default timeout,
// so these tests get an explicit budget instead of failing on load alone.
const BUNDLE_TEST_TIMEOUT_MS = 30_000;

async function loadFragment(fileName: string): Promise<AnyRecord> {
  const raw = await readFile(
    path.join(ROOT, "openapi/modules", fileName),
    "utf8"
  );
  return (parseYaml(raw) ?? {}) as AnyRecord;
}

describe("openapi bundle — fragment resolver", () => {
  // Whole-repo scan: regenerates the full bundle; exceeds the 5 s default under load.
  test("merges every fragment's paths and schemas into the bundle (nothing lost)", async () => {
    const bundle = (await buildBundledDocument(ROOT)) as AnyRecord;
    const bundlePaths = new Set(Object.keys(bundle.paths as AnyRecord));
    const bundleSchemas = new Set(
      Object.keys((bundle.components as AnyRecord).schemas as AnyRecord)
    );

    const fragmentFiles = await listModuleFragmentFiles(ROOT);
    expect(fragmentFiles.length).toBeGreaterThan(1);

    for (const fileName of fragmentFiles) {
      const frag = await loadFragment(fileName);
      for (const pathKey of Object.keys((frag.paths as AnyRecord) ?? {})) {
        expect(bundlePaths.has(pathKey)).toBe(true);
      }
      const fragSchemas =
        ((frag.components as AnyRecord)?.schemas as AnyRecord) ?? {};
      for (const schemaName of Object.keys(fragSchemas)) {
        expect(bundleSchemas.has(schemaName)).toBe(true);
      }
    }
  }, 60_000);

  // Whole-repo scan: regenerates the full bundle; exceeds the 5 s default under load.
  test("bundle keys are alphabetically sorted (deterministic ordering)", async () => {
    const bundle = (await buildBundledDocument(ROOT)) as AnyRecord;
    const pathKeys = Object.keys(bundle.paths as AnyRecord);
    expect(pathKeys).toEqual([...pathKeys].sort((a, b) => a.localeCompare(b)));
    const schemaKeys = Object.keys(
      (bundle.components as AnyRecord).schemas as AnyRecord
    );
    expect(schemaKeys).toEqual(
      [...schemaKeys].sort((a, b) => a.localeCompare(b))
    );
  }, 60_000);

  // Whole-repo scan: bundles the full spec twice; exceeds the 5 s default under load.
  test("bundling twice produces byte-identical output (idempotent)", async () => {
    const first = await bundleOpenApi(ROOT);
    const second = await bundleOpenApi(ROOT);
    expect(second).toBe(first);
  }, 60_000);

  // Whole-repo scan: regenerates the full bundle; exceeds the 5 s default under load.
  test("committed bundle matches freshly generated bundle (not hand-edited/stale)", async () => {
    const committed = await readFile(
      path.join(ROOT, "openapi/awcms-public-api.openapi.yaml"),
      "utf8"
    );
    const fresh = await bundleOpenApi(ROOT);
    expect(fresh).toBe(committed);
  }, 60_000);
});

describe("openapi bundle — merge conflict detection", () => {
  test(
    "a duplicate path across fragments throws BundleConflictError",
    async () => {
      // The reporting fragment owns `/api/v1/reports/projections`; re-declaring it
      // through the derived seam must be rejected, not silently overriding base.
      const conflicting = path.join(
        ROOT,
        "tests/fixtures/openapi-conflict-path.openapi.yaml"
      );
      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [conflicting] })
      ).rejects.toBeInstanceOf(BundleConflictError);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "a duplicate schema across fragments throws BundleConflictError",
    async () => {
      const conflicting = path.join(
        ROOT,
        "tests/fixtures/openapi-conflict-schema.openapi.yaml"
      );
      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [conflicting] })
      ).rejects.toBeInstanceOf(BundleConflictError);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "a fragment declaring an unsupported components section (responses) throws BundleConflictError",
    async () => {
      // The bundler carries only `paths` + `components.schemas`; a fragment-local
      // `components.responses` would otherwise be silently dropped, leaving a
      // dangling 2xx `$ref` that the 4xx/5xx-only error-envelope gate never
      // catches. Must fail closed with an actionable message.
      const conflicting = path.join(
        ROOT,
        "tests/fixtures/openapi-conflict-components.openapi.yaml"
      );
      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [conflicting] })
      ).rejects.toBeInstanceOf(BundleConflictError);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );
});

describe("openapi bundle — truncated scalar detection (Issue #786)", () => {
  // YAML's plain-scalar grammar treats a whitespace-preceded "#" as a comment
  // start ANYWHERE, including mid-prose like "Issue #591 — when...". This bit
  // #784/#789/#787's authors reactively (each had to hand-quote a description
  // mentioning their own issue number) and left pre-existing instances
  // silently truncated in the published bundle for releases. The bundler must
  // now fail loudly instead of emitting the corrupted text.
  test(
    "an unquoted plain scalar truncated at ' #' throws TruncatedScalarError naming the fragment",
    async () => {
      const truncated = path.join(
        ROOT,
        "tests/fixtures/openapi-truncated-scalar.openapi.yaml"
      );
      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [truncated] })
      ).rejects.toBeInstanceOf(TruncatedScalarError);

      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [truncated] })
      ).rejects.toThrow(/carries a same-line " #"/);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "a correct value followed by a genuine, unrelated same-line comment also throws -- this repo disallows the shape entirely because it's indistinguishable from truncation",
    async () => {
      // This is the false-positive shape flagged in PR #796's review: a plain
      // scalar whose parsed VALUE is already correct, immediately followed by a
      // real "# TODO"-style comment on the same line. YAML attributes both this
      // shape and actual truncation identically (a non-empty same-line
      // `.comment` on a PLAIN scalar), so the detector cannot tell them apart --
      // and this repo's convention (documented in openapi/README.md) is that it
      // shouldn't try to: same-line trailing comments on a plain scalar are
      // disallowed outright in these fragments. This test proves that posture is
      // deliberate and tested, not an unconsidered gap that would surprise a
      // future contributor who writes a perfectly correct value with an
      // innocent trailing "# TODO" next to it.
      const genuineComment = path.join(
        ROOT,
        "tests/fixtures/openapi-genuine-trailing-comment.openapi.yaml"
      );
      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [genuineComment] })
      ).rejects.toBeInstanceOf(TruncatedScalarError);

      await expect(
        buildBundledDocument(ROOT, { extraFragmentFiles: [genuineComment] })
      ).rejects.toThrow(/genuinely IS an unrelated comment/);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  // Whole-repo scan: regenerates the full bundle; exceeds the 5 s default under load.
  test("the same prose, correctly double-quoted, does not false-positive", async () => {
    const quoted = path.join(
      ROOT,
      "tests/fixtures/openapi-quoted-scalar-ok.openapi.yaml"
    );
    const bundle = (await buildBundledDocument(ROOT, {
      extraFragmentFiles: [quoted]
    })) as AnyRecord;
    const paths = bundle.paths as AnyRecord;
    const operation = (paths["/api/v1/fixtures/quoted-scalar-ok"] as AnyRecord)
      .get as AnyRecord;
    expect(operation.summary).toBe(
      "Fixture endpoint mentioning Issue #999 with the scalar correctly quoted."
    );
  }, 60_000);

  test("every real fragment currently in the repo is free of this truncation shape", async () => {
    // Regression guard for the specific pre-existing instances Issue #786
    // found and fixed (blog_content's unpublishAt, and eleven identity_access
    // ABAC/business-scope/SoD summaries/descriptions) — this would have
    // failed before they were quoted, and fails again if a future fragment
    // edit reintroduces the shape anywhere in the real fragment set.
    await expect(buildBundledDocument(ROOT)).resolves.toBeTruthy();
  }, 60_000);
});

describe("openapi bundle — contract equivalence to pre-migration monolith", () => {
  test(
    "every pre-migration path/schema is preserved byte-identically in the current bundle (modularization changed no existing contract; additive endpoints allowed)",
    async () => {
      // The snapshot is the FROZEN pre-#182 monolith. Its purpose is to prove the
      // fragmentation (and every later additive PR) never mutated a contract that
      // existed before the split — NOT to mirror the current bundle. So this is a
      // SUBSET assertion: each pre-migration path/schema must still be present and
      // byte-identical; new endpoints (e.g. MFA #184) may be added on top. Never
      // edit the frozen snapshot — that would make this test compare the bundle
      // against a copy of itself and silently defeat it. A backward-compatible
      // change to an EXISTING pre-migration endpoint (e.g. Turnstile #186 adding
      // an optional field) is acknowledged in INTENTIONALLY_EVOLVED_PATHS below,
      // NOT by mutating the snapshot.
      const [snapshotRaw, bundleRaw] = await Promise.all([
        readFile(
          path.join(
            ROOT,
            "tests/fixtures/openapi-pre-migration-snapshot.openapi.yaml"
          ),
          "utf8"
        ),
        readFile(
          path.join(ROOT, "openapi/awcms-public-api.openapi.yaml"),
          "utf8"
        )
      ]);
      const before = parseYaml(snapshotRaw) as AnyRecord;
      const after = parseYaml(bundleRaw) as AnyRecord;

      // Global, root-owned surfaces must NOT change with an endpoint addition.
      for (const key of ["security", "info", "servers"] as const) {
        expect(sortDeep(after[key])).toEqual(sortDeep(before[key]));
      }
      expect(sortDeep((after.components as AnyRecord).securitySchemes)).toEqual(
        sortDeep((before.components as AnyRecord).securitySchemes)
      );
      // Root responses: frozen, EXCEPT the two admitted rate-limit components
      // (Issue #1385) and `RateLimitUnavailable` (ADR-0193 step 3) — the only additions allowed.
      const afterResponses = {
        ...((after.components as AnyRecord).responses as AnyRecord)
      };
      for (const name of [
        "RateLimited",
        "RateLimitedNoRetryAfter",
        "RateLimitUnavailable"
      ]) {
        expect(afterResponses[name]).toBeDefined();
        delete afterResponses[name];
      }
      expect(sortDeep(afterResponses)).toEqual(
        sortDeep((before.components as AnyRecord).responses)
      );
      // The snapshot declares no reusable headers; the bundle adds exactly
      // `RetryAfter` (Issue #1385).
      expect(before.components as AnyRecord).not.toHaveProperty("headers");
      expect(
        Object.keys(
          ((after.components as AnyRecord).headers as AnyRecord) ?? {}
        ).sort()
      ).toEqual(["RetryAfter"]);
      // Root parameters: frozen, EXCEPT the deliberately admitted shared
      // `IdempotencyKey` component (ADR-0129) and its optional sibling
      // `IdempotencyKeyOptional` (ADR-0129 §2, Issue #1385) — the only additions
      // allowed.
      const afterParameters = {
        ...((after.components as AnyRecord).parameters as AnyRecord)
      };
      expect(afterParameters.IdempotencyKey).toBeDefined();
      expect(afterParameters.IdempotencyKeyOptional).toBeDefined();
      delete afterParameters.IdempotencyKey;
      delete afterParameters.IdempotencyKeyOptional;
      expect(sortDeep(afterParameters)).toEqual(
        sortDeep((before.components as AnyRecord).parameters)
      );

      // Documented, reviewed BACKWARD-COMPATIBLE evolutions of a pre-migration
      // endpoint (like the tags test's single allowed `Domain Event Runtime`
      // addition). A path listed here is NOT required to stay byte-identical, but
      // its pre-migration contract must remain a strict subset of the current one
      // (every pre-existing field preserved; only additive changes allowed) — a
      // removal or a type change still fails. The FROZEN snapshot is never edited;
      // intentional divergences are acknowledged HERE instead. Each entry needs a
      // reason so an accidental drift can't hide behind the allow-list.
      const INTENTIONALLY_EVOLVED_PATHS: Record<string, string> = {
        // #1506 (ADR-0172) adds an optional `processes` object and documents the
        // `degraded` value of the existing free-form `status` string; no field
        // removed, no type changed, HTTP status unchanged.
        "/api/v1/health":
          "#1506 optional processes object + degraded status (additive)",
        // #1160 adds OPTIONAL `senderAccountId`/`businessScope` to the request
        // body, a 422 SENDER_UNAVAILABLE and a second 409 reason; every existing
        // field and response is preserved.
        "/api/v1/email/announcements":
          "#1160 optional tenant sender routing; #1663 503 KEY_RING_UNAVAILABLE (backward-compatible)",
        // #1161 adds a 422 TEMPLATE_CATEGORY_RESERVED: security templates are
        // never previewed or sent as announcements. Every existing field and
        // response is preserved.
        "/api/v1/email/announcements/preview":
          "#1161 added 422 TEMPLATE_CATEGORY_RESERVED; #1663 added 503 KEY_RING_UNAVAILABLE; ADR-0193 step 4 added the shared 429 RateLimited (additive)",
        // #1663 (ADR-0179 slice 2b) adds a 503 KEY_RING_UNAVAILABLE to the
        // creation of a suppression (and, in the two entries above, to the
        // announcement send and its preview): with no recipient-hash ring nothing
        // is written under an unkeyed hash. Every existing field and response is
        // preserved.
        "/api/v1/email/suppressions":
          "#1663 added 503 KEY_RING_UNAVAILABLE on POST; ADR-0193 step 4 added the shared 429 RateLimited on POST (additive)",
        // #1727 adds OPTIONAL search and keyset-paging query parameters and the
        // nextCursor/prevCursor page pointers to three System list reads; every
        // existing parameter, field and response is preserved.
        "/api/v1/logs/audit":
          "#1727 optional q, severity and cursor; nextCursor/prevCursor in data (additive)",
        "/api/v1/invitations":
          "#1727 optional q and limit (additive); ADR-0191 step 3b added an `examples` entry on the POST 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged)",
        "/api/v1/form-drafts":
          "#1727 optional q, limit and cursor; nextCursor in data (additive); ADR-0193 step 4 wave 8 added the shared 429 RateLimited on POST (additive)",
        // #1727 (domain events) adds OPTIONAL `q`/`cursor`/`limit` and the
        // nextCursor/prevCursor page pointers to the outbox and delivery lists.
        "/api/v1/domain-events/events":
          "#1727 optional q, cursor and limit; nextCursor/prevCursor in data (additive)",
        "/api/v1/domain-events/deliveries":
          "#1727 optional q, cursor and limit; nextCursor/prevCursor in data (additive)",
        // #1727 (roles) adds OPTIONAL `q`/`cursor`/`limit` and the
        // nextCursor/prevCursor page pointers to the role list.
        "/api/v1/roles":
          "#1727 optional q, cursor and limit; nextCursor/prevCursor in data (additive); ADR-0193 step 4 added the shared 429 RateLimited on the write methods (additive)",
        // #1727 (users) adds OPTIONAL `q`/`status`/`role`/`sort`/`dir`/`cursor`/
        // `limit` and the nextCursor/prevCursor page pointers to the user list.
        "/api/v1/users":
          "#1727 optional q, status, role, sort, dir, cursor and limit; nextCursor/prevCursor in data (additive)",
        // #2016 puts the shared name rule on `tenantName` and `legalName` of the
        // settings update: a `maxLength: 200` and a description (new keys only).
        // As above, this PR introduces the bound rather than documenting an
        // existing one.
        "/api/v1/settings":
          "#2016 tenantName/legalName maxLength 200 + shared-rule description (new keys; newly enforced bound); ADR-0193 step 4 added the shared 429 RateLimited on PATCH (additive)",
        // #2016 extends the same shared name rule to the two other writers of
        // `office_name`: a `maxLength: 200` and a description on `officeName` of
        // the create and update bodies (new keys only). As with `/settings` and
        // `/setup/initialize`, the bound is NEWLY enforced by this change rather
        // than documenting one the handlers already applied, so the behaviour is
        // stricter and recorded in the changeset; shape-wise it is additive.
        "/api/v1/offices":
          "#2016 officeName maxLength 200 + shared-rule description on POST (new keys; newly enforced bound); ADR-0193 step 4 wave 5 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/offices/{id}":
          "#2016 officeName maxLength 200 + shared-rule description on PATCH (new keys; newly enforced bound); ADR-0193 step 4 wave 5 added the shared 429 RateLimited on PATCH and DELETE (additive)",
        // Turnstile #186 adds an OPTIONAL `turnstileToken` to the request body.
        "/api/v1/auth/login":
          "#186 optional turnstileToken (backward-compatible)",
        // #2016 puts the shared name rule on the tenant's and the office's own
        // names: a `maxLength: 200` and a description on `tenantName` and
        // `officeName` (new keys only; the 400 VALIDATION_ERROR was already
        // declared). Unlike #1922 on `/api/v1/profiles`, the bound is NOT one the
        // handler already enforced — this change introduces it, so the stricter
        // behaviour is recorded in the changeset and the request schema is
        // narrower than before. Shape-wise it is still additive: no field is
        // removed and no type changes.
        "/api/v1/setup/initialize":
          "#186 optional turnstileToken; #1385 declares the 429 RATE_LIMITED the handler already answers (both additive); #2016 tenantName/officeName maxLength 200 + shared-rule description (new keys; newly enforced bound); #1961 ownerPassword maxLength 128 + policy description (new keys only — the frozen minLength 8 is kept and the server applies the stricter 12, because this branch admits an added key but never a changed value); optional X-Setup-Bootstrap-Token header and 403 examples (new keys; required in production, recorded in the changeset)",
        // #1004 adds an OPTIONAL `currentPassword` body and 400/429 responses to
        // the TOTP enrolment start; the operation description is untouched.
        // #1004 follow-up: enroll/verify gains a 429 (rate limit / pending secret
        // destroyed after five wrong codes).
        "/api/v1/auth/mfa/totp/enroll/verify":
          "#1004 added 429 response (backward-compatible)",
        // #1960 declares the 500 MFA_MISCONFIGURED that regeneration now answers
        // (before anything changes) when the recovery-code pepper ring is unusable.
        "/api/v1/auth/mfa/recovery-codes/regenerate":
          "#1960 added 500 MFA_MISCONFIGURED (additive; the 200/401/409 are unchanged)",
        "/api/v1/auth/mfa/totp/enroll/start":
          "#1004 optional currentPassword body + 400/429 (backward-compatible for the grant path; a session start now needs the password)",
        // The one entry here that is NOT backward-compatible, and is listed as
        // such on purpose. `events` gains `maxItems: 500` — a document-additive
        // change (no field removed, no type changed, so `isAdditiveSuperset`
        // holds) that is a genuine NARROWING for a caller: a node pushing more
        // than 500 events in one batch now gets VALIDATION_ERROR where it used to
        // be accepted. Accepted deliberately. The write side had no count bound
        // at all behind a 5 MB body, so one request could carry ~30,000 events,
        // each costing a compare-and-set plus an INSERT, sequentially, inside one
        // transaction holding the aggregate rows it had advanced. `minItems: 1`
        // in the same schema documents a refusal that already existed.
        "/api/v1/sync/push":
          "maxItems: 500 on events — a deliberate NARROWING, not an addition; matches the /sync/pull page cap; optional X-AWCMS-Signature-Version header (a new inline optional parameter; the frozen parameters are unchanged)",
        "/api/v1/sync/objects":
          "optional X-AWCMS-Signature-Version header (a new inline optional parameter; the frozen parameters are unchanged)",
        "/api/v1/sync/objects/status":
          "optional X-AWCMS-Signature-Version header (a new inline optional parameter; the frozen parameters are unchanged)",
        "/api/v1/sync/pull":
          "optional X-AWCMS-Signature-Version header (a new inline optional parameter; the frozen parameters are unchanged)",
        "/api/v1/sync/status":
          "optional X-AWCMS-Signature-Version header (a new inline optional parameter; the frozen parameters are unchanged)",
        // ADR-0182 release N (#1704) documents a 503
        // IDENTIFIER_PROTECTION_UNCONFIGURED for a national_id/tax_id sent to a
        // deployment without the profile_identity key rings, an operation
        // description, and the 1..512-byte bound on `value` the handler already
        // enforced as a 400. Every existing field and response is preserved.
        // #1922 puts the shared display-name rule on the administrative profile
        // create/update: a `maxLength: 200` and a description on `displayName`
        // (new keys only; the 400 VALIDATION_ERROR was already declared).
        "/api/v1/profiles":
          "#1922 displayName maxLength + shared-rule description (additive); ADR-0193 step 4 wave 5 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/profiles/{id}":
          "#1922 displayName maxLength + shared-rule description (additive); ADR-0193 step 4 wave 5 added the shared 429 RateLimited on PATCH and DELETE (additive)",
        // #1820 L6 (ADR-0183 section 5): the outbox read surface answers
        // 403 SCOPE_CONFINED to a business-scope-confined caller. The 403 response
        // itself is unchanged; the operations gain a `description` (a new key).
        // (`/events` and `/deliveries` are listed above already: #1727, and the
        // same #1820 L6 `description` is an added key on them too.)
        "/api/v1/domain-events/events/{id}":
          "#1820 L6 description of the 403 SCOPE_CONFINED refusal (additive)",
        "/api/v1/domain-events/deliveries/{id}":
          "#1820 L6 description of the 403 SCOPE_CONFINED refusal (additive)",
        "/api/v1/domain-events/deliveries/{id}/replay":
          "#1820 L6 description of the 403 SCOPE_CONFINED refusal (additive); ADR-0193 step 4 wave 8 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/domain-events/consumers/{name}/pause":
          "#1820 L6 description of the 403 SCOPE_CONFINED refusal (additive); ADR-0193 step 4 wave 8 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/domain-events/consumers/{name}/resume":
          "#1820 L6 description of the 403 SCOPE_CONFINED refusal (additive); ADR-0193 step 4 wave 8 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/profiles/{id}/identifiers":
          "#1704 added 503 IDENTIFIER_PROTECTION_UNCONFIGURED + value byte bound description (additive); ADR-0193 step 4 wave 5 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/access/assignments":
          "ADR-0191 step 3a added an `examples` entry on the 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged); ADR-0193 step 4 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/roles/{id}/permissions":
          "ADR-0191 step 3a added an `examples` entry on the 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged); ADR-0193 step 4 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/roles/{id}/restore":
          "ADR-0191 amendment added an `examples` entry on the 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged); ADR-0193 step 4 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/user-groups/members":
          "ADR-0191 step 3b added an `examples` entry on the 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged)",
        "/api/v1/registration-requests/{id}/approve":
          "ADR-0191 step 3b added an `examples` entry on the 409 for ROLE_NOT_WITHIN_HOLDINGS (additive; existing strings unchanged)",
        "/api/v1/access/delegated-grants":
          "ADR-0191 step 3b added a 409 ROLE_NOT_WITHIN_HOLDINGS response on POST (additive; existing strings unchanged)",
        // ADR-0193 step 4 (#1993) wave 1: hand-rolled routes moved onto a
        // charging factory (or an explicit `checkRouteRateLimit` call) gain the
        // shared `429 RateLimited` response, and the fail-closed costly_write
        // routes the shared `503 RateLimitUnavailable` (or its `Retry-After`
        // header on an existing 503). Existing strings are unchanged.
        "/api/v1/reports/exports":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/reports/exports/trigger":
          "ADR-0193 step 4 added the shared 429 RateLimited and 503 RateLimitUnavailable responses (additive)",
        "/api/v1/reports/exports/{id}/disable":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/reports/projections/{key}/rebuild":
          "ADR-0193 step 4 added the shared 429 RateLimited and 503 RateLimitUnavailable responses (additive)",
        "/api/v1/reports/projections/{key}/rebuild/cancel":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/reports/projections/{key}/reconcile":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/auth/mfa/admin/reset":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        // ADR-0193 step 4 (#1993) wave 2: more hand-rolled routes moved onto a
        // charging factory gain the shared `429 RateLimited` response.
        // Existing strings are unchanged.
        "/api/v1/email/templates":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/email/templates/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/email/templates/{id}/restore":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/email/templates/{id}/preview":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/email/suppressions/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/email/messages/{id}/cancel":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive); #2405 added an `examples` entry on the 409 for ERASURE_NOTICE_NOT_CANCELLABLE (additive; existing strings unchanged)",
        "/api/v1/data-lifecycle/dry-run":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/data-lifecycle/legal-holds/{id}/release":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/modules/{moduleKey}/health/check":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/tenant/modules/{moduleKey}/disable":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/tenant/modules/{moduleKey}/enable":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/tenant/modules/{moduleKey}/settings":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/analytics/settings":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/analytics/retention/purge":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        // ADR-0193 step 4 (#1993) wave 3a: the access-control family moved onto
        // the charging factory gains the shared `429 RateLimited` response on its
        // write methods. Existing strings are unchanged.
        "/api/v1/identity/business-scope/exceptions/{id}/approve":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/identity/business-scope/exceptions/{id}/revoke":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/identity/business-scope/exceptions/{id}/reject":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/identity/business-scope/exceptions":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/identity/business-scope/assignments/{id}/revoke":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/identity/business-scope/assignments":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/users/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/access/policies/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/access/policies/{id}/disable":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/access/policies/{id}/enable":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/access/policies/simulate":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/access/policies":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/abac/policies/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/abac/policies":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/roles/{id}":
          "ADR-0193 step 4 added the shared 429 RateLimited response (additive)",
        "/api/v1/workflows/definitions/{id}/new-version":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/definitions/{id}/publish":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/definitions/{id}/retire":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/definitions/{id}/validate":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/delegations":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/delegations/{id}/revoke":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/instances/{id}/cancel":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/tasks/{id}/decisions":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/tasks/{id}/force-decision":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/tasks/{id}/reassign":
          "ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/tenant/domains":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/tenant/domains/{id}":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/tenant/domains/{id}/set-primary":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/modules/sync":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/media/enforcement":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/media/news-images/upload-sessions":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/media/news-images/upload-sessions/{id}/cancel":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/form-drafts/{id}":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/form-drafts/{id}/submit":
          "ADR-0193 step 4 wave 8 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/ads/{id}":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/internal-tag-links/settings":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/menus":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/menus/{id}":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/settings":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/templates":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/templates/{id}":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/terms":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/terms/{id}":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/theme":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/widgets":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/blog/widgets/{id}":
          "ADR-0193 step 4 wave 7 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/offices/{id}/restore":
          "ADR-0193 step 4 wave 5 added the shared 429 RateLimited on POST (additive)",
        "/api/v1/workflows/definitions":
          "Issue #2430 documented the optional `factsSchema[].description` (additive); ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        "/api/v1/workflows/definitions/{id}":
          "Issue #2430 documented the optional `factsSchema[].description` (additive); ADR-0193 step 4 wave 6 added the shared 429 RateLimited on the write methods (additive)",
        // ADR-0200 slice 3 (Issue #2568).
        "/api/v1/sync/nodes":
          "ADR-0200 slice 3 added POST, the node that signs only with its own key (additive)",
        "/api/v1/sync/nodes/{id}":
          "ADR-0200 slice 3 added the optional `nodeCode` and the 409 of the activation and rename rules (additive)"
      };

      // Per-operation contract: every pre-migration path is byte-identical now,
      // except the explicitly-acknowledged additive evolutions above.
      const beforePaths = before.paths as AnyRecord;
      const afterPaths = after.paths as AnyRecord;
      for (const pathKey of Object.keys(beforePaths)) {
        expect(afterPaths[pathKey]).toBeDefined();
        if (pathKey in INTENTIONALLY_EVOLVED_PATHS) {
          // Additive-only: the frozen contract must still be fully contained.
          expect(
            isAdditiveSuperset(
              withoutIdempotencyKeyParameter(beforePaths[pathKey]),
              withoutIdempotencyKeyParameter(
                withoutNewOptionalParameters(
                  beforePaths[pathKey],
                  afterPaths[pathKey]
                )
              )
            )
          ).toBe(true);
        } else {
          expect(
            sortDeep(withoutIdempotencyKeyParameter(afterPaths[pathKey]))
          ).toEqual(
            sortDeep(withoutIdempotencyKeyParameter(beforePaths[pathKey]))
          );
        }
      }

      // Every pre-migration schema is byte-identical now (new schemas allowed).
      const beforeSchemas = (before.components as AnyRecord)
        .schemas as AnyRecord;
      const afterSchemas = (after.components as AnyRecord).schemas as AnyRecord;
      for (const schemaName of Object.keys(beforeSchemas)) {
        expect(afterSchemas[schemaName]).toBeDefined();
        expect(sortDeep(afterSchemas[schemaName])).toEqual(
          sortDeep(beforeSchemas[schemaName])
        );
      }
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "bundle tags are a SUPERSET of the monolith tags (only additive, documented tag declarations allowed)",
    async () => {
      const [snapshotRaw, bundleRaw] = await Promise.all([
        readFile(
          path.join(
            ROOT,
            "tests/fixtures/openapi-pre-migration-snapshot.openapi.yaml"
          ),
          "utf8"
        ),
        readFile(
          path.join(ROOT, "openapi/awcms-public-api.openapi.yaml"),
          "utf8"
        )
      ]);
      const beforeTags = new Set(
        ((parseYaml(snapshotRaw) as AnyRecord).tags as AnyRecord[]).map(
          (t) => t.name as string
        )
      );
      const afterTags = new Set(
        ((parseYaml(bundleRaw) as AnyRecord).tags as AnyRecord[]).map(
          (t) => t.name as string
        )
      );
      for (const name of beforeTags) expect(afterTags.has(name)).toBe(true);
      // The documented additive tags beyond the pre-migration monolith:
      // "Domain Event Runtime" (a previously-undeclared operation tag),
      // "Theming" (ADR-0034 Fase 3 — the first website module in the base),
      // the three "News *" tags owned by the ported news_portal module (R2 media
      // registry/upload, editorial homepage sections, R2-only ad placements), and
      // "SEO & Distribution" owned by the ported seo_distribution module (ADR-0038
      // discovery scope — the tenant SEO config admin surface; its public
      // sitemap/robots/feed routes are unauthenticated Astro routes, not OpenAPI),
      // "Form Drafts" owned by the ported form_drafts module (awcms-micro
      // Issue #484 — the generic multi-step-form draft store), and "Site Search"
      // owned by the ported site_search module (ADR-0040 — the cross-content FTS
      // index; its two PUBLIC query/suggest operations are in the contract, while
      // the public /search HTML page is an Astro route, not OpenAPI), and
      // "Comments" owned by the ported comments module (ADR-0041 — the public
      // submit/list/reply/report surface plus the admin moderation queue; the six
      // unauthenticated operations are in the contract and individually justified
      // in ALLOWED_PUBLIC_OPERATIONS).
      //
      // The last four were not "added" surfaces at all — their operations had
      // been in the bundle for releases, carrying tags the root catalog never
      // declared, so `scripts/api-docs-generate.ts` (which groups by DECLARED
      // tag) dropped all 55 of them from the reference document without a single
      // gate going red: "Blog Content" (blog_content, 30 paths), "Visitor
      // Analytics" (visitor_analytics, 12), "Tenant Domains" (tenant_domain, 7),
      // "Data Lifecycle" (data_lifecycle, 6). `collectTagCatalogProblems` in
      // scripts/api-spec-check.ts now fails on both halves of that defect.
      const added = [...afterTags].filter((n) => !beforeTags.has(n)).sort();
      expect(added).toEqual([
        "Blog Content",
        // "Booking" (booking, ADR-0131, Issue #938) -- genuinely new surface:
        // schedules, schedule exceptions and the availability read. Nothing here
        // is anonymous.
        "Booking",
        // "CRM Follow-up" (crm_follow_up, ADR-0159, Issue #1165) — genuinely new
        // surface: versioned follow-up rules, simulation, the task queue and stop
        // signals. Nothing here is anonymous. ("CRM F" < "CRM L".)
        "CRM Follow-up",
        // "CRM Leads" (crm_leads, ADR-0153, Issue #1166) — genuinely new surface:
        // versioned pipelines, lead intake, moves, merges with undo, conversions
        // and erasure. Nothing here is anonymous. (Code-unit order: "CR" < "Ch".)
        "CRM Leads",
        "Channel Accounts",
        "Comments",
        "Data Lifecycle",
        "Domain Event Runtime",
        "Form Drafts",
        // "HR Workforce" (hr_workforce, ADR-0132, Issue #945) — genuinely new
        // surface: the employment context (employments, effective-dated terms,
        // settings). Nothing here is anonymous.
        // "HR Commission" (hr_commission, ADR-0132, Issue #950) — genuinely new
        // surface: versioned commission rules (draft, publish, retire). Nothing
        // here is anonymous.
        "HR Commission",
        // "HR Payroll" (hr_payroll, Issue #957) — genuinely new surface: the
        // payroll foundation, switched off by default. Nothing is anonymous.
        "HR Payroll",
        "HR Workforce",
        "Indonesia Regions",
        // "Inventory" (inventory, ADR-0126, Issue #887) — genuinely new surface:
        // the multi-location stock ledger (locations, movements, adjustments,
        // transfers, balances, reconciliation). Nothing here is anonymous.
        "Inventory",
        "News Media",
        "News Portal Ad Placements",
        "News Portal Homepage Sections",
        // ADR-0103 — `newsletter`, whose three subscription operations are
        // anonymous by design and individually justified in
        // ALLOWED_PUBLIC_OPERATIONS. Sorts AFTER the "News Portal" pair because
        // a space sorts before a letter.
        "Newsletter",
        // "OMES Control Center" (omes_control, ADR-0122, Issue ahliweb/omes#198)
        // — the owner/operator API for OMES projections and safe operations:
        // fleet overview, server registration/decommission, enrollment-challenge
        // issuance/revocation, desired-vs-observed deployments, allowlisted
        // safe-operation submission, worker jobs, health/backup/audit
        // projections. Genuinely new surface.
        "OMES Control Center",
        // "Omnichannel Inbox" (omnichannel_inbox, ADR-0160, Issue #1164) --
        // genuinely new surface: conversations, assignment, tags, SLA policies
        // and the projection rebuild. Nothing here is anonymous.
        "Omnichannel Inbox",
        // "Push Delivery" (push_delivery, ADR-0074, Issue #466) — the device
        // registration/revocation self-service plus the operator's queue
        // diagnostics, cancel and delivery probe. Genuinely new surface, unlike
        // the four below it whose operations had been in the bundle for releases
        // under tags the root catalog never declared.
        // "Procurement" (procurement, ADR-0128, Issue #888) — genuinely new
        // surface: suppliers, receiving/return/requisition/transfer documents,
        // reconciliation and reports. Nothing here is anonymous.
        "Procurement",
        "Push Delivery",
        "SEO & Distribution",
        // "Site Profile" (site_profile, ADR-0102, Issue #596) — genuinely new
        // surface: the tenant's masthead/footer/contact identity plus the
        // composed read a build client uses. Nothing here is anonymous.
        "Site Profile",
        "Site Search",
        // "Social Publishing" (social_publishing, ADR-0157, Issue #1145) —
        // genuinely new surface: publications with a per-account job each,
        // approval, schedule, cancel and per-job retry, article-event rules and the
        // tenant switches. Nothing here is anonymous.
        "Social Publishing",
        // "Tax" (tax, ADR-0127, Issue #889) — genuinely new surface: the
        // jurisdiction-neutral calculator (quote, snapshot, reversal), rule-version
        // authoring and the reconciliation report. Nothing here is anonymous.
        "Tax",
        // "Telegram Delivery" (telegram_delivery, ADR-0140, Issue #965) — genuinely
        // new surface: self-service chat linking and confirmation, queue
        // diagnostics, templates and the tenant switch. The ONE anonymous
        // operation is the bot webhook (`receiveTelegramWebhook`), authenticated
        // by its secret header and individually justified in
        // ALLOWED_PUBLIC_OPERATIONS.
        "Telegram Delivery",
        // "Telegram Engagement" (telegram_engagement, ADR-0152, Issue #1156) --
        // genuinely new surface: customer bots, contacts, consent prompts and
        // the outbound queue. The ONE anonymous operation is the per-bot webhook
        // (`telegramEngagementWebhook`), authenticated by its callback token and
        // the constant-time secret header, individually justified in
        // ALLOWED_PUBLIC_OPERATIONS.
        "Telegram Engagement",
        "Tenant Domains",
        "Theming",
        "Visitor Analytics",
        // "Website Engagement" (website_engagement, ADR-0155, Issue #1153) --
        // genuinely new surface. The ONE anonymous operation is the public
        // intake (`websiteEngagementSubmit`), authenticated by the per-source token
        // and the verified Origin host, individually justified in
        // ALLOWED_PUBLIC_OPERATIONS.
        "Website Engagement",
        // "WhatsApp Delivery" (whatsapp_delivery, ADR-0133, Issue #963) — genuinely
        // new surface: queue diagnostics, cancel, templates, suppressions and the
        // consent store. Nothing here is anonymous.
        "WhatsApp Delivery"
      ]);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );
});

describe("api-spec-check gate functions (unit)", () => {
  test(
    "collectOperationIdProblems flags a duplicate operationId",
    () => {
      const doc = {
        security: [{ bearerAuth: [], tenantHeader: [] }],
        paths: {
          "/api/v1/a": { get: { operationId: "dup" } },
          "/api/v1/b": { get: { operationId: "dup" } }
        }
      };
      const problems = collectOperationIdProblems(doc);
      expect(
        problems.some((p) => p.includes('Duplicate operationId "dup"'))
      ).toBe(true);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "collectOperationIdProblems flags security: [] outside the allow-list",
    () => {
      const doc = {
        security: [{ bearerAuth: [], tenantHeader: [] }],
        paths: {
          "/api/v1/secret": {
            get: { operationId: "getSecret", security: [] }
          }
        }
      };
      const problems = collectOperationIdProblems(doc);
      expect(
        problems.some((p) => p.includes("not in ALLOWED_PUBLIC_OPERATIONS"))
      ).toBe(true);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "collectStandardErrorSchemaProblems flags an inline (non-ApiError) error body",
    () => {
      const doc = {
        components: {
          schemas: { ApiError: { type: "object" } },
          responses: {}
        },
        paths: {
          "/api/v1/x": {
            get: {
              operationId: "getX",
              responses: {
                "200": {},
                "400": {
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: { oops: {} } }
                    }
                  }
                }
              }
            }
          }
        }
      };
      const problems = collectStandardErrorSchemaProblems(doc);
      expect(
        problems.some((p) => p.includes('response "400" does not resolve'))
      ).toBe(true);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  test(
    "collectStandardErrorSchemaProblems accepts a $ref to a shared ApiError response",
    () => {
      const doc = {
        components: {
          schemas: { ApiError: { type: "object" } },
          responses: {
            BadRequest: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ApiError" }
                }
              }
            }
          }
        },
        paths: {
          "/api/v1/x": {
            get: {
              operationId: "getX",
              responses: {
                "200": {},
                "400": { $ref: "#/components/responses/BadRequest" }
              }
            }
          }
        }
      };
      expect(collectStandardErrorSchemaProblems(doc)).toEqual([]);
    },
    BUNDLE_TEST_TIMEOUT_MS
  );

  // The three tag-catalog rules are tested one at a time, each with a document
  // that would have passed every OTHER gate — because that is precisely the
  // shape the real defect had: a fully valid, fully bundled contract whose
  // operations were invisible to the generated reference document.
  test("collectTagCatalogProblems flags an operation tag missing from the root catalog", () => {
    const doc = {
      tags: [{ name: "Declared" }],
      paths: {
        "/api/v1/blog/posts": {
          get: { operationId: "blogListPosts", tags: ["Blog Content"] }
        },
        "/api/v1/declared": {
          get: { operationId: "getDeclared", tags: ["Declared"] }
        }
      }
    };
    const problems = collectTagCatalogProblems(doc);
    expect(
      problems.some(
        (p) =>
          p.includes('tag "Blog Content" is not declared') &&
          p.includes("GET /api/v1/blog/posts")
      )
    ).toBe(true);
  });

  test("collectTagCatalogProblems flags a declared tag no operation carries (a retired module's tag)", () => {
    const doc = {
      tags: [{ name: "Declared" }, { name: "News Portal Ad Placements" }],
      paths: {
        "/api/v1/declared": {
          get: { operationId: "getDeclared", tags: ["Declared"] }
        }
      }
    };
    const problems = collectTagCatalogProblems(doc);
    expect(
      problems.some((p) =>
        p.includes(
          'Root tag catalog declares "News Portal Ad Placements" but no operation carries it'
        )
      )
    ).toBe(true);
  });

  test("collectTagCatalogProblems flags an untagged operation and accepts a fully consistent catalog", () => {
    expect(
      collectTagCatalogProblems({
        tags: [{ name: "Declared" }],
        paths: {
          "/api/v1/declared": {
            get: { operationId: "getDeclared", tags: ["Declared"] }
          },
          "/api/v1/orphan": { get: { operationId: "getOrphan" } }
        }
      }).some((p) => p.includes("declares no tag"))
    ).toBe(true);

    expect(
      collectTagCatalogProblems({
        tags: [{ name: "Declared" }],
        paths: {
          "/api/v1/declared": {
            get: { operationId: "getDeclared", tags: ["Declared"] }
          }
        }
      })
    ).toEqual([]);
  });

  test("collectFragmentOwnershipProblems flags a module pointing at the generated bundle", () => {
    const problems = collectFragmentOwnershipProblems(
      [
        {
          key: "blog_content",
          api: { openApiPath: "openapi/awcms-public-api.openapi.yaml" }
        }
      ],
      ["blog-content.openapi.yaml", "foundation.openapi.yaml"]
    );
    expect(
      problems.some(
        (p) =>
          p.includes('Module "blog_content"') &&
          p.includes("generated bundle") &&
          p.includes("instead of its own fragment")
      )
    ).toBe(true);
  });

  test("collectFragmentOwnershipProblems flags a fragment left behind by a retired module", () => {
    const problems = collectFragmentOwnershipProblems(
      [
        {
          key: "blog_content",
          api: { openApiPath: "openapi/modules/blog-content.openapi.yaml" }
        }
      ],
      [
        "blog-content.openapi.yaml",
        "foundation.openapi.yaml",
        "news-portal.openapi.yaml"
      ]
    );
    expect(
      problems.some(
        (p) =>
          p.includes('"openapi/modules/news-portal.openapi.yaml"') &&
          p.includes("claimed by no registered module")
      )
    ).toBe(true);
    // The module-less platform fragment is the reviewed exception, not a leak
    // in the rule.
    expect(problems.some((p) => p.includes("foundation.openapi.yaml"))).toBe(
      false
    );
  });

  test("collectFragmentOwnershipProblems flags a missing fragment file and a doubly-claimed one", () => {
    expect(
      collectFragmentOwnershipProblems(
        [
          {
            key: "ghost",
            api: { openApiPath: "openapi/modules/ghost.openapi.yaml" }
          }
        ],
        ["foundation.openapi.yaml"]
      ).some((p) => p.includes("does not exist"))
    ).toBe(true);

    expect(
      collectFragmentOwnershipProblems(
        [
          {
            key: "a",
            api: { openApiPath: "openapi/modules/shared.openapi.yaml" }
          },
          {
            key: "b",
            api: { openApiPath: "openapi/modules/shared.openapi.yaml" }
          }
        ],
        ["foundation.openapi.yaml", "shared.openapi.yaml"]
      ).some((p) => p.includes("claimed by more than one module (a, b)"))
    ).toBe(true);
  });

  test("collectFragmentOwnershipProblems accepts the real registry against the real fragment directory", async () => {
    const { listModules } = await import("../src/modules");
    expect(
      collectFragmentOwnershipProblems(
        listModules(),
        await listModuleFragmentFiles()
      )
    ).toEqual([]);
  });

  test("collectPathParameterProblems flags a template param with no matching declaration", () => {
    const doc = {
      paths: {
        "/api/v1/things/{id}": {
          get: { operationId: "getThing", parameters: [] }
        }
      }
    };
    const problems = collectPathParameterProblems(doc);
    expect(problems.some((p) => p.includes('"{id}"'))).toBe(true);
  });

  test("collectPathParameterProblems accepts a param declared at the path-item level (shared across methods)", () => {
    // Valid OpenAPI: `{id}` is factored up to the path item, not repeated on
    // each operation. Must NOT false-positive — this is the exact ergonomics a
    // derived contributor relies on.
    // Path-item-level `parameters` is valid OpenAPI but not part of the method
    // map's element type, so cast to the function's parameter type.
    const doc = {
      paths: {
        "/api/v1/things/{id}": {
          parameters: [{ name: "id", in: "path", required: true }],
          get: { operationId: "getThing" },
          delete: { operationId: "deleteThing" }
        }
      }
    } as Parameters<typeof collectPathParameterProblems>[0];
    expect(collectPathParameterProblems(doc)).toEqual([]);
  });
});
