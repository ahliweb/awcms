🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0191-a-role-grant-is-bounded-by-what-the-granter-holds-and-no-grant-reaches-the-granter-directly-or-through-a-group-the-granter-belongs-to.id.md)

# ADR-0191 — A role grant is bounded by what the granter holds, and no grant reaches the granter, directly or through a group the granter belongs to

- **Status:** Accepted (all six steps done: #2024, #2163, #2166, #2170, #2172, #2174, #2177, and #2178 (the self-grant audit event); follow-ups open)
- **Review:** the owner chose the five recommended answers on 2026-12-11 (recorded on PR #2042) and accepted the ADR on 2026-12-17 through the standard choice dialog (recorded on Issue #2162). All six steps of section 5 are implemented: step 1 PR #2024, step 2 PR #2163, step 3a PR #2166, step 3b PR #2170, step 4 (the impact report `bun run identity-access:granter-bounds:report`) PR #2172, step 5 (the `assignable` flag and marked pickers) PR #2174, step 6 (documents) PR #2177. Run the impact report before switching on `enforce`. The bound ships in `report`; the open follow-ups are listed at the end of this ADR.
- **Date:** 2026-12-11
- **Decision maker:** ahliweb (owner). Accepted 2026-12-17. The owner's direction of 2026-12-11 is the strict subset rule with an exception for the `owner` role, plus refusal of role grants to a group that contains the actor; the details below are the design put forward for that approval.
- **Related:** [ADR-0004](0004-rbac-abac-default-deny.md) (RBAC + ABAC default-deny), [ADR-0030](0030-business-scope-hierarchy-generic-authorization-layer.md) (business scope, which already refuses a self-granted assignment), [ADR-0031](0031-segregation-of-duties-conflict-enforcement.md) (SoD), [ADR-0053](0053-platform-scoped-permissions.md) (platform-scoped permissions), [ADR-0078](0078-a-grant-carries-its-own-scope.md) and [ADR-0079](0079-the-legacy-grant-table-becomes-read-only-history.md) (one grant table, one reader fragment), [ADR-0081](0081-a-user-group-is-a-subject-that-grants-roles.md) (groups are subjects that hold roles), [ADR-0082](0082-an-invitation-carries-its-own-policy.md) (invitations name roles), [ADR-0090](0090-delegated-access-prints-a-real-tenant-user.md) (delegated access), and PR #2024 (refuses a per-person role assignment whose target is the actor).

## Context

Verified at `origin/main` `b7d78913`.

**What the role-grant paths check today.**

- `assignRole` (`identity-access/application/user-admin.ts`) confirms that the user and role exist in the tenant, refuses an `is_system` role, refuses a duplicate, then calls `grantRolePolicy`. `assignRoleToGroup` does the same for a group.
- `grantPermissionToRole` (`role-admin.ts`) refuses an `is_system` role and a platform-scoped permission outside the platform tenant, then inserts the role-permission row.
- `addUserGroupMember` (`user-group-admin.ts`) inserts the membership row without reading what the group's roles confer.
- Invitations that name roles are gated by `invitations.create` plus `access_control.assign`; the named roles are checked for existence and for `is_system`, not for what they confer. Delegated grants are gated by `access_control.assign` in the same way, and approving a registration request grants roles the reviewer chose, behind `registration_requests.approve`, with the same two checks.
- No path compares the permissions a role confers with the permissions the person making the grant holds. PR #2024 adds one narrow check on the per-person path (the target is not the actor); the group path and the other paths are untouched by it.

**What already exists to build on.**

- `fetchGrantedPermissionKeys` returns every key a person holds (direct grants and group-derived grants, in force now, soft-deleted roles dropped). `holdsTenantWidePermissionKey` answers the same question restricted to tenant-wide grants, because a scope-confined grant does not confer a permission tenant-wide (ADR-0080).
- The `owner` role is `is_system`. Bootstrap seeds it with every tenant-scoped permission except the keys in `OWNER_GRANT_EXCLUDED_PERMISSION_KEYS` (today `hr_workforce.geolocation_evidence.configure`, which an administrator assigns on purpose to a named role), and platform-scoped permissions only for the setup wizard's tenant (`grantPlatformScope`). Its grants and its permission set cannot be changed through the API.
- `tests/access-assignment-writers.test.ts` already scans every file that causes a role grant (`grantRolePolicy(` or an `INSERT INTO awcms_access_policies`) and requires each to refuse system roles or to be a named exception with a reason. The same mechanism can pin a second rule.
- The module descriptor (a comment on the group permissions, ADR-0081) already records the concern for groups: granting a group a role stays on `access_control.assign`, separate from group membership, so that a group administrator cannot grant roles to a group they belong to.
- The base SoD registry ships rules only for `data_lifecycle`. `high-risk-sod-guard.ts` has no exemption for the `owner` role, and the `owner` role holds both `access_control.assign` and `access_control.configure` by seeding.

**What a grant changes beyond permission keys.** A role also feeds ABAC (`subject.roles`, ADR-0081) and SoD facts, which are keyed on role grants. So a role whose permission keys the actor already holds can still change how the actor is evaluated. A subset test on permission keys is therefore necessary for the grants of others but is not sufficient to allow a grant to oneself.

**The gap.** The access the platform grants to a person is decided by whoever holds `access_control.assign`, bounded only by the rule that system roles are never assigned. The rule that an actor does not decide their own access exists for business-scope assignments and, once PR #2024 merges, for per-person role assignment; it does not yet cover the group path, group membership, or the bound on what may be handed out.

## Decision

### 1. A grant may not exceed what the granter holds (strict subset)

Every path that increases what a subject may do is bounded by the same check, run inside the transaction and before the first write:

- (a) assign a role to a person (`assignRole`);
- (b) assign a role to a group (`assignRoleToGroup`);
- (c) add a person to a group, which confers the group's roles (`addUserGroupMember`);
- (d) add a permission to a custom role (`grantPermissionToRole`);
- (e) create an invitation that names roles;
- (f) create a delegated grant that names a role;
- (g) approve a registration request with roles chosen by the reviewer (`approveRegistrationRequest`).

**The rule.** The set of permission keys the target role (for (c): every live role the group holds) confers MUST be a subset of the granter's **bound**. Otherwise the request is refused with `409 ROLE_NOT_WITHIN_HOLDINGS`. For (d) the single permission being added MUST be in the granter's bound. The response names no permission keys; it states only that the role confers more than the granter holds.

**The bound.** The permission keys the granter holds through **tenant-wide** grants in force now, direct or through a group, as `fetchGrantedPermissionKeys` and `holdsTenantWidePermissionKey` compute them. A permission the granter holds only inside one business scope is not in the bound, because the grants these paths write are tenant-wide. ABAC allow and deny policies are not compared (they are conditions, not sets); the bound is the RBAC key set, and the ABAC decision at the moment of use is unchanged.

**The exception for the `owner` role.** A granter who holds the `owner` system role through a tenant-wide grant in force has as bound every permission a role of that tenant may hold (the same predicate `mayTenantHoldPermission` already applies to role edits): all tenant-scoped permissions, including the owner-grant exclusions, and platform-scoped permissions only in the platform tenant. The exception is needed because the owner's own set is not a superset of what a custom role may legitimately carry (the exclusions), and the owner is the root of the tenant. It does not widen anything the platform already refuses: system roles stay unassignable and platform scope stays confined (ADR-0053). The exception covers the subset rule only; section 2 applies to the owner as well.

**Platform bootstrap.** `bootstrapPlatformTenant` (the setup wizard, gated by the one-row `awcms_setup_state`) and `createTenantWithOwner` (tenant provisioning by the platform operator, gated by a platform-scoped permission) write the first `owner` grant with no acting tenant user: the grant is stamped as granted by the new owner themselves, with the reason `tenant bootstrap`. They are not a person handing out access they hold; they seed the root of a tenant. They stay outside the rule and become named exceptions, with that reason, in the static gate of section 4. Any new writer fails the gate until it is classified.

**Point-in-time.** The bound is evaluated when the grant is made. A later change to the granter's own access does not cascade to grants already made, and a later change to a role's permissions is bounded by the permission-adding paths, each of which applies the same rule to whoever edits the role. Existing grants are not changed by this ADR.

### 2. No grant reaches the granter

- **Per person.** A role is never assigned to the acting tenant user, whatever the role holds and whether or not the actor is the owner: `409 SELF_ASSIGN_DENIED`, refused before any read. This is the rule PR #2024 introduces. The subset test does not replace it, for the reason in Context (role identity feeds ABAC and SoD).
- **Per group.** `assignRoleToGroup` is refused with `409 SELF_ASSIGN_DENIED` when the acting tenant user is a current member of the target group, local or directory-managed. Another holder of `access_control.assign` makes the assignment.
- **Membership.** `addUserGroupMember` is refused with `409 SELF_ASSIGN_DENIED` when the target is the acting tenant user and the group holds at least one live role grant. Adding oneself to a group that holds no role is allowed; the later role assignment to that group is then refused by the per-group rule, and a second person decides it.
- Adding other people to a group the actor belongs to, and administering that group (rename, other members), stay allowed, subject to the bound in section 1(c).

### 3. Interaction with SoD, RLS, audit, and the existing admin flows

- **SoD.** No default SoD rule is shipped. A default rule pairing `access_control.assign` with `access_control.configure` is superseded by section 1: with both rules in force, holding both keys no longer lets anyone mint a permission they do not hold. A pairing rule would also fire on every `owner`, which holds both by seeding and which the SoD guard does not exempt. Tenants and derived applications can still register their own rules; the registry is unchanged. Section 1 and the SoD guard compose: the bound narrows what can be granted, the guard still refuses a conflicting pair of holdings at the moment of use.
- **RLS.** Unchanged. `awcms_access_policies` and `awcms_user_group_members` keep their tenant-isolation policies; the new reads run inside `withTenant`, so the bound and the target role are resolved in the same tenant. Isolation between tenants is not what this rule adds to, and no policy is written for it (see the rejected database-level option).
- **Audit.** A refusal is recorded in the audit trail with the actor, the target (role id and person or group id), and which rule refused (`self_assign` or `role_not_within_holdings`), at `warning` severity, and carries no permission list. Successful grants keep their existing audit events.
- **Admin flows.**
  - A delegated administrator (for example HR staff) can assign only roles within their own holdings. A role broader than theirs is assigned by someone who holds more, typically the owner.
  - An administrator who manages their own group can still manage membership and settings of the group. They cannot assign it a role or add themselves to it once it holds a role; a second holder of `access_control.assign` does that. A tenant with a single administrator therefore needs a second assigner for these two acts (the owner of a one-person tenant also cannot self-assign a role carrying an excluded key such as the geolocation configure key; see Question 2).
  - Delegated-access sessions are unaffected: they already cannot write in `identity_access` (ADR-0090).
  - The admin role pickers SHOULD show only assignable roles (a read-model flag, additive), so a refusal is the exception rather than the way an administrator discovers the rule.
- **Compatibility.** The new refusals are additive 409 codes on endpoints that already return 409 for system roles and duplicates; the request and response shapes do not change. Behaviour changes for tenants whose assigners hold less than the roles they assign, so rollout (section 5) starts in report-only mode.
- **Concurrency.** The check reads the role's permissions and the granter's holdings, then writes. To keep the two from drifting apart, the role row is locked `FOR SHARE` while a grant of it is checked, and `grantPermissionToRole` locks it `FOR UPDATE`, so a permission added concurrently either precedes the check or waits for it.
- **Performance.** One set-difference query per grant request, on an administrative path that is not on the authorization chokepoint. No effect on request authorization.

### 4. Static gate

`tests/access-assignment-writers.test.ts` is extended (or a sibling test is added) so that every file that causes a role grant or a membership grant either calls the shared bound check or is a named exception with a reason. The exceptions at the time of writing are the two bootstrap writers above and the writers that apply a role that was already chosen and checked earlier with no acting administrator at that moment (invitation acceptance and delegated-access redemption); those are bounded where the role is chosen (sections 1(e) and 1(f)), not where it lands. Registration approval is not an exception: the reviewer chooses the roles at that moment, so it is bounded as section 1(g).

### 5. Implementation plan (separate PRs, after approval)

1. **PR #2024 (in flight).** Per-person self-assignment refusal.
2. **Group self-grant refusal.** Section 2 per-group and membership rules, with `SELF_ASSIGN_DENIED` for both, the OpenAPI 409 description for the group and membership routes (module fragment, bundled contract, generated API reference, contract fixtures), module README (en/id) and a changeset. Tests: unit tests with a fake transaction for each refusal and for the allowed neighbours (empty group, other member, non-member); integration tests extending `tests/integration/user-groups.integration.test.ts`, including a directory-managed group.
3. **Bound helper and wiring, in two PRs.**
   - 3a: `assertRolesWithinGranterBounds` and a tenant-wide key-set reader in `identity-access/application`, with the owner exception, wired into `assignRole`, `assignRoleToGroup` and `grantPermissionToRole`. Tests: unit tests of the set arithmetic (subset, equal, one key over, owner exception, scope-confined holding excluded, group-derived holding included, excluded-key case) and integration tests against a real tenant, including the lock behaviour.
   - 3b: the membership add of other people, invitation creation, delegated-grant creation and registration approval. Tests: the same matrix per path, and the extended static gate of section 4.
4. **Report-only mode.** A switch with three states, `off`, `report` and `enforce`, read from the environment. In `report` the check runs and records what it would have refused in the audit trail without refusing, and an impact report lists, per tenant, the assigners whose recent assignments exceed their holdings, following the shape of the scope impact report of ADR-0181. Section 1 ships in `report`, moves to `enforce` one release later, and the switch is kept for one further release as a rollback. The self-assignment refusals of section 2 are not behind the switch.
5. **Admin screens.** An additive `assignable` flag on the role read model and the picker change.
6. **Documents.** Threat model (`docs/awcms/20_threat_model_security_architecture.md`, the access-control rows), the `identity_access` module README (en/id), a cross-reference note in ADR-0081, and this ADR's status moving to Accepted.

## Consequences

- **Positive:** a holder of the assign permission can no longer widen the set of permissions in play beyond their own, and no one decides their own access, directly or through a group; the rule is enforced in one helper that a static gate pins; the existing owner, bootstrap and platform-scope arrangements are unchanged.
- **Negative / trade-off:** assignment becomes an act of someone who holds at least what is handed out, so a delegated administrator can no longer assign roles broader than their own, and a one-administrator tenant needs a second assigner for group role grants and for membership of a role-holding group. The check is point-in-time and does not follow later changes to the granter's own access. ABAC conditions are not compared.
- **Neutral:** performance cost is one query per administrative grant. Accessibility, SEO and public-site behaviour are unaffected. The module registry, permission catalogue and RLS policies do not change.
- **Operational complexity:** one environment switch with three states for two releases, and an impact report to read before `enforce`.
- **Long term:** the rule composes with later grant paths because a new writer cannot land without being classified by the gate.

## Alternatives considered

- **Self-assignment denial only, no bound.** Rejected: it leaves the bound unchecked for grants to others and to groups, so the set of permissions in play can still grow past what the granter holds.
- **No exception for the `owner` role.** Rejected: the owner's set excludes keys that a custom role may legitimately carry (for example the geolocation configure key, assigned explicitly), so the owner would be unable to compose that role at all.
- **Bound by role identity (assign only roles the actor also holds) instead of by permission keys.** Rejected: it forbids composing a new narrower role from broad holdings and does not follow roles that overlap.
- **Bound on every holding, including scope-confined grants.** Rejected: a permission held only inside one business scope would be handed out tenant-wide by these paths (ADR-0080).
- **A default SoD rule pairing the assign permission with role-permission editing.** Rejected: superseded by the bound, and it would fire on every `owner`.
- **A database-level trigger on `awcms_access_policies`.** Rejected as the primary mechanism: bootstrap and self-registration rows legitimately have the actor equal to the target or no actor, and the subset test needs the role-permission join. A narrow trigger for the self-assignment case alone can be reconsidered later if a writer outside the application path appears.
- **Cascade revocation when the granter's access shrinks.** Rejected: unbounded and surprising (a role holder's access would change because of someone else's edit), against the audit principle that a grant stays attributable to the person who made it.
- **Enforce immediately with no report-only release.** Rejected for the bound (section 1) because some tenants will have assigners who hold less than what they assign; retained for the self-assignment refusals, which have no legitimate existing use.

## Questions put to the owner

Answered by the owner on 2026-12-11 with every recommended option (PR #2042); the ADR was accepted on 2026-12-17.

1. Refuse adding oneself to a group that already holds a role (recommended), or only refuse granting a role to such a group? **Answer:** refuse adding oneself to a group that already holds a role.
2. Keep the self-assignment refusal for the `owner` too (recommended), accepting that a one-person tenant needs a second person for an excluded key such as the geolocation configure key; or allow the owner to self-assign only roles that carry owner-grant exclusions, with a step-up and a critical audit event? **Answer:** keep the refusal for the `owner` too.
3. Ship the bound in `report` mode for one release first (recommended), or enforce at once? **Answer:** `report` mode for one release first.
4. Compare only tenant-wide holdings (recommended), or all holdings? **Answer:** tenant-wide holdings only.
5. Bring business-scope assignment roles under the same bound in this work, or treat it as a follow-up (recommended, since ADR-0030 already refuses the self-granted assignment and scopes it)? **Answer:** a follow-up.

## Amendment 1 (2026-12-17): role restore is a grant path, and the pending-artifact window

Decided by the owner on 2026-12-17 through the standard choice dialog, during the independent review of PR #2170.

- **(A) `restoreRole` is bounded.** Restoring a soft-deleted role revives its permissions for every current holder, including group members added while the role was deleted. So the restorer must hold every permission of the role being restored: the same helper, the same switch (`off` / `report` / `enforce`), the same audit actions (`grant_bound_would_refuse` / `grant_bound_refused`, path `restore_role`), `409 ROLE_NOT_WITHIN_HOLDINGS` on `POST /api/v1/roles/{id}/restore`, and the same `owner` exception. Section 1 gains a path (h): restore a role. Only a role that is actually soft-deleted is checked; a retry on a live or absent role stays a plain 404.
- **(B) Pending artifacts are not re-checked at redemption.** An invitation or delegated grant created before `enforce` is applied as chosen when it is accepted or redeemed (there is no acting administrator then; section 4). Instead, the step-4 impact report MUST list still-pending invitations and unredeemed delegated grants whose role exceeds their creator's holdings, and the enforce runbook says to revoke and reissue them before switching to `enforce`. No runtime change.
- **Not yet bounded:** business-scope assignment (Question 5, a follow-up). The static gate lists it as a named exception so it stays visible. (Bounded since Amendment 4.)

## Amendment 2 (2026-12-17): invitation resend is a grant path, and expired pending invitations are listed

Decided by the owner on 2026-12-17 through the standard choice dialog ("report and bound resend"), during the independent review of PR #2172.

- **Finding.** A pending invitation is never moved to `expired`, and `resendInvitation` (`POST /api/v1/invitations/{id}/resend`) renews `expires_at` with no bound check, so it revives an invitation, with the roles its creator chose earlier, for whoever resends it.
- **(A) Resend is bounded.** The roles of the invitation are bounded by the RESENDER's tenant-wide holdings: the same helper, the same switch, the same audit actions (path `resend_invitation`) and the same `owner` exception; `409 ROLE_NOT_WITHIN_HOLDINGS` on the resend route. Section 1 gains a path (i): resend an invitation. The refusal is returned as an outcome inside the transaction so its audit row commits.
- **(B) The impact report lists every `status = 'pending'` invitation**, whatever its `expires_at`, with a separate count of those past their expiry (resendable), and they block the readiness verdict like any other over-bound invitation. The verdict is also not ready when the switch is `off`, and the report prints the earliest `grant_bound_would_refuse` in its window so the operator can confirm `report` mode covered it.

## Amendment 3 (2026-12-17): how the role pickers behave while the bound is not enforced

Decided by the owner on 2026-12-17 through the standard choice dialog, at the review of PR #2174 (step 5).

- The `assignable` flag is advisory and is computed in every switch mode. In `report` and `off` the server still accepts a grant the flag marks false, so the pickers keep such roles ENABLED and show a visible warning note ("gives more access than you hold; will be refused once enforcement is on", and "not enforced" for `off`). Only in `enforce` are they disabled (`aria-disabled` plus a visible reason). The Assign-button guard of `/admin/users` and the empty state of `/admin/partners` follow the same rule.
- System roles are not offered in any picker.

## Amendment 4 (2026-12-27): a business-scope assignment is bounded, and so is its scope

Decided by the owner on 2026-12-27 through the standard choice dialog (issue #2176): also bound the scopes, under the same switch, starting in `report`. This closes Question 5. Section 1 gains a path (j): create a business-scope assignment (`POST /api/v1/identity/business-scope/assignments`, audit path `assign_business_scope`). Revoking an assignment and its expiry are outside this bound. They do not only narrow access: when a confinement ends, a person can reach more than before. (Revocation has a rule since Amendment 5.)

**What an assignment gives, stated plainly.** Its role confers no permission key today: a scope assignment says WHERE a person may act, not WHAT they may do ([ADR-0080](0080-a-scoped-grant-covers-only-what-its-role-confers.md)). Its role is read only as a segregation-of-duties fact. So the key rule below protects a recorded intention and any later reader of that role; it removes no access that exists now. What an assignment does widen today is the scope, and that is what the scope rule limits.

- **(A) Key rule.** The keys of the assigned role must be within the granter's tenant-wide keys, together with the keys of the granter's scoped grants ([ADR-0078](0078-a-grant-carries-its-own-scope.md)) at the assigned scope or at an ancestor of it. A scoped grant at a descendant or a sibling does not count, and neither does the role on the granter's own scope assignment. Same helper, same `owner` exception, same platform-scope rule, `409 ROLE_NOT_WITHIN_HOLDINGS`. Nothing writes a scoped grant yet, so today this equals the tenant-wide bound. An assignment without a role names no key, so only the scope rule applies to it.
- **(B) Scope rule.** A granter who is confined to some scopes may give away only a scope they hold, or one under a scope they hold; otherwise `409 SCOPE_NOT_WITHIN_HOLDINGS`. A granter who is not confined and a tenant-wide `owner` are free. Confined has the meaning the row-confining modules already use: a granter is not confined only when they have no scope assignment of their own that has not ended, and hold the permission for this action (`identity_access.business_scope_assignments.create`) through a tenant-wide grant. A confinement that has not started yet confines and holds nothing. Only scope assignments count as held. A scoped role grant does not, because it covers only the actions of its role, while an assignment covers every action at its scope.
- **Placement.** Both rules run after the scope is resolved, so an unresolved scope is still `SCOPE_UNRESOLVED` and only a resolved ancestor list can widen the bound, and before the segregation-of-duties evaluation, which writes rows. A refusal leaves only its audit row; no idempotency record is saved.
- **Switch and audit.** `off` checks nothing, `report` records and refuses nobody, `enforce` refuses. The audit actions are the existing two. The scope rule's row carries `rule: scope_not_within_holdings` and the scope type, never the scope id. A request that breaks both rules writes two rows in `report`.
- **Impact report.** The attempts of this path are counted with the others and do affect the verdict; the scope rule's are printed as `assign_business_scope(scope)`. A new informational section lists active assignments whose role exceeds what the person who granted them holds now. It does not affect the verdict, because `enforce` revokes nothing.
- **Ids** are compared in normalized form.
- **Upgrading a deployment that already runs `enforce`.** The new rules refuse from the first start of the new version. To see their effect first, set `report` for the upgrade, read the impact report after a period of normal use, then return to `enforce`. This has a cost: there is one switch for all paths, so while it is `report` the bound refuses nothing on the other nine paths, (a) to (i), either. An operator who does not accept that keeps `enforce` and handles the refusals as they come.
- **What it does not stop.** Two people who each hold a different scope can still assign theirs to each other; both rows are in the audit trail. The check is point-in-time, like the rest of this ADR: it does not follow later changes to the granter's scopes, and it does not compare the end date of the assignment with that of the granter's own.

## Amendment 5 (2026-12-27): somebody who is confined does not end a person's last confinement

Decided by the owner on 2026-12-27 (issue #2176); that a tenant-wide `owner` is free, and that the end dates count, was decided the same day through the standard choice dialog. A business-scope assignment also confines: while a person has one, the row-confining modules show them the rows of their scopes only. Ending the last one lifts that limit. So a revocation (`POST /api/v1/identity/business-scope/assignments/{id}/revoke`, audit path `revoke_business_scope`) gets a rule, under the same switch and starting in `report`.

- **Rule.** A person who is confined may not revoke their own last live confinement, nor the last live confinement of another person; otherwise `409 LAST_SCOPE_ASSIGNMENT`. A person who is not confined and a tenant-wide `owner` are free.
- **The last one is the one that ends last.** Another live confinement counts only when it ends at the same time as the one being revoked, or after it. One without an end date counts for all; one with an end date never counts for one without. Otherwise the person would become unrestricted, only later.
- **One definition.** Who is confined, and that a tenant-wide `owner` is free, is the same definition as in the scope rule of Amendment 4, and one function answers it for both rules. Only the permission differs: here it is the one of this action (`identity_access.business_scope_assignments.revoke`).
- **Live confinement.** An active assignment that is not tenant-wide and has not ended. One that has not started yet counts, and so does one at a scope that no longer exists. An assignment that confines nobody, because it has ended or is tenant-wide, can always be revoked.
- **Expiry is not a revocation.** The end date is set when the assignment is made, under the rules for making one. The job that marks an ended assignment as expired acts for nobody and stays a named exception.
- **No other path ends one.** No endpoint changes the dates, the scope or the person of an existing assignment, or deletes one; the static gate fails when a file starts to. The gate is a tripwire: it reads the text of the TypeScript files under `src` only. Deactivating a person, and closing or deleting an office, leave the assignment active, so the person stays confined.
- **Placement.** After the checks for an unknown and an inactive assignment, before the first write. The person's live confinements are locked first and compared after that, on the values and the clock of the database, so two revocations at the same moment cannot take the last two, and one that ends during the wait is not counted.
- **Switch and audit.** As in Amendment 4: `off` checks nothing, `report` records and refuses nobody, `enforce` refuses and saves no idempotency record. `report` never refuses, but for a limited actor it takes the row locks as well, so a database timeout can still end the request. One audit row, `rule: last_confinement`, about the person whose confinement it is, with the scope type and never the scope id.
- **Impact report.** The attempts of this path count towards the verdict. A new informational line gives the number of people with a live confinement, how many of them have one that ends later than all their others (`withSoleLongest`, the one this rule protects), and how many people who can sign in could end such a one under `enforce`. When the last number is 0, give the revoke permission to an owner or to somebody who is not confined before switching.
- **Replacing a permanent confinement.** Under `enforce` a confined administrator cannot replace a permanent confinement with a dated one, nor a dated one with one that ends earlier; an owner, or somebody who is not confined, does. Replacing it with one that ends no earlier stays possible: assign the new one first, then revoke the old one.
- **Correcting a mistake.** An assignment given by mistake to a person who had none is that person's last one. Under `enforce` a confined granter cannot take it back; an owner, or somebody who is not confined, does.
- **What it does not do.** It compares end dates and does not compare scopes: another confinement counts whichever scope it is at. The upgrade advice of Amendment 4 applies here too.

## Open follow-ups (2026-12-17, updated 2026-12-27)

The plan of section 5 is complete; these remain, none of them blocking the ADR:

- **Promote the bound from `report` to `enforce`.** An owner decision. Read the impact report for each tenant first, resolve what it lists, then switch; keep `IDENTITY_ACCESS_GRANTER_BOUND_MODE` for one further release as the rollback.
- Closed 2026-12-27: business-scope assignment is bounded (Question 5, issue #2176, Amendment 4). Revocation has a rule too (Amendment 5). Run the impact report again before `enforce`, because it now covers both.
- **Recorded residual risks** (threat model, `docs/awcms/20_threat_model_security_architecture.md`): the check is point-in-time, ABAC conditions are not compared, the `assignable` flag does not reflect `SELF_ASSIGN_DENIED`. Each self-grant refusal writes the audit event `grant_self_assign_refused` since PR #2178.
