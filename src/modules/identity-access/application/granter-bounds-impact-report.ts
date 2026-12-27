/**
 * The impact report of ADR-0191 step 4: what would break for a tenant when
 * `IDENTITY_ACCESS_GRANTER_BOUND_MODE` moves from `report` to `enforce`,
 * computed BEFORE it is switched. Read-only: it issues no INSERT, UPDATE or
 * DELETE and takes no row lock. It follows the shape of the ADR-0181 scope
 * impact report (one tenant per run, counts, a deliberate upper bound).
 *
 * ## What it answers
 *
 *   1. Assigners whose recent grants exceed their holdings: the
 *      `grant_bound_would_refuse` audit rows of the window, grouped by acting
 *      person (a masked id, never the full one) with the attempt count, the
 *      grant paths and the largest number of keys over the bound.
 *   2. Pending artifacts (ADR-0191 amendment 1, decision B): still-pending
 *      invitations and unredeemed delegated grants whose named roles exceed
 *      their creator's CURRENT tenant-wide holdings. They are not re-checked
 *      when redeemed, so an operator revokes and reissues them BEFORE `enforce`.
 *      The arithmetic is the write path's own ({@link countKeysOverGranterBound}).
 *   3. Informational (ADR-0191 amendment 4): active business-scope assignments
 *      whose role exceeds what the person who GRANTED them holds now, judged at
 *      the assigned scope. `enforce` revokes nothing, so they do not change the
 *      verdict. Assignments that break the SCOPE rule are not listed.
 *   4. Informational (ADR-0191 amendment 5): how many people have a live
 *      confinement, how many of them have one that ends later than all their
 *      others (the one the rule protects), and how many people could end such a
 *      one under `enforce` (able to sign in, holding the revoke key
 *      tenant-wide, and not confined or a tenant-wide `owner`).
 *   5. A verdict: whether it is safe to switch to `enforce`.
 *
 * In `report` one business-scope request can break two rules and then has one
 * audit row per rule (`enforce` stops at the first); the scope rule's path is printed as `assign_business_scope(scope)`.
 *
 * Invitations are never moved to `expired`, and a resend renews the expiry
 * (bounded by the resender since ADR-0191 amendment 2, but an unbounded one
 * issued before `enforce` is still revivable), so EVERY `status = 'pending'`
 * invitation is listed whatever its `expires_at`, with the expired-but-
 * resendable ones counted separately. Delegated grants past their expiry are not
 * listed (redemption refuses them). Holdings are the creator's CURRENT ones
 * whatever the creator's own status: a creator with no grant left is flagged.
 *
 * ## What it deliberately does not do
 *
 * No permission key, no e-mail, no name: counts and masked ids only. It does
 * not re-evaluate every existing role grant, or the scope of an existing
 * assignment, so (1) reflects what was ATTEMPTED in the window; a tenant with
 * little recent grant activity should widen `--days`. Lists are capped; the
 * remainder is counted, not examined.
 */
import type {
  BusinessScopeHierarchyPort,
  BusinessScopeReference
} from "../../_shared/ports/business-scope-hierarchy-port";
import { tenantWidePermissionHolders } from "./auth-context";
import {
  countKeysOverGranterBound,
  type GranterHoldings,
  fetchTargetPermissions,
  resolveGranterBoundMode,
  REVOKE_SCOPE_KEY,
  SCOPE_BOUND_RULE,
  tenantWideOwners,
  type GranterBoundMode
} from "./granter-bounds";

type Sql = Bun.SQL;

export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 365;
/** Upper bound for the script's `--max` flag. */
export const MAX_EXAMINED_CEILING = 5_000;
/** At most this many pending artifacts are examined per kind; the rest are counted. */
export const MAX_EXAMINED_ARTIFACTS = 200;
/** At most this many assigners are listed. */
export const MAX_LISTED_ASSIGNERS = 100;

export type AuditRow = {
  actor: string | null;
  action: string;
  path: string | null;
  rule?: string | null;
  attempts: number;
  maxKeysOverBound: number;
  firstAt?: string | null;
};

export type AssignerImpact = {
  /** First 8 characters of the acting person's id: enough to search the audit trail. */
  assigner: string;
  attempts: number;
  maxKeysOverBound: number;
  paths: Record<string, number>;
};

export type PendingArtifactImpact = {
  /** Masked id of the invitation or delegated grant. */
  id: string;
  /** Masked id of the person who created it. */
  creator: string;
  roles: number;
  keysOverBound: number;
  /** True when the artifact is past `expires_at` (an invitation can still be resent). */
  expired: boolean;
};

export type PendingArtifactSection = {
  pending: number;
  /** Over-bound items, expired ones included. */
  overBound: number;
  /** Of `overBound`, how many are past their expiry (resendable invitations). */
  overBoundExpired: number;
  /** Pending artifacts beyond {@link MAX_EXAMINED_ARTIFACTS}: counted, not examined. */
  notExamined: number;
  items: PendingArtifactImpact[];
};

export type ScopeAssignmentImpact = {
  /** Masked id of the assignment. */
  id: string;
  /** Masked id of the person who granted it. */
  granter: string;
  scopeType: string;
  keysOverBound: number;
};

/** Informational: never part of the verdict. */
export type ScopeAssignmentSection = {
  /** Active, not-ended assignments that name a role. */
  withRole: number;
  overBound: number;
  /** Beyond the cap: counted, not examined. */
  notExamined: number;
  items: ScopeAssignmentImpact[];
};

/** Informational: never part of the verdict. */
export type LiveConfinementSection = {
  /** People with at least one live confinement. */
  people: number;
  /**
   * Of `people`, those with one that no other of theirs outlasts or equals: a
   * confined person may not end it. The others have two or more that end last
   * together.
   */
  withSoleLongest: number;
  /** People who may end such a one under `enforce`. */
  canEndLast: number;
};

export type GranterBoundsImpactReport = {
  tenantId: string;
  generatedAt: string;
  mode: GranterBoundMode;
  windowDays: number;
  recent: {
    wouldRefuseAttempts: number;
    assigners: number;
    /** Assigners beyond {@link MAX_LISTED_ASSIGNERS}, counted in `assigners` but not listed. */
    assignersNotListed: number;
    items: AssignerImpact[];
    /** Rows already refused in the window (`enforce` was on at some point): informational. */
    refusedAttempts: number;
    /** Earliest `grant_bound_would_refuse` in the window, or null: lets the operator confirm `report` mode covered the window. */
    earliestWouldRefuseAt: string | null;
  };
  pendingInvitations: PendingArtifactSection;
  unredeemedDelegatedGrants: PendingArtifactSection;
  activeScopeAssignments: ScopeAssignmentSection;
  liveConfinements: LiveConfinementSection;
  verdict: { ready: boolean; reasons: string[] };
};

export function maskId(id: string | null): string {
  return id === null ? "unknown" : id.slice(0, 8);
}

/** Groups the audit rows of the window by acting person. Pure. */
export function aggregateAuditRows(rows: readonly AuditRow[]): {
  wouldRefuseAttempts: number;
  refusedAttempts: number;
  earliestWouldRefuseAt: string | null;
  assigners: AssignerImpact[];
} {
  let earliestWouldRefuseAt: string | null = null;
  let refusedAttempts = 0;
  let wouldRefuseAttempts = 0;
  const byActor = new Map<string, AssignerImpact>();

  for (const row of rows) {
    if (row.action === "grant_bound_refused") {
      refusedAttempts += row.attempts;
      continue;
    }

    if (row.action !== "grant_bound_would_refuse") continue;

    wouldRefuseAttempts += row.attempts;

    if (
      row.firstAt != null &&
      (earliestWouldRefuseAt === null || row.firstAt < earliestWouldRefuseAt)
    ) {
      earliestWouldRefuseAt = row.firstAt;
    }

    const key = maskId(row.actor);
    const entry = byActor.get(key) ?? {
      assigner: key,
      attempts: 0,
      maxKeysOverBound: 0,
      paths: {}
    };

    entry.attempts += row.attempts;
    entry.maxKeysOverBound = Math.max(
      entry.maxKeysOverBound,
      row.maxKeysOverBound
    );

    const path =
      (row.path ?? "unknown") +
      (row.rule === SCOPE_BOUND_RULE ? "(scope)" : "");

    entry.paths[path] = (entry.paths[path] ?? 0) + row.attempts;
    byActor.set(key, entry);
  }

  const assigners = [...byActor.values()].sort(
    (a, b) => b.attempts - a.attempts || a.assigner.localeCompare(b.assigner)
  );

  return {
    wouldRefuseAttempts,
    refusedAttempts,
    earliestWouldRefuseAt,
    assigners
  };
}

/** Whether `enforce` is safe, and why not. Pure. */
export function buildVerdict(input: {
  mode: GranterBoundMode;
  wouldRefuseAttempts: number;
  pendingInvitationsOverBound: number;
  pendingInvitationsOverBoundExpired: number;
  delegatedGrantsOverBound: number;
  notExamined: number;
}): { ready: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (input.mode === "off") {
    reasons.push(
      "the switch is `off`: nothing was recorded, so the absence of attempts is not evidence; set `report` and wait before trusting this report"
    );
  }

  if (input.wouldRefuseAttempts > 0) {
    reasons.push(
      `${input.wouldRefuseAttempts} grant or revoke attempt(s) in the window would be refused: resolve with the assigners or widen their holdings`
    );
  }

  if (input.pendingInvitationsOverBound > 0) {
    reasons.push(
      `${input.pendingInvitationsOverBound} pending invitation(s) exceed their creator's holdings (${input.pendingInvitationsOverBoundExpired} of them expired but still resendable): revoke and reissue`
    );
  }

  if (input.delegatedGrantsOverBound > 0) {
    reasons.push(
      `${input.delegatedGrantsOverBound} unredeemed delegated grant(s) exceed their creator's holdings: revoke and reissue`
    );
  }

  if (input.notExamined > 0) {
    reasons.push(
      `${input.notExamined} pending artifact(s) were not examined (cap): clear the queue and rerun`
    );
  }

  return { ready: reasons.length === 0, reasons };
}

/** Human-readable output. Pure. */
export function formatReport(report: GranterBoundsImpactReport): string[] {
  const lines = [
    `identity-access:granter-bounds:report tenant=${report.tenantId} (dry run: nothing was changed)`,
    `  mode=${report.mode} (this script's environment: it must match the application's) windowDays=${report.windowDays} generatedAt=${report.generatedAt}`,
    `  earliestWouldRefuse=${report.recent.earliestWouldRefuseAt ?? "none"} (confirm report mode covered the window)`,
    `  recentWouldRefuse=${report.recent.wouldRefuseAttempts} assigners=${report.recent.assigners} alreadyRefused=${report.recent.refusedAttempts}`
  ];

  for (const item of report.recent.items) {
    lines.push(
      `    assigner=${item.assigner} attempts=${item.attempts} maxKeysOverBound=${item.maxKeysOverBound} paths=${Object.entries(
        item.paths
      )
        .map(([path, n]) => `${path}:${n}`)
        .join(",")}`
    );
  }

  if (report.recent.assignersNotListed > 0) {
    lines.push(
      `    (+${report.recent.assignersNotListed} assigner(s) not listed)`
    );
  }

  for (const [label, section] of [
    ["pendingInvitations", report.pendingInvitations],
    ["unredeemedDelegatedGrants", report.unredeemedDelegatedGrants]
  ] as const) {
    lines.push(
      `  ${label}: pending=${section.pending} overCreatorHoldings=${section.overBound} ofWhichExpired=${section.overBoundExpired} notExamined=${section.notExamined}`
    );

    for (const item of section.items) {
      lines.push(
        `    id=${item.id} creator=${item.creator} roles=${item.roles} keysOverBound=${item.keysOverBound}${item.expired ? " expired" : ""}`
      );
    }
  }

  const active = report.activeScopeAssignments;

  lines.push(
    `  activeScopeAssignments: withRole=${active.withRole} overGranterHoldings=${active.overBound} notExamined=${active.notExamined} (informational: enforce does not revoke them)`
  );

  for (const item of active.items) {
    lines.push(
      `    id=${item.id} granter=${item.granter} scopeType=${item.scopeType} keysOverBound=${item.keysOverBound}`
    );
  }

  const live = report.liveConfinements;

  lines.push(
    `  liveConfinements: people=${live.people} withSoleLongest=${live.withSoleLongest} canEndLast=${live.canEndLast} (informational: ${
      live.canEndLast > 0
        ? "under enforce only an owner, or somebody who is not confined, ends one that no other outlasts"
        : "NOBODY can end one that no other outlasts under enforce"
    })`
  );

  lines.push(
    "  Counts and masked ids only. Recent attempts reflect activity in the window, not every existing grant."
  );
  lines.push(
    report.verdict.ready
      ? "  VERDICT: no evidence of refusal in the window and no over-holdings pending artifact: enforce may be switched on."
      : "  VERDICT: not yet safe to switch to enforce."
  );

  for (const reason of report.verdict.reasons) lines.push(`    - ${reason}`);

  return lines;
}

async function evaluatePending(
  tx: Sql,
  tenantId: string,
  rows: ReadonlyArray<{
    id: string;
    creator: string;
    roleIds: string[];
    expired: boolean;
  }>,
  maxExamined: number = MAX_EXAMINED_ARTIFACTS
): Promise<PendingArtifactSection> {
  // Unexpired artifacts first, so the live risk is examined before the cap bites.
  const ordered = [...rows].sort(
    (a, b) => Number(a.expired) - Number(b.expired)
  );
  const examined = ordered.slice(0, maxExamined);
  const items: PendingArtifactImpact[] = [];
  const memo = new Map<string, GranterHoldings>();

  for (const row of examined) {
    const targets = await fetchTargetPermissions(
      tx,
      tenantId,
      row.roleIds,
      [],
      { lock: false }
    );
    const over = await countKeysOverGranterBound(
      tx,
      tenantId,
      row.creator,
      targets,
      memo
    );

    if (over > 0) {
      items.push({
        id: maskId(row.id),
        creator: maskId(row.creator),
        roles: row.roleIds.length,
        keysOverBound: over,
        expired: row.expired
      });
    }
  }

  return {
    pending: rows.length,
    overBound: items.length,
    overBoundExpired: items.filter((item) => item.expired).length,
    notExamined: Math.max(0, rows.length - examined.length),
    items
  };
}

/**
 * Active scope assignments against their granter's current bound at that scope.
 * Without a hierarchy port, or for a scope it cannot resolve (an office that was
 * closed), only a holding at the scope itself counts: that lists more, not less.
 */
async function evaluateScopeAssignments(
  tx: Sql,
  tenantId: string,
  now: Date,
  maxExamined: number,
  hierarchyPort: BusinessScopeHierarchyPort | undefined
): Promise<ScopeAssignmentSection> {
  const rows = (await tx`
    SELECT id::text AS id,
           granted_by_tenant_user_id::text AS granter,
           role_id::text AS role_id,
           scope_type,
           scope_id::text AS scope_id,
           (count(*) OVER ())::int AS total
    FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND status = 'active'
      AND role_id IS NOT NULL
      AND (effective_to IS NULL OR effective_to > ${now})
    ORDER BY created_at DESC, id
    LIMIT ${maxExamined}
  `) as Array<{
    id: string;
    granter: string;
    role_id: string;
    scope_type: string;
    scope_id: string;
    total: number;
  }>;
  const memo = new Map<string, GranterHoldings>();
  const covering = new Map<string, BusinessScopeReference[]>();
  const items: ScopeAssignmentImpact[] = [];

  for (const row of rows) {
    const key = `${row.scope_type}:${row.scope_id}`;
    let scopes = covering.get(key);

    if (scopes === undefined) {
      const resolution = await hierarchyPort?.resolveScope(
        tx,
        tenantId,
        row.scope_type,
        row.scope_id
      );

      scopes = [
        { scopeType: row.scope_type, scopeId: row.scope_id },
        ...(resolution?.resolved ? resolution.ancestorScopes : [])
      ];
      covering.set(key, scopes);
    }

    const targets = await fetchTargetPermissions(
      tx,
      tenantId,
      [row.role_id],
      [],
      { lock: false }
    );
    const over = await countKeysOverGranterBound(
      tx,
      tenantId,
      row.granter,
      targets,
      memo,
      scopes
    );

    if (over > 0) {
      items.push({
        id: maskId(row.id),
        granter: maskId(row.granter),
        scopeType: row.scope_type,
        keysOverBound: over
      });
    }
  }

  const withRole = rows[0]?.total ?? 0;

  return {
    withRole,
    overBound: items.length,
    notExamined: withRole - rows.length,
    items
  };
}

/** Live means what it means to the rule: active, not ended, not tenant-wide. */
async function countLiveConfinements(
  tx: Sql,
  tenantId: string,
  now: Date
): Promise<LiveConfinementSection> {
  const rows = (await tx`
    WITH ranked AS (
      SELECT tenant_user_id,
             rank() OVER (
               PARTITION BY tenant_user_id ORDER BY effective_to DESC NULLS FIRST
             ) AS place
      FROM awcms_business_scope_assignments
      WHERE tenant_id = ${tenantId}
        AND status = 'active'
        AND scope_type <> 'tenant'
        AND (effective_to IS NULL OR effective_to > ${now})
    ),
    live AS (
      SELECT tenant_user_id, count(*) FILTER (WHERE place = 1) AS longest
      FROM ranked
      GROUP BY tenant_user_id
    )
    SELECT
      (SELECT count(*)::int FROM live) AS people,
      (SELECT count(*)::int FROM live WHERE longest = 1) AS with_sole_longest,
      (SELECT count(*)::int
         FROM (${tenantWidePermissionHolders(tx, tenantId, REVOKE_SCOPE_KEY)}) holders
         JOIN awcms_tenant_users tu
           ON tu.tenant_id = ${tenantId} AND tu.id = holders.tenant_user_id
         JOIN awcms_identities i
           ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
         WHERE tu.status = 'active' AND i.status = 'active'
           AND (
             NOT EXISTS (SELECT 1 FROM live WHERE live.tenant_user_id = tu.id)
             OR EXISTS (
               SELECT 1 FROM (${tenantWideOwners(tx, tenantId)}) owners
               WHERE owners.tenant_user_id = tu.id
             )
           )) AS can_end_last
  `) as Array<{
    people: number;
    with_sole_longest: number;
    can_end_last: number;
  }>;
  const row = rows[0]!;

  return {
    people: row.people,
    withSoleLongest: row.with_sole_longest,
    canEndLast: row.can_end_last
  };
}

/**
 * Reads one tenant under its own row-level security. `now` judges expiry.
 * `hierarchyPort` is the composition root's (the script passes the office one).
 */
export async function buildGranterBoundsImpactReport(
  tx: Sql,
  tenantId: string,
  now: Date,
  windowDays: number = DEFAULT_WINDOW_DAYS,
  mode: GranterBoundMode = resolveGranterBoundMode(),
  maxExamined: number = MAX_EXAMINED_ARTIFACTS,
  hierarchyPort?: BusinessScopeHierarchyPort
): Promise<GranterBoundsImpactReport> {
  // Belt and braces for "read-only": the database refuses any write from here on.
  await tx`SET LOCAL transaction_read_only = on`;

  const days = Math.min(Math.max(1, Math.floor(windowDays)), MAX_WINDOW_DAYS);
  const since = new Date(now.getTime() - days * 86_400_000);

  const auditRows = (
    (await tx`
      SELECT actor_tenant_user_id::text AS actor,
             action,
             attributes->>'path' AS path,
             attributes->>'rule' AS rule,
             count(*)::int AS attempts,
             COALESCE(max((attributes->>'keysOverBound')::int), 0)::int AS max_over,
             min(created_at) AS first_at
      FROM awcms_audit_events
      WHERE tenant_id = ${tenantId}
        AND module_key = 'identity_access'
        AND action IN ('grant_bound_would_refuse', 'grant_bound_refused')
        AND created_at >= ${since}
      GROUP BY actor_tenant_user_id, action, attributes->>'path',
               attributes->>'rule'
    `) as Array<{
      actor: string | null;
      action: string;
      path: string | null;
      rule: string | null;
      attempts: number;
      max_over: number;
      first_at: Date | string | null;
    }>
  ).map((row): AuditRow => ({
    actor: row.actor,
    action: row.action,
    path: row.path,
    rule: row.rule,
    attempts: row.attempts,
    maxKeysOverBound: row.max_over,
    firstAt: row.first_at === null ? null : new Date(row.first_at).toISOString()
  }));
  const aggregate = aggregateAuditRows(auditRows);

  const invitationRows = (
    (await tx`
      SELECT i.id::text AS id,
             i.invited_by_tenant_user_id::text AS creator,
             array_agg(DISTINCT ip.role_id::text) AS role_ids,
             (i.expires_at <= ${now}) AS expired
      FROM awcms_invitations i
      JOIN awcms_invitation_policies ip
        ON ip.tenant_id = i.tenant_id AND ip.invitation_id = i.id
      WHERE i.tenant_id = ${tenantId}
        AND i.status = 'pending'
      GROUP BY i.id, i.invited_by_tenant_user_id, i.created_at, i.expires_at
      ORDER BY i.created_at, i.id
    `) as Array<{
      id: string;
      creator: string;
      role_ids: string[];
      expired: boolean;
    }>
  ).map((row) => ({
    id: row.id,
    creator: row.creator,
    roleIds: row.role_ids,
    expired: row.expired
  }));

  const delegatedRows = (
    (await tx`
      SELECT id::text AS id,
             approved_by_tenant_user_id::text AS creator,
             role_id::text AS role_id
      FROM awcms_delegated_access_grants
      WHERE tenant_id = ${tenantId}
        AND redeemed_at IS NULL
        AND revoked_at IS NULL
        AND expires_at > ${now}
      ORDER BY created_at, id
    `) as Array<{ id: string; creator: string; role_id: string }>
  ).map((row) => ({
    id: row.id,
    creator: row.creator,
    roleIds: [row.role_id],
    expired: false
  }));

  const pendingInvitations = await evaluatePending(
    tx,
    tenantId,
    invitationRows,
    maxExamined
  );
  const unredeemedDelegatedGrants = await evaluatePending(
    tx,
    tenantId,
    delegatedRows,
    maxExamined
  );
  const activeScopeAssignments = await evaluateScopeAssignments(
    tx,
    tenantId,
    now,
    maxExamined,
    hierarchyPort
  );
  const liveConfinements = await countLiveConfinements(tx, tenantId, now);

  return {
    tenantId,
    generatedAt: now.toISOString(),
    mode,
    windowDays: days,
    recent: {
      wouldRefuseAttempts: aggregate.wouldRefuseAttempts,
      assigners: aggregate.assigners.length,
      assignersNotListed: Math.max(
        0,
        aggregate.assigners.length - MAX_LISTED_ASSIGNERS
      ),
      items: aggregate.assigners.slice(0, MAX_LISTED_ASSIGNERS),
      refusedAttempts: aggregate.refusedAttempts,
      earliestWouldRefuseAt: aggregate.earliestWouldRefuseAt
    },
    pendingInvitations,
    unredeemedDelegatedGrants,
    activeScopeAssignments,
    liveConfinements,
    verdict: buildVerdict({
      mode,
      wouldRefuseAttempts: aggregate.wouldRefuseAttempts,
      pendingInvitationsOverBound: pendingInvitations.overBound,
      pendingInvitationsOverBoundExpired: pendingInvitations.overBoundExpired,
      delegatedGrantsOverBound: unredeemedDelegatedGrants.overBound,
      notExamined:
        pendingInvitations.notExamined + unredeemedDelegatedGrants.notExamined
    })
  };
}
