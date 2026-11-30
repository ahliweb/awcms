/**
 * Session-free body endpoints derived from the module OpenAPI fragments
 * (Issue #1468, epic #1356).
 *
 * A fragment operation opts in with BOTH `security: []` and
 * `x-awcms-session-free: "<reason>"` (the reason is the entry's `reason`). The
 * middleware cannot read YAML at runtime, so `bun run api:session-free:generate`
 * turns the declarations into `src/lib/security/session-free-derived.generated.ts`
 * and `api:session-free:check` fails when that file is not exactly what the
 * fragments produce (so a hand edit to the generated file is red).
 *
 * Pure: the fragments and the central approval list are injected so a test can
 * plant a bad declaration.
 *
 * ## The central ceiling (owner decision K10; security-reviewed)
 *
 * A fragment can only ADD a session-free endpoint, never widen one, and only if
 * ALL of these hold; any failure is a problem and the entry is NOT derived:
 *
 * 1. the operation carries `security: []` AND the explicit
 *    `x-awcms-session-free` marker (a bare `security: []` derives nothing);
 * 2. the operationId is on the central `ALLOWED_PUBLIC_OPERATIONS` list (the
 *    reviewed approval of "this operation may be public" stays central);
 * 3. the method carries a body (POST/PUT/PATCH/DELETE) and the reason is a
 *    substantive sentence;
 * 4. the path is under `/api/v1/`, made of literal lowercase segments and single
 *    `{param}` segments only (no wildcard, no empty segment, no traversal) and
 *    is outside the central forbidden prefixes (authentication, setup, node
 *    sync, OMES worker, admin and governance namespaces);
 * 5. the fragment is not one of the central-only fragments (`foundation`,
 *    `identity-access`, `tenant-admin`, `sync-storage`, `omes-control`,
 *    `module-management`) whose session-free entries stay on the central list;
 * 6. method+path (parameter names normalised) is unique across fragments and
 *    does not duplicate a central entry (the central list is passed in).
 *
 * The non-public session-free entries (HMAC, machine credential, enrolment
 * token, retired) and the `/api/v1/auth`, `/setup`, `/sync`, `/omes` entries
 * stay on the central list by construction: they carry no `security: []`.
 */
export type SessionFreeDerived = {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  pattern: string;
  reason: string;
};

export type FragmentDoc = {
  /** Fragment stem, e.g. `comments` for `comments.openapi.yaml`. */
  fragment: string;
  paths?: Record<string, Record<string, unknown>>;
};

export const SESSION_FREE_MARKER = "x-awcms-session-free";
export const MIN_SESSION_FREE_REASON = 30;

/** Fragments whose session-free entries stay central, never derived. */
export const CENTRAL_ONLY_FRAGMENTS: readonly string[] = [
  "foundation",
  "identity-access",
  "tenant-admin",
  "sync-storage",
  "omes-control",
  "module-management"
];

/** Namespaces a fragment can never make session-free. */
export const FORBIDDEN_PATH_PREFIXES: readonly string[] = [
  "/api/v1/auth",
  "/api/v1/setup",
  "/api/v1/sync",
  "/api/v1/omes",
  "/api/v1/admin",
  "/api/v1/access",
  "/api/v1/identity",
  "/api/v1/tenants",
  "/api/v1/modules",
  "/api/v1/audit",
  "/api/v1/logs",
  "/api/v1/security"
];

const BODY_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const SEGMENT = /^(?:[a-z0-9][a-z0-9-]*|\{[A-Za-z][A-Za-z0-9]*\})$/;

function toPattern(path: string): string {
  return path.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, ":$1");
}

function normalisedKey(method: string, pattern: string): string {
  return `${method} ${pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, ":_")}`;
}

function pathProblem(path: string): string | null {
  if (!path.startsWith("/api/v1/")) return "is not under /api/v1/";

  const forbidden = FORBIDDEN_PATH_PREFIXES.find(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );

  if (forbidden) return `is under the central forbidden prefix ${forbidden}`;

  for (const segment of path.slice(1).split("/")) {
    if (!SEGMENT.test(segment)) {
      return `has a segment "${segment}" that is not a literal or a single {param}`;
    }
  }

  return null;
}

export function deriveSessionFreeEndpoints(
  fragments: readonly FragmentDoc[],
  allowedPublicOperations: ReadonlySet<string>,
  centralKeys: ReadonlySet<string> = new Set()
): { entries: SessionFreeDerived[]; problems: string[] } {
  const entries: SessionFreeDerived[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const doc of [...fragments].sort((a, b) =>
    a.fragment.localeCompare(b.fragment)
  )) {
    for (const [path, operations] of Object.entries(doc.paths ?? {})) {
      for (const method of BODY_METHODS) {
        const operation = operations[method.toLowerCase()] as
          Record<string, unknown> | undefined;

        if (!operation || !(SESSION_FREE_MARKER in operation)) continue;

        const where = `${doc.fragment}: ${method} ${path} (${SESSION_FREE_MARKER})`;
        const fail = (message: string): void => {
          problems.push(`${where} ${message}`);
        };
        const reason = operation[SESSION_FREE_MARKER];

        if (CENTRAL_ONLY_FRAGMENTS.includes(doc.fragment)) {
          fail(
            `is in a central-only fragment; its session-free entries stay in SESSION_FREE_BODY_ENDPOINTS.`
          );
          continue;
        }

        if (
          !Array.isArray(operation.security) ||
          operation.security.length !== 0
        ) {
          fail("requires `security: []` on the same operation.");
          continue;
        }

        const operationId = operation.operationId;

        if (
          typeof operationId !== "string" ||
          !allowedPublicOperations.has(operationId)
        ) {
          fail(
            `operationId "${String(operationId)}" is not on the central ALLOWED_PUBLIC_OPERATIONS list.`
          );
          continue;
        }

        if (
          typeof reason !== "string" ||
          reason.trim().length < MIN_SESSION_FREE_REASON
        ) {
          fail(
            `needs a reason string of at least ${MIN_SESSION_FREE_REASON} characters.`
          );
          continue;
        }

        const bad = pathProblem(path);

        if (bad) {
          fail(`path ${bad}.`);
          continue;
        }

        const pattern = toPattern(path);
        const key = normalisedKey(method, pattern);

        if (centralKeys.has(key)) {
          fail("duplicates a central SESSION_FREE_BODY_ENDPOINTS entry.");
          continue;
        }

        if (seen.has(key)) {
          fail("is declared by more than one fragment operation.");
          continue;
        }

        seen.add(key);
        entries.push({ method, pattern, reason });
      }
    }
  }

  entries.sort((a, b) =>
    `${a.pattern} ${a.method}`.localeCompare(`${b.pattern} ${b.method}`)
  );

  return { entries, problems };
}

export const GENERATED_PATH =
  "src/lib/security/session-free-derived.generated.ts";

export function renderGenerated(
  entries: readonly SessionFreeDerived[]
): string {
  const rows = entries
    .map(
      (entry) =>
        `  {\n    method: ${JSON.stringify(entry.method)},\n    pattern: ${JSON.stringify(entry.pattern)},\n    reason: ${JSON.stringify(entry.reason)}\n  }`
    )
    .join(",\n");

  return `// GENERATED FILE -- do not edit by hand.
//
// Produced by \`bun run api:session-free:generate\` (Issue #1468) from the
// \`${SESSION_FREE_MARKER}\` operations in openapi/modules/*.openapi.yaml, under
// the central ceiling in scripts/lib/session-free-derive.ts. \`bun run
// api:session-free:check\` fails when this file is not exactly what the
// fragments produce, so a hand edit (or a stale file) is red.
import type { SessionFreeBodyEndpoint } from "./api-body-auth-boundary";

export const DERIVED_SESSION_FREE_BODY_ENDPOINTS: readonly SessionFreeBodyEndpoint[] =
  [
${rows}
  ];
`;
}
