/**
 * ADR-0193 step 1: pins WHERE the factories charge, and the 429 contract ratchet.
 * The ordering is the security argument (ADR section 5), so it is pinned at source.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

import { lex } from "../scripts/lib/route-rate-limit-gate";
import { stripComments } from "../scripts/lib/source-text";
import { walkTs } from "../scripts/lib/route-handler-graph";

import { FACTORY_LIMITED_OPERATIONS_WITHOUT_429 } from "../src/modules/_shared/route-rate-limit-contract-gap";
import {
  FACTORY_CHARGED,
  FACTORY_RATE_LIMIT_CALL,
  FACTORY_RATE_LIMITED,
  RATE_LIMITED,
  discoverRouteHandlers,
  reaches
} from "../scripts/lib/route-handler-graph";

const ROOT = path.resolve(import.meta.dir, "..");
const source = readFileSync(
  path.join(ROOT, "src/modules/_shared/tenant-route.ts"),
  "utf8"
);

describe("defineTenantRoute charges after authorization and before the handler", () => {
  const body = source.slice(
    source.indexOf("export function defineTenantRoute<")
  );
  const allowed = body.indexOf("const auth = selectAnyAllowed(results)");
  const denied = body.indexOf("return auth.denied");
  const charge = body.indexOf("chargeFactoryRouteRateLimit(");
  const held = body.indexOf("return heldPrepareRefusal;", charge);
  const handler = body.indexOf("return config.handler({");

  test("a denied request returns before the charge (it never consumes budget)", () => {
    expect(denied).toBeGreaterThan(allowed);
    expect(charge).toBeGreaterThan(denied);
  });

  test("the charge precedes the handler and the idempotency work inside it", () => {
    expect(charge).toBeLessThan(handler);
    expect(held).toBeGreaterThan(charge);
  });

  test("the second pass of outside work does not charge again", () => {
    expect(body.slice(charge - 200, charge)).toContain("proof === undefined");
  });

  test("the principal is never the token or its hash", () => {
    const call = body.slice(charge, charge + 900);
    expect(call).not.toContain('principal: { kind: "user", id: tokenHash');
    // The principal comes from the ALLOWED decision through the one shared
    // mapping (`principalFromAuth`, also used by `checkRouteRateLimit`), which
    // is pinned below in route-rate-limit.test.ts to key on the tenant user id.
    expect(call).toContain("principalFromAuth(auth)");
  });
});

test("the two charging factories carry the step and the rateLimit config type", () => {
  // defineTenantRoute and defineSelfServiceTenantRoute charge. The
  // client-credential factory has no authenticated principal and does not (ADR-0193 section 5).
  expect(source.match(/chargeFactoryRouteRateLimit\(/g)?.length).toBe(2);
  expect(source.match(/rateLimit\?: RouteRateLimitConfig;/g)?.length).toBe(2);
});

test("the walker treats the factory as a boundary, not as a limiter helper", () => {
  const handler = discoverRouteHandlers(ROOT).find(
    (h) =>
      h.method === "POST" &&
      reaches(FACTORY_CHARGED, h.file, "POST") &&
      !reaches(RATE_LIMITED, h.file, "POST")
  );
  expect(handler).toBeDefined();
});

describe("the enforce fence is kept honest by the real contract", () => {
  test("FACTORY_LIMITED_OPERATIONS_WITHOUT_429 equals the real count (both directions)", () => {
    const bundle = parse(
      readFileSync(
        path.join(ROOT, "openapi/awcms-public-api.openapi.yaml"),
        "utf8"
      )
    ) as any;
    const missing: string[] = [];

    for (const h of discoverRouteHandlers(ROOT)) {
      const op = bundle.paths?.[h.template]?.[h.method.toLowerCase()];
      if (!op) continue;
      // Helper-limited operations are held by the whole-bundle sweep; this
      // counts every operation a limiter (helper or factory) can refuse.
      if (
        reaches(FACTORY_RATE_LIMITED, h.file, h.method) &&
        !op.responses?.["429"]
      ) {
        missing.push(h.key);
      }
    }

    // Step 3 declared every 429, so the committed constant is zero and the
    // list of offenders is what a failure prints. Never raise the constant to pass.
    expect(missing).toEqual([]);
    expect(FACTORY_LIMITED_OPERATIONS_WITHOUT_429).toBe(missing.length);
  }, 60_000);

  test("a factory route that also calls a limiter helper still satisfies RATE_LIMITED", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "walker-"));
    const file = path.join(dir, "route.ts");
    writeFileSync(
      file,
      [
        'import { defineTenantRoute } from "../../_shared/tenant-route";',
        "export const POST = defineTenantRoute({",
        "  handler: async () => { await checkSharedRateLimit('k', {}); return new Response(); }",
        "});",
        "export const PUT = defineTenantRoute({ handler: async () => new Response() });"
      ].join("\n")
    );
    expect(reaches(RATE_LIMITED, file, "POST")).toBe(true);
    expect(reaches(RATE_LIMITED, file, "PUT")).toBe(false);
    expect(reaches(FACTORY_RATE_LIMITED, file, "PUT")).toBe(true);
    expect(reaches(FACTORY_CHARGED, file, "PUT")).toBe(true);
  });
});

describe("the factory-call pattern cannot under-match", () => {
  test("every defineTenantRoute / defineSelfServiceTenantRoute call under src/pages/api is recognized, whatever its generic argument holds", () => {
    const missed: string[] = [];
    let seen = 0;

    for (const file of walkTs(path.join(ROOT, "src/pages/api"))) {
      const text = readFileSync(file, "utf8");

      if (!/define(?:SelfService)?TenantRoute/.test(text)) continue;

      const tokens = lex(text);

      if (!tokens) {
        missed.push(`${file}: could not be tokenized`);
        continue;
      }

      // Calls the LEXER sees (comments and strings skipped): the name followed
      // by `<` or `(`.
      let lexed = 0;

      tokens.forEach((token, i) => {
        const next = tokens[i + 1];

        if (
          token.type === "ident" &&
          /^define(?:SelfService)?TenantRoute$/.test(token.value) &&
          next?.type === "punct" &&
          (next.value === "<" || next.value === "(")
        ) {
          lexed += 1;
        }
      });

      // Calls the pattern sees, over the same comment-free text it is given.
      const matched = [
        ...stripComments(text).matchAll(
          new RegExp(FACTORY_RATE_LIMIT_CALL.source, "g")
        )
      ].length;

      seen += lexed;
      if (matched < lexed) {
        missed.push(
          `${path.relative(ROOT, file)}: ${lexed} call(s), pattern matches ${matched}`
        );
      }
    }

    expect(seen).toBeGreaterThan(300);
    expect(missed).toEqual([]);
  });

  test("a generic holding a call, a nested generic, an arrow or a comment still matches", () => {
    for (const head of [
      "defineTenantRoute<{ v: ReturnType<typeof f> }>(",
      "defineTenantRoute<Record<string, never>>(",
      "defineTenantRoute<() => void>(",
      "defineSelfServiceTenantRoute<{ a: 1 /* (Issue #1) */ }>(",
      "defineTenantRoute (",
      "defineTenantRoute("
    ]) {
      expect(FACTORY_RATE_LIMIT_CALL.test(head)).toBe(true);
    }
  });
});
