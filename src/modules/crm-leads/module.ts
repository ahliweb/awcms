import { defineModule } from "../_shared/module-contract";
import type {
  HighVolumeTableDescriptor,
  SubjectDataDescriptor
} from "../_shared/module-contract";
import {
  CONTACT_LINKS_ACTIVITY_CODE,
  CONTACT_POINTS_ACTIVITY_CODE,
  PROFILE_LINKS_ACTIVITY_CODE,
  CONVERSIONS_ACTIVITY_CODE,
  CRM_LEADS_EVENT_TYPES,
  CRM_LEADS_MODULE_KEY,
  EXTENSIONS_ACTIVITY_CODE,
  LEADS_ACTIVITY_CODE,
  MANUAL_CONVERSIONS_ACTIVITY_CODE,
  MERGES_ACTIVITY_CODE,
  MILESTONES_ACTIVITY_CODE,
  NOTES_ACTIVITY_CODE,
  PIPELINES_ACTIVITY_CODE,
  REPORTS_ACTIVITY_CODE,
  STAGES_ACTIVITY_CODE
} from "./domain/crm-leads-constants";

function stamps(input: {
  key: string;
  tableName: string;
  columns: string[];
  rationale: string;
  redactedColumns?: string[];
}): SubjectDataDescriptor {
  return {
    key: `${CRM_LEADS_MODULE_KEY}.${input.key}`,
    tableName: input.tableName,
    ownerModuleKey: CRM_LEADS_MODULE_KEY,
    subjectColumns: input.columns.map((column) => ({
      column,
      references: "tenant_user" as const
    })),
    exportable: false,
    erasure: "severed_with_subject_row",
    rationale: input.rationale,
    ...(input.redactedColumns ? { redactedColumns: input.redactedColumns } : {})
  };
}

/** The lead's own person has no tenant membership; the controller erases it through the anonymize endpoint. */
const LEAD_PERSON_NOTE =
  "The lead's own person (a prospect) is not a tenant member, so ADR-0094's per-member registry cannot reach them; a controller answers their access request through POST /api/v1/crm-leads/leads/{id}/subject-export (Issue #1684: masked contact points, no free text, no staff identifier) and their erasure request through POST /api/v1/crm-leads/leads/{id}/anonymize (both found by an exact keyed-hash lookup), which erases the name, every contact point, every free-text reason and note, the text of every staff note, every typed extension value and the evidence reference of every milestone while keeping the non-personal funnel facts (ADR-0153 section 7).";

/**
 * `crm_leads` — the reusable lead/prospect pipeline (Issue #1166, ADR-0153).
 *
 * A PRE-CUSTOMER context. It owns the lead and nothing else: no customer (N1),
 * no identity (N2), no consent (N3), no conversation or inbox (N4), no workflow
 * engine or messaging (N5), no coupling to a downstream product (N6).
 *
 * ## Status
 *
 * `active` since the operator screens landed (`/admin/crm-leads`, its `/{id}`
 * detail and `/settings`, then the write screens `/new`, `/deleted` and, under
 * a lead, `/edit`, `/merge` and `/conversion`, each with its `navigation` entry
 * or its parent page in the same change: ADR-0021 criterion 1). The capability itself ships OFF at three levels
 * (ADR-0153 section 1): the deployment switch `CRM_LEADS_ENABLED`, Module
 * Management's per-tenant enable, and the module's own tenant switch (default
 * off); with the deployment switch off the screens say so instead of failing.
 * Every route is default-deny.
 */
/**
 * Why every crm_leads table below is narrower than the default of all four verbs
 * (ADR-0153 / `sql/342`, Issue #1166, moved from the central
 * `RETIRED_TENANT_TABLE_PRIVILEGES` map by Issue #1471): NOT retired, the lead
 * pipeline is actively written. DELETE is removed everywhere (a lead is
 * soft-deleted or anonymised, a conversion is reversed, a merge rolled back,
 * never removed by the runtime). UPDATE is ALSO removed from the immutable
 * catalog (revisions, stages, edges) and the append-only touches and
 * assignments; the triggers of sql/344 bind the owner as well.
 */
const CRM_LEADS_PRIVILEGE_REASON =
  "ADR-0153 / sql/342 (Issue #1166). The lead pipeline is actively written but never deleted by the runtime: DELETE is removed everywhere, and UPDATE is also removed from the immutable catalog (revisions, stages, edges) and the append-only touches and assignments; the triggers of sql/344 bind the owner as well.";

export const crmLeadsModule = defineModule({
  key: CRM_LEADS_MODULE_KEY,
  name: "CRM Leads",
  version: "0.1.0",
  status: "active",
  // Issue #1672: the eligible-owner picker on the lead screen's script (a paged
  // GET of `eligible-owners`, option rendering with `textContent`, the pick
  // routed through the SAME assign call). Measured +774 B over the budget on a
  // clean build; margin 140 B. Re-measured after rebasing onto main
  // (2026-12-07): CI measured 175 B over, so +315 B (175 B + 140 B margin).
  // Issue #1671: the erasure screen's script (acknowledgement box, confirm
  // dialog, the idempotent POST and the text-only result) adds +1,702 B
  // (1,562 B over the budget + 140 B margin) on top: 1,229 + 1,702.
  // Issue #1677: the lead screen's staff-notes section (an add form and an
  // erase button routed through the shared helpers, the erase behind the shared
  // confirm dialog). Measured on a clean build (2026-12-07): with the allowance
  // as it was the app total was 300 B over the effective budget, so +440 B
  // (300 B over + 140 B margin).
  // Issue #1670: the pipeline editor's script (stage and edge rows, the
  // key-dependent selects, the migration rows and the idempotent POST), shared
  // by both editor screens. Measured on a clean build: 6,370 B over the budget,
  // so +6,510 B (6,370 B over + 140 B margin): 3,371 + 6,510. Then +200 B
  // (measured 36 B over + margin) when the row clone moved from innerHTML to a
  // DOM clone of `template.content` (OpenGrep insecure-innerhtml, PR #2152).
  clientAssetAllowance: {
    appBytes: 10_081,
    reason:
      "Lead screen's eligible-owner picker (#1672), the data-subject erasure screen's script (#1671), the staff-notes section's add and erase handlers (#1677) and the pipeline editor's script (#1670)."
  },
  description:
    "The reusable lead/prospect pipeline (Issue #1166, ADR-0153): a PRE-CUSTOMER context that never owns the customer, the identity or the consent. A tenant defines pipelines whose stage catalog is VERSIONED (a published revision, its stages and its allowed edges are immutable by database trigger; changing a pipeline publishes a new revision and moves leads out of removed stages only through an explicit, audited stage migration), with a CLOSED platform category per stage (new, working, qualified, converted, lost, disqualified) so reports never depend on tenant stage names, and declarative edge guards from a closed set (owner assigned, contact point present, reason required; no expression language). Lead intake (manual, import, api) is idempotent on the source key (kind, channel account, external event id) as well as on the Idempotency-Key; the first source touch is immutable and later touches are appended. Contact points are ciphertext plus a per-tenant, per-kind keyed hash plus a masked form; identity CANDIDATES are exact hash matches inside one tenant and never a merge; a merge is human-verified, concurrency-checked, idempotent, audited and undoable within the tenant's window. Every stage change is an append-only transition row naming the revision it happened under, decided under a row lock with optimistic concurrency. A conversion is RECORDED from the customer authority's confirmation (an opaque external customer reference, never a customer) or a flagged manual path, and reversed by event, never by editing history. Outbox events carry opaque ids and attribution references only. Soft delete, restore and anonymising erasure that keeps funnel counts. A CrmLeadPort lets a downstream authority read lead state and confirm or reverse a conversion. Contact link evidence (Issue #1500, ADR-0148 section 6) is the ONE audited path by which a platform contact is linked to a lead: a method from a CLOSED deterministic list, opaque references only, soft revocation, no deletion.",
  dependencies: [
    "tenant_admin",
    "identity_access",
    "logging",
    "module_management",
    // The outbox: every lead write and its event commit in one transaction.
    "domain_event_runtime",
    // `normalizeIdentifierValue` / `maskIdentifierValue` only: the SAME
    // normalizer the identity module uses. No profile is ever written (N2).
    "profile_identity"
  ],
  type: "domain",
  api: {
    openApiPath: "openapi/modules/crm-leads.openapi.yaml",
    basePath: "/api/v1/crm-leads"
  },
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [...CRM_LEADS_EVENT_TYPES]
  },
  capabilities: {
    // Issue #1676: `lead_consent_reference` is the one door through which the
    // consent authority (downstream, ADR-0148 section 2.5; no in-repo caller)
    // stores an OPAQUE consent reference on a lead. No consent status is kept.
    provides: ["crm_lead", "lead_consent_reference"],
    // The optional lead-to-profile link (Issue #1678, ADR-0153 N2): written only
    // through `profile_identity`'s own port, never a profile table.
    //
    // Issue #1943: an intake rule may only name a website source that exists
    // for the caller's tenant, asked through `WebsiteSourcePort`. Composed by
    // the intake-rule route, so `crm_leads` imports nothing from
    // `website_engagement`. Optional (ADR-0153 L12): without it, creating or
    // enabling a rule is refused (fail closed).
    // Issue #1674: the same for an `inbound_message` rule, which may only name a
    // customer Telegram bot of the tenant, asked through `TelegramBotSourcePort`.
    consumes: [
      { capability: "profile_entity_link", providedBy: "profile_identity" },
      {
        capability: "website_source",
        providedBy: "website_engagement",
        optional: true
      },
      {
        capability: "telegram_bot_source",
        providedBy: "telegram_engagement",
        optional: true
      }
    ]
  },
  domainEventConsumers: [
    {
      name: "crm_leads.website_form_intake",
      description:
        "crm_leads consumer — awcms.website_engagement.submission.received (Issue #1674, ADR-0153 section 4, ADR-0155): turns a website submission into a lead ONLY under the tenant's enabled intake rule for that source (disabled by default; an enabled rule states a legal basis and names the kinds, `lead` and `contact`; `interaction` never). The dispatcher role holds no privilege on the lead tables, so the lead (no name, no contact point, no owner, source touch website_form filed under the website source with the submission id as its key, the rule's legal basis) is written by the SECURITY DEFINER function awcms_crm_lead_website_intake (sql/720, owner awcms_crm_lead_intaker), which also verifies the submission exists for the tenant, source and kind and is not withdrawn; the consumer writes the lead.created event and the audit row in the same transaction. An event that is not the registered type, version, producer or shape is refused and logged, never retried; a skip writes nothing. The payload is ids and attribution only: no name, no address, no message.",
      eventTypes: ["awcms.website_engagement.submission.received"],
      eventVersions: ["1.0"],
      handle: async (tx, event, ctx) => {
        const { handleWebsiteSubmissionReceived } =
          await import("./application/website-form-intake-consumer");

        await handleWebsiteSubmissionReceived(tx, ctx.tenantId, event);
      }
    },
    {
      name: "crm_leads.inbound_message_intake",
      description:
        "crm_leads consumer — awcms.telegram_engagement.interaction.received (Issue #1674, ADR-0153 section 4, O8; owner decision of 16 December 2026): turns the first QUALIFYING message (after the rule was enabled) of a customer Telegram contact into a lead ONLY under the tenant's enabled intake rule for that channel account (disabled by default; an enabled rule states a legal basis and names the kind `message`; a `/start` or a membership update never creates a lead). One lead per contact, keyed (inbound_message, channel account, contact reference). The dispatcher role holds no privilege on the lead tables, so the lead (no name, no contact point, no link to the contact, no owner, source touch inbound_message filed under the channel account with the contact reference as its key, the rule's legal basis) is written by the SECURITY DEFINER function awcms_crm_lead_inbound_intake (sql/945, owner awcms_crm_lead_inbound_intaker, its own NOLOGIN role), which also verifies that the message receipt exists for the tenant, account and contact and that the contact is still started with no opt-out in the consent ledger (a stopped, blocked, erased or opted-out contact creates nothing, finally for that message); the consumer writes the lead.created event and the audit row in the same transaction. An event that is not the registered type, version, producer or shape is refused and logged, never retried; a skip writes nothing. The payload is ids and kinds only: no name, no Telegram id, no message text.",
      eventTypes: ["awcms.telegram_engagement.interaction.received"],
      eventVersions: ["1.0"],
      handle: async (tx, event, ctx) => {
        const { handleTelegramInteractionReceived } =
          await import("./application/inbound-message-intake-consumer");

        await handleTelegramInteractionReceived(tx, ctx.tenantId, event);
      }
    }
  ],
  permissions: [
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read leads with MASKED contact points, their stage, source touches, transition history, assignments, merges and conversions, the pipelines and the tenant switch"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "create",
      description:
        "Create a lead through the manual, import or API intake path (idempotent on the source key)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "update",
      description:
        "Change a lead's display name, add a contact point or a later source touch (optimistic concurrency)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "assign",
      description:
        "Assign or unassign the owner of a lead (high-risk, audited at warning)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "delete",
      description:
        "Soft-delete a lead (reversible: it can be restored); funnel counts are kept (high-risk, audited at warning)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "anonymize",
      // ADR-0141 / Issue #1868: the erasure is irreversible, so the chokepoint
      // refuses a holder who has no active MFA factor (`403
      // MFA_ENROLMENT_REQUIRED`), and the route still asks an enrolled holder
      // for a fresh step-up. Code, not a column: no row can clear it.
      requiresMfaEnrolment: true,
      description:
        "Anonymise a lead irreversibly on a data subject's erasure request; funnel counts are kept. Requires an enrolled MFA factor (high-risk, audited at warning)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "restore",
      description: "Restore a soft-deleted lead (high-risk, audited at warning)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "export",
      description:
        "Export the live leads the caller may read as a CSV file (masked contact points only, formula-neutralised cells, at most 5,000 rows; high-risk, audited at warning)"
    },
    {
      activityCode: LEADS_ACTIVITY_CODE,
      action: "subject_export",
      // Issue #1684: a disclosure of ONE prospect's whole record, so the
      // chokepoint refuses a holder who has no active MFA factor (`403
      // MFA_ENROLMENT_REQUIRED`) and the route asks an enrolled holder for a
      // fresh step-up, exactly as the erasure does. Code, not a column.
      requiresMfaEnrolment: true,
      description:
        "Export ONE lead's own data for the data subject's access request as JSON (masked contact points only, staff notes as metadata only; requires an enrolled MFA factor; high-risk, audited at critical)"
    },
    {
      activityCode: CONTACT_POINTS_ACTIVITY_CODE,
      action: "reveal",
      description:
        "Reveal ONE contact point of ONE lead in clear (also needs leads.read for that lead; at most 30 attempts per person in 60 minutes; high-risk, audited at warning)"
    },
    {
      activityCode: STAGES_ACTIVITY_CODE,
      action: "update",
      description:
        "Move a lead along an allowed edge of its pipeline; the edge guard is re-checked in the transaction (audited)"
    },
    {
      activityCode: MERGES_ACTIVITY_CODE,
      action: "manage",
      description:
        "Merge two leads of the same pipeline after human review, and roll a merge back within the undo window (high-risk, audited at warning)"
    },
    {
      activityCode: PIPELINES_ACTIVITY_CODE,
      action: "configure",
      description:
        "Create a pipeline, publish a new immutable revision of its stage catalog (moving leads out of removed stages explicitly), and switch the module on or off for the tenant (high-risk, audited at warning)"
    },
    {
      activityCode: CONVERSIONS_ACTIVITY_CODE,
      action: "approve",
      description:
        "Record a conversion confirmed by the customer authority with its opaque customer reference, and record its reversal (high-risk, audited at warning)"
    },
    {
      activityCode: MANUAL_CONVERSIONS_ACTIVITY_CODE,
      action: "create",
      description:
        "Record a MANUAL conversion with no confirming authority; stored as authority_unconfirmed and reported separately (audited at warning)"
    },
    {
      activityCode: CONTACT_LINKS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read contact link evidence: which platform contact was linked to which lead, by which closed method, who recorded it and whether it was revoked"
    },
    {
      activityCode: CONTACT_LINKS_ACTIVITY_CODE,
      action: "create",
      description:
        "Record that a platform contact was linked to a lead, with a method from the closed deterministic list (high-risk, audited at warning)"
    },
    {
      activityCode: CONTACT_LINKS_ACTIVITY_CODE,
      action: "revoke",
      description:
        "Revoke a contact link; the evidence row is kept (high-risk, audited at warning)"
    },
    {
      activityCode: PROFILE_LINKS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read which canonical profile a lead is linked to, with the evidence method and who linked it (ids only, never a profile name)"
    },
    {
      activityCode: PROFILE_LINKS_ACTIVITY_CODE,
      action: "create",
      description:
        "Link a lead to a canonical profile after human verification, backed by a live contact link evidence row of the same lead (high-risk, audited at warning)"
    },
    {
      activityCode: PROFILE_LINKS_ACTIVITY_CODE,
      action: "revoke",
      description:
        "Remove the link between a lead and a canonical profile (high-risk, audited at warning)"
    },
    {
      activityCode: REPORTS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read the lead funnel report: transition counts per day, pipeline revision, kind and target category, with the definition version (aggregates only; a caller confined by business scope sees only the pipelines it covers)"
    },
    {
      activityCode: EXTENSIONS_ACTIVITY_CODE,
      action: "configure",
      description:
        "Declare, relabel and archive the tenant's typed lead extension fields (non-PII only; high-risk, audited at warning)"
    },
    {
      activityCode: MILESTONES_ACTIVITY_CODE,
      action: "configure",
      description:
        "Create, relabel and archive the tenant's business milestone types: the codes a lead can be marked with (high-risk, audited at warning)"
    },
    {
      activityCode: NOTES_ACTIVITY_CODE,
      action: "read",
      description:
        "Read the free-text staff notes of the leads the caller may see"
    },
    {
      activityCode: NOTES_ACTIVITY_CODE,
      action: "create",
      description:
        "Add a free-text staff note to an open lead the caller may see (audited; the text is never in the audit row)"
    },
    {
      activityCode: NOTES_ACTIVITY_CODE,
      action: "delete",
      description:
        "Erase a staff note: the text is removed for good and a tombstone remains (audited at warning)"
    }
  ],
  navigation: [
    {
      labelKey: "admin.layout.nav_crm_leads",
      path: "/admin/crm-leads",
      order: 86,
      requiredPermission: "crm_leads.leads.read"
    },
    {
      labelKey: "admin.layout.nav_crm_leads_settings",
      path: "/admin/crm-leads/settings",
      order: 87,
      requiredPermission: "crm_leads.pipelines.configure"
    },
    {
      labelKey: "admin.layout.nav_crm_leads_new",
      path: "/admin/crm-leads/new",
      order: 88,
      requiredPermission: "crm_leads.leads.create"
    },
    {
      labelKey: "admin.layout.nav_crm_leads_deleted",
      path: "/admin/crm-leads/deleted",
      order: 89,
      requiredPermission: "crm_leads.leads.restore"
    },
    {
      // Issue #1670: the editor of a pipeline's revisions (`/settings/{id}`) is
      // reached from the settings screen, like `/{id}` from the list.
      labelKey: "admin.layout.nav_crm_leads_pipeline_new",
      path: "/admin/crm-leads/settings/pipelines/new",
      order: 90,
      requiredPermission: "crm_leads.pipelines.configure"
    }
  ],
  // Issue #1471: the narrowed `awcms_app` privileges, moved verbatim from the
  // central `RETIRED_TENANT_TABLE_PRIVILEGES` map. Compared exactly, both ways,
  // by `security:readiness`.
  expectedPrivileges: [
    {
      // sql/720: a rule is switched off, never deleted.
      table: "awcms_crm_lead_intake_rules",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_leads_settings",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_pipelines",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_pipeline_revisions",
      appMay: ["SELECT", "INSERT"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_pipeline_stages",
      appMay: ["SELECT", "INSERT"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_pipeline_transitions",
      appMay: ["SELECT", "INSERT"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    // `awcms_crm_leads` is NOT declared here: since Issue #1485 O2 (sql/970) the
    // dispatcher role reads four columns of it, so it has a central entry in
    // `scripts/security-readiness.ts` (RETIRED_TENANT_TABLE_PRIVILEGES, the same
    // SELECT/INSERT/UPDATE) and a descriptor may not repeat a centrally owned table.
    {
      table: "awcms_crm_lead_contact_points",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_lead_contact_reveal_budgets",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/1021 (Issue #2336). The attempts of one person to reveal a contact. DELETE is removed: a removed row would give the person a new hour. INSERT and UPDATE stay (one statement counts an attempt; another stamps the audited refusal; the generic erasure of a person empties both columns)."
    },
    {
      table: "awcms_crm_lead_source_touches",
      appMay: ["SELECT", "INSERT"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_lead_transitions",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_lead_assignments",
      appMay: ["SELECT", "INSERT"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_lead_conversions",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_lead_merges",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: CRM_LEADS_PRIVILEGE_REASON
    },
    {
      table: "awcms_crm_extension_fields",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/810 (Issue #1679). A typed extension declaration is archived, never deleted: DELETE is removed. UPDATE stays (label, archive); a trigger fixes the key, type, cap, enum values and the pii flag for every role, and a CHECK refuses pii = true (O9, fail-closed)."
    },
    {
      table: "awcms_crm_lead_extensions",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/810 (Issue #1679). A value is cleared in place (NULL), never deleted: DELETE is removed and a trigger binds the owner as well. UPDATE stays (set, clear, erase with the lead); a trigger checks every value against its declaration."
    },
    {
      table: "awcms_crm_milestone_types",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/800 (Issue #1680). A milestone type is archived, never deleted: DELETE is removed. UPDATE stays (relabel, evidence flag, archive); a trigger fixes the code, tenant and creation stamp for every role."
    },
    {
      table: "awcms_crm_lead_milestones",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/800 + sql/821 (Issue #1680, audit M1). A recorded milestone is an append-only fact: DELETE is removed, and UPDATE is granted ONLY because the anonymising erasure must clear the evidence reference; the guard trigger of sql/821 allows that one change (the reference to NULL, for a milestone of an anonymised lead) and refuses every other, binding the owner as well."
    },
    {
      table: "awcms_crm_lead_notes",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason:
        "sql/790 (Issue #1677). DELETE is removed (a note is erased in place, its text removed, and the row kept as a tombstone). UPDATE stays because the erasure is an UPDATE, but the guard trigger of sql/790 allows only live -> erased and binds the owner as well."
    }
  ],
  // Issue #1467: reasoned refusals this module owns, moved verbatim from the
  // central `BOUNDED_BY_DESIGN` / `NO_SUBJECT_DATA` lists.
  exemptions: {
    boundedByDesign: [
      {
        table: "awcms_crm_lead_intake_rules",
        reason:
          "Issue #1674 / ADR-0153 section 4. AUTHORED by a tenant-wide holder of `pipelines.configure`, unique per (tenant, source kind, source) and switched off, never deleted: the ceiling is the number of website sources of a tenant (itself bounded by `website_engagement`). No request path or job inserts one. It states the controller's choices (which pipeline, which kinds, which legal basis) and holds no personal data."
      },
      {
        table: "awcms_crm_leads_settings",
        reason:
          "ADR-0153 / Issue #1166. One row per tenant (primary key tenant_id), written only by a holder of `pipelines.configure`: the ceiling is the number of tenants. It holds a switch and a window length."
      },
      {
        table: "awcms_crm_lead_contact_reveal_budgets",
        reason:
          "Issue #2336. One row per person of a tenant (primary key tenant_id, tenant_user_id) with at most 30 times in it (CHECK), replaced by the next attempt: the ceiling is the number of tenant users, not the traffic."
      },
      {
        table: "awcms_crm_pipelines",
        reason:
          "ADR-0153 / Issue #1166. AUTHORED by an administrator holding `pipelines.configure`, unique per (tenant, code) and listed at most 200 per tenant; nothing in a request path or a job inserts one. A pipeline is the definition of a process, not traffic."
      },
      {
        table: "awcms_crm_pipeline_revisions",
        reason:
          "ADR-0153 / Issue #1166. One row per PUBLISHED revision of an authored pipeline, written only by `pipelines.configure` and only when the definition changes (an identical definition is refused): the ceiling is administrator edits. Immutable by trigger, and must not be purged by age: every lead transition names the revision it happened under (L10)."
      },
      {
        table: "awcms_crm_pipeline_stages",
        reason:
          "ADR-0153 / Issue #1166. At most 50 rows per revision (validator and CHECK), written only in the transaction that publishes the revision; bounded by revisions times 50. Immutable by trigger."
      },
      {
        table: "awcms_crm_extension_fields",
        reason:
          "Issue #1679. AUTHORED by a holder of `extensions.configure` and capped at 50 per tenant (counted under an advisory lock); never deleted, archived. The catalogue is the definition of a process, not traffic."
      },
      {
        table: "awcms_crm_lead_extensions",
        reason:
          "Issue #1679. One row per (lead, declared field) (unique key), so bounded by leads times at most 50 fields; a value is cleared in place and every value is erased with the lead's anonymisation. Retention basis (Issue #1830): the value is a fact about the prospect, so it lives and dies with the lead (ADR-0153 section 7, O4). Automated today: clearing a value, and the anonymising erasure of the lead. Also automated (Issue #1682, ADR-0189): the lead retention sweep `crm-leads:retention:sweep` clears every value when it anonymises an unconverted, `lost`, `disqualified` or merged-away lead past its window; a converted lead keeps its typed values (they are facts, not free text)."
      },
      {
        table: "awcms_crm_milestone_types",
        reason:
          "Issue #1680. AUTHORED by a holder of `milestones.configure` and capped at 200 per tenant (counted under an advisory lock); never deleted, archived. The catalogue is the definition of a process, not traffic."
      },
      {
        table: "awcms_crm_lead_milestones",
        reason:
          "Issue #1680. At most 100 per lead (counted under the lead's row lock), each a deliberate act of a holder of `leads.update`; append-only by trigger and a non-personal funnel fact (an opaque evidence reference and staff stamps). Retention basis (Issue #1830): the row is kept with the lead, as a funnel fact; the evidence reference, which is only a format-checked string and could carry a phone number or an identifier (audit M1), is cleared by the lead's anonymising erasure and by the lead retention sweep (Issue #1682, ADR-0189) when it anonymises the lead past its window; a converted lead's milestone references stay."
      },
      {
        table: "awcms_crm_lead_notes",
        reason:
          "Issue #1677. At most 200 LIVE notes per lead (counted under the lead's row lock) and each row a deliberate act of a holder of `notes.create`; an erased note is a tombstone without text (the only change the sql/790 trigger allows). Retention basis (Issue #1830; owner decision of 6 December 2026 that it is the lead's): free text about a prospect is kept only as long as the lead is. Automated today: a staff member's delete erases the text for good, and the lead's anonymising erasure erases every note's text. Also automated (Issue #1682, ADR-0189): the lead retention sweep `crm-leads:retention:sweep` erases every note's text when it anonymises a lead past its window, and a converted lead's notes 90 days after conversion; an age-based generic purge is not used (it would delete converted leads and cut the lead's tables apart)."
      },
      {
        table: "awcms_crm_pipeline_transitions",
        reason:
          "ADR-0153 / Issue #1166. At most 400 edges per revision (validator), written only in the transaction that publishes the revision; bounded by revisions times 400. Immutable by trigger."
      }
    ],
    noSubjectData: [
      {
        table: "awcms_crm_pipeline_stages",
        reason:
          "ADR-0153 / Issue #1166. A stage of a pipeline revision: a tenant-chosen key, name, position and closed category. It describes a step of a process; there is no actor stamp on the row (the revision carries `published_by`) and nothing about a person."
      },
      {
        table: "awcms_crm_pipeline_transitions",
        reason:
          "ADR-0153 / Issue #1166. An allowed edge between two stages of a revision with its closed guard codes. It describes a process rule; there is no actor stamp on the row and nothing about a person."
      }
    ]
  },
  subjectData: [
    stamps({
      key: "intake_rules",
      tableName: "awcms_crm_lead_intake_rules",
      columns: ["created_by", "updated_by"],
      rationale:
        "The website-form intake rules (Issue #1674). The only person-shaped columns are the stamps of the administrators who created and last changed a rule; a rule holds no prospect data."
    }),
    stamps({
      key: "settings",
      tableName: "awcms_crm_leads_settings",
      columns: ["updated_by"],
      rationale:
        "The tenant switch and merge-undo window. The only person-shaped column is the stamp of the administrator who last changed them."
    }),
    stamps({
      key: "pipelines",
      tableName: "awcms_crm_pipelines",
      columns: ["created_by", "updated_by"],
      rationale:
        "A tenant's funnel definition. It describes a process, not a person; its only person-shaped columns are administrator stamps."
    }),
    stamps({
      key: "pipeline_revisions",
      tableName: "awcms_crm_pipeline_revisions",
      columns: ["published_by"],
      rationale:
        "An immutable published version of a stage catalog. The only person-shaped column is the stamp of the administrator who published it."
    }),
    stamps({
      key: "leads",
      tableName: "awcms_crm_leads",
      columns: [
        "owner_tenant_user_id",
        "created_by",
        "updated_by",
        "deleted_by"
      ],
      rationale: `A pre-customer lead. Its tenant-user columns are the owner and the staff stamps. The five consent_ref* columns (Issue #1676, sql/951) hold the OPAQUE consent reference the consent authority wrote through the lead_consent_reference port, who wrote it and when; it is only a format-checked string (a phone number fits the pattern), so it is erased with the person: the application path clears it and a BEFORE trigger clears it for every writer of an anonymised row, the retention sweep included. The columns of the reported end of the customer relationship (Issue #2338, sql/1008) are about the lead's person, not the staff member. ${LEAD_PERSON_NOTE}`,
      redactedColumns: [
        "display_name",
        "consent_ref",
        "consent_ref_authority",
        "consent_ref_change_ref",
        "consent_ref_occurred_at",
        "consent_ref_recorded_at",
        "relationship_ended_at",
        "relationship_end_recorded_at",
        "relationship_end_change_ref",
        "relationship_end_occurred_at",
        "identity_erased_at"
      ]
    }),
    stamps({
      key: "lead_contact_points",
      tableName: "awcms_crm_lead_contact_points",
      columns: ["created_by"],
      rationale: `A lead's email, phone or platform id as ciphertext, keyed hash and masked form. The only tenant-user column is the stamp of who added it. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["value_encrypted", "value_hash", "value_masked"]
    }),
    {
      key: `${CRM_LEADS_MODULE_KEY}.lead_contact_reveal_budgets`,
      tableName: "awcms_crm_lead_contact_reveal_budgets",
      ownerModuleKey: CRM_LEADS_MODULE_KEY,
      subjectColumns: [
        {
          column: "tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        }
      ],
      exportable: true,
      erasure: "anonymize",
      anonymizedColumns: ["attempted_at", "refusal_audited_at"],
      rationale:
        "Up to 30 times at which this STAFF MEMBER asked to reveal a lead's contact, and the time of their last audited refusal (Issue #2336). It is about their own conduct: no lead, no contact point and no value. Times older than 60 minutes are dropped when they ask again, so the last ones stay until then, also after the person has left; an erasure of the person empties both columns and keeps the row, because DELETE is not granted. The audit trail, not this table, is the record of what was revealed."
    },
    stamps({
      key: "lead_source_touches",
      tableName: "awcms_crm_lead_source_touches",
      columns: ["recorded_by"],
      rationale:
        "Source attribution of a lead (kind, opaque account and campaign references, bounded UTM codes, the stated legal basis). No identifier of the prospect; the only tenant-user column is the recorder's stamp. Kept on erasure: it is a non-personal funnel fact."
    }),
    stamps({
      key: "lead_transitions",
      tableName: "awcms_crm_lead_transitions",
      columns: ["actor_tenant_user_id"],
      rationale: `The append-only stage history. The only tenant-user column is the actor's stamp; the free-text reason is erased on the prospect's erasure. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["reason"]
    }),
    stamps({
      key: "lead_assignments",
      tableName: "awcms_crm_lead_assignments",
      columns: [
        "from_owner_tenant_user_id",
        "to_owner_tenant_user_id",
        "assigned_by"
      ],
      rationale:
        "Who owned a lead and who changed it: staff stamps only, append-only."
    }),
    stamps({
      key: "lead_conversions",
      tableName: "awcms_crm_lead_conversions",
      columns: ["recorded_by", "reversed_by"],
      rationale: `A conversion fact with an opaque customer reference and evidence reference. The tenant-user columns are staff stamps; the free-text note is erased on the prospect's erasure. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["note"]
    }),
    stamps({
      key: "lead_merges",
      tableName: "awcms_crm_lead_merges",
      columns: ["merged_by", "reverted_by"],
      rationale: `A merge record for undo, with a non-personal snapshot (ids, stage, version). The tenant-user columns are the reviewer stamps; the free-text note is erased on the prospect's erasure. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["note"]
    }),
    stamps({
      key: "extension_fields",
      tableName: "awcms_crm_extension_fields",
      columns: ["created_by", "updated_by"],
      rationale:
        "A tenant's declaration of a typed lead field (key, label, type, bounds; never PII in v1). It describes a process, not a person; its only person-shaped columns are administrator stamps."
    }),
    stamps({
      key: "lead_extensions",
      tableName: "awcms_crm_lead_extensions",
      columns: ["updated_by"],
      rationale: `The value of a typed extension on a lead. The only tenant-user column is the stamp of who last set it; every value is cleared on the prospect's erasure (there is no free-text type since sql/822, but an enum member or a number is still a fact about the person). ${LEAD_PERSON_NOTE}`,
      redactedColumns: [
        "value_text",
        "value_number",
        "value_date",
        "value_boolean"
      ]
    }),
    stamps({
      key: "milestone_types",
      tableName: "awcms_crm_milestone_types",
      columns: ["created_by", "updated_by"],
      rationale:
        "A tenant's catalogue of business milestone codes. It describes a process, not a person; its only person-shaped columns are administrator stamps."
    }),
    stamps({
      key: "lead_milestones",
      tableName: "awcms_crm_lead_milestones",
      columns: ["recorded_by"],
      rationale:
        "A milestone recorded on a lead: a tenant-defined code, a time and an evidence reference that is meant to be opaque but is only a format-checked string (a phone number or a national identifier fits the pattern, audit M1). The only tenant-user column is the recorder's stamp. On the prospect's erasure the evidence reference is cleared (the row stays as a non-personal funnel fact).",
      redactedColumns: ["evidence_ref"]
    }),
    stamps({
      key: "lead_notes",
      tableName: "awcms_crm_lead_notes",
      columns: ["created_by", "erased_by"],
      rationale: `A staff note on a lead: free text a staff member wrote about a prospect. The tenant-user columns are the stamps of the author and of whoever erased it; the free-text body is erased (the row kept as a tombstone) when staff delete the note and when the lead is anonymised. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["body"]
    }),
    stamps({
      key: "contact_link_evidence",
      tableName: "awcms_contact_link_evidence",
      columns: ["recorded_by", "revoked_by"],
      rationale: `Evidence that a platform contact was linked to a lead (ADR-0148 section 6): opaque references, a closed method code and staff stamps only. The tenant-user columns are the stamps of who recorded and who revoked the link. The opaque contact reference is erased (and the link revoked) when the lead is anonymised; the row stays as proof that a link existed and by which method. ${LEAD_PERSON_NOTE}`,
      redactedColumns: ["contact_ref"]
    })
  ],
  jobs: [
    {
      command: "bun run crm-leads:funnel:refresh",
      schedule: {
        mode: "cron",
        expression: "*/15 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Refreshes the lead funnel reporting projection (Issue #1681, ADR-0194, test T-R1) for every active tenant: counts of the append-only lead transitions per pipeline revision, business-zone day, kind and target category, stamped with the definition version. Incremental from a watermark with a one hour overlap; a first run, a changed definition version or `--rebuild` recomputes the tenant from the transition table and deletes every row of an older version. Aggregates only; nothing personal is read or written.",
      recommendedSchedule:
        "Every 15 minutes via cron/systemd timer. `--dry-run` performs the refresh and rolls it back, printing the mode and bucket count per run.",
      environmentNotes:
        "Database-only operation, no external network dependency. The work happens inside awcms_crm_lead_funnel_refresh (sql/953), a narrow SECURITY DEFINER function owned by the NOLOGIN role awcms_crm_lead_funnel_builder: awcms_worker holds EXECUTE on it and no privilege on the projection or transition tables. Safe to run alongside request traffic (one advisory lock per tenant, maintenance work class); the first run of a large tenant is one full aggregate pass over its transitions.",
      safeInOfflineLan: true
    },
    {
      command: "bun run crm-leads:contacts:rekey",
      schedule: {
        mode: "manual",
        because:
          "A key-rotation action (Issue #1683): run by an operator after adding a new first key to CRM_LEADS_ENCRYPTION_KEYS and/or CRM_LEADS_HASH_KEYS, until its report shows no live contact point off the active key, and only then is the old key removed. A timer would re-scan an unchanged table forever."
      },
      purpose:
        "Moves every live lead contact point onto the active key of both rings: re-encrypts the ciphertext under the first CRM_LEADS_ENCRYPTION_KEYS key and re-derives the per-tenant keyed hash under the first CRM_LEADS_HASH_KEYS key, in bounded keyset batches, one tenant per transaction. Idempotent and resumable; --dry-run decrypts and checks every due row and writes nothing; refuses to run (exit 1) without both rings; leaves a row it cannot decrypt, whose stored hash does not match its ciphertext, or that would collide with another live copy of the same value on its lead untouched and reports it (non-zero exit).",
      recommendedSchedule:
        "on demand, after each key rotation, first with --dry-run; retire the old key only when the report shows no live row off the active key (and no retained backup still needs it).",
      environmentNotes:
        "Pure PostgreSQL operation, no network egress. Connects ONLY through CRM_LEADS_REKEY_DATABASE_URL as its own role awcms_crm_lead_rekey (sql/954; NOLOGIN until a deployment activates it): SELECT of the contact-point columns and UPDATE of exactly value_encrypted and value_hash of a live row, floored by RESTRICTIVE policies and a value-bounded exception in the contact-point guard trigger; plus the INSERT of its own audit rows (one per tenant run, counts only, bounded by a RESTRICTIVE policy), no fallback and no shared login in its environment (the runner withholds DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL). A real run exits 0 only when no live row remains off the active key. Holds both CRM_LEADS key rings, job-scoped to this job alone. Both rings must still contain the old keys while it runs. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run crm-leads:retention:sweep",
      schedule: {
        mode: "cron",
        expression: "20 4 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "The clock is the lead's own stage_entered_at, a fact set long ago, so every lead already older than its window (12 months unconverted, 6 months lost/disqualified, 90 days since conversion for the free text of a converted lead) is due on the first pass and is anonymised at once and irreversibly. Owner decision of 2026-12-08 (the same as #1843): the operator reviews `--dry-run` per production tenant first, then enables the crontab line."
      },
      purpose:
        "Anonymises an unconverted lead with no stage change for 12 months and a lost/disqualified lead 6 months after it closed (exactly what the data subject's erasure does: name, contact points, contact-link references, reasons, notes, extension values, milestone evidence), and erases the free text of a converted lead 90 days after it converted. For a tenant that set a period (off by default, Issue #2338) it also erases the name and the contact points of a converted lead once that period has passed since the reported end of the customer relationship, at the earliest 30 days after the report was stored and 30 days after the period was set or shortened; a converted lead itself is never anonymised or deleted (ADR-0153 O4, Issue #1682, ADR-0189). AUTONOMOUS by the owner's decision of 6 and 8 December 2026: there is no checker. A tenant may shorten a window and never lengthen it; a legal hold on the tenant or on a crm_leads descriptor pauses the whole run.",
      recommendedSchedule:
        "Daily via cron/systemd timer. Run with --dry-run first to see how many leads are due per tenant.",
      environmentNotes:
        "Database-only operation, no external network dependency. The work happens inside awcms_crm_lead_retention_sweep (sql/981), a narrow SECURITY DEFINER function owned by the NOLOGIN role awcms_crm_lead_retainer: awcms_worker holds EXECUTE on it and no write privilege on the lead tables (its reads are the central column grants of ADR-0187 O2), and the owner role is floored by RESTRICTIVE policies (only the rows of a lead past its window, only the erasure values, of a converted lead's own row only the name once its period is over, no UPDATE on stage_entered_at). Visits every active tenant whether the crm_leads switch is on or off. Safe to run alongside request traffic (bounded per-tenant passes, maintenance work class).",
      safeInOfflineLan: true
    }
  ],
  dataLifecycle: [
    // The lead is the person. Its windows are the owner's decision (6 and 8
    // December 2026): an age-based `generic` purge would delete converted leads
    // and cannot respect the append-only children, so the lead's own sweep
    // (ADR-0189) is the ONE mechanism and every child table follows its lead.
    {
      key: "crm_leads.leads",
      tableName: "awcms_crm_leads",
      ownerModuleKey: CRM_LEADS_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "stage_entered_at",
      retentionClass: "communication_log",
      retentionMinDays: 30,
      retentionMaxDays: 365,
      defaultRetentionDays: 365,
      partition: {
        eligible: false,
        rationale:
          "A lead row is updated in place for its whole life (stage, owner, status) and is anonymised, never removed, so it is not an age-based range-partition candidate."
      },
      archive: {
        archivable: false,
        rationale:
          "Archiving would copy a prospect's identity out of the tenant's reach for no purpose; the personal data is erased in place when the window ends."
      },
      deletion: {
        mode: "anonymize",
        rationale:
          "The sweep anonymises an unconverted lead 12 months after its last stage change and a lost/disqualified lead 6 months after it closed (name, contact points, reasons, notes, extension values and the contact-link and milestone references are erased; the row, its stage and its funnel facts stay, so reported figures do not change). A converted lead is never anonymised or deleted: its free text goes 90 days after conversion, and its name and contact points go only when the tenant set a period and the end of the relationship was reported (Issue #2338). A tenant may shorten a window, never lengthen it."
      },
      legalHold: {
        applicable: true,
        precedence: "overrides_retention"
      },
      requiredIndexes: [
        {
          columns: ["tenant_id", "stage_entered_at", "id"],
          purpose:
            "awcms_crm_leads_retention_idx (sql/980) -- the sweep's oldest-first scan of a tenant's open leads."
        }
      ],
      batchLimit: 100,
      backupRestoreNotes:
        "Included in ordinary backups. Restoring an old backup REVIVES personal data the sweep has since erased; after a restore re-run the sweep (it is idempotent and runs from the lead's own clock) before the restored database serves traffic, and re-apply any data subject erasure recorded in the audit log.",
      executionMode: "delegated",
      existingAdopter: {
        jobCommand: "bun run crm-leads:retention:sweep",
        purgeFunctionRef:
          "sql/981 awcms_crm_lead_retention_sweep (owner role awcms_crm_lead_retainer)",
        description:
          "Anonymises due leads and erases the free text of converted ones, per tenant, oldest first, in bounded passes, skipping a tenant under an active legal hold. data_lifecycle may read this table for dry-run counts (read-only); the sweep owns all mutation."
      }
    } satisfies HighVolumeTableDescriptor,
    // Link evidence is proof of how an identity linkage was justified (ADR-0148
    // I7), not traffic: it is written only by a deliberate, audited act and
    // revoked in place, so the ceiling is the number of links people record. It
    // is never purged by age, answering the retention question on the record
    // rather than by silence. The contact reference is erased with the person.
    {
      key: "crm_leads.contact_link_evidence",
      tableName: "awcms_contact_link_evidence",
      ownerModuleKey: CRM_LEADS_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "recorded_at",
      retentionClass: "system_event",
      retentionMinDays: 2555,
      retentionMaxDays: 3650,
      defaultRetentionDays: 3650,
      partition: {
        eligible: false,
        rationale:
          "Bounded by deliberate, audited link acts of staff, not by traffic: a handful of rows per linked person."
      },
      archive: {
        archivable: false,
        rationale:
          "Evidence of why a contact was joined to a person. Archiving would only move proof out of the tenant's reach; the contact reference is already erased when the person is anonymised."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Not performed by any job and not by the runtime (no DELETE grant, and a trigger refuses it). A link is revoked in place; on the person's anonymising erasure the contact reference is nulled and the row kept as proof of the method. A purge window past the proof horizon is a controller decision recorded in the module README (open question)."
      },
      legalHold: { applicable: false, precedence: "not_applicable" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "recorded_at", "id"],
          purpose:
            "awcms_contact_link_evidence_list_idx (sql/464) -- the admin list's keyset cursor and any future delegated sweep."
        }
      ],
      batchLimit: 1000,
      backupRestoreNotes:
        "Included in ordinary backups. Restoring an old backup can revive a link that was revoked, or a contact reference that was erased, afterwards; after a restore re-apply revocations and erasures recorded in the audit log.",
      executionMode: "delegated",
      existingAdopter: {
        purgeFunctionRef:
          "none — retained; revoked in place and erased with the person (Issue #1500)",
        description:
          "There is deliberately no age-based purge; this descriptor exists so the table answers the retention question on the record rather than by silence."
      }
    } satisfies HighVolumeTableDescriptor
  ]
});
