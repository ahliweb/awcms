/**
 * Request validation for `hr_payroll` (Issue #957). Pure: no database, no clock.
 *
 * Every body is an allow-list: an unknown key is refused, so a client cannot
 * send a status, an actor or a stamp. An amount is a decimal STRING; a JSON
 * number has already been through a float and is refused.
 */
import { isRealDate } from "../../_shared/calendar-date";

export type ValidationError = { field: string; message: string };

export type Validated<T> =
  { valid: true; value: T } | { valid: false; errors: ValidationError[] };

export const PAY_BASES = ["monthly", "daily", "hourly"] as const;
export type PayBasis = (typeof PAY_BASES)[number];

export const COMPENSATION_STATUSES = [
  "proposed",
  "approved",
  "rejected"
] as const;
export type CompensationStatus = (typeof COMPENSATION_STATUSES)[number];

export const PAYROLL_SOD_MODES = ["strict", "relaxed"] as const;
export type PayrollSodMode = (typeof PAYROLL_SOD_MODES)[number];

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Mirrors `numeric(20, 4)` and the CHECK `< 10^12` in `sql/1151`. */
const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,4})?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
export const REASON_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,39}$/;
const PERIOD_KEY_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;
/** Mirrors the CHECKs of `sql/1153`: a reference without a space, never a name. */
const EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,119}$/;
/**
 * These three mirror `sql/1391`. A bank code is stored in clear, so an account number
 * or an IBAN typed into this field is refused: a code has at most four digits, and
 * only a BIC (eight or eleven characters) may have five. What still passes is a value
 * with so few digits, or one that has the form of a BIC.
 */
const BANK_CODE_PATTERN = /^(?:\d{3,4}|[A-Z][A-Z0-9]{1,14})$/;
const FIVE_DIGITS_PATTERN = /([0-9][A-Z]*){5}/;
const BIC_PATTERN = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;
/** After spaces and hyphens are removed. `sql/1391` bounds the ciphertext to the same lengths. */
const ACCOUNT_NUMBER_PATTERN = /^[0-9A-Z]{5,34}$/;
/** Letters of any script and what stands between them; no digit, for the same reason. */
const HOLDER_NAME_PATTERN = /^\p{L}[\p{L}\p{M} .,'’/()-]{0,119}$/u;
/** Control characters, line and paragraph separators, lone surrogates. */
export const NOT_ONE_LINE = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const DAY_MS = 86_400_000;

export type Body = Record<string, unknown>;

export function asBody(
  raw: unknown,
  allowed: readonly string[],
  errors: ValidationError[]
): Body {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push({ field: "body", message: "Body must be a JSON object." });
    return {};
  }

  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      errors.push({
        field: key,
        message: `${key} is not an accepted field.`
      });
    }
  }

  return raw as Body;
}

export function finish<T>(errors: ValidationError[], value: T): Validated<T> {
  return errors.length > 0 ? { valid: false, errors } : { valid: true, value };
}

/** The value when it is a string of the given shape; otherwise an error and "". */
export function text(
  body: Body,
  field: string,
  accepts: (value: string) => boolean,
  message: string,
  errors: ValidationError[]
): string {
  const value = body[field];

  if (typeof value === "string" && accepts(value)) {
    return value;
  }

  errors.push({ field, message: `${field} ${message}` });

  return "";
}

function uuidText(
  body: Body,
  field: string,
  errors: ValidationError[]
): string {
  return text(
    body,
    field,
    (value) => UUID_PATTERN.test(value),
    "must be a UUID.",
    errors
  ).toLowerCase();
}

function currencyText(body: Body, errors: ValidationError[]): string {
  return text(
    body,
    "currencyCode",
    (value) => CURRENCY_PATTERN.test(value),
    "must be a three-letter upper-case currency code.",
    errors
  );
}

export function dateText(
  body: Body,
  field: string,
  errors: ValidationError[]
): string {
  return text(
    body,
    field,
    (value) => isRealDate(value) && value >= "1900" && value < "2201",
    "must be a calendar date, YYYY-MM-DD.",
    errors
  );
}

function reasonCode(body: Body, errors: ValidationError[]): string {
  return text(
    body,
    "reasonCode",
    (value) => REASON_CODE_PATTERN.test(value),
    "must be a code of at most 40 characters: lower-case letters, digits, '_', '.' or '-', starting with a letter. It is not free text.",
    errors
  );
}

export type CompensationProposal = {
  employmentId: string;
  effectiveFrom: string;
  payBasis: PayBasis;
  baseAmount: string;
  currencyCode: string;
  reasonCode: string | null;
};

export function validateCompensationProposal(
  raw: unknown
): Validated<CompensationProposal> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    [
      "employmentId",
      "effectiveFrom",
      "payBasis",
      "baseAmount",
      "currencyCode",
      "reasonCode"
    ],
    errors
  );

  return finish(errors, {
    employmentId: uuidText(body, "employmentId", errors),
    effectiveFrom: dateText(body, "effectiveFrom", errors),
    payBasis: text(
      body,
      "payBasis",
      (value) => (PAY_BASES as readonly string[]).includes(value),
      `must be one of ${PAY_BASES.join(", ")}.`,
      errors
    ) as PayBasis,
    baseAmount: text(
      body,
      "baseAmount",
      (value) => AMOUNT_PATTERN.test(value),
      'must be a decimal string, not negative, below 10^12, with at most 4 decimals (for example "1250000.50"). A JSON number is not accepted.',
      errors
    ),
    currencyCode: currencyText(body, errors),
    reasonCode:
      body.reasonCode === undefined || body.reasonCode === null
        ? null
        : reasonCode(body, errors)
  });
}

export type PeriodInput = {
  periodKey: string;
  startsOn: string;
  endsOn: string;
  payDate: string;
};

export function validatePeriod(raw: unknown): Validated<PeriodInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    ["periodKey", "startsOn", "endsOn", "payDate"],
    errors
  );
  const value: PeriodInput = {
    periodKey: text(
      body,
      "periodKey",
      (key) => PERIOD_KEY_PATTERN.test(key),
      "must be a month, YYYY-MM.",
      errors
    ),
    startsOn: dateText(body, "startsOn", errors),
    endsOn: dateText(body, "endsOn", errors),
    payDate: dateText(body, "payDate", errors)
  };

  if (errors.length === 0) {
    const days = (from: string, to: string) =>
      (Date.parse(to) - Date.parse(from)) / DAY_MS;

    if (days(value.startsOn, value.endsOn) < 0) {
      errors.push({
        field: "endsOn",
        message: "endsOn must not be before startsOn."
      });
    } else if (days(value.startsOn, value.endsOn) >= 62) {
      errors.push({
        field: "endsOn",
        message: "A period is at most 62 days long."
      });
    }

    if (
      value.payDate < value.startsOn ||
      days(value.endsOn, value.payDate) > 366
    ) {
      errors.push({
        field: "payDate",
        message:
          "payDate must not be before startsOn or more than 366 days after endsOn."
      });
    }

    if (
      !value.startsOn.startsWith(value.periodKey) &&
      !value.endsOn.startsWith(value.periodKey)
    ) {
      errors.push({
        field: "periodKey",
        message: "periodKey must be the month the period starts or ends in."
      });
    }
  }

  return finish(errors, value);
}

export function validatePeriodVoid(
  raw: unknown
): Validated<{ reasonCode: string }> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["reasonCode"], errors);

  return finish(errors, { reasonCode: reasonCode(body, errors) });
}

/** A reversal is a run too, but it is asked for on the run it undoes. */
export const NEW_RUN_KINDS = ["regular", "off_cycle"] as const;
export type NewRunKind = (typeof NEW_RUN_KINDS)[number];

export type RunInput = {
  periodId: string;
  kind: NewRunKind;
  currencyCode: string;
};

export function validateRun(raw: unknown): Validated<RunInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["periodId", "kind", "currencyCode"], errors);

  return finish(errors, {
    periodId: uuidText(body, "periodId", errors),
    kind: text(
      body,
      "kind",
      (value) => (NEW_RUN_KINDS as readonly string[]).includes(value),
      `must be one of ${NEW_RUN_KINDS.join(", ")}.`,
      errors
    ) as NewRunKind,
    currencyCode: currencyText(body, errors)
  });
}

/** The calculation the caller read. A run that was never calculated has none. */
export function validateRunStep(
  raw: unknown
): Validated<{ calculationRevision: number }> {
  const errors: ValidationError[] = [];
  const revision = asBody(
    raw,
    ["calculationRevision"],
    errors
  ).calculationRevision;
  const valid = Number.isSafeInteger(revision) && (revision as number) >= 1;

  if (!valid) {
    errors.push({
      field: "calculationRevision",
      message:
        "calculationRevision must be the whole number, 1 or more, of the calculation you read."
    });
  }

  return finish(errors, {
    calculationRevision: valid ? (revision as number) : 0
  });
}

export const validateRunCancel = validatePeriodVoid;

export type ReversalInput = { periodId: string; reasonCode: string };

/** The currency and the lines come from the original, never from the caller. */
export function validateReversal(raw: unknown): Validated<ReversalInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["periodId", "reasonCode"], errors);

  return finish(errors, {
    periodId: uuidText(body, "periodId", errors),
    reasonCode: reasonCode(body, errors)
  });
}

export type SodPolicyInput = { mode: PayrollSodMode; reasonCode: string };

export function validateSodPolicy(raw: unknown): Validated<SodPolicyInput> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["mode", "reasonCode"], errors);

  return finish(errors, {
    mode: text(
      body,
      "mode",
      (value) => (PAYROLL_SOD_MODES as readonly string[]).includes(value),
      `must be one of ${PAYROLL_SOD_MODES.join(", ")}.`,
      errors
    ) as PayrollSodMode,
    reasonCode: reasonCode(body, errors)
  });
}

function isLegalGround(value: string): boolean {
  const length = [...value].length;

  return (
    length >= 3 &&
    length <= 300 &&
    value === value.trim() &&
    !NOT_ONE_LINE.test(value)
  );
}

export const EVIDENCE_SCOPES = ["type", "line"] as const;
/** `type`: one document covers every use. `line`: each line names its own. */
export type EvidenceScope = (typeof EVIDENCE_SCOPES)[number];

export type DeductionTypeInput = {
  code: string;
  legalGround: string;
  evidenceScope: EvidenceScope;
  evidenceRef: string | null;
};

export function validateDeductionType(
  raw: unknown
): Validated<DeductionTypeInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    ["code", "legalGround", "evidenceScope", "evidenceRef"],
    errors
  );
  const evidenceScope = text(
    body,
    "evidenceScope",
    (value) => (EVIDENCE_SCOPES as readonly string[]).includes(value),
    `must be one of ${EVIDENCE_SCOPES.join(", ")}.`,
    errors
  ) as EvidenceScope;
  const absent = body.evidenceRef === undefined || body.evidenceRef === null;

  if (evidenceScope === "line" && !absent) {
    errors.push({
      field: "evidenceRef",
      message: "evidenceRef belongs to each line when evidenceScope is line."
    });
  }

  return finish(errors, {
    code: text(
      body,
      "code",
      (value) => REASON_CODE_PATTERN.test(value),
      "must be a code of at most 40 characters: lower-case letters, digits, '_', '.' or '-', starting with a letter.",
      errors
    ),
    legalGround: text(
      body,
      "legalGround",
      isLegalGround,
      "must be 3 to 300 characters on one line, without spaces at the ends. Name the provision or the agreement, never a person.",
      errors
    ),
    evidenceScope,
    evidenceRef:
      evidenceScope === "type"
        ? text(
            body,
            "evidenceRef",
            (value) => EVIDENCE_REF_PATTERN.test(value),
            "is required when evidenceScope is type: a reference of at most 120 letters, digits, ':', '.', '_', '/' or '-' to a document kept elsewhere.",
            errors
          )
        : null
  });
}

export const PAYOUT_SCHEMES = ["bank", "wallet"] as const;
export type PayoutScheme = (typeof PAYOUT_SCHEMES)[number];

export type PayoutAccountInput = {
  employmentId: string;
  payoutScheme: PayoutScheme;
  bankCode: string;
  holderName: string;
  /** Without spaces and hyphens, upper case. The only place it is in clear. */
  accountNumber: string;
};

/** Grouping people type; the length is checked first, so a long body costs nothing. */
function normalizeAccountNumber(value: string): string {
  return value.length > 64 ? "" : value.replace(/[ -]/g, "").toUpperCase();
}

/** No message repeats a value: the errors go back to the caller and may be logged there. */
export function validatePayoutAccount(
  raw: unknown
): Validated<PayoutAccountInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    ["employmentId", "payoutScheme", "bankCode", "holderName", "accountNumber"],
    errors
  );

  return finish(errors, {
    employmentId: text(
      body,
      "employmentId",
      (value) => UUID_PATTERN.test(value),
      "must be a UUID.",
      errors
    ).toLowerCase(),
    payoutScheme: text(
      body,
      "payoutScheme",
      (value) => (PAYOUT_SCHEMES as readonly string[]).includes(value),
      `must be one of ${PAYOUT_SCHEMES.join(", ")}.`,
      errors
    ) as PayoutScheme,
    bankCode: text(
      body,
      "bankCode",
      (value) =>
        BANK_CODE_PATTERN.test(value) &&
        (!FIVE_DIGITS_PATTERN.test(value) || BIC_PATTERN.test(value)),
      "must be the code of the bank or the wallet, not an account number: three or four digits, a BIC, or 2 to 15 upper-case letters and digits starting with a letter, with at most four digits.",
      errors
    ),
    holderName: text(
      body,
      "holderName",
      (value) => value === value.trim() && HOLDER_NAME_PATTERN.test(value),
      "must be the name on the account: 1 to 120 letters, spaces and . , ' / ( ) - on one line, starting with a letter and without digits.",
      errors
    ),
    accountNumber: normalizeAccountNumber(
      text(
        body,
        "accountNumber",
        (value) => ACCOUNT_NUMBER_PATTERN.test(normalizeAccountNumber(value)),
        "must be a string of 5 to 34 letters and digits; spaces and hyphens are ignored. A JSON number is not accepted.",
        errors
      )
    )
  });
}

export type PayoutApprovalInput = {
  /** The number typed again, normalized like the one that was added. */
  accountNumber: string;
  acknowledgeSharedAccount: boolean;
};

export function validatePayoutApproval(
  raw: unknown
): Validated<PayoutApprovalInput> {
  const errors: ValidationError[] = [];
  const body = asBody(
    raw,
    ["accountNumber", "acknowledgeSharedAccount"],
    errors
  );
  const acknowledge = body.acknowledgeSharedAccount ?? false;

  if (typeof acknowledge !== "boolean") {
    errors.push({
      field: "acknowledgeSharedAccount",
      message: "must be true or false."
    });
  }

  return finish(errors, {
    accountNumber: normalizeAccountNumber(
      text(
        body,
        "accountNumber",
        (value) => ACCOUNT_NUMBER_PATTERN.test(normalizeAccountNumber(value)),
        "must be a string of 5 to 34 letters and digits; spaces and hyphens are ignored. A JSON number is not accepted.",
        errors
      )
    ),
    acknowledgeSharedAccount: acknowledge === true
  });
}

/** Why an account is retired or shown in clear: the same body as a void. */
export const validateReason = validatePeriodVoid;

/** Where the previous batch of a key rotation stopped; no body starts a pass. */
export function validateRekey(
  raw: unknown
): Validated<{ after: string | null }> {
  const errors: ValidationError[] = [];
  const body = asBody(raw ?? {}, ["after"], errors);

  return finish(errors, {
    after:
      body.after === undefined || body.after === null
        ? null
        : text(
            body,
            "after",
            (value) => UUID_PATTERN.test(value),
            "must be the next value of the previous answer.",
            errors
          ).toLowerCase()
  });
}

/** Characters, as `char_length` counts them. Mirrors the CHECK of `sql/2000`. */
export const PAYSLIP_NOTE_MAX_LENGTH = 500;

/** A correction note on a payslip (Issue #961): one line, stored as it was written. */
export function validatePayslipNote(raw: unknown): Validated<{ note: string }> {
  const errors: ValidationError[] = [];
  const body = asBody(raw, ["note"], errors);

  return finish(errors, {
    note: text(
      body,
      "note",
      (value) =>
        value.trim().length >= 3 &&
        [...value].length <= PAYSLIP_NOTE_MAX_LENGTH &&
        !NOT_ONE_LINE.test(value),
      `must be one line of 3 to ${PAYSLIP_NOTE_MAX_LENGTH} characters.`,
      errors
    )
  });
}

/** A decision has nothing to say beyond its path. An absent body is accepted. */
export function validateEmptyBody(
  raw: unknown
): Validated<Record<string, never>> {
  const errors: ValidationError[] = [];

  if (raw !== null && raw !== undefined) {
    asBody(raw, [], errors);
  }

  return finish(errors, {});
}
