/**
 * `channel_accounts` — the account and credential CONTROL PLANE of the
 * omnichannel foundation (Issue #1140, ADR-0148 capability C1).
 *
 * It holds a tenant's connected external accounts, the provider connections
 * (OAuth grants, API-token and device connections) behind them, per-account
 * capability evidence, envelope-encrypted secret REFERENCES, webhook
 * subscription metadata, health and who may operate each account. It sends
 * NOTHING and calls no provider: every channel (WhatsApp senders #1141-#1143,
 * social publishing #1145+, email #1158+) conforms to this one account model.
 */
import { defineModule } from "../_shared/module-contract";
import type { SubjectDataDescriptor } from "../_shared/module-contract";
import {
  ACCOUNTS_ACTIVITY_CODE,
  ACCOUNT_CLAIMS_ACTIVITY_CODE,
  ASSIGNMENTS_ACTIVITY_CODE,
  CAPABILITIES_ACTIVITY_CODE,
  CHANNEL_ACCOUNTS_MODULE_KEY,
  CREDENTIALS_ACTIVITY_CODE,
  PROVIDER_APPS_ACTIVITY_CODE,
  PUBLISH_AUTHORIZATIONS_ACTIVITY_CODE,
  RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
  WEBHOOKS_ACTIVITY_CODE
} from "./domain/channel-accounts-constants";

/** Tenant-user stamps only: the table says nothing ABOUT a person, so anonymising the identity makes each stamp resolve to nobody (ADR-0094). */
function stamps(input: {
  key: string;
  tableName: string;
  columns: string[];
  rationale: string;
}): SubjectDataDescriptor {
  return {
    key: `${CHANNEL_ACCOUNTS_MODULE_KEY}.${input.key}`,
    tableName: input.tableName,
    ownerModuleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    subjectColumns: input.columns.map((column) => ({
      column,
      references: "tenant_user" as const
    })),
    exportable: false,
    erasure: "severed_with_subject_row",
    rationale: input.rationale
  };
}

export const channelAccountsModule = defineModule({
  key: CHANNEL_ACCOUNTS_MODULE_KEY,
  name: "Channel Accounts",
  version: "0.1.0",
  /**
   * `active` since the connection manager screen landed (Issue #1154):
   * ADR-0021 criterion 1 asks every ACTIVE module for an admin screen, and the
   * `navigation` entry below opens a real page in this same change (a nav entry
   * without a page is a permanent 404, `tests/admin-navigation-registry.test.ts`).
   * The module still ships INERT: it is off unless `CHANNEL_ACCOUNTS_ENABLED`
   * is true, and the screen says so instead of listing nothing.
   */
  status: "active",
  // Issue #1154: the registration form's related lists (a parent account, an
  // active provider authorisation, a business scope) in the ONE browser module
  // of this module's write forms. Estimated, not measured on the built bundle
  // (an Astro build is over the 60 s local CI limit): the minified module grew
  // 971 B (11,454 -> 12,425, `bun build --minify`), plus the usual 140 B margin.
  // CI re-measures; if it differs, adjust this figure to the measured delta.
  // Issue #2358 adds +2,700 B for the one page script of
  // /admin/channel-provider-apps (save form, removal, the step-up retry and the
  // error mapping), estimated from the claim-release script of the same shape
  // (2,188 B). CI re-measures; adjust to the measured delta if it differs.
  // Issue #1154 adds +1,417 B for the step-up field on the register, disconnect
  // and connection-revoke forms, as measured by CI against main (474,170 B -
  // 472,753 B).
  clientAssetAllowance: {
    appBytes: 5_228,
    reason:
      "Registration form related lists and the step-up field of the register, disconnect and revoke forms (#1154), and the provider app screen script: save, replace and remove with the step-up retry (#2358)."
  },
  description:
    "Provider-neutral, tenant-scoped multi-account registry and credential control plane (Issue #1140, ADR-0148 capability C1): connected external accounts (WhatsApp WABA phone numbers and StarSender devices, Pages, profiles, channels, bots, Mailketing ESP logins and their sender identities) unique per live (provider, external id) ACROSS tenants; a brand is a business scope (no new ABAC attribute); provider connections for OAuth 2.0 (single-use state bound to tenant and person, S256 PKCE where offered, fixed server-side redirect URI, verified callback leaving a durable hand-off, server-side refresh lease with bounded backoff, revocation that erases ciphertext and revokes the bound accounts), API tokens, bot tokens and device keys; per-account capability that is FAIL-CLOSED (a missing row is denied, a granted row needs evidence, and the code mirror of the provider matrix v1, held equal to docs/awcms/omnichannel-foundation.md section 3 by a test, has the last word on every use; LinkedIn member data is barred outright); credentials only as `awcms_channel_secrets` references, AES-256-GCM through the shared field-encryption helper behind a `SecretStorePort`, written through a separately grantable, MFA-gated, step-up, idempotent, warning-audited write-only endpoint and never returned, logged, evented or audited; webhook subscription metadata (a provider with no verifiable authentication is status-class only, by CHECK); health; and per-account assignments additive to RBAC/ABAC. It SENDS NOTHING and calls no provider: adapters, the token exchange and dispatch are later issues (#1141-#1152); the operator screen (accounts, connections, capability evidence, health, disconnect, credential replacement, default sender) is /admin/channel-accounts (#1154). Off by default (CHANNEL_ACCOUNTS_ENABLED) and needs CHANNEL_SECRETS_ENCRYPTION_KEYS to store a credential.",
  dependencies: ["tenant_admin", "identity_access", "logging"],
  type: "system",
  // Issue #1141: the port a channel module asks "may this account send now?"
  // (`_shared/ports/channel-account-port.ts`). The first consumer is
  // `whatsapp_delivery`.
  capabilities: {
    provides: ["channel_account"],
    consumes: [
      // #2358 (ADR-0205): the email about an authorization that ended.
      {
        capability: "workflow_notification",
        providedBy: "email",
        optional: true
      }
    ]
  },
  workerEmailCategories: [
    {
      category: "channel.authorization_ended",
      reason:
        "tells the owner of a channel account that the provider ended its authorization, from the worker job that stamps the notice (sql/1111, #2358)"
    }
  ],
  api: {
    openApiPath: "openapi/modules/channel-accounts.openapi.yaml",
    basePath: "/api/v1/channel-accounts"
  },
  permissions: [
    {
      activityCode: ACCOUNTS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read this tenant's connected channel accounts, provider connections, capabilities and health (never a credential)"
    },
    {
      activityCode: ACCOUNTS_ACTIVITY_CODE,
      action: "create",
      description:
        "Register a channel account, start and complete a provider authorisation, and enable or disable an account"
    },
    {
      activityCode: ACCOUNTS_ACTIVITY_CODE,
      action: "revoke",
      description:
        "Disconnect a channel account or revoke a provider connection, erasing the stored credential (high-risk, audited at warning)"
    },
    {
      activityCode: CAPABILITIES_ACTIVITY_CODE,
      action: "configure",
      description:
        "Record or withdraw what a channel account may do, with the approval or contract evidence for it (high-risk, audited at warning)"
    },
    {
      activityCode: CREDENTIALS_ACTIVITY_CODE,
      action: "manage",
      requiresMfaEnrolment: true,
      description:
        "Write or replace a channel account credential (API token, device key, bot token). Write-only: no API ever returns it (high-risk, MFA enrolment and step-up, audited at warning)"
    },
    {
      activityCode: PROVIDER_APPS_ACTIVITY_CODE,
      action: "configure",
      requiresMfaEnrolment: true,
      description:
        "Store, replace or remove this tenant's own provider app (app id and app secret) for Instagram, Facebook or TikTok. Write-only: no API returns the secret (high-risk, MFA enrolment and step-up, audited at warning)"
    },
    {
      activityCode: ASSIGNMENTS_ACTIVITY_CODE,
      action: "assign",
      description: "Assign or unassign who may operate one channel account"
    },
    {
      activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
      action: "read",
      description:
        "Read the current risk text of an unofficial channel provider and who has acknowledged it"
    },
    {
      activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
      action: "create",
      description:
        "Record your own acknowledgement of the current risk text of an unofficial channel provider (needed before a device of that provider can be connected)"
    },
    {
      activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
      action: "revoke",
      description:
        "Revoke a risk acknowledgement of an unofficial channel provider; degrades the tenant's accounts of that provider when it was the last one (high-risk, audited at warning)"
    },
    {
      activityCode: WEBHOOKS_ACTIVITY_CODE,
      action: "configure",
      description:
        "Create or rotate the signed webhook subscription of a Meta WhatsApp number (app secret stored write-only, callback token shown once; high-risk, audited at warning)"
    },
    {
      activityCode: PUBLISH_AUTHORIZATIONS_ACTIVITY_CODE,
      action: "configure",
      description:
        "Authorise (or withdraw the authorisation of) a connected Telegram bot to let its publishing channels borrow its token; the social publishing dispatcher can decrypt only the token of a bot that carries this marker (high-risk, step-up, audited at warning)"
    },
    // PLATFORM-scoped (ADR-0053, ADR-0170 option C): releasing a claim ends
    // ANOTHER tenant's account, so it is excluded from the catalogue every
    // tenant owner receives and the chokepoint refuses it unless the acting
    // tenant is the platform tenant.
    {
      activityCode: ACCOUNT_CLAIMS_ACTIVITY_CODE,
      action: "revoke",
      scope: "platform",
      // A destructive, cross-tenant, `critical` action (audit L3): no operator
      // may exercise it on a password alone.
      requiresMfaEnrolment: true,
      description:
        "PLATFORM: release a contested external-account claim held by another tenant (soft-deletes the holder account and erases its credential; critical audit in both tenants' trails)"
    }
  ],
  navigation: [
    {
      labelKey: "admin.layout.nav_channel_accounts",
      path: "/admin/channel-accounts",
      order: 83,
      requiredPermission: "channel_accounts.accounts.read"
    },
    // PLATFORM-scoped (ADR-0051, ADR-0170 option C, #1215): the operator's
    // dispute screen. Gated on the platform permission, so a tenant role never
    // sees the entry; the page is real in this same change.
    {
      labelKey: "admin.layout.nav_channel_account_claims",
      path: "/admin/channel-account-claims",
      order: 84,
      requiredPermission: "channel_accounts.account_claims.revoke"
    },
    // Issue #2358: the tenant's own provider app. A page of its own, because a
    // stored app can be removed while channel accounts are switched off, when
    // the accounts list shows nothing.
    {
      labelKey: "admin.layout.nav_channel_provider_apps",
      path: "/admin/channel-provider-apps",
      order: 85,
      requiredPermission: "channel_accounts.provider_apps.configure"
    }
  ],
  jobs: [
    {
      command: "bun run channel-accounts:oauth-state:sweep",
      schedule: { mode: "cron", expression: "17 * * * *", backlog: "bounded" },
      purpose:
        "For every active tenant, delete expired OAuth authorisation states (with their PKCE verifier ciphertext) and fail `pending` provider connections whose code was never exchanged within a day (erasing the hand-off ciphertext), in bounded per-tenant passes (Issue #1215 N2). Until now this ran only when the same tenant started another flow. A failure in one tenant never stops the others.",
      recommendedSchedule:
        "Hourly via cron/systemd timer; a tenant with a backlog beyond the pass bound is finished by the next run.",
      environmentNotes:
        "Pure PostgreSQL operation, run as `awcms_app` (DATABASE_URL): no worker role holds any privilege on the channel tables. It decrypts nothing and needs no key ring. Runs even while CHANNEL_ACCOUNTS_ENABLED is off. No network egress. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run channel-accounts:authorization-notice",
      schedule: {
        mode: "cron",
        expression: "3-59/5 * * * *",
        backlog: "bounded"
      },
      purpose:
        "For every active tenant, queue one email per conversation authorization that the provider ended (Issue #2358, ADR-0205) to the owners of the channel account, or to the person who connected it when it has no owner. The stamp is written in the transaction that queues the email, so a grant is told about once. A notice that could not be queued is tried again for seven days.",
      recommendedSchedule: "Every 5 minutes via cron/systemd timer.",
      environmentNotes:
        "Runs as `awcms_worker` on column grants (sql/1111): it reads no token and may write only the stamp. A no-op while CHANNEL_ACCOUNTS_ENABLED is off. It needs EMAIL_RECIPIENT_HASH_KEYS when email is on, and the default template of `channel.authorization_ended` (`email:templates:seed-defaults` for a tenant that exists already). It calls no provider; the email leaves through the outbox. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run channel-accounts:secrets:rekey",
      schedule: {
        mode: "manual",
        because:
          "A key-rotation action (Issue #1140): run by an operator after adding a new first key to CHANNEL_SECRETS_ENCRYPTION_KEYS, until no secret remains under a non-active key id, and only then is the old key removed. A timer would re-scan an unchanged table forever. It logs in as its own role (awcms_channel_secret_rekey, Issue #2352), which ships without LOGIN."
      },
      purpose:
        "Re-encrypt every `awcms_channel_secrets` row whose key id is not the ring's active (first) key onto it, in bounded keyset batches. Idempotent and resumable; refuses to run (exit 1) without the key ring or its own login; exits 2 when a tenant still has readable rows on an old key and 3 when rows cannot be decrypted under the ring.",
      recommendedSchedule:
        "on demand, after each key rotation; retire the old key only after a run that exits 0",
      environmentNotes:
        "Pure PostgreSQL operation, run as its own role `awcms_channel_secret_rekey` (sql/1086, Issue #2352) through CHANNEL_SECRETS_REKEY_DATABASE_URL, with no fallback; the role ships NOLOGIN and an operator activates it for the rotation. No network egress. The ring must still contain the old key. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    }
  ],
  subjectData: [
    stamps({
      key: "accounts",
      tableName: "awcms_channel_accounts",
      columns: ["created_by", "updated_by", "deleted_by"],
      rationale:
        "A tenant's connected external account (a page, a number, a bot). The row describes the account, not a person; its only person-shaped columns are the stamps of the administrators who registered, changed or deleted it. The credential is a reference to another table and is never exported."
    }),
    stamps({
      key: "provider_connections",
      tableName: "awcms_channel_provider_connections",
      columns: ["connected_by"],
      rationale:
        "An authorisation the tenant granted a provider. It records the grant (provider, scopes, expiry, state), not a person; the only person-shaped column is the stamp of the administrator who connected it. Tokens are references and are never exported."
    }),
    stamps({
      key: "capabilities",
      tableName: "awcms_channel_account_capabilities",
      columns: ["granted_by"],
      rationale:
        "What an account may do and the evidence reference for it. The only person-shaped column is the stamp of the administrator who recorded the grant."
    }),
    stamps({
      key: "webhook_subscriptions",
      tableName: "awcms_channel_webhook_subscriptions",
      columns: ["created_by"],
      rationale:
        "How inbound events reach us for one account: a hashed callback token and a verification mode. The only person-shaped column is the stamp of the administrator who created it."
    }),
    stamps({
      key: "secrets",
      tableName: "awcms_channel_secrets",
      columns: ["created_by"],
      rationale:
        "Envelope-encrypted provider credentials. They are the tenant's credentials with a provider, not data about a person; the only person-shaped column is the stamp of the administrator who first stored one. The ciphertext is never exported."
    }),
    stamps({
      key: "provider_apps",
      tableName: "awcms_channel_provider_apps",
      columns: ["created_by", "updated_by"],
      rationale:
        "The app a tenant registered with a provider: its public app id and a reference to the app secret. It is the tenant's configuration, not data about a person; the only person-shaped columns are the stamps of the administrators who stored or replaced it. The secret is never exported."
    }),
    stamps({
      key: "risk_acknowledgements",
      tableName: "awcms_channel_provider_risk_acknowledgements",
      columns: ["tenant_user_id", "revoked_by"],
      rationale:
        "The record that a person accepted the risk of an UNOFFICIAL provider (which provider, which text version and its hash, when) and who withdrew it. It is an accountability record the tenant must keep, so the row survives erasure of the person: the identity is anonymised and each stamp resolves to nobody. It holds no credential and no message content."
    }),
    stamps({
      key: "oauth_states",
      tableName: "awcms_channel_oauth_states",
      columns: ["initiated_by"],
      rationale:
        "A single-use authorisation nonce (stored as a SHA-256) that expires within minutes. The only person-shaped column is the stamp of the administrator who started the flow."
    }),
    {
      key: `${CHANNEL_ACCOUNTS_MODULE_KEY}.assignments`,
      tableName: "awcms_channel_account_assignments",
      ownerModuleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
      subjectColumns: [
        {
          column: "tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        { column: "created_by", references: "tenant_user", kind: "actor" }
      ],
      exportable: true,
      erasure: "hard_delete",
      rationale:
        "Which channel accounts this person may operate, and as what (owner, operator, viewer). It is the person's own access to a business asset, so it is part of a subject-access export; on erasure the row is removed (the account itself belongs to the tenant and is untouched). Erasure always completes, even for the last owner of an `assigned` account: the account stays fail-closed (administrators only) and the database writes one `warning` audit row, `channel_accounts.account.owner_orphaned`, carrying the account id and never the person (sql/399)."
    }
  ]
});
