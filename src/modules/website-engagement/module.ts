import { defineModule } from "../_shared/module-contract";
import type { SubjectDataDescriptor } from "../_shared/module-contract";
import {
  SOURCES_ACTIVITY_CODE,
  SUBMISSIONS_ACTIVITY_CODE,
  SUBMISSIONS_LIFECYCLE_KEY,
  WEBSITE_ENGAGEMENT_MODULE_KEY,
  WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_ENGAGEMENT_SUBMISSION_WITHDRAWN_EVENT_TYPE
} from "./domain/website-engagement-constants";
import { WEBSITE_SUBMISSION_CAPABILITY } from "./domain/submission-port-consumer";

function stamps(input: {
  key: string;
  tableName: string;
  columns: string[];
  rationale: string;
}): SubjectDataDescriptor {
  return {
    key: `${WEBSITE_ENGAGEMENT_MODULE_KEY}.${input.key}`,
    tableName: input.tableName,
    ownerModuleKey: WEBSITE_ENGAGEMENT_MODULE_KEY,
    subjectColumns: input.columns.map((column) => ({
      column,
      references: "tenant_user" as const
    })),
    exportable: false,
    erasure: "severed_with_subject_row",
    rationale: input.rationale
  };
}

/**
 * `website_engagement` -- tenant-scoped website lead/contact capture and inbound
 * website interaction events (Issue #1153, ADR-0155). INTAKE ONLY.
 *
 * ## What it is not
 *
 * Not a CRM, not a lead pipeline, not a forms engine and not a chat widget. It
 * creates, matches and merges no person (ADR-0148 I7); stages, owners, scoring,
 * deduplication and conversion are downstream (`awcms-one`, ADR-0153). The
 * embeddable widget was assessed and NOT built: see docs/awcms/website-engagement.md
 * section "Widget decision".
 *
 * ## Status
 *
 * `active`: the operator screens (`/admin/website-engagement`, its `/{id}`
 * detail and `/sources`) land with the `navigation` entries in this same change
 * (ADR-0021 criterion 1; a nav entry without a page is a permanent 404). The
 * screens read through the API's own directory functions and show MASKED
 * contact details only by default; the audited reveal is an explicit, confirmed
 * button on the detail screen (Issue #1477); source creation, editing, pausing
 * and token rotation are on `/sources` (the token is shown once, in a panel the
 * client fills from the response and clears on dismissal). The module has no
 * deployment on/off switch: it is off for a
 * tenant until a source exists, and with the key rings refused the intake
 * answers 503 and the screens say so.
 */
export const websiteEngagementModule = defineModule({
  key: WEBSITE_ENGAGEMENT_MODULE_KEY,
  name: "Website Engagement",
  version: "0.1.0",
  status: "active",
  // Moved here from `APP_BUDGET_BYTES` (Issue #1461): the source-management
  // screen script (create, edit, pause, rotate, one-time token panel; #1477).
  // The effective APP budget is unchanged by the move.
  clientAssetAllowance: {
    appBytes: 5_360,
    reason:
      "Source-management screen script: create, edit, pause, rotate and the one-time token panel (#1477)."
  },
  description:
    "Tenant-scoped website lead/contact capture and inbound website interaction events (Issue #1153, ADR-0155). A website posts a contact request, a lead or an interaction to ONE public, unauthenticated endpoint that is authenticated by an opaque per-source token (stored only as a keyed hash, shown once, rotatable, revocable; the tenant is opened FROM the token and a tenant id in the body or query is never believed) and by the request's verified Origin host against the domains registered for that source; rate-limited per address and per source, behind an optional Turnstile challenge that falls back visibly to token, Origin, honeypot, fill-time and rate limit on offline/LAN, validated against a closed versioned field set (no HTML, no upload, no URL fetch), idempotent on (source, eventId), and stored with explicit consent provenance (a separate, never-implied marketing purpose against the exact consent copy version shown) and source attribution. A visitor's contact details are one AES-256-GCM envelope plus keyed hashes and masked projections, never an IP, fingerprint or cookie. The only outward surface is an outbox event carrying an opaque submission reference; a CRM adapter reads details through the audited reveal endpoint under its own permission. Withdrawal by the controller emits a withdrawal event downstream must honour; retention is declared on day one through data_lifecycle. It creates, matches and merges no person.",
  // `website_source` (Issue #1943): "does this source exist for this tenant?",
  // asked by `crm_leads` before it stores an intake rule naming the source.
  // Port `_shared/ports/website-source-port.ts`.
  // `website_submission` (Issue #2340): another module withdraws one submission
  // without a person, or finds the submissions of a contact. Nothing in this
  // repository consumes it; a module that does declares it.
  // Port `_shared/ports/website-submission-port.ts`.
  capabilities: { provides: ["website_source", WEBSITE_SUBMISSION_CAPABILITY] },
  dependencies: [
    "tenant_admin",
    "identity_access",
    "logging",
    "module_management",
    // The ADR-0155 section 3 provenance check is against domains registered in
    // `tenant_domain`; a source lists `awcms_tenant_domains` rows.
    "tenant_domain",
    // The outbox: the submission and its event commit in one transaction.
    "domain_event_runtime",
    // `normalizeIdentifierValue` / `maskIdentifierValue` only: the SAME
    // normalizer the identity module uses, so an address that is one person
    // there is one hash here.
    "profile_identity"
  ],
  type: "system",
  api: {
    openApiPath: "openapi/modules/website-engagement.openapi.yaml",
    basePath: "/api/v1/website-engagement"
  },
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [
      WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
      WEBSITE_ENGAGEMENT_SUBMISSION_WITHDRAWN_EVENT_TYPE
    ]
  },
  permissions: [
    {
      activityCode: SOURCES_ACTIVITY_CODE,
      action: "read",
      description:
        "Read this tenant's website sources (name, status, hosts, consent copy version, challenge mode and the non-sensitive token prefix; never the token)"
    },
    {
      activityCode: SOURCES_ACTIVITY_CODE,
      action: "manage",
      description:
        "Create, change, pause, revoke and delete a website source, edit the hosts it accepts, and rotate its token. The token is shown once (high-risk, audited at warning)"
    },
    {
      activityCode: SUBMISSIONS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read website submissions with masked contact details, consent provenance and source attribution"
    },
    {
      activityCode: SUBMISSIONS_ACTIVITY_CODE,
      action: "reveal",
      description:
        "Decrypt and read a submission's contact details and message. Every reveal is audited (high-risk, audited at warning)"
    },
    {
      activityCode: SUBMISSIONS_ACTIVITY_CODE,
      action: "withdraw",
      description:
        "Withdraw a submission at the data subject's request or on a consent withdrawal, and announce the withdrawal to downstream consumers (audited at warning)"
    }
  ],
  navigation: [
    {
      labelKey: "admin.layout.nav_website_engagement",
      path: "/admin/website-engagement",
      order: 86,
      requiredPermission: "website_engagement.submissions.read"
    },
    {
      labelKey: "admin.layout.nav_website_engagement_sources",
      path: "/admin/website-engagement/sources",
      order: 87,
      requiredPermission: "website_engagement.sources.read"
    }
  ],
  dataLifecycle: [
    {
      key: SUBMISSIONS_LIFECYCLE_KEY,
      tableName: "awcms_engagement_submissions",
      ownerModuleKey: WEBSITE_ENGAGEMENT_MODULE_KEY,
      scope: "tenant",
      cursorColumn: "received_at",
      retentionClass: "communication_log",
      retentionMinDays: 30,
      retentionMaxDays: 730,
      // ADR-0155 section 5: a proposed default for the maintainer to confirm;
      // the controller (the tenant) sets the final window within these bounds.
      defaultRetentionDays: 180,
      partition: {
        eligible: false,
        rationale:
          "A tenant's website submissions are inquiries a person reads, not telemetry: hundreds to low thousands a month. The purge removes aged rows through the (tenant, received_at) index; partitioning would add operational surface to a table that stays small."
      },
      archive: {
        archivable: false,
        rationale:
          "The rows are a visitor's own words and identifiers, held for the purpose the website stated. Archiving them would keep personal data beyond the window the controller set, which is exactly what retention exists to stop; the downstream CRM, not this intake, is where a lead that became a customer is kept."
      },
      deletion: {
        mode: "hard_delete",
        rationale:
          "Once the retention window passes, the reason to hold the contact details has lapsed. The outbox event carries only an opaque reference, so nothing else needs the row. A withdrawn submission is removed by the same purge; withdrawal marks it and stops downstream use immediately."
      },
      legalHold: { applicable: true, precedence: "overrides_retention" },
      requiredIndexes: [
        {
          columns: ["tenant_id", "received_at"],
          purpose:
            "awcms_engagement_submissions_received_at_idx (sql/325) -- the (tenant, cursor) composite the generic purge engine filters and orders by."
        }
      ],
      batchLimit: 500,
      backupRestoreNotes:
        "A restore without the WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS ring (every key id the restored rows carry) keeps the rows but cannot decrypt contact details (fail closed; masked reads still work); without the WEBSITE_ENGAGEMENT_HASH_KEYS ring (or, for tokens hashed before Issue #1262, WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS) no source token verifies. Back both rings up OUTSIDE the database. A restore must not resurrect rows past their retention window: run the retention purge after restoring.",
      executionMode: "generic",
      purgeableRows: {
        rows: "all",
        stateColumns: ["status", "withdrawn_at", "challenge_outcome"],
        reason:
          "The period is the one the visitor was told. A withdrawn submission is no reason to keep the others longer."
      }
    }
  ],
  subjectData: [
    stamps({
      key: "sources",
      tableName: "awcms_engagement_sources",
      columns: ["created_by", "updated_by", "deleted_by"],
      rationale:
        "A tenant's website/form channel. The row describes a website, not a person; its only person-shaped columns are the stamps of the administrators who created, changed or deleted it. The token is stored only as a keyed hash and is never exported."
    }),
    stamps({
      key: "source_domains",
      tableName: "awcms_engagement_source_domains",
      columns: ["created_by"],
      rationale:
        "Which tenant domains a source accepts submissions from. The only person-shaped column is the stamp of the administrator who linked it."
    }),
    {
      key: "website_engagement.submissions",
      tableName: "awcms_engagement_submissions",
      ownerModuleKey: WEBSITE_ENGAGEMENT_MODULE_KEY,
      // A website visitor has no account, no session and no tenant membership,
      // so there is no `tenant_user_id` to reach them by. ADR-0094 scopes a
      // subject request to a MEMBER; a visitor is not one. The visitor is
      // reachable only through the keyed email/phone hashes, which a module
      // searches through `website_submission` (Issue #2340), not through this
      // registry.
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "What a visitor typed into a website form, held under the consent, or after the notice, recorded on the same row (the purposes ticked, the exact copy version, the page and the moment of a consent). Personal data, and `retain_under_obligation` here means 'until the controller-set retention window, or a withdrawal by the controller which stops downstream use at once': the registry cannot find a visitor by tenant user, so a subject request can be answered by a module that uses the keyed email/phone hashes (the `website_submission` port) and a withdrawal; the row is then removed by retention.",
      redactedColumns: [
        "contact_encrypted",
        "email_hash",
        "phone_hash",
        "email_masked",
        "phone_masked"
      ]
    }
  ]
});
