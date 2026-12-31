import {
  AbacEvaluationError,
  evaluateAbacPolicies,
  type AbacEnvironment,
  type CompiledPolicy
} from "./abac-evaluator";
import { SCOPE_NARROWING_ENABLED } from "./scope-narrowing";

export type TenantContext = {
  tenantId: string;
  tenantUserId: string;
  identityId: string;
  roles: string[];
  /** Issue #179 — acting subject's default office id, exposed to the ABAC DSL
   * as `subject.defaultOfficeId` (may be absent; no base resolver populates it
   * yet, so it resolves as absent until a deployment wires one). Optional and
   * additive: no existing call site sets it and every leaf referencing it is
   * simply false while unset. */
  defaultOfficeId?: string;
  /**
   * ADR-0090 — `awcms_tenant_users.principal_kind`, carried so the chokepoint
   * can refuse a delegated actor without a second query.
   *
   * Optional, and absent reads as `"user"`. That is fail-OPEN for this one
   * field, so it is only safe because of where the value comes from: BOTH
   * context resolvers that feed the chokepoint select the column from the
   * `awcms_tenant_users` row they already read, and
   * `tests/delegated-access.test.ts` pins both of those SELECTs at source. Every
   * other constructor of this type builds a context for an ordinary member and
   * never reaches the chokepoint's delegated gate.
   *
   * A required field would instead have made ~30 call sites a compile error for
   * a value they all mean the same way, and the usual outcome of that is 30
   * hand-written `"user"` literals — 30 places for the wrong one to appear.
   */
  principalKind?: "user" | "delegated";
  /**
   * ADR-0091 — the live delegated-access grant behind this actor, resolved only
   * when `principalKind` is `"delegated"`.
   *
   * Every decision-log and audit row written under it carries the id, which is
   * what turns "what did our vendor do in here" from an unanswerable question
   * into one query. Absent for every ordinary member, which is the overwhelming
   * majority of requests — and the reason it is resolved by a second small
   * lookup rather than by joining the grant table into the hot auth query that
   * runs for everyone.
   */
  delegatedGrantId?: string;
  /**
   * ADR-0141 — `true` when the request was authenticated by a MACHINE
   * credential rather than a person's session. Stamped by
   * `authorizeInTransaction` on the context it RETURNS, so a field-level check
   * that receives `auth.context` learns it from the authorised context itself
   * and not from an optional argument a caller has to remember.
   *
   * Absent reads as a session, which is only safe because the one producer that
   * can see a credential (`authorizeInTransaction`) always sets it, and the
   * other builders of this type (the SSR session resolvers) are cookie-session
   * only and can never carry a machine bearer.
   */
  viaMachineCredential?: boolean;
  /** Set together with `viaMachineCredential`: the credential that authenticated the request (an id, never the token). */
  machineCredentialId?: string;
  correlationId?: string;
};

/**
 * Grows one literal at a time as a real endpoint needs it (same convention
 * as `awcms-mini`'s own `identity-access/domain/access-control.ts`) — never
 * pre-declare an action for a module that doesn't exist yet.
 */
export type AccessAction =
  | "read"
  | "create"
  | "update"
  | "delete"
  | "approve"
  | "assign"
  | "configure"
  | "restore"
  | "purge"
  | "retry"
  | "sync"
  | "enable"
  | "disable"
  | "check"
  | "replay"
  | "manage"
  // Workflow-approval actions (ported alongside the workflow module).
  | "publish"
  | "retire"
  | "cancel"
  | "reassign"
  | "force_decide"
  | "revoke"
  // Reporting actions (ported alongside the reporting module): `rebuild`
  // and `export` mutate/produce artifacts (high-risk); `analyze` is a
  // read-only reconciliation analysis (not high-risk, same posture as a
  // dry-run).
  | "rebuild"
  | "analyze"
  | "export"
  // Bulk write (Issue #1746): `import` is the write-side counterpart of
  // `export`. A bulk create/overwrite from an uploaded file deserves the same
  // weight as a bulk read (high-risk). No module in this repo seeds it; a
  // downstream module may declare one.
  | "import"
  // Anonymising erasure of a data subject's record (Issue #1868): irreversible,
  // so it is high-risk and its permissions may declare `requiresMfaEnrolment`
  // (ADR-0141). Distinct from `delete`, which is a reversible soft delete.
  | "anonymize"
  // Data subject ACCESS export of one record outside the per-member subject
  // registry (Issue #1684, `crm_leads.leads.subject_export`): a disclosure of
  // one prospect's whole record, so it is high-risk and its permission declares
  // `requiresMfaEnrolment` (ADR-0141). Distinct from the bulk `export`.
  | "subject_export"
  // MFA administration (Issue #184): `reset` disables another user's factor
  // (high-risk); `configure` sets the tenant MFA enforcement policy.
  | "reset"
  // SoD exception decision (Issue #181): `reject` denies a pending
  // segregation-of-duties conflict exception request. Deliberately NOT
  // high-risk — rejecting an exception is the SAFE outcome (the conflict stays
  // denied), unlike `approve`/`revoke` which change an override's standing.
  // (`approve`/`revoke` for exceptions reuse the existing high-risk actions.)
  | "reject"
  // Theming (ADR-0034 Fase 3): `archive` retires the active theme so the site
  // falls back to the default. High-risk (it changes the live public
  // presentation surface), same posture as `publish`/`restore`.
  | "archive"
  // Blog content (ported from awcms-mini): `schedule` sets a post/page's
  // future `scheduled_at` (high-risk, same posture as `publish` — it commits
  // to a future state transition). `preview` is read-only (previews the
  // automatic internal tag linking transform for a post before publishing,
  // not itself a mutation).
  | "schedule"
  | "preview"
  // News portal (ported from awcms-mini): `verify` finalizes an uploaded news
  // media object (flips its status based on server-side MIME/checksum
  // verification). Deliberately NOT in `HIGH_RISK_ACTIONS` — it only advances
  // a media object's own status, does not delete or irreversibly change data;
  // the finalize endpoint still requires `Idempotency-Key` and is audited
  // regardless of this classification (`isHighRiskAction` is metadata, not a
  // gate on idempotency/audit). (`delete`/`restore`/`purge`/`cancel` are also
  // seeded in the `media_library.media` permission catalog (repointed from
  // `news_portal.media` by ADR-0036's `sql/052`) and reuse existing union
  // members. `attach`/`detach` were seeded there too and are REVOKED by
  // ADR-0056 §A / `sql/087` — they named a relation ADR-0036 moved to the
  // consumer's own FK, so nothing ever checked them.)
  | "verify"
  // Email sender routing (Issue #1160, ADR-0151 section 2, `sql/347`): `use`
  // sends AS a tenant-owned Mailketing sender identity (`email.senders.use`),
  // required IN ADDITION to the announcement permissions, so a role that may
  // mail users cannot also choose which brand and address speak. Deliberately
  // NOT high-risk: it selects among senders an administrator already verified
  // and mapped; the announcement route is idempotent and audited regardless.
  | "use"
  // Tenant domain (ported from awcms-micro epic #555): `set_primary` atomically
  // makes a verified tenant domain the active primary. Deliberately NOT in
  // `HIGH_RISK_ACTIONS` (same posture as `verify` — it only flips one row's
  // primary flag, does not delete or irreversibly change data); the set-primary
  // endpoint still requires `Idempotency-Key` and is audited regardless of this
  // classification. (`read`/`create`/`update`/`delete`/`verify` for
  // tenant_domain reuse existing union members.)
  | "set_primary"
  // Data lifecycle (ported from awcms-micro Issue #745, ADR-0037): `release`
  // ends an active legal hold — a distinct, default-deny-separate permission
  // from `create` (a role that can create a hold must not implicitly also be
  // able to release one). Classified HIGH-RISK below: releasing a hold removes
  // a data-protection safeguard that may let purge/archive resume against
  // previously-protected rows. (`read`/`create`/`analyze`/`purge` for
  // data_lifecycle reuse existing union members.)
  | "release"
  // Site search (ported from awcms-micro Issue #270, ADR-0040): `reconcile`
  // runs an idempotent index sweep (upsert the current public documents, remove
  // stale ones). Deliberately NOT high-risk — it is a bounded, fully
  // regenerable projection sync whose end state is the source of truth
  // restated, unlike `rebuild` (already high-risk above) which DELETEs every
  // document first. The reconcile route still requires `Idempotency-Key` and is
  // audited regardless of this classification (`isHighRiskAction` is metadata,
  // not a gate on idempotency/audit). (`read`/`update` for site_search reuse
  // existing union members.)
  | "reconcile"
  // Media library (Issue #794, `sql/152`): `adjudicate_rights` transitions
  // `awcms_news_media_objects.rights_verification_status` — a HUMAN decision
  // that a licence permits (or forbids) publication, distinct from `update`
  // (routine credit-line/source/copyright-status/notes editing) since
  // Issue #782/PR #791 gave `'verified'` a real, near-irreversible
  // consequence: it makes the credit fields cross into the PUBLIC
  // `GET /api/v1/media/objects` response. Before #782 this transition rode
  // on `media.update` alone, which let whoever could type a credit line also
  // self-attest it cleared for publication. Classified HIGH-RISK below: see
  // that Set's own comment for why.
  | "adjudicate_rights"
  // Media library (ADR-0186, Issue #1745, `sql/891`): `download` mints a
  // short-lived bearer link to the bytes of a PRIVATE media object. Distinct
  // from `read` (the metadata bar, satisfiable by a machine credential on a
  // public-facing surface). HIGH-RISK below.
  | "download"
  // OMES Control Center (`omes_control`, ADR-0122, Issue ahliweb/omes#198):
  // `register` enrolls a new host server (`servers.register`, distinct from
  // `create` since it also seeds the `offline` fleet-inventory row that a
  // later enrollment-challenge exchange activates). `operate` applies/
  // reconciles/rolls back a deployment (`deployments.operate`) — one
  // permission for the whole safe-operation lifecycle rather than a literal
  // per operation code, since `domain/operations.ts`'s allowlist (not RBAC)
  // is what constrains WHICH operation names are reachable at all. `rollback`
  // is the one safe-operation-adjacent action classified high-risk on its
  // own (`backups.rollback`) because it reverts live host state rather than
  // merely reading or applying forward.
  | "register"
  | "operate"
  | "rollback"
  // Inventory (`inventory`, ADR-0126, Issue #887): `adjust` posts a stock
  // adjustment or reverses one — the only change to stock with no business
  // document behind it (a count correction, shrinkage), hence separately
  // grantable from `movements.create`. `transfer` moves stock between two
  // locations, changing two balances at once. Both are classified high-risk
  // below. (`read`/`create`/`update`/`configure`/`reconcile`/`rebuild` for
  // inventory reuse existing union members.)
  | "adjust"
  | "transfer"
  // Tax (ADR-0127): `reverse` refunds/returns a finalised document's tax from its
  // original snapshot — a negative financial posting, so HIGH-RISK like
  // `cancel`. Separate from `snapshots.create` because finalising a sale and
  // refunding it are different powers. (`publish`/`configure`/`analyze` reuse
  // existing members.)
  | "reverse"
  // Tax (ADR-0127): `backdate` posts a snapshot or reversal with a tax date
  // outside the server-date window — into a period that may already be reported.
  // HIGH-RISK, and a different power from `snapshots.create`.
  | "backdate"
  // Procurement (`procurement`, ADR-0128, Issue #888): `submit` freezes a draft
  // document and starts the optional approval (not high-risk: it moves no stock
  // and is reversible by cancel). `finalise` POSTS inventory movements through
  // the ledger; `reveal` returns a supplier tax/business identifier in clear
  // text. `finalise` and `reveal` are high-risk below, so the action-time SoD
  // check is available the moment a tenant authors a maker/checker rule over
  // them. `reverse` (also procurement's compensating-movement action) is the
  // member Tax added above and is reused, not redeclared.
  // (`read`/`create`/`update`/`delete`/`restore`/`cancel`/`configure`/
  // `reconcile` reuse existing members.)
  | "submit"
  | "finalise"
  | "reveal"
  // WhatsApp delivery (`whatsapp_delivery`, ADR-0133, Issue #963): `withdraw`
  // records a recipient's marketing opt-out. Deliberately NOT high-risk and a
  // separate action from `consents.create`: withdrawing consent is protective
  // (it can only stop messages), so it must be grantable to a front-desk role
  // that may not record an opt-in. (`read`/`create`/`delete`/`cancel` reuse
  // existing members.)
  | "withdraw"
  // Booking (`booking`, ADR-0131, Issue #937): the reservation transition verbs.
  // `confirm`, `reschedule`, `check_in`, `complete` and `no_show` are NOT
  // high-risk: each is reversible by cancel or compensated by an event.
  // `override` lifts a business rule (book or reschedule outside schedule hours
  // or lead time) and is high-risk below; it never overrides the allocation
  // exclusion constraint. (`read`/`create`/`update`/`delete`/`restore`/`cancel`/
  // `release`/`configure`/`reconcile` reuse existing members.)
  | "confirm"
  | "reschedule"
  | "check_in"
  | "complete"
  | "no_show"
  | "override"
  // HR commission (`hr_commission`, ADR-0132, Issue #951): `pay` records that a
  // payable commission accrual has been paid. High-risk and a different power
  // from `release` (making it payable). `accrue` posts an accrual — a payable
  // earnings claim on a person's behalf — and is high-risk so the action-time SoD
  // check is available over who may post, approve and pay. (`read`/`approve`/
  // `release`/`cancel` for accruals reuse existing members; `cancel` is the
  // design's void.)
  | "pay"
  | "accrue"
  // Email test send (`email`, Issue #1521, `sql/468`): `test` makes the provider
  // send one fixed message AS a tenant sender, which spends the tenant's credit
  // and speaks as its brand. HIGH-RISK below (the action-time SoD check becomes
  // available), and a different power from `senders.use` (choosing a sender).
  | "test"
  // HR payroll (`hr_payroll`, Issue #960, `sql/1400`): `lock` closes a payroll period
  // for good: there is no unlock, and no pay with an earlier date can be entered after
  // it. HIGH-RISK below. (`create`/`cancel`/`approve`/`finalise`/`pay`/`reverse` for
  // runs reuse existing members.)
  | "lock"
  // `calculate` (`sql/1460`) writes the lines of a run, for a reversal the claims on what
  // people were paid. HIGH-RISK below.
  | "calculate";

export type AccessRequest = {
  moduleKey: string;
  activityCode: string;
  action: AccessAction;
  resourceType?: string;
  resourceId?: string;
  /**
   * Issue #180 — `resourceAttributes.requiredScopeType`/`.requiredScopeId`
   * (both `string`, set together) are an ADDITIVE opt-in: when present,
   * `evaluateAccess` ALSO requires the caller to hold a resolved
   * business-scope fact covering that `(scopeType, scopeId)` pair (see the
   * `businessScopeFacts` param below), denying otherwise. Absent (the default
   * for every pre-existing `AccessRequest` call site) means "no
   * business-scope constraint on this request" — behavior is completely
   * unchanged for every endpoint that does not opt in.
   *
   * `resourceAttributes.requiredScopeRelations` (optional `string[]`, a
   * subset of `"exact"`/`"descendant"`/`"ancestor"`) selects which hierarchy
   * relations satisfy the requirement — defaults to `["exact"]` (the
   * strictest). A tenant-wide grant always satisfies it regardless. See
   * `BusinessScopeFact` for the exact coverage semantics.
   */
  resourceAttributes?: Record<string, unknown>;
};

export type AccessDecision = {
  allowed: boolean;
  reason: string;
  matchedPolicy?: string;
  /** Issue #179 — the `dsl_version` of the stored ABAC policy that produced
   * this decision, when one did. Built-in guards (tenant_isolation, etc.)
   * leave this undefined. Recorded on the decision log. */
  matchedPolicyVersion?: number;
};

/** A `(scopeType, scopeId)` reference — the generic scope address used everywhere in the business-scope layer (Issue #180). */
export type BusinessScopeReference = {
  scopeType: string;
  scopeId: string;
};

/** The scope relations a required-scope check can accept (Issue #180). */
export type BusinessScopeRelation = "exact" | "descendant" | "ancestor";

/**
 * The reserved `scopeType` denoting a TENANT-WIDE grant. A business-scope
 * assignment whose `scopeType` is this value is not confined to any single
 * scope — it covers every required scope in the tenant (the "tenant-wide"
 * relation of issue #180). `scopeId` for such a fact is conventionally the
 * tenant id, but coverage does not depend on it.
 */
export const TENANT_WIDE_SCOPE_TYPE = "tenant";

/**
 * One resolved-and-verified business-scope fact for the acting subject —
 * always produced ahead of time by a caller via `BusinessScopeHierarchyPort`/
 * `application/business-scope-facts.ts` (I/O), NEVER resolved inside this
 * file (`evaluateAccess` stays pure, no I/O, matching every other ABAC
 * decision in this module).
 *
 * Coverage of a required `(scopeType, scopeId)` by a set of these facts
 * (Issue #180 scope relations):
 * - `tenantWide`  — a tenant-wide grant covers EVERY required scope.
 * - `exact`       — the subject holds an assignment to exactly the required
 *                   scope. For HIGH-RISK actions the held scope must still be
 *                   `resolved` (a deleted/stale scope must not authorize a
 *                   high-risk action — fail-closed, issue #180).
 * - `descendant`  — the required scope is a DESCENDANT of a scope the subject
 *                   holds (i.e. the held scope is an ancestor of it). Only a
 *                   `resolved` fact carries a non-empty `descendantScopes`, so
 *                   an unresolved/stale hierarchy can never widen access.
 * - `ancestor`    — the required scope is an ANCESTOR of a scope the subject
 *                   holds. Same `resolved`-gated safety as `descendant`.
 */
export type BusinessScopeFact = {
  scopeType: string;
  scopeId: string;
  /** Whether the held scope's hierarchy was resolvable by the `BusinessScopeHierarchyPort` at fact-resolution time. `false` ⇒ no ancestor/descendant coverage, and no exact coverage for high-risk actions. */
  resolved: boolean;
  /** Ancestor references of the held scope — only ever non-empty when `resolved` is `true`. */
  ancestorScopes: readonly BusinessScopeReference[];
  /** Descendant references of the held scope — only ever non-empty when `resolved` is `true`. */
  descendantScopes: readonly BusinessScopeReference[];
  /** Whether this fact is a tenant-wide grant (`scopeType === TENANT_WIDE_SCOPE_TYPE`), covering every required scope. */
  tenantWide: boolean;
  /**
   * The permission keys THIS fact covers, when the fact came from a grant that
   * knows (ADR-0080, Gelombang 3 PR 3.4 of #423).
   *
   * `undefined` means "this fact does not qualify by permission" and is what
   * every fact derived from `awcms_business_scope_assignments` carries — a scope
   * assignment says which SCOPES the subject may act in and has never said which
   * ACTIONS, so inventing a set for it would be inventing an answer.
   *
   * A scoped `awcms_access_policies` grant does know: it names a role, and that
   * role's permissions are exactly what the grant confers at that scope. Such a
   * fact carries the set, and the coverage predicate then refuses to let it
   * cover a permission it does not include.
   *
   * The asymmetry is the safety property. `undefined` evaluates identically to
   * before; a populated set can only remove coverage. There is no input, in any
   * order, that turns a deny into an allow through this field.
   */
  permissionKeys?: ReadonlySet<string>;
};

const HIGH_RISK_ACTIONS: ReadonlySet<AccessAction> = new Set([
  "delete",
  "approve",
  "assign",
  "configure",
  "restore",
  "purge",
  "sync",
  "enable",
  "disable",
  "replay",
  "manage",
  "publish",
  "retire",
  "cancel",
  "reassign",
  "force_decide",
  "revoke",
  "rebuild",
  "export",
  // `import` — the bulk-write counterpart of `export` (Issue #1746).
  "import",
  // Issue #1868: irreversible erasure of personal data.
  "anonymize",
  // Issue #1684: a disclosure of one person's whole record.
  "subject_export",
  "archive",
  // Data lifecycle (ADR-0037): releasing a legal hold removes a data-protection
  // safeguard — see the `AccessAction` union's own comment for `release`.
  "release",
  // Media library (Issue #794): a rights-verification transition is what makes
  // a credit line cross into a public, machine-credentialed API response — the
  // same public-disclosure blast radius as `publish`/`archive` above. Being
  // high-risk does not itself change today's behaviour (the endpoint already
  // requires `Idempotency-Key` unconditionally, and no SoD rule references
  // this key yet), but it makes the action-time SoD check
  // (`checkHighRiskSoDConflicts`) available the moment a tenant authors one —
  // e.g. "the same subject may not both edit routine credit fields and
  // adjudicate rights" — without a second code change.
  "adjudicate_rights",
  // Media library (ADR-0186): a bearer link that serves private bytes; a leaked
  // link is valid until its TTL ends and cannot be revoked. Marking it makes
  // the action-time SoD check available without a second code change.
  "download",
  // OMES Control Center (Issue ahliweb/omes#198): `register` enrolls a new
  // host into the tenant's fleet inventory and `operate` applies/reconciles/
  // rolls a deployment forward — both irreversible-in-effect host-facing
  // actions. `rollback` reverts live host state and is the most destructive
  // of the three.
  "register",
  "operate",
  "rollback",
  // Inventory (ADR-0126): a stock adjustment has no business document behind
  // it, and a transfer changes two balances at once — both are named high-risk
  // actions in AGENTS.md ("stock adjustment", "warehouse transfer"). Marking
  // them makes the action-time SoD check available the moment a tenant authors a
  // rule (e.g. "whoever posts adjustments may not also run balance rebuilds").
  "adjust",
  "transfer",
  // Tax (ADR-0127): a reversal posts a negative tax document; a back-dated
  // post lands in a period that may already be reported.
  "reverse",
  "backdate",
  // Procurement (ADR-0128): finalising a document moves stock (reversing one
  // reuses Tax's `reverse` above), and revealing a supplier identifier
  // discloses sensitive data.
  "finalise",
  "reveal",
  // Booking (ADR-0131): an override lifts a scheduling business rule, so the
  // action-time SoD check is available the moment a tenant authors a rule.
  "override",
  // HR commission (ADR-0132): recording a payment is a financial posting.
  "pay",
  "accrue",
  // Email (Issue #1521): a real provider send as the tenant's brand.
  "test",
  // HR payroll (Issue #960): a locked period cannot be opened again.
  "lock",
  // Writes the lines of a run, for a reversal the claims on what people were paid.
  "calculate"
]);

export function isHighRiskAction(action: AccessAction): boolean {
  return HIGH_RISK_ACTIONS.has(action);
}

export function permissionKey(
  moduleKey: string,
  activityCode: string,
  action: string
): string {
  return `${moduleKey}.${activityCode}.${action}`;
}

/**
 * The inverse of {@link permissionKey}: turns a stored `module.activity.action`
 * string back into the request shape the chokepoint takes. `null` when the
 * string is not three non-empty dot-separated segments.
 *
 * Exists because some permission keys are DATA rather than code —
 * `SoDRuleDescriptor.exceptionPolicy.requiresApprovalPermission` names the
 * permission a checker must hold to approve an exception to that particular
 * rule, and a module declares it as a string. Enforcing it means asking the
 * chokepoint about a key nobody wrote as a literal.
 *
 * `action` is cast rather than checked against the `AccessAction` union: there
 * is no runtime list of the union's members, and inventing one here would be a
 * second place to forget when an action is added. The cast is safe in the only
 * direction that matters — an action nobody declared matches no row in the
 * permission catalogue, so the chokepoint denies it. A parser that threw would
 * turn a typo in a descriptor into a 500 instead of a refusal.
 */
export function parsePermissionKey(key: string): AccessRequest | null {
  const parts = key.split(".");
  if (parts.length !== 3) return null;

  const [moduleKey, activityCode, action] = parts;
  if (!moduleKey || !activityCode || !action) return null;

  return { moduleKey, activityCode, action: action as AccessAction };
}

function scopeListContains(
  list: readonly BusinessScopeReference[],
  scopeType: string,
  scopeId: string
): boolean {
  return list.some(
    (scope) => scope.scopeType === scopeType && scope.scopeId === scopeId
  );
}

/**
 * Whether `fact` is allowed to cover `requiredKey` at all (ADR-0080).
 *
 * The entire security argument is readable in the expression: the only value
 * this can contribute is `false`. There is no branch that produces coverage, so
 * no input, in any order, can turn a deny into an allow through it. A fact with
 * no `permissionKeys` — which is every fact derived from a scope ASSIGNMENT —
 * qualifies for everything, exactly as it did before #423.
 *
 * `enabled` exists so both states of the build-time switch are TESTED rather
 * than one of them being a claim. Production always passes the constant.
 */
export function scopeFactQualifies(
  fact: BusinessScopeFact,
  requiredKey: string,
  enabled: boolean = SCOPE_NARROWING_ENABLED
): boolean {
  if (!enabled) return true;
  if (fact.permissionKeys === undefined) return true;

  return fact.permissionKeys.has(requiredKey);
}

/**
 * Which scope relations satisfy a required-scope check. Defaults to `exact`
 * only (the strictest, matching the pre-#180 exact-match behavior) when the
 * request supplies no `requiredScopeRelations`, and can never be empty (an
 * empty/garbage list still enforces at least `exact`, never "no constraint").
 */
function normalizeScopeRelations(
  raw: unknown
): ReadonlySet<BusinessScopeRelation> {
  if (!Array.isArray(raw)) {
    return new Set<BusinessScopeRelation>(["exact"]);
  }
  const relations = new Set<BusinessScopeRelation>();
  for (const value of raw) {
    if (value === "exact" || value === "descendant" || value === "ancestor") {
      relations.add(value);
    }
  }
  if (relations.size === 0) {
    relations.add("exact");
  }
  return relations;
}

/**
 * Issue #179 — optional stored-policy input passed by the application guard.
 * When omitted (or `policies` empty) the dynamic ABAC layer is a NO-OP and
 * `evaluateAccess` behaves exactly as before: every pre-existing call site that
 * supplies ≤4 arguments is completely unaffected. `env` is injected so the
 * evaluator stays pure and deterministic (no clock read inside the domain).
 */
export type AbacEvaluationInput = {
  policies: readonly CompiledPolicy[];
  env: AbacEnvironment;
};

/**
 * Default deny, deny overrides allow. Built-in hard guards (tenant isolation,
 * self-approval, force-decision, business-scope #180) run first and
 * short-circuit. Then the dynamic ABAC layer (Issue #179):
 *
 *   1. An explicit DENY policy whose condition matches → DENY (overrides RBAC
 *      allow and any allow-policy — "explicit deny wins"). An applicable but
 *      INVALID stored policy, or any evaluation error, also → DENY (fail-closed).
 *   2. The RBAC permission is STILL REQUIRED; an allow-policy never creates a
 *      permission the subject lacks.
 *   3. Applicable ALLOW policies act as an additional CONSTRAINT on the
 *      already-granted permission: if any allow-policy is applicable, at least
 *      one must be satisfied, else DENY. No applicable policy → ABAC is a no-op
 *      and RBAC decides.
 *
 * The #181 segregation-of-duties high-risk guard remains in the application
 * chokepoint (`authorizeInTransaction`), additive AFTER this decision.
 */
export function evaluateAccess(
  context: TenantContext,
  request: AccessRequest,
  grantedPermissionKeys: ReadonlySet<string>,
  businessScopeFacts?: readonly BusinessScopeFact[],
  abac?: AbacEvaluationInput
): AccessDecision {
  const resourceTenantId = request.resourceAttributes?.tenantId;

  if (resourceTenantId !== undefined && resourceTenantId !== context.tenantId) {
    return {
      allowed: false,
      reason: "Resource belongs to a different tenant.",
      matchedPolicy: "tenant_isolation"
    };
  }

  // Self-approval guard (ported alongside workflow-approval). When a caller
  // opts a request into it by supplying `requestedByTenantUserId`, an actor
  // may never approve a request they themselves filed. Two directions are
  // covered: the ordinary `approve` action, and the administrative
  // `force_decide` override (which bypasses quorum entirely — a caller who
  // filed their own instance AND holds `workflow.recovery.force_decide`
  // would otherwise be able to force-approve their own request, structurally
  // bypassing the `approve`-only check). No pre-existing call site sets
  // `requestedByTenantUserId`, so this is inert for every other endpoint.
  const requestedBy = request.resourceAttributes?.requestedByTenantUserId;

  if (
    (request.action === "approve" || request.action === "force_decide") &&
    requestedBy !== undefined &&
    requestedBy === context.tenantUserId
  ) {
    return {
      allowed: false,
      reason:
        request.action === "approve"
          ? "Self-approval is not allowed."
          : "Self-administered force-decision is not allowed.",
      matchedPolicy: "self_approval_deny"
    };
  }

  // Issue #180 — additive business-scope constraint. Only evaluated when a
  // caller opts a request into it via `requiredScopeType`/`requiredScopeId`
  // (see `AccessRequest`'s own doc comment); every pre-existing call site that
  // never sets these two fields is completely unaffected. The subject's
  // resolved `businessScopeFacts` are produced by the caller ahead of time
  // (`application/business-scope-facts.ts`); this function stays pure.
  //
  // Default-deny when no fact covers the required scope — "unresolved scope
  // ... default to deny for high-risk actions" (issue #180 security model),
  // applied here even for non-high-risk actions that explicitly opt in, since
  // declaring a required scope at all is itself an explicit request for this
  // guarantee.
  const requiredScopeType = request.resourceAttributes?.requiredScopeType;
  const requiredScopeId = request.resourceAttributes?.requiredScopeId;

  if (
    typeof requiredScopeType === "string" &&
    typeof requiredScopeId === "string"
  ) {
    const relations = normalizeScopeRelations(
      request.resourceAttributes?.requiredScopeRelations
    );
    const highRisk = isHighRiskAction(request.action);
    const facts = businessScopeFacts ?? [];

    const requiredKey = permissionKey(
      request.moduleKey,
      request.activityCode,
      request.action
    );

    const covered = facts.some((fact) => {
      // Scope qualification (ADR-0080) — see `scopeFactQualifies`. FIRST, so it
      // also constrains `tenantWide` below.
      if (!scopeFactQualifies(fact, requiredKey)) {
        return false;
      }

      // Tenant-wide grant (reserved "tenant" scope type) covers every scope.
      if (fact.tenantWide) {
        return true;
      }

      // Hierarchy-derived coverage: the required scope is a descendant or an
      // ancestor of a scope the subject holds. Only a RESOLVED fact carries a
      // non-empty ancestor/descendant list, so an unresolved/stale hierarchy
      // can never widen access this way — fail-closed by construction.
      if (
        relations.has("descendant") &&
        scopeListContains(
          fact.descendantScopes,
          requiredScopeType,
          requiredScopeId
        )
      ) {
        return true;
      }
      if (
        relations.has("ancestor") &&
        scopeListContains(
          fact.ancestorScopes,
          requiredScopeType,
          requiredScopeId
        )
      ) {
        return true;
      }

      // Exact coverage: the subject holds an active assignment to exactly this
      // scope. For HIGH-RISK actions the held scope must still be RESOLVED — a
      // deleted/stale scope must not authorize a high-risk action. This is the
      // `resolved: false -> deny` fail-closed predicate (issue #180).
      if (
        relations.has("exact") &&
        fact.scopeType === requiredScopeType &&
        fact.scopeId === requiredScopeId
      ) {
        if (highRisk && !fact.resolved) {
          return false;
        }
        return true;
      }

      return false;
    });

    if (!covered) {
      return {
        allowed: false,
        reason:
          "Required business scope is not resolved or not assigned to this subject.",
        matchedPolicy: "business_scope_unresolved"
      };
    }
  }

  // Issue #179 — dynamic ABAC policy pass. Runs only when the application guard
  // supplied active policies. Evaluated ONCE here; the deny/invalid parts take
  // effect BEFORE the RBAC check (deny overrides RBAC), the allow-constraint
  // part AFTER (an allow-policy only constrains a permission the subject already
  // holds). Any evaluation error → fail-closed DENY.
  let abacPass: ReturnType<typeof evaluateAbacPolicies> | undefined;

  if (abac && abac.policies.length > 0) {
    try {
      abacPass = evaluateAbacPolicies(
        abac.policies,
        context,
        request,
        abac.env
      );
    } catch (error) {
      if (error instanceof AbacEvaluationError) {
        return {
          allowed: false,
          reason: "ABAC policy evaluation failed; access denied (fail-closed).",
          matchedPolicy: "abac_evaluation_error"
        };
      }
      throw error;
    }

    if (abacPass.invalidMatch) {
      return {
        allowed: false,
        reason:
          "An active ABAC policy is invalid; access denied (fail-closed).",
        matchedPolicy: abacPass.invalidMatch.policyCode,
        matchedPolicyVersion: abacPass.invalidMatch.dslVersion
      };
    }

    if (abacPass.denyMatch) {
      return {
        allowed: false,
        reason: "Denied by ABAC policy.",
        matchedPolicy: abacPass.denyMatch.policyCode,
        matchedPolicyVersion: abacPass.denyMatch.dslVersion
      };
    }
  }

  const key = permissionKey(
    request.moduleKey,
    request.activityCode,
    request.action
  );

  if (!grantedPermissionKeys.has(key)) {
    return {
      allowed: false,
      reason: "No role permission grants this action.",
      matchedPolicy: "default_deny"
    };
  }

  // Allow-constraint: an allow-policy never grants a permission (the RBAC gate
  // above already passed), but when any allow-policy is applicable it narrows
  // the grant — at least one must be satisfied, else deny.
  if (abacPass && abacPass.allowApplicable) {
    if (abacPass.allowSatisfied) {
      return {
        allowed: true,
        reason: "Granted via role permission and allowed by ABAC policy.",
        matchedPolicy: abacPass.allowSatisfied.policyCode,
        matchedPolicyVersion: abacPass.allowSatisfied.dslVersion
      };
    }
    return {
      allowed: false,
      reason: "No ABAC allow-policy condition is satisfied for this request.",
      matchedPolicy: "abac_allow_unsatisfied"
    };
  }

  return {
    allowed: true,
    reason: "Granted via role permission.",
    matchedPolicy: "role_permission"
  };
}
