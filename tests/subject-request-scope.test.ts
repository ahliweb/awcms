/**
 * What an approved erasure may write — Issue #1834 (epic #1397), contract 4.20.0.
 *
 * Two controls, both pinned here because both fail silently:
 *
 * 1. SCOPE. A retention proposal (`account_class`) hands the executor only the
 *    `identity_access` and `profile_identity` descriptors. The list is pinned
 *    EXACTLY: a descriptor added to either module joins the scope the moment it
 *    is declared, and this test goes red so a reviewer decides whether an
 *    erasure of that class may reach it.
 * 2. SUBJECT, NOT ACTOR. An erasure writes a row only when the row IS the
 *    person's (`kind: "subject"`), never because the person merely stamped it
 *    (`created_by`, `updated_by`, `invited_by`, `reviewed_by`...). Before this
 *    the executor OR-ed every column: erasing the staff member who last edited
 *    a supplier overwrote the SUPPLIER's name, and erasing whoever invited a
 *    colleague destroyed the colleague's login and token. The behaviour against
 *    a real database is in
 *    `tests/integration/retention-anonymization-decide.integration.test.ts`.
 *
 * MUTATION PROOFS (run, not assumed): making `erasureMatches` return every match
 * turns "no erasure target is reachable through an actor stamp" and the exact
 * target pins RED; deleting `kind: "actor"` from `awcms_profiles.created_by`
 * turns the registry gate and "the profile is erased through its id only" RED.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import {
  buildSubjectPlan,
  erasureTargets
} from "../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  descriptorsForScope,
  erasurePreviewForScope
} from "../src/modules/data-lifecycle/domain/subject-request-scope";

const SUBJECT = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  tenantUserId: "00000000-0000-4000-8000-000000000002",
  identityId: "00000000-0000-4000-8000-000000000003",
  profileId: "00000000-0000-4000-8000-000000000004"
};

const ALL = collectSubjectDataDescriptors(listModules());

/** Every descriptor of the two modules that own the "Identitas & akun" class. */
const ACCOUNT_CLASS_KEYS = [
  "identity_access.abac_decision_logs",
  "identity_access.abac_policies",
  "identity_access.abac_policy_versions",
  "identity_access.access_assignments",
  "identity_access.access_policies",
  "identity_access.access_policy_events",
  "identity_access.auth_providers",
  "identity_access.bff_clients",
  "identity_access.business_scope_assignment_events",
  "identity_access.business_scope_assignments",
  "identity_access.delegated_access_grants",
  "identity_access.external_identities",
  "identity_access.identities",
  "identity_access.identity_mfa_factors",
  "identity_access.identity_mfa_recovery_codes",
  "identity_access.invitation_policies",
  "identity_access.invitations",
  "identity_access.machine_credentials",
  "identity_access.mfa_challenges",
  "identity_access.oidc_auth_requests",
  "identity_access.partner_managed_tenants",
  "identity_access.partners",
  "identity_access.passkey_challenges",
  "identity_access.password_reset_tokens",
  "identity_access.principal_mfa_factors",
  "identity_access.principal_mfa_recovery_codes",
  "identity_access.principal_passkeys",
  "identity_access.principal_preferences",
  "identity_access.principals",
  "identity_access.registration_requests",
  "identity_access.role_permissions",
  "identity_access.roles",
  "identity_access.session_handoff_codes",
  "identity_access.sessions",
  "identity_access.sod_conflict_evaluations",
  "identity_access.sod_conflict_exceptions",
  "identity_access.tenant_auth_policies",
  "identity_access.tenant_entitlements",
  "identity_access.tenant_mfa_policies",
  "identity_access.tenant_subscriptions",
  "identity_access.tenant_users",
  "identity_access.user_group_members",
  "identity_access.user_groups",
  "profile_identity.profile_entity_links",
  "profile_identity.profile_identifiers",
  "profile_identity.profiles"
];

/** What an approved `account_class` erasure writes, and through which column. */
const ACCOUNT_CLASS_TARGETS = [
  "identity_access.external_identities|hard_delete|identity_id",
  "identity_access.identities|anonymize|id",
  "identity_access.invitations|anonymize|accepted_tenant_user_id",
  "identity_access.machine_credentials|status_transition_then_purge|tenant_user_id",
  "identity_access.mfa_challenges|hard_delete|identity_id",
  "identity_access.oidc_auth_requests|hard_delete|identity_id",
  "identity_access.password_reset_tokens|hard_delete|identity_id",
  "identity_access.registration_requests|anonymize|created_identity_id",
  "identity_access.session_handoff_codes|hard_delete|identity_id",
  "identity_access.sessions|hard_delete|identity_id",
  "identity_access.tenant_auth_policies|anonymize|break_glass_identity_ids",
  "identity_access.tenant_users|anonymize|id",
  "profile_identity.profile_entity_links|hard_delete|profile_id",
  "profile_identity.profile_identifiers|anonymize|profile_id",
  "profile_identity.profiles|anonymize|id"
];

describe("the account_class scope", () => {
  test("is exactly the descriptors of identity_access and profile_identity", () => {
    expect(descriptorsForScope(ALL, "account_class").map((d) => d.key)).toEqual(
      ACCOUNT_CLASS_KEYS
    );
  });

  test("a `full` scope is every descriptor, unchanged", () => {
    expect(descriptorsForScope(ALL, "full")).toHaveLength(ALL.length);
  });

  test("what an approved account_class erasure WRITES, and through which column, is pinned exactly", () => {
    const plan = buildSubjectPlan(
      descriptorsForScope(ALL, "account_class"),
      SUBJECT
    );

    expect(
      erasureTargets(plan).map(
        (entry) =>
          `${entry.key}|${entry.erasure}|${entry.erasureMatches.map((m) => m.column).join("+")}`
      )
    ).toEqual(ACCOUNT_CLASS_TARGETS);
  });
});

describe("an erasure writes through SUBJECT columns only (the actor stamps are left alone)", () => {
  test("no erasure target, in ANY scope, is reachable through an actor stamp", () => {
    for (const scope of ["full", "account_class"] as const) {
      const plan = buildSubjectPlan(descriptorsForScope(ALL, scope), SUBJECT);

      for (const entry of erasureTargets(plan)) {
        expect(entry.erasureMatches.length).toBeGreaterThan(0);
        expect(
          entry.erasureMatches.every((match) => match.kind === "subject")
        ).toBe(true);
      }
    }
  });

  test("the profile is erased through its id only, never through created_by / updated_by / deleted_by / restored_by", () => {
    const plan = buildSubjectPlan(ALL, SUBJECT);
    const profiles = plan.entries.find(
      (entry) => entry.key === "profile_identity.profiles"
    )!;

    expect(profiles.erasureMatches.map((m) => m.column)).toEqual(["id"]);
    // The export still reports what the person did to other profiles.
    expect(profiles.matches.map((m) => m.column).sort()).toEqual(
      ["created_by", "deleted_by", "id", "restored_by", "updated_by"].sort()
    );
  });

  test("an invitation is erased only where the person ACCEPTED it, not where they sent or revoked it", () => {
    const plan = buildSubjectPlan(ALL, SUBJECT);
    const invitations = plan.entries.find(
      (entry) => entry.key === "identity_access.invitations"
    )!;

    expect(invitations.erasureMatches.map((m) => m.column)).toEqual([
      "accepted_tenant_user_id"
    ]);
  });

  test("a message or consent the person only RECORDED is no longer erased with them (the recipient's data is the recipient's)", () => {
    const plan = buildSubjectPlan(ALL, SUBJECT);
    const erased = new Set(erasureTargets(plan).map((entry) => entry.key));

    for (const key of [
      "email.email_messages",
      "email.email_suppression_list",
      "whatsapp_delivery.whatsapp_consents",
      "whatsapp_delivery.whatsapp_suppressions"
    ]) {
      expect(erased.has(key)).toBe(false);
      // Still exported: what the person did is theirs to see.
      expect(plan.entries.some((entry) => entry.key === key)).toBe(true);
    }
  });
});

describe("the checker's preview", () => {
  test("is exactly what the executor would receive, for both scopes", () => {
    for (const scope of ["full", "account_class"] as const) {
      const plan = buildSubjectPlan(descriptorsForScope(ALL, scope), SUBJECT);

      expect(
        erasurePreviewForScope(ALL, scope).map((row) => [
          row.key,
          row.tableName,
          row.erasure
        ])
      ).toEqual(
        erasureTargets(plan).map((entry) => [
          entry.key,
          entry.tableName,
          entry.erasure
        ])
      );
    }
  });

  test("an account_class preview names the identity tables and none of another module's", () => {
    const tables = erasurePreviewForScope(ALL, "account_class").map(
      (row) => row.tableName
    );

    expect(tables).toContain("awcms_identities");
    expect(tables).toContain("awcms_profile_identifiers");
    expect(tables).not.toContain("awcms_comments_comments");
  });
});
