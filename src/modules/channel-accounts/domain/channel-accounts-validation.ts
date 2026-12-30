/**
 * Request validation for `channel_accounts` (Issue #1140). Pure; no I/O.
 *
 * Every validator is STRICT about unknown fields. That is a security property,
 * not pedantry: a credential-shaped field (`token`, `secret`, `apiKey`) sent to
 * an endpoint that does not take one must be refused loudly instead of being
 * silently ignored, or silently stored somewhere it should not be.
 */
import {
  ACCESS_MODES,
  ASSIGNMENT_KINDS,
  AUTH_MODES,
  MAX_SCOPES,
  MAX_SECRET_LENGTH,
  type ChannelAccessMode,
  type ChannelAssignmentKind,
  type ChannelAuthMode
} from "./channel-accounts-constants";
import {
  CONNECTION_PURPOSES,
  isConnectionPurpose,
  type ConnectionPurpose
} from "./connection-purpose";
import {
  isRiskAcknowledgementProvider,
  RISK_ACKNOWLEDGEMENT_PROVIDERS,
  type RiskAcknowledgementProvider
} from "./risk-acknowledgements";
import {
  CHANNEL_CAPABILITIES,
  type CapabilityEvidenceKind,
  type ChannelCapability
} from "./provider-matrix";

export type ValidationError = { field: string; message: string };

export type Validated<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;
const KIND_PATTERN = /^[a-z][a-z0-9_]{1,47}$/;
const SCOPE_TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;
// An OAuth scope string as providers spell them: letters, digits and the
// separators providers use. No whitespace (it separates scopes), no control chars.
const SCOPE_PATTERN = /^[A-Za-z0-9_.:/\-]{1,200}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const EVIDENCE_KINDS: readonly CapabilityEvidenceKind[] = [
  "scope_list_hash",
  "app_review_reference",
  "contract_reference",
  "written_authorization"
];

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownFields(
  body: Record<string, unknown>,
  allowed: readonly string[]
): ValidationError[] {
  return Object.keys(body)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ field: key, message: "Unknown field." }));
}

function text(
  body: Record<string, unknown>,
  field: string,
  errors: ValidationError[],
  options: { min: number; max: number }
): string | null {
  const raw = body[field];

  if (typeof raw !== "string") {
    errors.push({ field, message: "Must be a string." });

    return null;
  }

  const value = raw.trim();

  if (
    value.length < options.min ||
    value.length > options.max ||
    CONTROL_CHARS.test(value)
  ) {
    errors.push({
      field,
      message: `Must be ${options.min} to ${options.max} printable characters.`
    });

    return null;
  }

  return value;
}

export type BusinessScopeInput = { type: string; id: string };

function businessScope(
  body: Record<string, unknown>,
  errors: ValidationError[]
): BusinessScopeInput | null {
  const raw = body.businessScope;

  if (raw === undefined || raw === null) return null;

  if (!isRecord(raw)) {
    errors.push({ field: "businessScope", message: "Must be an object." });

    return null;
  }

  const extra = unknownFields(raw, ["type", "id"]).map((error) => ({
    ...error,
    field: `businessScope.${error.field}`
  }));

  errors.push(...extra);

  if (typeof raw.type !== "string" || !SCOPE_TYPE_PATTERN.test(raw.type)) {
    errors.push({
      field: "businessScope.type",
      message: "Must be lower snake case."
    });
  }

  if (!isUuid(raw.id)) {
    errors.push({ field: "businessScope.id", message: "Must be a UUID." });
  }

  return typeof raw.type === "string" && isUuid(raw.id)
    ? { type: raw.type, id: raw.id.toLowerCase() }
    : null;
}

function nullableUuid(
  body: Record<string, unknown>,
  field: string,
  errors: ValidationError[]
): string | null {
  const raw = body[field];

  if (raw === undefined || raw === null) return null;

  if (!isUuid(raw)) {
    errors.push({ field, message: "Must be a UUID." });

    return null;
  }

  return raw.toLowerCase();
}

// ---------------------------------------------------------------------------
// Account registration
// ---------------------------------------------------------------------------

export type CreateAccountInput = {
  provider: string;
  accountKind: string;
  authMode: ChannelAuthMode;
  /**
   * `null`: taken from the subject of the `oauth2` connection the account is
   * registered under. Refused for every other registration.
   */
  externalId: string | null;
  displayName: string;
  businessScope: BusinessScopeInput | null;
  connectionId: string | null;
  parentAccountId: string | null;
};

export function validateCreateAccount(
  raw: unknown
): Validated<CreateAccountInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, [
    "provider",
    "accountKind",
    "authMode",
    "externalId",
    "displayName",
    "businessScope",
    "connectionId",
    "parentAccountId"
  ]);

  const provider = text(raw, "provider", errors, { min: 2, max: 32 });
  const accountKind = text(raw, "accountKind", errors, { min: 2, max: 48 });
  // May be left out only for an `oauth2` registration on a connection, whose
  // subject then is the id (checked against the connection row).
  const derivable =
    (raw.externalId === undefined || raw.externalId === null) &&
    raw.authMode === "oauth2" &&
    typeof raw.connectionId === "string";
  const externalId = derivable
    ? null
    : text(raw, "externalId", errors, { min: 1, max: 256 });
  const displayName = text(raw, "displayName", errors, { min: 1, max: 200 });
  const authMode = raw.authMode;

  if (provider !== null && !PROVIDER_PATTERN.test(provider)) {
    errors.push({ field: "provider", message: "Must be lower snake case." });
  }

  if (accountKind !== null && !KIND_PATTERN.test(accountKind)) {
    errors.push({ field: "accountKind", message: "Must be lower snake case." });
  }

  if (
    typeof authMode !== "string" ||
    !(AUTH_MODES as readonly string[]).includes(authMode)
  ) {
    errors.push({
      field: "authMode",
      message: `Must be one of ${AUTH_MODES.join(", ")}.`
    });
  }

  const scope = businessScope(raw, errors);
  const connectionId = nullableUuid(raw, "connectionId", errors);
  const parentAccountId = nullableUuid(raw, "parentAccountId", errors);

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    value: {
      provider: provider!,
      accountKind: accountKind!,
      authMode: authMode as ChannelAuthMode,
      externalId,
      displayName: displayName!,
      businessScope: scope,
      connectionId,
      parentAccountId
    }
  };
}

export type UpdateAccountInput = {
  displayName: string | null;
  /** Only `disabled` and `pending` are operator-settable: `connected`/`degraded` are earned by verification, `revoked`/`deleted` have their own endpoints. */
  status: "disabled" | "pending" | null;
};

export function validateUpdateAccount(
  raw: unknown
): Validated<UpdateAccountInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["displayName", "status"]);
  let displayName: string | null = null;
  let status: UpdateAccountInput["status"] = null;

  if (raw.displayName !== undefined) {
    displayName = text(raw, "displayName", errors, { min: 1, max: 200 });
  }

  if (raw.status !== undefined) {
    if (raw.status === "disabled" || raw.status === "pending") {
      status = raw.status;
    } else {
      errors.push({
        field: "status",
        message: "Only 'disabled' or 'pending' can be set here."
      });
    }
  }

  if (errors.length === 0 && displayName === null && status === null) {
    errors.push({ field: "body", message: "Nothing to change." });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { displayName, status } };
}

// ---------------------------------------------------------------------------
// Credential (write-only)
// ---------------------------------------------------------------------------

export type WriteCredentialInput = { secret: string };

/**
 * The ONE field that carries a credential in this whole API. Whitespace INSIDE
 * is refused (a pasted token with a newline is a typo, and a trailing newline
 * becomes part of an Authorization header later); surrounding whitespace is
 * trimmed. The value is never echoed in an error message.
 */
export function validateWriteCredential(
  raw: unknown
): Validated<WriteCredentialInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["secret"]);
  const secret = typeof raw.secret === "string" ? raw.secret.trim() : null;

  if (
    secret === null ||
    secret.length < 8 ||
    Buffer.byteLength(secret, "utf8") > MAX_SECRET_LENGTH ||
    /\s/.test(secret) ||
    CONTROL_CHARS.test(secret)
  ) {
    errors.push({
      field: "secret",
      message: `Must be 8 to ${MAX_SECRET_LENGTH} bytes (UTF-8) with no whitespace.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { secret: secret! } };
}

/** Issue #1143: the Meta app secret of a signed webhook subscription. Shape only; the value is never echoed. */
export type CreateWebhookSubscriptionInput = { appSecret: string };

const META_APP_SECRET = /^[A-Za-z0-9]{16,128}$/;

export function validateCreateWebhookSubscription(
  raw: unknown
): Validated<CreateWebhookSubscriptionInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["appSecret"]);
  const appSecret = typeof raw.appSecret === "string" ? raw.appSecret : null;

  if (appSecret === null || !META_APP_SECRET.test(appSecret)) {
    errors.push({
      field: "appSecret",
      message: "Must be the Meta app secret: 16 to 128 letters or digits."
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { appSecret: appSecret! } };
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

export type SetCapabilityInput = {
  state: "granted" | "pending_approval" | "denied";
  evidenceKind: CapabilityEvidenceKind | null;
  evidenceRef: string | null;
};

export function isCapability(value: unknown): value is ChannelCapability {
  return (
    typeof value === "string" &&
    (CHANNEL_CAPABILITIES as readonly string[]).includes(value)
  );
}

export function validateSetCapability(
  raw: unknown
): Validated<SetCapabilityInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["state", "evidenceKind", "evidenceRef"]);
  const state = raw.state;

  if (
    state !== "granted" &&
    state !== "pending_approval" &&
    state !== "denied"
  ) {
    errors.push({
      field: "state",
      message: "Must be 'granted', 'pending_approval' or 'denied'."
    });
  }

  let evidenceKind: CapabilityEvidenceKind | null = null;
  let evidenceRef: string | null = null;

  if (raw.evidenceKind !== undefined && raw.evidenceKind !== null) {
    if (
      typeof raw.evidenceKind === "string" &&
      (EVIDENCE_KINDS as readonly string[]).includes(raw.evidenceKind)
    ) {
      evidenceKind = raw.evidenceKind as CapabilityEvidenceKind;
    } else {
      errors.push({
        field: "evidenceKind",
        message: `Must be one of ${EVIDENCE_KINDS.join(", ")}.`
      });
    }
  }

  if (raw.evidenceRef !== undefined && raw.evidenceRef !== null) {
    evidenceRef = text(raw, "evidenceRef", errors, { min: 1, max: 200 });
  }

  // Evidence is required to GRANT and meaningless otherwise: asking for it on a
  // denial would make withdrawing a capability harder than granting one.
  if (state === "granted" && (evidenceKind === null || evidenceRef === null)) {
    errors.push({
      field: "evidenceRef",
      message: "A granted capability requires evidenceKind and evidenceRef."
    });
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    value: {
      state: state as SetCapabilityInput["state"],
      evidenceKind: state === "granted" ? evidenceKind : null,
      evidenceRef: state === "granted" ? evidenceRef : null
    }
  };
}

// ---------------------------------------------------------------------------
// Assignments
// ---------------------------------------------------------------------------

export type AssignmentInput = {
  tenantUserId: string;
  kind: ChannelAssignmentKind;
};

export function validateAssignment(raw: unknown): Validated<AssignmentInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["tenantUserId", "kind"]);

  if (!isUuid(raw.tenantUserId)) {
    errors.push({ field: "tenantUserId", message: "Must be a UUID." });
  }

  if (
    typeof raw.kind !== "string" ||
    !(ASSIGNMENT_KINDS as readonly string[]).includes(raw.kind)
  ) {
    errors.push({
      field: "kind",
      message: `Must be one of ${ASSIGNMENT_KINDS.join(", ")}.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          tenantUserId: (raw.tenantUserId as string).toLowerCase(),
          kind: raw.kind as ChannelAssignmentKind
        }
      };
}

// ---------------------------------------------------------------------------
// Access mode
// ---------------------------------------------------------------------------

export type AccessModeInput = { mode: ChannelAccessMode };

export function validateAccessMode(raw: unknown): Validated<AccessModeInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["mode"]);

  if (
    typeof raw.mode !== "string" ||
    !(ACCESS_MODES as readonly string[]).includes(raw.mode)
  ) {
    errors.push({
      field: "mode",
      message: `Must be one of ${ACCESS_MODES.join(", ")}.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { mode: raw.mode as ChannelAccessMode } };
}

// ---------------------------------------------------------------------------
// Publish authorisation of a Telegram bot (Issue #1712)
// ---------------------------------------------------------------------------

export type PublishAuthorizationInput = { authorized: boolean };

export function validatePublishAuthorization(
  raw: unknown
): Validated<PublishAuthorizationInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["authorized"]);

  if (typeof raw.authorized !== "boolean") {
    errors.push({ field: "authorized", message: "Must be a boolean." });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { authorized: raw.authorized as boolean } };
}

// ---------------------------------------------------------------------------
// OAuth start
// ---------------------------------------------------------------------------

export type OAuthStartInput = {
  provider: string;
  /** What the person authorizes (ADR-0205). */
  purpose: ConnectionPurpose;
  scopes: string[];
  businessScope: BusinessScopeInput | null;
};

/** The redirect URI is deliberately NOT an input: it is this deployment's own fixed callback (T1). */
export function validateOAuthStart(raw: unknown): Validated<OAuthStartInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, [
    "provider",
    "purpose",
    "scopes",
    "businessScope"
  ]);
  const provider = text(raw, "provider", errors, { min: 2, max: 32 });

  if (provider !== null && !PROVIDER_PATTERN.test(provider)) {
    errors.push({ field: "provider", message: "Must be lower snake case." });
  }

  // Absent means publishing, the only purpose before ADR-0205. A value that is
  // present and wrong is refused, `null` included.
  const purpose = raw.purpose === undefined ? "publishing" : raw.purpose;

  if (!isConnectionPurpose(purpose)) {
    errors.push({
      field: "purpose",
      message: `Must be one of: ${CONNECTION_PURPOSES.join(", ")}.`
    });
  }

  const scopes: string[] = [];

  if (!Array.isArray(raw.scopes)) {
    errors.push({ field: "scopes", message: "Must be an array of scopes." });
  } else if (raw.scopes.length > MAX_SCOPES) {
    errors.push({
      field: "scopes",
      message: `At most ${MAX_SCOPES} scopes.`
    });
  } else {
    for (const scope of raw.scopes) {
      if (typeof scope === "string" && SCOPE_PATTERN.test(scope)) {
        scopes.push(scope);
      } else {
        errors.push({ field: "scopes", message: "Contains an invalid scope." });
        break;
      }
    }
  }

  const scope = businessScope(raw, errors);

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          provider: provider!,
          purpose: purpose as ConnectionPurpose,
          scopes: [...new Set(scopes)].sort(),
          businessScope: scope
        }
      };
}

// ---------------------------------------------------------------------------
// The connection of a registered account
// ---------------------------------------------------------------------------

export type SetConnectionInput = { connectionId: string };

export function validateSetConnection(
  raw: unknown
): Validated<SetConnectionInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["connectionId"]);

  if (typeof raw.connectionId !== "string" || !isUuid(raw.connectionId)) {
    errors.push({ field: "connectionId", message: "Must be a UUID." });

    return { valid: false, errors };
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: { connectionId: raw.connectionId.toLowerCase() }
      };
}

// ---------------------------------------------------------------------------
// OAuth callback query
// ---------------------------------------------------------------------------

export type OAuthCallbackQuery = {
  state: string;
  code: string | null;
  providerError: boolean;
};

export function validateOAuthCallbackQuery(
  params: URLSearchParams
): Validated<OAuthCallbackQuery> {
  const state = params.get("state");
  const code = params.get("code");
  const errors: ValidationError[] = [];

  if (!state || state.length > 512 || CONTROL_CHARS.test(state)) {
    errors.push({ field: "state", message: "Missing or invalid state." });
  }

  if (
    code !== null &&
    (Buffer.byteLength(code, "utf8") > MAX_SECRET_LENGTH ||
      CONTROL_CHARS.test(code))
  ) {
    errors.push({ field: "code", message: "Invalid code." });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          state: state!,
          code,
          providerError: params.get("error") !== null
        }
      };
}

// ---------------------------------------------------------------------------
// List queries
// ---------------------------------------------------------------------------

export type ListAccountsQuery = {
  provider: string | null;
  status: string | null;
  limit: number;
  cursor: string | null;
};

export function validateListAccountsQuery(
  params: URLSearchParams
): Validated<ListAccountsQuery> {
  const errors: ValidationError[] = [];
  const provider = params.get("provider");
  const status = params.get("status");
  const limitRaw = params.get("limit");
  let limit = 50;

  if (provider !== null && !PROVIDER_PATTERN.test(provider)) {
    errors.push({ field: "provider", message: "Must be lower snake case." });
  }

  if (status !== null && !/^[a-z]{3,16}$/.test(status)) {
    errors.push({ field: "status", message: "Invalid status." });
  }

  if (limitRaw !== null) {
    const parsed = Number(limitRaw);

    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      errors.push({ field: "limit", message: "Must be an integer 1-100." });
    } else {
      limit = parsed;
    }
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: { provider, status, limit, cursor: params.get("cursor") }
      };
}

/** The page query of the connection and assignment lists (#1215 N3): the same 1-100 window and opaque keyset cursor as the account list. */
export type ListPageQuery = {
  provider: string | null;
  limit: number;
  cursor: string | null;
};

export function validateListConnectionsQuery(
  params: URLSearchParams
): Validated<ListPageQuery> {
  const parsed = validateListAccountsQuery(params);

  return parsed.valid
    ? {
        valid: true,
        value: {
          provider: parsed.value.provider,
          limit: parsed.value.limit,
          cursor: parsed.value.cursor
        }
      }
    : parsed;
}

export function validateListAssignmentsQuery(
  params: URLSearchParams
): Validated<Pick<ListPageQuery, "limit" | "cursor">> {
  const parsed = validateListAccountsQuery(params);

  return parsed.valid
    ? {
        valid: true,
        value: { limit: parsed.value.limit, cursor: parsed.value.cursor }
      }
    : parsed;
}

// ---------------------------------------------------------------------------
// Provider risk acknowledgement (Issue #1142)
// ---------------------------------------------------------------------------

export type AcknowledgeRiskInput = {
  provider: RiskAcknowledgementProvider;
  textVersion: string;
};

/**
 * The caller names the provider and the text VERSION they were shown. The
 * server compares it with the current version, so a stale form (the wording
 * changed since the page loaded) is refused instead of recording agreement to
 * words nobody saw. There is no `userId` field: a person acknowledges for
 * themselves, and the unknown-field rule refuses an attempt to name another.
 */
export function validateAcknowledgeRisk(
  raw: unknown
): Validated<AcknowledgeRiskInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, ["provider", "textVersion"]);

  if (!isRiskAcknowledgementProvider(raw.provider)) {
    errors.push({
      field: "provider",
      message: `Must be one of ${RISK_ACKNOWLEDGEMENT_PROVIDERS.join(", ")}.`
    });
  }

  const textVersion = text(raw, "textVersion", errors, { min: 1, max: 80 });

  if (errors.length > 0 || textVersion === null) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      provider: raw.provider as RiskAcknowledgementProvider,
      textVersion
    }
  };
}

/**
 * The CLOSED set of reasons a platform release may state. Only the code (and an
 * optional ticket reference) reaches the HOLDER tenant's audit trail: the holder
 * is the opposing party of the dispute, and free text written about a claimant
 * must not be copied into its records (audit M2).
 */
export const CLAIM_RELEASE_REASON_CODES = [
  "ownership_dispute_resolved",
  "registered_in_error",
  "abuse_confirmed"
] as const;

export type ClaimReleaseReasonCode =
  (typeof CLAIM_RELEASE_REASON_CODES)[number];

/**
 * A ticket reference as the operator's tracker spells it: a SHORT UPPERCASE
 * PREFIX, a hyphen and a number (`TKT-1215`). Deliberately narrow, because it
 * reaches the holder's trail: a looser pattern let a phone number or an
 * email-shaped token through.
 */
const TICKET_REF_PATTERN = /^[A-Z]{2,10}-[0-9]{1,10}$/;
const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_LIKE = /\+?\d[\d\s().-]{7,}\d/;

export type ReleaseClaimBodyInput = {
  provider: string;
  accountKind: string;
  externalId: string;
  reasonCode: ClaimReleaseReasonCode;
  ticketRef: string | null;
  /** Free text; written ONLY to the platform operator's own trail. */
  reason: string;
};

/**
 * The platform release of a contested claim (ADR-0170 option C). The exact
 * `(provider, accountKind, externalId)` that names the claim, a closed reason
 * code, an optional ticket reference, and a reason of at least 10 printable
 * characters (the operator's out-of-band basis). The reason may not contain an
 * email address or a phone number: it is a free-text field read by people other
 * than the one who wrote it.
 */
export function validateReleaseClaim(
  raw: unknown
): Validated<ReleaseClaimBodyInput> {
  if (!isRecord(raw)) {
    return {
      valid: false,
      errors: [{ field: "body", message: "Must be a JSON object." }]
    };
  }

  const errors = unknownFields(raw, [
    "provider",
    "accountKind",
    "externalId",
    "reasonCode",
    "ticketRef",
    "reason"
  ]);
  const provider = text(raw, "provider", errors, { min: 2, max: 32 });
  const accountKind = text(raw, "accountKind", errors, { min: 2, max: 48 });
  const externalId = text(raw, "externalId", errors, { min: 1, max: 256 });
  const reason = text(raw, "reason", errors, { min: 10, max: 500 });
  const reasonCode = raw.reasonCode;
  let ticketRef: string | null = null;

  if (provider !== null && !PROVIDER_PATTERN.test(provider)) {
    errors.push({ field: "provider", message: "Must be lower snake case." });
  }

  if (accountKind !== null && !KIND_PATTERN.test(accountKind)) {
    errors.push({ field: "accountKind", message: "Must be lower snake case." });
  }

  if (
    typeof reasonCode !== "string" ||
    !(CLAIM_RELEASE_REASON_CODES as readonly string[]).includes(reasonCode)
  ) {
    errors.push({
      field: "reasonCode",
      message: `Must be one of ${CLAIM_RELEASE_REASON_CODES.join(", ")}.`
    });
  }

  if (raw.ticketRef !== undefined && raw.ticketRef !== null) {
    if (
      typeof raw.ticketRef !== "string" ||
      !TICKET_REF_PATTERN.test(raw.ticketRef)
    ) {
      errors.push({
        field: "ticketRef",
        message:
          "Must be an uppercase prefix, a hyphen and a number, like TKT-1215."
      });
    } else {
      ticketRef = raw.ticketRef;
    }
  }

  if (reason !== null && (EMAIL_LIKE.test(reason) || PHONE_LIKE.test(reason))) {
    errors.push({
      field: "reason",
      message: "Must not contain an email address or a phone number."
    });
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    value: {
      provider: provider!,
      accountKind: accountKind!,
      externalId: externalId!,
      reasonCode: reasonCode as ClaimReleaseReasonCode,
      ticketRef,
      reason: reason!
    }
  };
}
