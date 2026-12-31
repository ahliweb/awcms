/**
 * `channel_accounts` constants (Issue #1140, ADR-0148 capability C1).
 *
 * Single source of truth shared by the module descriptor, the route guards and
 * `sql/319`'s catalog seed — the three that must agree or a guard denies every
 * caller including the owner.
 */
export const CHANNEL_ACCOUNTS_MODULE_KEY = "channel_accounts";

export const ACCOUNTS_ACTIVITY_CODE = "accounts";
export const CAPABILITIES_ACTIVITY_CODE = "capabilities";
export const CREDENTIALS_ACTIVITY_CODE = "credentials";
export const PROVIDER_APPS_ACTIVITY_CODE = "provider_apps";
export const ASSIGNMENTS_ACTIVITY_CODE = "assignments";
export const RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE = "risk_acknowledgements";
export const WEBHOOKS_ACTIVITY_CODE = "webhooks";
/** Issue #1712 (ADR-0180 option b): the explicit "may publish" marker of a Telegram bot. */
export const PUBLISH_AUTHORIZATIONS_ACTIVITY_CODE = "publish_authorizations";
/** PLATFORM-scoped (ADR-0053, ADR-0170): releasing a contested external-account claim held by ANOTHER tenant. */
export const ACCOUNT_CLAIMS_ACTIVITY_CODE = "account_claims";

/**
 * The guards, one per seeded permission. `AccessAction` is a CLOSED vocabulary
 * shared by every module (and the high-risk classification hangs off it), so
 * the pack's working names map onto it: connect -> `create`, disconnect ->
 * `revoke`, capabilities.grant -> `configure`, assignments.manage -> `assign`.
 * `credentials.manage` keeps `manage`. All but `read` and `create` are
 * classified high-risk by the chokepoint.
 *
 * The guards, one per seeded permission. `credentials.manage` and
 * `capabilities.grant` are the high-risk ones (audited at `warning`);
 * `credentials.manage` additionally carries `requiresMfaEnrolment` in the
 * descriptor and a conditional step-up in its route (ADR-0141 section 4).
 */
export const CHANNEL_ACCOUNTS_GUARDS = {
  read: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: ACCOUNTS_ACTIVITY_CODE,
    action: "read" as const
  },
  connect: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: ACCOUNTS_ACTIVITY_CODE,
    action: "create" as const
  },
  disconnect: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: ACCOUNTS_ACTIVITY_CODE,
    action: "revoke" as const
  },
  grantCapability: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: CAPABILITIES_ACTIVITY_CODE,
    action: "configure" as const
  },
  manageCredentials: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: CREDENTIALS_ACTIVITY_CODE,
    action: "manage" as const
  },
  // Issue #2358 (sql/1410): the tenant's own provider app. Tenant-wide state.
  manageProviderApps: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: PROVIDER_APPS_ACTIVITY_CODE,
    action: "configure" as const
  },
  manageAssignments: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: ASSIGNMENTS_ACTIVITY_CODE,
    action: "assign" as const
  },
  // Issue #1142: the risk acknowledgement of an UNOFFICIAL provider.
  readRiskAcknowledgements: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
    action: "read" as const
  },
  acknowledgeRisk: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
    action: "create" as const
  },
  revokeRiskAcknowledgement: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: RISK_ACKNOWLEDGEMENTS_ACTIVITY_CODE,
    action: "revoke" as const
  },
  // Issue #1143: the signed webhook subscription of a Meta number (high-risk).
  manageWebhooks: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: WEBHOOKS_ACTIVITY_CODE,
    action: "configure" as const
  },
  // Issue #1712: authorise (or withdraw) a connected Telegram bot to lend its
  // token to publishing channels (high-risk).
  managePublishAuthorization: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: PUBLISH_AUTHORIZATIONS_ACTIVITY_CODE,
    action: "configure" as const
  },
  // ADR-0170 option C: PLATFORM-scoped (the permission is declared
  // `scope: "platform"` in the descriptor and seeded so by sql/416). It is the
  // only guard here that is not in the catalogue seeded to tenant roles.
  releaseClaim: {
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    activityCode: ACCOUNT_CLAIMS_ACTIVITY_CODE,
    action: "revoke" as const
  }
} as const;

/** Off by default, like every provider-facing capability of ADR-0148. */
export function isChannelAccountsEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CHANNEL_ACCOUNTS_ENABLED === "true";
}

/** Prefix of the field-encryption `purpose`; the secret's own purpose is appended, so a ciphertext cannot be re-labelled. */
export const CHANNEL_SECRET_AAD_PURPOSE_PREFIX = "channel_secret:v1:";

export const CHANNEL_SECRET_PURPOSES = [
  "provider_app_secret",
  "provider_access_token",
  "provider_refresh_token",
  "api_token",
  "device_key",
  "bot_token",
  "webhook_signing_secret",
  "oauth_pkce_verifier",
  "oauth_authorization_code"
] as const;

export type ChannelSecretPurpose = (typeof CHANNEL_SECRET_PURPOSES)[number];

export const AUTH_MODES = [
  "oauth2",
  "api_token",
  "bot_token",
  "device_key"
] as const;

export type ChannelAuthMode = (typeof AUTH_MODES)[number];

export const ACCOUNT_STATUSES = [
  "pending",
  "connected",
  "degraded",
  "revoked",
  "disabled",
  "deleted"
] as const;

export type ChannelAccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const GRANT_STATES = [
  "pending",
  "active",
  "expired",
  "revoked",
  "failed"
] as const;

export type ChannelGrantState = (typeof GRANT_STATES)[number];

export const ASSIGNMENT_KINDS = ["owner", "operator", "viewer"] as const;

export type ChannelAssignmentKind = (typeof ASSIGNMENT_KINDS)[number];

/**
 * Who may see and operate an account (Issue #1215 M-c). `assigned` is the
 * default and the closed one: assignees and the tenant administrators only, and
 * an assigned account with no assignee is administrators-only, never open.
 * `tenant_wide` is an explicit, audited choice: the permission alone decides.
 */
export const ACCESS_MODES = ["assigned", "tenant_wide"] as const;

export type ChannelAccessMode = (typeof ACCESS_MODES)[number];

export const HEALTH_STATES = ["ok", "degraded", "failing", "unknown"] as const;

export type ChannelHealthState = (typeof HEALTH_STATES)[number];

export const WEBHOOK_VERIFICATION_MODES = [
  "hmac_signature",
  "secret_header",
  "challenge",
  "unauthenticated"
] as const;

export type ChannelWebhookVerificationMode =
  (typeof WEBHOOK_VERIFICATION_MODES)[number];

/** The OAuth `state` lives this long. Short on purpose: it is a bearer credential in a URL (T1). */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/** A refresh lease: long enough for one provider round trip, short enough that a crashed refresher does not block the next one for long (T12). */
export const REFRESH_LEASE_SECONDS = 30;

/** Largest accepted credential, in UTF-8 BYTES (the stored envelope is capped at 8192 characters, and a multi-byte value grows it). Real tokens are far shorter; this bounds abuse of the write-only endpoint. */
export const MAX_SECRET_LENGTH = 4096;

export const MAX_SCOPES = 64;
