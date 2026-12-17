/**
 * route-handler-graph.ts -- what a route HANDLER does, found by following the
 * functions it names (Issue #1385 test, absorbed by Issue #1395, ADR-0167).
 *
 * The contract says "this operation is rate-limited" nowhere; the handler does
 * it by calling a limiter helper. So "is this operation rate-limited?" is a
 * question about code, and it is answered the way the #1385 test always did it:
 * per HANDLER (not a text search of the file), symbol by symbol, through the
 * call graph.
 *
 * For each exported `GET`/`POST`/`PUT`/`PATCH`/`DELETE` of a route file under
 * `src/pages/api/v1`, `reaches(pattern, file, "POST")` follows the body of that
 * declaration through every top-level function/constant it names (same file,
 * then the relative modules it imports) and asks whether any body on the way
 * matches `pattern`.
 *
 * ## Detection limits (recorded, not hidden)
 *
 * The analysis is static and textual. It therefore does NOT see:
 *
 * - a limiter applied OUTSIDE a handler's call graph: middleware, an Astro
 *   integration, an edge/proxy rule (today `src/middleware.ts` applies none);
 * - an import through a path alias or a bare specifier (only `./` and `../`
 *   imports are followed), a `export * from` re-export, or a dynamic
 *   `import()`;
 * - a limiter reached through a class method or an object-literal method (only
 *   top-level `function` and `const|let|var` declarations are symbols);
 * - a limiter under a name that is not in `RATE_LIMIT_HELPER` -- a NEW limiter
 *   helper must be added to that pattern, and the test that follows it
 *   (`tests/api-contract-policy.test.ts`) pins the three known names against
 *   the real implementations so a rename cannot go unnoticed;
 * - a limiter that sits on a branch never taken: it is "reachable", which is
 *   the conservative answer for "must declare 429".
 *
 * Direction of the errors: an undetected limiter makes the 429 rule PASS (a
 * missed requirement); a detected-but-unreachable one makes it demand a 429 the
 * handler may not send (an extra requirement). The first is the limit to keep
 * in mind; the gate compensates by failing CLOSED when it cannot find the
 * handler at all (see `api-contract-policy.ts`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { stripComments } from "./source-text";

export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** The rate-limit helpers a handler calls. See the limits above. */
export const RATE_LIMIT_HELPER =
  /\b(checkRateLimit|checkSharedRateLimit|checkAuthRateLimit|checkRouteRateLimit)\(/;

export interface BodyPattern {
  test(body: string): boolean;
  source: string;
}

type Decl = { name: string; body: string };
type Parsed = {
  decls: Map<string, string>;
  imports: Map<string, { file: string; name: string }>;
};

export function repoRoot(): string {
  return path.resolve(import.meta.dir, "../..");
}

export function routesDir(root = repoRoot()): string {
  return path.join(root, "src/pages/api/v1");
}

export function walkTs(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory()
      ? walkTs(full)
      : full.endsWith(".ts")
        ? [full]
        : [];
  });
}

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const parsedCache = new Map<string, Parsed>();

export function parseFile(file: string): Parsed {
  const cached = parsedCache.get(file);
  if (cached) return cached;
  const source = stripComments(readFileSync(file, "utf8"));
  const decls = new Map<string, string>();
  const starts: Array<{ name: string; index: number }> = [];
  const declRe =
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let|var)\s+(\w+))/gm;
  for (const m of source.matchAll(declRe)) {
    starts.push({ name: (m[1] ?? m[2])!, index: m.index! });
  }
  const list: Decl[] = starts.map((s, i) => ({
    name: s.name,
    body: source.slice(s.index, starts[i + 1]?.index ?? source.length)
  }));
  for (const d of list) decls.set(d.name, d.body);

  const imports = new Map<string, { file: string; name: string }>();
  for (const m of source.matchAll(
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g
  )) {
    const resolved = resolveImport(file, m[2]!);
    if (!resolved) continue;
    for (const part of m[1]!.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "");
      if (!cleaned) continue;
      const [exported, local] = cleaned.split(/\s+as\s+/);
      imports.set((local ?? exported)!.trim(), {
        file: resolved,
        name: exported!.trim()
      });
    }
  }
  const parsed = { decls, imports };
  parsedCache.set(file, parsed);
  return parsed;
}

/*
 * Top-level answers, memoised per (pattern, file, name) (#1719). The walk is
 * deterministic for a given start, and callers ask the same question of the
 * same handler more than once, so without this the second walk repeats ~100
 * call-graph traversals and the test crossed bun's 5 s default on slow CI
 * hosts. Only the TOP-LEVEL call is cached: recursive calls share a `seen` set
 * that makes their `false` answers path-dependent, so caching those would be
 * unsound.
 */
const reachesCache = new Map<string, boolean>();

/** Does the call graph of `name` (declared in `file`) reach a body matching `pattern`? */
export function reaches(
  pattern: BodyPattern,
  file: string,
  name: string,
  seen?: Set<string>
): boolean {
  if (seen === undefined) {
    const key = `${pattern.source}|${file}|${name}`;
    let answer = reachesCache.get(key);

    if (answer === undefined) {
      answer = walkReaches(pattern, file, name, new Set<string>());
      reachesCache.set(key, answer);
    }

    return answer;
  }

  return walkReaches(pattern, file, name, seen);
}

/**
 * The route factories and their limiter are a BOUNDARY, not part of a
 * handler's call graph (ADR-0193). Following a route's `defineTenantRoute`
 * import into `tenant-route.ts` would reach `route-rate-limit.ts` and its
 * `checkSharedRateLimit(` call, making EVERY factory route "rate limited" for
 * the whole-bundle 429 sweep. Whether a factory route limits is answered by
 * `FACTORY_RATE_LIMITED` from the factory call and the method, not by walking
 * the factory.
 */
function isFactoryBoundary(file: string): boolean {
  return /[\\/]_shared[\\/](?:tenant-route|route-rate-limit)\.ts$/.test(file);
}

function walkReaches(
  pattern: BodyPattern,
  file: string,
  name: string,
  seen: Set<string>
): boolean {
  const key = `${pattern.source}|${file}|${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  const { decls, imports } = parseFile(file);
  const body = decls.get(name);
  if (body === undefined) return false;
  if (pattern.test(body)) return true;
  for (const token of new Set(body.match(/[A-Za-z_$][\w$]*/g) ?? [])) {
    if (token === name) continue;
    if (decls.has(token) && reaches(pattern, file, token, seen)) return true;
    const imported = imports.get(token);
    if (imported && isFactoryBoundary(imported.file)) continue;
    if (imported && reaches(pattern, imported.file, imported.name, seen)) {
      return true;
    }
  }
  return false;
}

export function routeTemplate(file: string, root = repoRoot()): string {
  return (
    "/api/v1/" +
    path
      .relative(routesDir(root), file)
      .replace(/\.ts$/, "")
      .replace(/\/index$/, "")
      .replace(/\[([^\]]+)\]/g, "{$1}")
  );
}

/**
 * ADR-0193: the two charging route factories carry a default per-principal
 * limiter, so a handler built by one of them can answer `429` without naming a
 * helper.
 *
 * Step 1 shipped the limiter in `report` mode and, by owner decision
 * (2026-12-17), deferred the `429` declarations to step 3 behind a fence on
 * `ROUTE_RATE_LIMIT_MODE=enforce`. Step 3 declared them, so
 * `FACTORY_RATE_LIMITED` (a helper OR a charging factory) is now the pattern
 * that DECIDES a `429` requirement: the whole-bundle sweep
 * (`tests/openapi-rate-limit-and-idempotency-declared.test.ts`),
 * `api:contract:policy:check` (`scripts/api-contract-policy.ts`) and the count
 * behind `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` all use it. The helper-only
 * `RATE_LIMITED` remains for the questions that are about a helper (the
 * handler's own `Retry-After`).
 *
 * `FACTORY_CHARGED` is the factory half alone: a declaration that calls a
 * charging factory (`defineClientCredentialTenantRoute` does not charge)
 * unless that declaration is a `GET`/`HEAD` with no declared class, or opts
 * out. A declaration under another name (`const handler = defineTenantRoute(...)`,
 * exported as `GET`) cannot be told by method here and counts as limited; that
 * over-requirement is the conservative direction named in the limits above.
 */
export const FACTORY_RATE_LIMIT_CALL =
  /\bdefine(?:SelfService)?TenantRoute(?:<[^>(]*>)?\(/;

export const FACTORY_CHARGED: BodyPattern = {
  test: (body) => {
    if (!FACTORY_RATE_LIMIT_CALL.test(body)) return false;
    if (/\brateLimit\s*:\s*\{\s*optOut\s*:/.test(body)) return false;

    const head = /^(?:export\s+)?(?:const|let|var)\s+(\w+)/.exec(body);
    const unlimitedMethod = head && /^(GET|HEAD)$/.test(head[1]!);

    return (
      !unlimitedMethod || /\brateLimit\s*:\s*\{[^}]*\bclass\s*:/.test(body)
    );
  },
  source: "factory-charged"
};

export const FACTORY_RATE_LIMITED: BodyPattern = {
  test: (body) => RATE_LIMIT_HELPER.test(body) || FACTORY_CHARGED.test(body),
  source: `factory|${RATE_LIMIT_HELPER.source}`
};

/**
 * A route that declares `rateLimit: { class: "costly_write" }` (on a factory or
 * on an explicit `checkRouteRateLimit` call, ADR-0193 step 4) fails CLOSED when
 * the shared limiter is unreachable (`503 RATE_LIMIT_UNAVAILABLE`, ADR-0193
 * section 6), so its operation must declare `503`.
 */
export const FACTORY_COSTLY_WRITE: BodyPattern = {
  test: (body) =>
    (FACTORY_CHARGED.test(body) || /\bcheckRouteRateLimit\(/.test(body)) &&
    /\brateLimit\s*:\s*\{[^}]*\bclass\s*:\s*["']costly_write["']/.test(body),
  source: "factory-costly-write"
};

/** The `limiter` pattern in the shape `reaches` takes. */
export const RATE_LIMITED: BodyPattern = {
  test: (body) => RATE_LIMIT_HELPER.test(body),
  source: RATE_LIMIT_HELPER.source
};

export interface RouteHandler {
  /** `METHOD /api/v1/...` */
  key: string;
  method: (typeof ROUTE_METHODS)[number];
  template: string;
  file: string;
}

/**
 * Every exported method handler of every route file, keyed by the OpenAPI path
 * template its file location implies. A handler with no operation in the
 * contract is still listed; the caller decides what to do with it.
 */
export function discoverRouteHandlers(root = repoRoot()): RouteHandler[] {
  const out: RouteHandler[] = [];
  for (const file of walkTs(routesDir(root))) {
    const template = routeTemplate(file, root);
    const { decls } = parseFile(file);
    for (const method of ROUTE_METHODS) {
      if (decls.has(method)) {
        out.push({ key: `${method} ${template}`, method, template, file });
      }
    }
  }
  return out;
}
