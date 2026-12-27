/**
 * What an approved erasure may write — Issue #1834 (epic #1397), contract 4.22.0.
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
  erasureTargets,
  erasureWrites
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

/** What an approved `full` erasure writes, and through which column: the whole ADR-0094 plan, pinned exactly (review round 2, F-2). */
const FULL_TARGETS = [
  "channel_accounts.assignments|hard_delete|tenant_user_id",
  "comments.comments|anonymize|author_user_id",
  "crm_leads.lead_contact_reveal_budgets|anonymize|tenant_user_id",
  "form_drafts.form_drafts|hard_delete|created_by",
  // No column of its own: reached through the employment, deleted by its eraser (#2402).
  "hr_workforce.attendance_location_evidence|hard_delete|",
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
  "profile_identity.profiles|anonymize|id",
  "push_delivery.push_subscriptions|hard_delete|tenant_user_id",
  "telegram_delivery.telegram_bindings|anonymize|principal_id",
  "telegram_delivery.telegram_link_codes|hard_delete|principal_id",
  "telegram_delivery.telegram_messages|anonymize|principal_id",
  "theming.theming_preview_sessions|hard_delete|created_by",
  "visitor_analytics.visit_events|anonymize|identity_id",
  "visitor_analytics.visitor_sessions|anonymize|identity_id",
  "whatsapp_delivery.whatsapp_messages|anonymize|profile_id"
];

/**
 * The ACTOR-stamp columns of every descriptor that writes (review round 2, F-2).
 * Pinned so that flipping one to `subject`, which would widen an erasure to rows
 * somebody else owns, is a red test and not a one-word diff that stays green.
 */
const ACTOR_COLUMNS_OF_WRITERS: Record<string, string[]> = {
  "channel_accounts.assignments": ["created_by"],
  "form_drafts.form_drafts": ["updated_by", "submitted_by", "deleted_by"],
  "identity_access.invitations": [
    "invited_by_tenant_user_id",
    "revoked_by_tenant_user_id"
  ],
  "identity_access.machine_credentials": [
    "created_by_tenant_user_id",
    "revoked_by_tenant_user_id"
  ],
  "identity_access.registration_requests": ["reviewed_by_tenant_user_id"],
  "identity_access.tenant_auth_policies": ["updated_by"],
  "profile_identity.profile_entity_links": ["linked_by"],
  "profile_identity.profile_identifiers": ["deleted_by", "restored_by"],
  "profile_identity.profiles": [
    "created_by",
    "updated_by",
    "deleted_by",
    "restored_by"
  ],
  "telegram_delivery.telegram_bindings": ["revoked_by"],
  "whatsapp_delivery.whatsapp_messages": ["created_by"]
};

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

describe("the full scope (a person's own erasure request)", () => {
  test("what an approved `full` erasure WRITES, and through which column, is pinned exactly", () => {
    const plan = buildSubjectPlan(descriptorsForScope(ALL, "full"), SUBJECT);

    expect(
      erasureTargets(plan).map(
        (entry) =>
          `${entry.key}|${entry.erasure}|${entry.erasureMatches.map((m) => m.column).join("+")}`
      )
    ).toEqual(FULL_TARGETS);
  });

  test("the actor columns of every writing descriptor are exactly the pinned ones, and none of them is written through", () => {
    const actual: Record<string, string[]> = {};

    for (const descriptor of ALL) {
      if (
        !["anonymize", "hard_delete", "status_transition_then_purge"].includes(
          descriptor.erasure
        )
      ) {
        continue;
      }

      const actors = descriptor.subjectColumns
        .filter((column) => column.kind === "actor")
        .map((column) => column.column);

      if (actors.length > 0) actual[descriptor.key] = actors;
    }

    expect(actual).toEqual(ACTOR_COLUMNS_OF_WRITERS);

    const plan = buildSubjectPlan(ALL, SUBJECT);

    for (const entry of erasureTargets(plan)) {
      const written = new Set(entry.erasureMatches.map((m) => m.column));

      for (const column of ACTOR_COLUMNS_OF_WRITERS[entry.key] ?? []) {
        expect(written.has(column)).toBe(false);
      }
    }
  });
});

describe("an erasure writes through SUBJECT columns only (the actor stamps are left alone)", () => {
  test("every writing descriptor classifies EVERY column, and has at least one subject column", () => {
    // Not derived from the plan (whose `erasureMatches` is subject-only by
    // construction, so asserting that of it can never fail): read from the
    // descriptors themselves, the thing a one-word edit changes.
    for (const descriptor of ALL) {
      if (
        !["anonymize", "hard_delete", "status_transition_then_purge"].includes(
          descriptor.erasure
        ) ||
        descriptor.subjectVia
      ) {
        continue;
      }

      expect(
        descriptor.subjectColumns
          .filter((column) => column.kind === undefined)
          .map((column) => `${descriptor.key}.${column.column}`)
      ).toEqual([]);
      expect(
        descriptor.subjectColumns.some((column) => column.kind === "subject")
      ).toBe(true);
    }
  });

  test("the profile is erased through its id only, never through created_by / updated_by / deleted_by / restored_by", () => {
    const plan = buildSubjectPlan(ALL, SUBJECT);
    const profiles = plan.entries.find(
      (entry) => entry.key === "profile_identity.profiles"
    )!;

    expect(profiles.erasureMatches.map((m) => m.column)).toEqual(["id"]);
    // The export reaches the stamped profiles too, but only as METADATA (Issue
    // #1845, contract 4.23.0): `actorMatches` are read separately and never
    // return a name. See `tests/subject-export-actor-rows.test.ts`.
    expect(profiles.actorMatches.map((m) => m.column).sort()).toEqual(
      ["created_by", "deleted_by", "restored_by", "updated_by"].sort()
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
        erasureWrites(plan).map((entry) => [
          entry.key,
          entry.tableName,
          entry.erasure
        ])
      );
    }
  });

  test("names the tables a module's own eraser writes, once each (#2341)", () => {
    const of = (scope: "full" | "account_class") =>
      erasurePreviewForScope(ALL, scope)
        .map((row) => row.key)
        .filter((key) => key.startsWith("whatsapp_delivery."));

    expect(of("full")).toEqual([
      "whatsapp_delivery.whatsapp_consents",
      "whatsapp_delivery.whatsapp_delivery_attempts",
      "whatsapp_delivery.whatsapp_media_requests",
      "whatsapp_delivery.whatsapp_messages",
      "whatsapp_delivery.whatsapp_service_windows",
      "whatsapp_delivery.whatsapp_suppressions"
    ]);
    expect(of("account_class")).toEqual([]);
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
