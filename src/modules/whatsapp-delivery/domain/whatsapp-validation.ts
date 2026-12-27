/**
 * Request-body validation for the consent and suppression endpoints
 * (Issue #963). Strict: unknown keys are rejected, so a body that tries to
 * smuggle a raw `recipientHash` or a status is a 400, not silently ignored.
 */
import {
  normalizePhoneNumber,
  type NormalizedPhone
} from "./whatsapp-recipient";
import type { SuppressionReason } from "./whatsapp-eligibility";
import { isWhatsappRecordUuid, parseBusinessScope } from "./whatsapp-sender";
import {
  isBusinessScopedUserId,
  isMetaTemplateCategory,
  isMetaTemplateStatus,
  type MetaTemplateCategory,
  type MetaTemplateStatus
} from "./meta-cloud-policy";

export type ValidationResult<T> =
  { valid: true; value: T } | { valid: false; errors: string[] };

function checkShape(
  raw: unknown,
  allowedKeys: readonly string[]
): { record: Record<string, unknown> } | { errors: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { errors: ["Request body must be a JSON object."] };
  }

  const record = raw as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !allowedKeys.includes(k));

  return unknown.length > 0
    ? { errors: [`Unknown field(s): ${unknown.join(", ")}.`] }
    : { record };
}

function phoneErrors(phone: NormalizedPhone): string[] {
  return phone.valid ? [] : [`phone: ${phone.reason}`];
}

export type ConsentGrantInput = {
  phone: string;
  source: string;
  /**
   * Issue #1231 M4. The brand the opt-in was collected for; `null` (or absent)
   * is an opt-in for the tenant itself, which covers only marketing that names
   * no business scope.
   */
  businessScope: { type: string; id: string } | null;
  reinstateWithdrawn?: boolean;
  evidenceRef?: string;
};

export function validateConsentGrantInput(
  raw: unknown,
  defaultCountryCode?: string
): ValidationResult<ConsentGrantInput> {
  const shape = checkShape(raw, [
    "phone",
    "source",
    "businessScope",
    "reinstateWithdrawn",
    "evidenceRef"
  ]);

  if ("errors" in shape) {
    return { valid: false, errors: shape.errors };
  }

  const errors: string[] = [];
  const { phone, source, businessScope, reinstateWithdrawn, evidenceRef } =
    shape.record;
  const scope = parseBusinessScope(businessScope);

  if (scope === "invalid") {
    errors.push(
      "businessScope must be null or { type: lowercase snake_case, id: uuid }."
    );
  }

  if (
    reinstateWithdrawn !== undefined &&
    typeof reinstateWithdrawn !== "boolean"
  ) {
    errors.push("reinstateWithdrawn must be a boolean.");
  }

  if (
    evidenceRef !== undefined &&
    (typeof evidenceRef !== "string" ||
      evidenceRef.trim().length < 1 ||
      evidenceRef.length > 200)
  ) {
    errors.push("evidenceRef must be 1-200 characters.");
  }

  if (typeof phone !== "string") {
    errors.push("phone is required.");
  } else {
    errors.push(
      ...phoneErrors(normalizePhoneNumber(phone, defaultCountryCode))
    );
  }

  if (typeof source !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(source)) {
    errors.push(
      "source is required: lower-case snake case, at most 64 characters."
    );
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          phone: phone as string,
          source: source as string,
          businessScope: scope as ConsentGrantInput["businessScope"],
          ...(reinstateWithdrawn === true ? { reinstateWithdrawn: true } : {}),
          ...(typeof evidenceRef === "string"
            ? { evidenceRef: evidenceRef.trim() }
            : {})
        }
      };
}

export type ConsentWithdrawInput = Record<string, never>;

export function validateEmptyObject(
  raw: unknown
): ValidationResult<Record<string, never>> {
  if (raw === undefined || raw === null) {
    return { valid: true, value: {} };
  }

  const shape = checkShape(raw, []);

  return "errors" in shape
    ? { valid: false, errors: shape.errors }
    : { valid: true, value: {} };
}

export type SuppressionCreateInput = (
  { phone: string; userId?: undefined } | { userId: string; phone?: undefined }
) & { reason: Extract<SuppressionReason, "manual" | "stop_reply"> };

export function validateSuppressionCreateInput(
  raw: unknown,
  defaultCountryCode?: string
): ValidationResult<SuppressionCreateInput> {
  const shape = checkShape(raw, ["phone", "userId", "reason"]);

  if ("errors" in shape) {
    return { valid: false, errors: shape.errors };
  }

  const errors: string[] = [];
  const { phone, userId, reason } = shape.record;

  // Issue #2347: somebody Meta names only by a business-scoped user id.
  if (userId !== undefined) {
    if (phone !== undefined || !isBusinessScopedUserId(userId)) {
      errors.push(
        "userId must be a business-scoped user id such as US.13491208655302741918, without phone."
      );
    }
  } else if (typeof phone !== "string") {
    errors.push("phone or userId is required.");
  } else {
    errors.push(
      ...phoneErrors(normalizePhoneNumber(phone, defaultCountryCode))
    );
  }

  // `hard_failure` is written only by the dispatcher on a provider verdict; an
  // operator cannot forge one.
  if (reason !== "manual" && reason !== "stop_reply") {
    errors.push("reason must be one of: manual, stop_reply.");
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          ...(userId !== undefined
            ? { userId: userId as string }
            : { phone: phone as string }),
          reason: reason as SuppressionCreateInput["reason"]
        }
      };
}

export type SenderPolicyInput = {
  /** `null` is the tenant-wide default. */
  businessScope: { type: string; id: string } | null;
  /** `null` selects the deployment sender for the scope, explicitly. */
  defaultSenderAccountId: string | null;
};

/**
 * `PUT /api/v1/whatsapp/sender-policy` (Issue #1141). BOTH keys are required,
 * even when `null`: leaving one out must not read as "do not change it" or as a
 * decision to use the deployment sender. Strict, so a body that tries to smuggle
 * a token, a phone number id, a device id or a provider name is a 400, never
 * silently ignored: the sender is an account of this tenant, nothing else.
 */
export function validateSenderPolicyInput(
  raw: unknown
): ValidationResult<SenderPolicyInput> {
  const shape = checkShape(raw, ["businessScope", "defaultSenderAccountId"]);

  if ("errors" in shape) {
    return { valid: false, errors: shape.errors };
  }

  const errors: string[] = [];
  const { businessScope, defaultSenderAccountId } = shape.record;

  if (businessScope === undefined) {
    errors.push(
      "businessScope is required (an object, or null for tenant-wide)."
    );
  }

  if (defaultSenderAccountId === undefined) {
    errors.push(
      "defaultSenderAccountId is required (an account id, or null for the deployment sender)."
    );
  }

  const scope = parseBusinessScope(businessScope);

  if (scope === "invalid") {
    errors.push(
      "businessScope must be null or { type: lowercase snake_case, id: uuid }."
    );
  }

  if (
    defaultSenderAccountId !== undefined &&
    defaultSenderAccountId !== null &&
    !isWhatsappRecordUuid(defaultSenderAccountId)
  ) {
    errors.push("defaultSenderAccountId must be a uuid or null.");
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          businessScope: scope as SenderPolicyInput["businessScope"],
          defaultSenderAccountId: defaultSenderAccountId as string | null
        }
      };
}

export type MetaTemplateRecordInput = {
  containerAccountId: string;
  name: string;
  language: string;
  category: MetaTemplateCategory;
  status: MetaTemplateStatus;
  evidenceRef: string | null;
};

/** `<module>.<name>`, as `sql/1060` checks it. */
const TEMPLATE_KEY = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const TEMPLATE_KEY_MAX_LENGTH = 200;
const META_TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const META_LANGUAGE = /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8}){0,2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Issue #1143. What an operator records about one Meta template on one WABA.
 * `status` is Meta's own vocabulary; marking it `APPROVED` or `REINSTATED`
 * requires an `evidenceRef` (where the approval can be checked).
 */
export function validateMetaTemplateRecord(
  raw: unknown
): ValidationResult<MetaTemplateRecordInput> {
  const shape = checkShape(raw, [
    "containerAccountId",
    "name",
    "language",
    "category",
    "status",
    "evidenceRef"
  ]);

  if ("errors" in shape) {
    return { valid: false, errors: shape.errors };
  }

  const errors: string[] = [];
  const { containerAccountId, name, language, category, status, evidenceRef } =
    shape.record;

  if (!isWhatsappRecordUuid(containerAccountId)) {
    errors.push("containerAccountId must be the uuid of a WABA account.");
  }

  if (typeof name !== "string" || !META_TEMPLATE_NAME.test(name)) {
    errors.push("name must be a Meta template name (lower-case, digits, _).");
  }

  if (typeof language !== "string" || !META_LANGUAGE.test(language)) {
    errors.push("language must be a Meta language code (e.g. id, en_US).");
  }

  if (!isMetaTemplateCategory(category)) {
    errors.push("category must be MARKETING, UTILITY or AUTHENTICATION.");
  }

  if (!isMetaTemplateStatus(status)) {
    errors.push("status must be a Meta template status.");
  }

  const evidence =
    evidenceRef === undefined || evidenceRef === null ? null : evidenceRef;

  if (
    evidence !== null &&
    (typeof evidence !== "string" ||
      evidence.trim().length === 0 ||
      evidence.length > 200 ||
      CONTROL_CHARS.test(evidence))
  ) {
    errors.push("evidenceRef must be 1 to 200 printable characters.");
  }

  if ((status === "APPROVED" || status === "REINSTATED") && evidence === null) {
    errors.push(
      "evidenceRef is required to record a template as approved (where the approval can be checked)."
    );
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          containerAccountId: (containerAccountId as string).toLowerCase(),
          name: name as string,
          language: language as string,
          category: category as MetaTemplateCategory,
          status: status as MetaTemplateStatus,
          evidenceRef: evidence === null ? null : (evidence as string).trim()
        }
      };
}

export type MetaTemplateIdentityTarget = {
  containerAccountId: string;
  templateKey: string;
};

function identityTargetErrors(record: Record<string, unknown>): string[] {
  const { containerAccountId, templateKey } = record;

  return [
    ...(isWhatsappRecordUuid(containerAccountId)
      ? []
      : ["containerAccountId must be the uuid of a WABA account."]),
    ...(typeof templateKey === "string" &&
    templateKey.length <= TEMPLATE_KEY_MAX_LENGTH &&
    TEMPLATE_KEY.test(templateKey)
      ? []
      : ["templateKey must be the key of a registered WhatsApp template."])
  ];
}

const identityTarget = (
  record: Record<string, unknown>
): MetaTemplateIdentityTarget => ({
  containerAccountId: (record.containerAccountId as string).toLowerCase(),
  templateKey: record.templateKey as string
});

/** Issue #2254. Which template on which WABA. */
export function validateMetaTemplateIdentityTarget(
  raw: unknown
): ValidationResult<MetaTemplateIdentityTarget> {
  const shape = checkShape(raw, ["containerAccountId", "templateKey"]);
  const errors =
    "errors" in shape ? shape.errors : identityTargetErrors(shape.record);

  return "errors" in shape || errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: identityTarget(shape.record) };
}

/** Issue #2254. The name and language a template has at Meta on one WABA. */
export function validateMetaTemplateIdentity(
  raw: unknown
): ValidationResult<
  MetaTemplateIdentityTarget & { name: string; language: string }
> {
  const shape = checkShape(raw, [
    "containerAccountId",
    "templateKey",
    "name",
    "language"
  ]);

  if ("errors" in shape) {
    return { valid: false, errors: shape.errors };
  }

  const { name, language } = shape.record;
  const errors = identityTargetErrors(shape.record);

  if (typeof name !== "string" || !META_TEMPLATE_NAME.test(name)) {
    errors.push("name must be a Meta template name (lower-case, digits, _).");
  }

  if (typeof language !== "string" || !META_LANGUAGE.test(language)) {
    errors.push("language must be a Meta language code (e.g. id, en_US).");
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          ...identityTarget(shape.record),
          name: name as string,
          language: language as string
        }
      };
}
