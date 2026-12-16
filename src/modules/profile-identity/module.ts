import { defineModule } from "../_shared/module-contract";
import { PLATFORM_SECTION_ACCESS } from "../_shared/platform-sidebar-sections";

export const profileIdentityModule = defineModule({
  key: "profile_identity",
  name: "Profile Identity",
  version: "1.0.0",
  status: "active",
  description:
    "Canonical person/organization profile lifecycle: CRUD/list/search/soft-delete, typed identifiers (email/phone/national_id/tax_id/...) with normalization/hashing/masking, and cross-module entity links (employee, vendor, customer, tax party, ...).",
  dependencies: ["tenant_admin"],
  capabilities: {
    // Issue #1678: the one writer of `awcms_profile_entity_links`.
    provides: ["profile_entity_link"]
  },
  api: {
    openApiPath: "openapi/modules/profile-identity.openapi.yaml",
    basePath: "/api/v1/profiles"
  },
  /**
   * `/admin/profiles` existed as a hand-written entry in `AdminLayout.astro`'s
   * static array and was unknown to the registry — so `GET /api/v1/modules`
   * reported this module as having no admin surface while the page shipped.
   * `requiredPermission` is the exact key the page itself gates its read on.
   */
  navigation: [
    {
      labelKey: "admin.layout.nav_profiles",
      path: "/admin/profiles",
      sectionLabelKey: PLATFORM_SECTION_ACCESS,
      sectionScope: "shared",
      order: 10,
      requiredPermission: "profile_identity.profile_management.read"
    }
  ],
  /**
   * The two key rings that protect `national_id` and `tax_id` at rest (ADR-0182,
   * Issue #1704). Declared here, where `identifier-protection.ts` reads them.
   * Optional as a whole: an install that never stores a NIK or NPWP carries no
   * secret for it; a protected write without them answers `503
   * IDENTIFIER_PROTECTION_UNCONFIGURED` (no plaintext fallback). The pair rules
   * (set together, share no key with each other or with any other ring) are in
   * `identifierProtectionKeyProblems`; the secrets are web-only (central
   * `WEB_ONLY`: no job holds them in release N).
   */
  environment: {
    rules: [
      {
        name: "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
        type: "string",
        secret: true
      },
      { name: "PROFILE_IDENTIFIER_HASH_KEYS", type: "string", secret: true }
    ]
  },
  permissions: [
    {
      activityCode: "profile_management",
      action: "read",
      description: "Read profile records"
    },
    {
      activityCode: "profile_management",
      action: "create",
      description: "Create profile records"
    },
    {
      activityCode: "profile_management",
      action: "update",
      description: "Update profile records"
    },
    {
      activityCode: "profile_management",
      action: "delete",
      description: "Soft delete profile records"
    },
    {
      activityCode: "profile_management",
      action: "restore",
      description: "Restore soft-deleted profile records"
    }
  ],
  /**
   * Issue #1688, epic #1397: the retention answer for the two profile tables
   * this module writes. Owner decision of 6 December 2026 (comment on #1397,
   * class "Identitas & akun"): kept while the account is active, anonymised 90
   * days after a soft delete (ADR-0094). A reasoned refusal is the mechanism
   * `data-lifecycle.md` names for a table whose lifecycle is a person's, not an
   * age. Each reason says what is and is NOT automated, so nothing reads as a
   * promise the code does not keep.
   *
   * `awcms_profile_entity_links` has a writer since Issue #1678
   * (`profile-entity-link-port-adapter.ts`, for the optional lead link of
   * `crm_leads`), so its answer is the entry below: bounded by the number of
   * linked entities, and every link is DELETED when it ends (never kept), which
   * is also what keeps `sql/940` from holding a profile for a dead association.
   */
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_profiles",
        reason:
          "Issue #1688, class 'Identitas & akun' (owner decision 2026-12-06). One row per person or organisation a tenant records, created only through person-profile.ts (an account needs one, awcms_identities.profile_id) and party-directory.ts (a module registering a customer, supplier or other party), never as a side effect of a page view: the ceiling follows accounts and registered parties. Basis: operational, the profile is the record the rest of the tenant's data refers to. Policy: kept while the account is active; display_name and legal_name are anonymised 90 days after the owning account is deactivated (ADR-0094). Automated since Issue #1834 for the profile of an ACCOUNT: the 90-day proposal of the account (identity_access, sql/880 and sql/881) is approved by a human checker and the same erasure overwrites the profile's names and identifiers. Automated since Issue #1843 for a profile with no account (a registered customer, supplier or other party) that is soft-deleted (deleted_at, restorable) for 90 days: the job data-lifecycle:retained-profile-anonymization:run overwrites display_name and legal_name AUTONOMOUSLY, with no checker (owner decision of 2026-12-07, ADR-0188), through awcms_anonymize_retained_profiles (sql/940), a SECURITY DEFINER function owned by a no-login role that is floored in the database (RESTRICTIVE policies on the 90 days and on the sentinel it may write, no UPDATE on deleted_at); a profile an account refers to is never touched by it, and a legal hold on the profile_identity class pauses it; risk_level and verification_status stay, they are CHECK-constrained enums that identify nobody once the name is gone."
      },
      {
        table: "awcms_profile_identifiers",
        reason:
          "Issue #1688, class 'Identitas & akun' (owner decision 2026-12-06). One row per identifier of a profile (email, phone, national or tax id, a partner code), written only by identifier-directory.ts (the profile API and the modules registering a party), and at most one live row per value by the unique indexes, so the ceiling is profiles times the identifiers a person has, not traffic. Basis: operational, the identifier is how a person is found and contacted. Policy: kept while the profile is; a soft delete (deleted_at) starts the clock and the row is to be anonymised 90 days later (ADR-0094). Anything that anonymises it MUST overwrite every column that can hold the value, which after ADR-0182 release N are five: normalized_value, value_hash, masked_value, value_encrypted and value_hash_keyed, exactly the list the subject-data descriptor anonymises; clearing only the plaintext would leave the ciphertext beside it. The approved 90-day anonymisation of an account (Issue #1834) runs that same erasure for every identifier of the account's profile, all five columns (proved in tests/integration/retention-anonymization-decide.integration.test.ts). Automated since Issue #1843 (ADR-0188), by the same autonomous job and with all five columns in one statement: an identifier soft-deleted on its own (deleted_at) while the person stays, and the identifiers of a profile that is due (softDeleteParty does not cascade to them). The release that drops the plaintext for national_id and tax_id (ADR-0182 contract release) does not change this policy."
      },
      {
        table: "awcms_profile_entity_links",
        reason:
          "Issue #1678 (owner decision O6 of 2026-12-06, ADR-0153 section 5). Written only by profile-entity-link-port-adapter.ts, for a human-verified link of a CRM lead to a canonical profile: one row per (tenant, module, entity type, entity) by unique index, and the lead side is bounded by the leads of a tenant that a person chose to link, never by traffic. The row holds an association, an evidence method code, an opaque evidence reference and the tenant user who linked it: no name, no identifier. Policy: a link is DELETED when it ends (a person removes it, or the erasure of the lead removes it, or soft-deleting the profile removes it), never revoked-and-kept, because any row here keeps its profile out of the 90-day anonymisation (sql/940, live: any) and a kept row would hold a profile for a record that no longer means anything; the facts of an ended link live in the audit log. A subject erasure of the profile hard-deletes its rows (ADR-0094)."
      }
    ]
  },
  /**
   * ADR-0094 wave 2 (Issue #557) — the person's own record, and the one place a
   * subject request reaches by a THIRD id.
   *
   * Nothing on `awcms_profiles` carries a tenant-user or identity id: the link
   * runs the other way, from `awcms_identities.profile_id`. That is why
   * `SubjectDataColumn.references` grew a `"profile"` member rather than these
   * two tables naming a column they do not have.
   */
  subjectData: [
    {
      key: "profile_identity.profiles",
      tableName: "awcms_profiles",
      ownerModuleKey: "profile_identity",
      subjectColumns: [
        { column: "id", references: "profile", kind: "subject" },
        { column: "created_by", references: "tenant_user", kind: "actor" },
        { column: "updated_by", references: "tenant_user", kind: "actor" },
        { column: "deleted_by", references: "tenant_user", kind: "actor" },
        { column: "restored_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      // NOT severed with the identity row, and this is the table that shows why
      // that distinction earns its name: `display_name`, `legal_name` and
      // `risk_level` are COPIES of personal detail living here. Anonymising
      // `awcms_identities` makes the login address unresolvable and leaves
      // every one of them standing.
      erasure: "anonymize",
      actorRowColumns: ["profile_type"],
      rationale:
        "The person themselves: the name they are known by, the legal name behind it, and the verification and risk assessments this tenant made ABOUT them. An assessment somebody else recorded about a person is exactly what a subject-access request is for, and there is no other table it can be read from.",
      // The comment above described the defect and the fix was missing:
      // until ADR-0108 this descriptor named no column at all, because the only
      // list available was `redactedColumns` and naming the person's NAME there
      // would have withheld it from their own subject-access export. So the
      // erasure ran, reported `anonymize`, wrote nothing, and left
      // `display_name` and `legal_name` exactly as they were.
      //
      // `verification_status` and `risk_level` stay: both are CHECK-constrained
      // enums that no sentinel satisfies, and neither identifies anybody once
      // the name is gone.
      anonymizedColumns: ["display_name", "legal_name"]
    },
    {
      key: "profile_identity.profile_identifiers",
      tableName: "awcms_profile_identifiers",
      ownerModuleKey: "profile_identity",
      subjectColumns: [
        { column: "profile_id", references: "profile", kind: "subject" },
        { column: "deleted_by", references: "tenant_user", kind: "actor" },
        { column: "restored_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "anonymize",
      rationale:
        "Every email address, phone number and national identifier held for this person. The most sensitive rows in the schema and the ones a subject most needs to see; `normalized_value` is the identifier in the clear, so the export carries the MASKED form only until the export projection of ADR-0182 (release N+2 and later) hands the subject their own value through the export authority.",
      // `normalized_value` is the plaintext identifier and `value_hash` is the
      // lookup key derived from it — handing back either would turn a subject's
      // own export into a re-identification oracle for the hashing scheme every
      // other row in this table uses. `value_encrypted` and `value_hash_keyed`
      // (ADR-0182, release N) are the ciphertext and the keyed lookup key of the
      // same value: the generic export never decrypts, and never hands out a
      // ciphertext or a hash.
      redactedColumns: [
        "normalized_value",
        "value_hash",
        "value_encrypted",
        "value_hash_keyed"
      ],
      // `masked_value` is the third one, and it was never written by anything:
      // `j***@e***` alongside a name is a re-identification, so an erasure that
      // scrubs the clear value and the hash while leaving the mask has erased
      // the parts nobody reads. `value_hash` is under a partial unique index —
      // the executor derives that and gives each row its own sentinel, so a
      // person with two identifiers no longer aborts the erasure.
      //
      // `value_encrypted` and `value_hash_keyed` (ADR-0182) are overwritten too:
      // an erasure that scrubs the plaintext and leaves the ciphertext beside it
      // has erased the part nobody reads. `value_hash_keyed` is under a partial
      // unique index, so it receives the per-row `[erased]:<uuid>` sentinel the
      // format CHECK of sql/690 admits (tests/integration/identifier-protection).
      anonymizedColumns: [
        "normalized_value",
        "value_hash",
        "masked_value",
        "value_encrypted",
        "value_hash_keyed"
      ]
    },
    {
      key: "profile_identity.profile_entity_links",
      tableName: "awcms_profile_entity_links",
      ownerModuleKey: "profile_identity",
      subjectColumns: [
        { column: "profile_id", references: "profile", kind: "subject" },
        { column: "linked_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "hard_delete",
      rationale:
        "Which business records in other modules point at this person, and in what role. The row is nothing but the association itself, so it exports as the map a subject needs and is removed outright when the association must end."
    }
  ]
});
