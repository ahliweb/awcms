/**
 * Pure tenant OIDC SSO decision logic (Issue #185, epic ERP-readiness
 * enterprise auth #177) — break-glass enforcement at policy-save time,
 * per-provider+per-policy auto-link domain resolution, and admin CRUD input
 * validation. Ported/adapted from awcms-mini `domain/tenant-sso-policy.ts`
 * (Issue #591); `jitProvisioningEnabled` ADDED to the policy shape (issue #185
 * models optional JIT provisioning default-off).
 */

export type ValidationError = { field: string; message: string };

const PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The ONLY environment variables a tenant may name as its OIDC client secret —
 * finding A3 of the 17 August 2026 audit round.
 *
 * ## What this closes
 *
 * `client_secret_env_var` used to be validated as "a non-empty string". A tenant
 * SSO administrator could therefore write `DATABASE_URL` or
 * `AUTH_MFA_SECRET_ENCRYPTION_KEY` into it, point `issuer_url` at a host they
 * control, and receive that value in the `client_secret` field of the
 * token-exchange POST — before any ID token is validated, and with the SSRF
 * guard satisfied because the host really is reachable. That is a tenant-admin →
 * deployment-compromise primitive, and it needed no bug anywhere else: every
 * component behaved exactly as designed.
 *
 * ## Why a NAMESPACE and not a deny-list
 *
 * A deny-list of dangerous variable names is a list somebody has to keep in step
 * with every secret this deployment or any future one happens to hold, and it
 * fails open for the one that was added last week. A namespace fails the other
 * way: a variable an operator has not deliberately created under this prefix
 * cannot be named at all, whatever it is.
 *
 * `AUTH_SSO_CLIENT_SECRET_` rather than a shorter prefix, because the prefix has
 * to be one an operator would never give an unrelated secret. Note what it does
 * NOT match: `AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY`, the key that decrypts every
 * OTHER provider's stored secret, is one underscore-separated word away and is
 * excluded.
 *
 * The 48-character tail is generous enough for `AUTH_SSO_CLIENT_SECRET_` plus a
 * provider key an admin chose, and bounded so the value is not itself a place to
 * store data.
 */
export const SSO_CLIENT_SECRET_ENV_VAR_PATTERN =
  /^AUTH_SSO_CLIENT_SECRET_[A-Z0-9_]{1,48}$/;

/**
 * Deny-only, and asserted TWICE on purpose: once by each admin validator, and
 * again by `resolveProviderClientSecret` immediately before it touches `env`.
 *
 * The second assertion is the load-bearing one. Validators only see values
 * arriving now; a row written before this pattern existed — or by any future
 * writer that forgets — is still read at every login. A gate that only guards
 * the front door leaves the rows already inside untouched.
 */
export function isAllowedSsoClientSecretEnvVar(name: string): boolean {
  return SSO_CLIENT_SECRET_ENV_VAR_PATTERN.test(name);
}

const SSO_CLIENT_SECRET_ENV_VAR_MESSAGE =
  "clientSecretEnvVar must name an environment variable matching " +
  "^AUTH_SSO_CLIENT_SECRET_[A-Z0-9_]{1,48}$ — a provider may only read a " +
  "variable an operator created for it, never an arbitrary one.";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Break-glass enforcement (issue's own acceptance criterion). Applied at the
// point the tenant policy is SAVED (`tenant-auth-policy.ts`), not merely at
// login time — an admin must not even be able to persist a policy that would
// lock everyone out if the configured SSO provider has an outage.
// ---------------------------------------------------------------------------

export type BreakGlassRequirementInput = {
  passwordLoginEnabled: boolean;
  ssoRequired: boolean;
  breakGlassIdentityIds: string[];
  /**
   * Count of ids the caller has confirmed, via a fresh DB lookup, resolve to a
   * currently `active` identity with an `active` tenant_user membership in THIS
   * tenant — i.e. an identity that can still complete a local password login.
   */
  eligibleBreakGlassCount: number;
};

export type BreakGlassRequirementResult =
  { outcome: "ok" } | { outcome: "invalid"; reason: "break_glass_required" };

/**
 * A tenant policy requires at least one eligible break-glass local owner
 * whenever it would otherwise be possible for every identity to be locked out
 * of local password login: `sso_required=true` OR `password_login_enabled=false`.
 */
export function evaluateBreakGlassRequirement(
  input: BreakGlassRequirementInput
): BreakGlassRequirementResult {
  const requiresBreakGlass = input.ssoRequired || !input.passwordLoginEnabled;

  if (!requiresBreakGlass) {
    return { outcome: "ok" };
  }

  if (input.eligibleBreakGlassCount < 1) {
    return { outcome: "invalid", reason: "break_glass_required" };
  }

  return { outcome: "ok" };
}

// ---------------------------------------------------------------------------
// Auto-link-by-email domain resolution — two independent fail-closed layers.
// ---------------------------------------------------------------------------

/**
 * Auto-linking-by-email guardrail. Both layers must agree:
 *  1. `autoLinkVerifiedEmail` (tenant policy master switch) — `false` (default)
 *     means auto-link never happens regardless of any domain list;
 *  2. the email must be VERIFIED, its domain in the PROVIDER's own
 *     `allowed_email_domains`, AND — if the tenant policy's own
 *     `allowedEmailDomains` is non-empty — additionally appear there too.
 */
export function isAutoLinkAllowedForProvider(
  autoLinkVerifiedEmail: boolean,
  emailVerified: boolean,
  isProviderDomainAllowed: boolean,
  policyAllowedDomains: readonly string[],
  domain: string | null
): boolean {
  if (
    !autoLinkVerifiedEmail ||
    !emailVerified ||
    !isProviderDomainAllowed ||
    domain === null
  ) {
    return false;
  }

  if (policyAllowedDomains.length === 0) {
    return true;
  }

  return policyAllowedDomains.includes(domain);
}

// ---------------------------------------------------------------------------
// Admin CRUD input validation
// ---------------------------------------------------------------------------

function validateBoundedString(
  value: unknown,
  field: string,
  maxLength: number
): { valid: true; value: string } | { valid: false; message: string } {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { valid: false, message: `${field} is required.` };
  }

  const trimmed = value.trim();

  if (trimmed.length > maxLength) {
    return {
      valid: false,
      message: `${field} must be at most ${maxLength} characters.`
    };
  }

  return { valid: true, value: trimmed };
}

function validateEmailDomainList(
  value: unknown,
  field: string
): { valid: true; value: string[] } | { valid: false; message: string } {
  if (value === undefined) {
    return { valid: true, value: [] };
  }

  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return { valid: false, message: `${field} must be an array of strings.` };
  }

  return {
    valid: true,
    value: value
      .map((domain) => domain.trim().toLowerCase())
      .filter((domain) => domain.length > 0)
  };
}

function validateIssuerUrl(
  value: unknown
): { valid: true; value: string } | { valid: false; message: string } {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { valid: false, message: "issuerUrl is required." };
  }

  try {
    const parsed = new URL(value.trim());

    if (parsed.protocol !== "https:") {
      return { valid: false, message: "issuerUrl must use https." };
    }

    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return {
        valid: false,
        message: "issuerUrl must not embed credentials."
      };
    }
  } catch {
    return { valid: false, message: "issuerUrl must be a valid URL." };
  }

  return { valid: true, value: value.trim() };
}

/** The text of an optional field. A value of another type is an error, not "not sent". */
function optionalText(
  record: Record<string, unknown>,
  field: string,
  errors: ValidationError[]
): string | null {
  const value = record[field] ?? null;
  if (value === null || typeof value === "string") return value;
  errors.push({ field, message: `${field} must be a string or null.` });
  return null;
}

export type CreateAuthProviderInput = {
  providerKey: string;
  displayName: string;
  issuerUrl: string;
  clientId: string;
  clientSecret: string | null;
  clientSecretEnvVar: string | null;
  scopes: string;
  allowedEmailDomains: string[];
  enabled: boolean;
};

export type CreateAuthProviderValidationResult =
  | { valid: true; value: CreateAuthProviderInput }
  | { valid: false; errors: ValidationError[] };

/** Validates the admin `POST /api/v1/auth/sso-providers` body. Exactly one of `clientSecret`/`clientSecretEnvVar` must be provided (mirrors the DB CHECK, checked here first so a bad request gets a clean 400). */
export function validateCreateAuthProviderInput(
  body: unknown
): CreateAuthProviderValidationResult {
  const errors: ValidationError[] = [];
  const record = (body ?? {}) as Record<string, unknown>;

  let providerKey = "";
  if (
    typeof record.providerKey !== "string" ||
    !PROVIDER_KEY_PATTERN.test(record.providerKey)
  ) {
    errors.push({
      field: "providerKey",
      message: "providerKey is required and must match ^[a-z0-9][a-z0-9_-]*$."
    });
  } else {
    providerKey = record.providerKey;
  }

  const displayNameResult = validateBoundedString(
    record.displayName,
    "displayName",
    120
  );
  if (!displayNameResult.valid) {
    errors.push({ field: "displayName", message: displayNameResult.message });
  }

  const issuerUrlResult = validateIssuerUrl(record.issuerUrl);
  if (!issuerUrlResult.valid) {
    errors.push({ field: "issuerUrl", message: issuerUrlResult.message });
  }

  const clientIdResult = validateBoundedString(
    record.clientId,
    "clientId",
    255
  );
  if (!clientIdResult.valid) {
    errors.push({ field: "clientId", message: clientIdResult.message });
  }

  const clientSecret = optionalText(record, "clientSecret", errors);
  const envVar = optionalText(record, "clientSecretEnvVar", errors)?.trim();

  // A secret of a wrong type is reported as that, not as a missing one.
  const mistyped = errors.some(({ field }) => field.startsWith("clientSecret"));
  if (!mistyped && Boolean(clientSecret) === Boolean(envVar)) {
    errors.push({
      field: "clientSecret",
      message:
        "Exactly one of clientSecret or clientSecretEnvVar must be provided."
    });
  }

  // ADR-0093-adjacent, finding A3: the NAME is a capability, so it is bounded
  // to a namespace an operator has to create on purpose.
  if (envVar && !isAllowedSsoClientSecretEnvVar(envVar)) {
    errors.push({
      field: "clientSecretEnvVar",
      message: SSO_CLIENT_SECRET_ENV_VAR_MESSAGE
    });
  }

  const scopes =
    optionalText(record, "scopes", errors)?.trim() || "openid email profile";

  const allowedDomainsResult = validateEmailDomainList(
    record.allowedEmailDomains,
    "allowedEmailDomains"
  );
  if (!allowedDomainsResult.valid) {
    errors.push({
      field: "allowedEmailDomains",
      message: allowedDomainsResult.message
    });
  }

  const enabled = record.enabled ?? false;
  if (typeof enabled !== "boolean") {
    errors.push({ field: "enabled", message: "enabled must be a boolean." });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      providerKey,
      displayName: (displayNameResult as { valid: true; value: string }).value,
      issuerUrl: (issuerUrlResult as { valid: true; value: string }).value,
      clientId: (clientIdResult as { valid: true; value: string }).value,
      clientSecret: clientSecret || null,
      clientSecretEnvVar: envVar || null,
      scopes,
      allowedEmailDomains: (
        allowedDomainsResult as { valid: true; value: string[] }
      ).value,
      enabled: enabled as boolean
    }
  };
}

export type UpdateAuthProviderInput = Partial<
  Omit<CreateAuthProviderInput, "providerKey">
>;

export type UpdateAuthProviderValidationResult =
  | { valid: true; value: UpdateAuthProviderInput }
  | { valid: false; errors: ValidationError[] };

/** Validates the admin `PATCH /api/v1/auth/sso-providers/{id}` body — every field optional (partial update). */
export function validateUpdateAuthProviderInput(
  body: unknown
): UpdateAuthProviderValidationResult {
  const errors: ValidationError[] = [];
  const record = (body ?? {}) as Record<string, unknown>;
  const value: UpdateAuthProviderInput = {};

  if (record.displayName !== undefined) {
    const result = validateBoundedString(
      record.displayName,
      "displayName",
      120
    );
    if (!result.valid) {
      errors.push({ field: "displayName", message: result.message });
    } else {
      value.displayName = result.value;
    }
  }

  if (record.issuerUrl !== undefined) {
    const result = validateIssuerUrl(record.issuerUrl);
    if (!result.valid) {
      errors.push({ field: "issuerUrl", message: result.message });
    } else {
      value.issuerUrl = result.value;
    }
  }

  if (record.clientId !== undefined) {
    const result = validateBoundedString(record.clientId, "clientId", 255);
    if (!result.valid) {
      errors.push({ field: "clientId", message: result.message });
    } else {
      value.clientId = result.value;
    }
  }

  const clientSecret = optionalText(record, "clientSecret", errors);
  const envVar = optionalText(record, "clientSecretEnvVar", errors)?.trim();

  if (clientSecret || envVar) {
    if (clientSecret && envVar) {
      errors.push({
        field: "clientSecret",
        message:
          "Only one of clientSecret or clientSecretEnvVar may be set at a time."
      });
    } else if (envVar && !isAllowedSsoClientSecretEnvVar(envVar)) {
      errors.push({
        field: "clientSecretEnvVar",
        message: SSO_CLIENT_SECRET_ENV_VAR_MESSAGE
      });
    } else {
      value.clientSecret = clientSecret || null;
      value.clientSecretEnvVar = envVar || null;
    }
  }

  if (record.scopes !== undefined) {
    const result = validateBoundedString(record.scopes, "scopes", 500);
    if (!result.valid) {
      errors.push({ field: "scopes", message: result.message });
    } else {
      value.scopes = result.value;
    }
  }

  if (record.allowedEmailDomains !== undefined) {
    const result = validateEmailDomainList(
      record.allowedEmailDomains,
      "allowedEmailDomains"
    );
    if (!result.valid) {
      errors.push({ field: "allowedEmailDomains", message: result.message });
    } else {
      value.allowedEmailDomains = result.value;
    }
  }

  if (record.enabled !== undefined) {
    if (typeof record.enabled !== "boolean") {
      errors.push({ field: "enabled", message: "enabled must be a boolean." });
    } else {
      value.enabled = record.enabled;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value };
}

export type UpdateTenantAuthPolicyInput = {
  passwordLoginEnabled?: boolean;
  ssoEnabled?: boolean;
  ssoRequired?: boolean;
  autoLinkVerifiedEmail?: boolean;
  jitProvisioningEnabled?: boolean;
  allowedEmailDomains?: string[];
  breakGlassIdentityIds?: string[];
};

export type UpdateTenantAuthPolicyValidationResult =
  | { valid: true; value: UpdateTenantAuthPolicyInput }
  | { valid: false; errors: ValidationError[] };

/** Validates the admin `PATCH /api/v1/auth/sso-policy` body. Break-glass AVAILABILITY (not just shape) is enforced separately by `saveTenantAuthPolicy` (needs a DB read this pure function cannot perform). */
export function validateUpdateTenantAuthPolicyInput(
  body: unknown
): UpdateTenantAuthPolicyValidationResult {
  const errors: ValidationError[] = [];
  const record = (body ?? {}) as Record<string, unknown>;
  const value: UpdateTenantAuthPolicyInput = {};

  const booleanFields = [
    "passwordLoginEnabled",
    "ssoEnabled",
    "ssoRequired",
    "autoLinkVerifiedEmail",
    "jitProvisioningEnabled"
  ] as const;

  for (const field of booleanFields) {
    if (record[field] !== undefined) {
      if (typeof record[field] !== "boolean") {
        errors.push({ field, message: `${field} must be a boolean.` });
      } else {
        value[field] = record[field] as boolean;
      }
    }
  }

  if (record.allowedEmailDomains !== undefined) {
    const result = validateEmailDomainList(
      record.allowedEmailDomains,
      "allowedEmailDomains"
    );
    if (!result.valid) {
      errors.push({ field: "allowedEmailDomains", message: result.message });
    } else {
      value.allowedEmailDomains = result.value;
    }
  }

  if (record.breakGlassIdentityIds !== undefined) {
    if (
      !Array.isArray(record.breakGlassIdentityIds) ||
      !record.breakGlassIdentityIds.every(
        (id) => typeof id === "string" && UUID_PATTERN.test(id)
      )
    ) {
      errors.push({
        field: "breakGlassIdentityIds",
        message: "breakGlassIdentityIds must be an array of identity UUIDs."
      });
    } else {
      value.breakGlassIdentityIds = [
        ...new Set(record.breakGlassIdentityIds as string[])
      ];
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value };
}
