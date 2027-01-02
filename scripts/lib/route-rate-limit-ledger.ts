/**
 * The committed ledger of routes that opt out of, or override, the default
 * per-principal route rate limit (ADR-0193 section 7, migration step 2).
 *
 * It is checked by `bun run api:tenant-route:check` in BOTH directions, the same
 * one-directional shape as the `withTenant` allowlist next to it:
 *
 * - a route that declares `rateLimit: { optOut }` or a `max` override and is
 *   NOT listed here fails (a new opt-out is a diff to this file, visible in
 *   review);
 * - an entry whose route no longer declares it, or whose reason text no longer
 *   matches the route's, fails (delete or update the line).
 *
 * The reason is repeated here on purpose: changing it in the route is then a
 * second diff in a reviewed file. A reason is not a host for "later": a
 * deferral belongs in the ADR-0193 migration table with an issue number.
 *
 * The key is `<repo-relative file>#<exported handler name>`.
 */
export type RouteRateLimitLedgerEntry = {
  kind: "optOut" | "override";
  reason: string;
};

export const ROUTE_RATE_LIMIT_LEDGER: Readonly<
  Record<string, RouteRateLimitLedgerEntry>
> = {
  "src/pages/api/v1/auth/sessions/[id].ts#DELETE": {
    kind: "optOut",
    reason:
      "Security-restoring action that must work during an incident: the principal key is the identity, shared by the victim and an attacker holding a stolen session, so a per-identity write budget would let the attacker lock the victim out of ending the attacker's session; the route stays behind session authentication."
  },
  "src/pages/api/v1/auth/sessions/end-everywhere.ts#POST": {
    kind: "optOut",
    reason:
      "Security-restoring action that must work during an incident: the principal key is the identity, shared by the victim and an attacker holding a stolen session, so a per-identity write budget would let the attacker lock the victim out of ending the attacker's session; the route stays behind session authentication."
  },
  "src/pages/api/v1/auth/sessions/revoke-all.ts#POST": {
    kind: "optOut",
    reason:
      "Security-restoring action that must work during an incident: the principal key is the identity, shared by the victim and an attacker holding a stolen session, so a per-identity write budget would let the attacker lock the victim out of ending the attacker's session; the route stays behind session authentication."
  },
  "src/pages/api/v1/auth/session-handoff/redeem.ts#POST": {
    kind: "optOut",
    reason:
      "Client-credential redemption has no authenticated principal when a default limiter would charge, so a per-principal key does not exist; the route is an authentication surface that owns its own per-IP limiter (checkSharedRateLimit, handoff-redeem) and the code is single-use."
  }
};

/**
 * Hand-rolled routes that are high-risk, cannot move onto a route factory yet,
 * and therefore call `checkRouteRateLimit` explicitly (ADR-0193 migration plan
 * step 4). Checked by `bun run api:tenant-route:check` in BOTH directions: a
 * route that calls the helper and is not listed fails, and an entry whose route
 * no longer calls it fails (delete the line when the route migrates to a
 * factory). Each entry names the issue that tracks the migration.
 *
 * The key is `<repo-relative file>#<exported handler name>`.
 */
export const ROUTE_RATE_LIMIT_HELPER_LEDGER: Readonly<
  Record<string, { issue: number; reason: string }>
> = {
  "src/pages/api/v1/reports/exports/trigger.ts#POST": {
    issue: 1993,
    reason:
      "The export file is written outside any database transaction, between two separate tenant transactions (pre-check, then audit and idempotency save), a shape defineTenantRoute does not express; the helper charges the same costly_write budget inside the first transaction, after the permission decision and before the idempotency lookup."
  },
  "src/pages/api/v1/workflows/tasks/[id]/decisions.ts#POST": {
    issue: 1993,
    reason:
      "The guard reads the task row inside the tenant transaction before it decides (the self-approval denial needs the requester id), which defineTenantRoute does not express; the helper charges the write budget after the permission decision and before the idempotency lookup."
  },
  "src/pages/api/v1/workflows/tasks/[id]/force-decision.ts#POST": {
    issue: 1993,
    reason:
      "The guard reads the task row inside the tenant transaction before it decides (the self-approval denial needs the requester id), which defineTenantRoute does not express; the helper charges the sensitive_write budget after the permission decision and before the idempotency lookup."
  },
  "src/pages/api/v1/domain-events/consumers/[name]/pause.ts#POST": {
    issue: 1993,
    reason:
      "The guard is authorizeOutboxReader, which fuses the permission decision with the refusal of a business-scope-confined caller (ADR-0183), which defineTenantRoute does not express; the helper charges the write budget after that guard allowed and before any idempotency lookup."
  },
  "src/pages/api/v1/domain-events/consumers/[name]/resume.ts#POST": {
    issue: 1993,
    reason:
      "The guard is authorizeOutboxReader, which fuses the permission decision with the refusal of a business-scope-confined caller (ADR-0183), which defineTenantRoute does not express; the helper charges the write budget after that guard allowed and before any idempotency lookup."
  },
  "src/pages/api/v1/domain-events/deliveries/[id]/replay.ts#POST": {
    issue: 1993,
    reason:
      "The guard is authorizeOutboxReader, which fuses the permission decision with the refusal of a business-scope-confined caller (ADR-0183), which defineTenantRoute does not express; the helper charges the write budget after that guard allowed and before any idempotency lookup."
  },
  "src/pages/api/v1/tenant/domains/[id]/verify.ts#POST": {
    issue: 1993,
    reason:
      "The DNS lookup runs outside any database transaction, between two separate tenant transactions, a shape defineTenantRoute does not express; the helper charges the write budget inside the first transaction, after the permission decision and before the idempotency lookup. The route keeps its own per-principal limit on DNS lookups."
  }
};
