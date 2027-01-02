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
 * 2. the operationId is on the central `ALLOWED_PUBLIC_OPERATIONS` list AND the
 *    central `SESSION_FREE_APPROVED_OPERATIONS` map binds that operationId to the
 *    exact `METHOD /api/v1/path` (so the path itself is visible in a central
 *    file and a re-pointed operation is refused);
 * 3. the method carries a body (POST/PUT/PATCH/DELETE) and the reason is a
 *    substantive sentence;
 * 4. the FIRST segment after `/api/v1/` is a literal on the central allow-list of
 *    public namespaces (`SESSION_FREE_NAMESPACES`); the rest are literal
 *    lowercase segments or single `{param}` segments (no wildcard, empty segment
 *    or traversal); the forbidden prefixes stay as a second layer;
 * 5. only the fragments on the central `SESSION_FREE_FRAGMENTS` allow-list can
 *    derive anything (every other fragment, including all central-only ones,
 *    cannot); the pattern must have its OWN route and must not overlap ANY other
 *    route template (a `{param}` cannot swallow a sensitive neighbour);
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

/**
 * The ONLY fragments that may derive a session-free endpoint (an allow-list, so
 * a new or sensitive fragment derives nothing until a reviewer adds it here).
 */
export const SESSION_FREE_FRAGMENTS: readonly string[] = [
  "comments",
  "newsletter",
  "visitor-analytics",
  "website-engagement",
  "telegram-delivery",
  "telegram-engagement",
  "email",
  "whatsapp-delivery"
];

/** The public namespaces (first segment after /api/v1/) a derived path may live in. */
export const SESSION_FREE_NAMESPACES: readonly string[] = [
  "comments",
  "newsletter",
  "analytics",
  "website-engagement",
  "telegram",
  "telegram-engagement",
  "email",
  "whatsapp"
];

/**
 * Central approval, bound to the exact `METHOD path` the operation may be
 * session-free on. Adding an entry here is the reviewed act; the fragment alone
 * cannot do it.
 */
export const SESSION_FREE_APPROVED_OPERATIONS: Readonly<
  Record<string, string>
> = {
  submitPublicComment: "POST /api/v1/comments",
  editPublicComment: "PATCH /api/v1/comments/{id}",
  submitPublicCommentReply: "POST /api/v1/comments/{id}/replies",
  reportPublicComment: "POST /api/v1/comments/{id}/report",
  requestPublicCommentDeletion: "POST /api/v1/comments/{id}/delete-request",
  confirmCommentReplySubscription:
    "POST /api/v1/comments/subscriptions/confirm",
  unsubscribeCommentReplySubscription:
    "POST /api/v1/comments/subscriptions/unsubscribe",
  emailReceiveMailketingWebhook:
    "POST /api/v1/email/webhooks/mailketing/{token}",
  newsletterSubscribe: "POST /api/v1/newsletter/subscribe",
  newsletterConfirm: "POST /api/v1/newsletter/confirm",
  newsletterUnsubscribe: "POST /api/v1/newsletter/unsubscribe",
  receiveTelegramWebhook: "POST /api/v1/telegram/webhook",
  telegramEngagementWebhook:
    "POST /api/v1/telegram-engagement/webhooks/{callbackToken}",
  analyticsCollect: "POST /api/v1/analytics/collect",
  websiteEngagementSubmit: "POST /api/v1/website-engagement/submissions",
  receiveWhatsappMetaWebhook: "POST /api/v1/whatsapp/webhooks/meta/{token}"
};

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

  const segments = path.slice(1).split("/");
  const namespace = segments[2];

  if (namespace === undefined || !SESSION_FREE_NAMESPACES.includes(namespace)) {
    return `has a first segment "${String(namespace)}" outside the central public namespaces`;
  }

  for (const segment of segments) {
    if (!SEGMENT.test(segment)) {
      return `has a segment "${segment}" that is not a literal or a single {param}`;
    }
  }

  return null;
}

export type DeriveOptions = {
  approvals?: Readonly<Record<string, string>>;
  fragmentAllowList?: readonly string[];
  /** Every API route template, `:name` or `{name}` for a parameter segment. */
  routeTemplates?: readonly string[];
};

function normaliseTemplate(template: string): string {
  return template
    .replace(/\{[^}]+\}/g, ":_")
    .replace(/:[A-Za-z][A-Za-z0-9_]*/g, ":_");
}

const isParam = (segment: string): boolean =>
  segment.startsWith(":") || segment.startsWith("{");

/** Can one concrete path match BOTH templates? */
export function templatesOverlap(a: string, b: string): boolean {
  const left = a.split("/");
  const right = b.split("/");

  return (
    left.length === right.length &&
    left.every(
      (segment, index) =>
        segment === right[index] ||
        isParam(segment) ||
        isParam(right[index] ?? "")
    )
  );
}

export function deriveSessionFreeEndpoints(
  fragments: readonly FragmentDoc[],
  allowedPublicOperations: ReadonlySet<string>,
  centralKeys: ReadonlySet<string> = new Set(),
  options: DeriveOptions = {}
): { entries: SessionFreeDerived[]; problems: string[] } {
  const approvals = options.approvals ?? SESSION_FREE_APPROVED_OPERATIONS;
  const fragmentAllowList = options.fragmentAllowList ?? SESSION_FREE_FRAGMENTS;
  const routes = options.routeTemplates ?? [];

  // Fail closed (Issue #1750): a PROVIDED but empty route list means route
  // discovery found nothing (routes moved, wrong extension or directory); the
  // own-route and swallow guards below would silently approve everything.
  // `routeTemplates` left out entirely is the pure-unit path with no route tree.
  if (options.routeTemplates !== undefined && routes.length === 0) {
    throw new Error(
      "route discovery returned no route templates; refusing to derive session-free endpoints (the own-route and swallow guards need the real route tree)."
    );
  }
  const entries: SessionFreeDerived[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const doc of [...fragments].sort((a, b) =>
    a.fragment.localeCompare(b.fragment)
  )) {
    for (const [path, operations] of Object.entries(doc.paths ?? {})) {
      for (const lower of Object.keys(operations)) {
        const operation = operations[lower] as
          Record<string, unknown> | undefined;

        if (
          operation &&
          typeof operation === "object" &&
          SESSION_FREE_MARKER in operation &&
          !(BODY_METHODS as readonly string[]).includes(lower.toUpperCase())
        ) {
          problems.push(
            `${doc.fragment}: ${lower.toUpperCase()} ${path} (${SESSION_FREE_MARKER}) is on a method that carries no body; the marker only applies to POST/PUT/PATCH/DELETE.`
          );
        }
      }

      for (const method of BODY_METHODS) {
        const operation = operations[method.toLowerCase()] as
          Record<string, unknown> | undefined;

        if (!operation || !(SESSION_FREE_MARKER in operation)) continue;

        const where = `${doc.fragment}: ${method} ${path} (${SESSION_FREE_MARKER})`;
        const fail = (message: string): void => {
          problems.push(`${where} ${message}`);
        };
        const reason = operation[SESSION_FREE_MARKER];

        if (!fragmentAllowList.includes(doc.fragment)) {
          fail(
            `is in a fragment that may not derive session-free endpoints (SESSION_FREE_FRAGMENTS is an allow-list); its entries stay in SESSION_FREE_BODY_ENDPOINTS.`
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

        if (approvals[String(operationId)] !== `${method} ${path}`) {
          fail(
            `is not approved for exactly "${method} ${path}" in SESSION_FREE_APPROVED_OPERATIONS (the central approval is bound to the method and path).`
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
        const normalised = pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, ":_");
        const own = routes.filter(
          (route) => normaliseTemplate(route) === normalised
        );
        const swallowed = routes.find(
          (route) => templatesOverlap(pattern, route) && !own.includes(route)
        );

        if (options.routeTemplates !== undefined && own.length === 0) {
          fail("has no route file of its own.");
          continue;
        }

        if (swallowed !== undefined) {
          fail(
            `would also exempt the different route "${swallowed}" (a {param} must not swallow another route).`
          );
          continue;
        }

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
