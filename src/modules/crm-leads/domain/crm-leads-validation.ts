/**
 * Request validation for `/api/v1/crm-leads/*` (Issue #1166, ADR-0153). Pure
 * module: no database, no I/O. Error text NEVER echoes a submitted value (a
 * contact value, a name or a note is personal data).
 *
 * Every body is a closed shape: an unknown key is a validation error, never a
 * silently ignored or silently stored field.
 */
import { normalizeIdentifierValue } from "../../profile-identity/domain/identifier";
import {
  CONTACT_POINT_KINDS,
  CONVERSION_MODES,
  HTTP_INTAKE_SOURCE_KINDS,
  INBOUND_MESSAGE_RULE_KINDS,
  INTAKE_RULE_SOURCE_KINDS,
  LEGAL_BASES,
  MAX_CONTACT_POINTS_PER_REQUEST,
  EARLIEST_BUSINESS_DATE,
  EXTENSION_FIELD_STATUSES,
  EXTENSION_FIELD_TYPES,
  MAX_DISPLAY_NAME_LENGTH,
  MIN_NAME_SEARCH_LENGTH,
  MAX_EXTENSION_ENUM_VALUES,
  MAX_EXTENSION_NUMBER,
  MAX_EXTENSION_VALUES_PER_REQUEST,
  MAX_LEAD_NOTE_LENGTH,
  PII_KEY_TOKENS,
  SOURCE_KINDS,
  type ExtensionFieldStatus,
  type ExtensionFieldType,
  type SourceKind,
  MILESTONE_TYPE_STATUSES,
  type MilestoneTypeStatus,
  MAX_NOTE_LENGTH,
  MAX_REASON_LENGTH,
  MAX_STAGES_PER_REVISION,
  MAX_TRANSITIONS_PER_REVISION,
  STAGE_CATEGORIES,
  TRANSITION_GUARDS,
  type ContactPointKind,
  type ConversionMode,
  type InboundMessageRuleKind,
  type IntakeRuleSourceKind,
  type IntakeSourceKind,
  WEBSITE_FORM_LEAD_KINDS,
  type WebsiteFormLeadKind,
  MACHINE_INTAKE_SOURCE_KIND,
  type LegalBasis,
  type StageCategory,
  type TransitionGuard
} from "./crm-leads-constants";
import { parseRealInstant } from "../../_shared/calendar-date";
import { stripInvisibleCharacters } from "../../_shared/display-name-normalizer";

export type FieldError = { field: string; message: string };
export type Validated<T> =
  { valid: true; value: T } | { valid: false; errors: FieldError[] };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;
const STAGE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** The earliest `occurredAt` of a milestone (audit L2): see `EARLIEST_BUSINESS_DATE`. */
const EARLIEST_BUSINESS_INSTANT = new Date(
  `${EARLIEST_BUSINESS_DATE}T00:00:00Z`
);
const CAMPAIGN_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const UTM_PATTERN = /^[A-Za-z0-9._~+-]{1,100}$/;
const PATH_PATTERN = /^\/[^?#%@\s]*$/;
const HOST_PATTERN = /^[a-z0-9.-]{1,253}$/;
const PLATFORM_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;
const SCOPE_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{1,63}$/;
const PHONE_PATTERN = /^\+?[0-9]{6,20}$/;
const PLATFORM_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * The shapes the attribution fields of a source touch must have, exported so a
 * second writer of touches (the website-form intake, Issue #1674) shares the
 * ONE definition instead of re-declaring it.
 */
export const SOURCE_ATTRIBUTION_PATTERNS = {
  utm: UTM_PATTERN,
  landingPath: PATH_PATTERN,
  referrerHost: HOST_PATTERN
} as const;

/** The lengths of the same fields on the HTTP path (`readSource`): one ceiling per field, whichever door the touch came through (audit LOW-1 of #1911). */
export const SOURCE_ATTRIBUTION_MAX_LENGTH = {
  utm: 100,
  landingPath: 200,
  referrerHost: 253
} as const;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A small collector so every validator reads the same way and reports every error at once. */
class Reader {
  readonly errors: FieldError[] = [];

  constructor(
    private readonly raw: Record<string, unknown>,
    private readonly prefix = ""
  ) {}

  private field(name: string): string {
    return this.prefix ? `${this.prefix}.${name}` : name;
  }

  error(name: string, message: string): void {
    this.errors.push({ field: this.field(name), message });
  }

  closed(allowed: readonly string[]): void {
    for (const key of Object.keys(this.raw)) {
      if (!allowed.includes(key)) this.error(key, "Unknown field.");
    }
  }

  has(name: string): boolean {
    return this.raw[name] !== undefined;
  }

  text(
    name: string,
    options: {
      required?: boolean;
      max: number;
      pattern?: RegExp;
      nullable?: boolean;
    }
  ): string | null | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (options.required) this.error(name, `${name} is required.`);
      return undefined;
    }

    if (value === null && options.nullable) return null;

    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > options.max ||
      (options.pattern !== undefined && !options.pattern.test(value))
    ) {
      this.error(name, `${name} is malformed.`);
      return undefined;
    }

    return options.pattern ? value : value.trim();
  }

  uuid(
    name: string,
    options: { required?: boolean; nullable?: boolean } = {}
  ): string | null | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (options.required) this.error(name, `${name} is required.`);
      return undefined;
    }

    if (value === null && options.nullable) return null;

    if (!isUuid(value)) {
      this.error(name, `${name} must be a UUID.`);
      return undefined;
    }

    return value.toLowerCase();
  }

  oneOf<T extends string>(
    name: string,
    allowed: readonly T[],
    required = false
  ): T | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (required) this.error(name, `${name} is required.`);
      return undefined;
    }

    if (typeof value !== "string" || !allowed.includes(value as T)) {
      this.error(name, `${name} must be one of: ${allowed.join(", ")}.`);
      return undefined;
    }

    return value as T;
  }

  positiveInt(
    name: string,
    options: { required?: boolean; min?: number; max?: number } = {}
  ): number | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (options.required) this.error(name, `${name} is required.`);
      return undefined;
    }

    const min = options.min ?? 1;
    const max = options.max ?? 2_147_483_647;

    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    ) {
      this.error(name, `${name} must be an integer between ${min} and ${max}.`);
      return undefined;
    }

    return value;
  }

  bool(name: string): boolean | undefined {
    const value = this.raw[name];

    if (value === undefined) return undefined;

    if (typeof value !== "boolean") {
      this.error(name, `${name} must be a boolean.`);
      return undefined;
    }

    return value;
  }

  /**
   * An ISO-8601 instant with a zone, never in the future. `options.earliest`
   * adds a lower bound (the milestone's `occurredAt`, audit L2): without one an
   * instant of a negative year parses fine here and PostgreSQL then refuses it
   * as out of range, a 500. Only callers that pass it change; every other
   * caller keeps its behaviour.
   */
  instant(
    name: string,
    now: Date,
    options: { earliest?: Date } = {}
  ): Date | undefined {
    const value = this.raw[name];

    if (value === undefined) return undefined;

    if (typeof value !== "string" || value.length > 40) {
      this.error(name, `${name} must be an ISO-8601 instant.`);
      return undefined;
    }

    const parsed = parseRealInstant(value);

    if (
      Number.isNaN(parsed.getTime()) ||
      !/[zZ]|[+-]\d{2}:?\d{2}$/.test(value)
    ) {
      this.error(name, `${name} must be an ISO-8601 instant with a zone.`);
      return undefined;
    }

    if (parsed.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS) {
      this.error(name, `${name} cannot be in the future.`);
      return undefined;
    }

    if (
      options.earliest !== undefined &&
      parsed.getTime() < options.earliest.getTime()
    ) {
      this.error(
        name,
        `${name} cannot be before ${options.earliest.toISOString().slice(0, 10)}.`
      );
      return undefined;
    }

    return parsed;
  }

  child(name: string, required = false): Reader | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (required) this.error(name, `${name} is required.`);
      return undefined;
    }

    if (!isRecord(value)) {
      this.error(name, `${name} must be an object.`);
      return undefined;
    }

    return new Reader(value, this.field(name));
  }

  list(
    name: string,
    options: { required?: boolean; max: number; min?: number }
  ): unknown[] | undefined {
    const value = this.raw[name];

    if (value === undefined) {
      if (options.required) this.error(name, `${name} is required.`);
      return undefined;
    }

    if (
      !Array.isArray(value) ||
      value.length > options.max ||
      value.length < (options.min ?? 0)
    ) {
      this.error(
        name,
        `${name} must be a list of ${options.min ?? 0} to ${options.max} items.`
      );
      return undefined;
    }

    return value;
  }

  merge(other: Reader | undefined): void {
    if (other) this.errors.push(...other.errors);
  }
}

function result<T>(reader: Reader, build: () => T): Validated<T> {
  return reader.errors.length > 0
    ? { valid: false, errors: reader.errors }
    : { valid: true, value: build() };
}

function notAnObject<T>(): Validated<T> {
  return {
    valid: false,
    errors: [{ field: "body", message: "Body must be a JSON object." }]
  };
}

// ---------------------------------------------------------------------------
// Pipeline definitions.
// ---------------------------------------------------------------------------

export type StageDefinition = {
  key: string;
  name: string;
  category: StageCategory;
};

export type TransitionDefinition = {
  from: string;
  to: string;
  guards: TransitionGuard[];
};

export type PipelineDefinition = {
  initialStageKey: string;
  stages: StageDefinition[];
  transitions: TransitionDefinition[];
};

function readDefinition(
  parent: Reader,
  name: string
): PipelineDefinition | undefined {
  const reader = parent.child(name, true);

  if (!reader) return undefined;

  reader.closed(["initialStageKey", "stages", "transitions"]);

  const initialStageKey = reader.text("initialStageKey", {
    required: true,
    max: 40,
    pattern: STAGE_KEY_PATTERN
  });
  const rawStages = reader.list("stages", {
    required: true,
    min: 1,
    max: MAX_STAGES_PER_REVISION
  });
  const rawTransitions = reader.list("transitions", {
    required: true,
    max: MAX_TRANSITIONS_PER_REVISION
  });
  const stages: StageDefinition[] = [];
  const transitions: TransitionDefinition[] = [];

  rawStages?.forEach((raw, index) => {
    if (!isRecord(raw)) {
      reader.error(`stages[${index}]`, "A stage must be an object.");
      return;
    }

    const stage = new Reader(raw, `${name}.stages[${index}]`);
    stage.closed(["key", "name", "category"]);
    const key = stage.text("key", {
      required: true,
      max: 40,
      pattern: STAGE_KEY_PATTERN
    });
    const stageName = stage.text("name", { required: true, max: 80 });
    const category = stage.oneOf("category", STAGE_CATEGORIES, true);
    reader.merge(stage);

    if (key && stageName && category) {
      stages.push({ key, name: stageName, category });
    }
  });

  const keys = new Set(stages.map((stage) => stage.key));

  if (keys.size !== stages.length) {
    reader.error("stages", "Stage keys must be unique.");
  }

  if (initialStageKey && !keys.has(initialStageKey)) {
    reader.error("initialStageKey", "initialStageKey must name a stage.");
  }

  const initial = stages.find((stage) => stage.key === initialStageKey);

  if (initial && initial.category === "converted") {
    reader.error(
      "initialStageKey",
      "A lead cannot start in a converted stage: conversion is recorded, never assumed."
    );
  }

  const edges = new Set<string>();

  rawTransitions?.forEach((raw, index) => {
    if (!isRecord(raw)) {
      reader.error(`transitions[${index}]`, "A transition must be an object.");
      return;
    }

    const edge = new Reader(raw, `${name}.transitions[${index}]`);
    edge.closed(["from", "to", "guards"]);
    const from = edge.text("from", {
      required: true,
      max: 40,
      pattern: STAGE_KEY_PATTERN
    });
    const to = edge.text("to", {
      required: true,
      max: 40,
      pattern: STAGE_KEY_PATTERN
    });
    const rawGuards = edge.list("guards", { max: TRANSITION_GUARDS.length });
    const guards: TransitionGuard[] = [];

    rawGuards?.forEach((value) => {
      if (
        typeof value !== "string" ||
        !TRANSITION_GUARDS.includes(value as TransitionGuard)
      ) {
        edge.error(
          "guards",
          `guards may only contain: ${TRANSITION_GUARDS.join(", ")}.`
        );
      } else if (!guards.includes(value as TransitionGuard)) {
        guards.push(value as TransitionGuard);
      }
    });

    reader.merge(edge);

    if (from && to) {
      if (from === to) {
        reader.error(`transitions[${index}]`, "An edge must change the stage.");
      } else if (!keys.has(from) || !keys.has(to)) {
        reader.error(
          `transitions[${index}]`,
          "An edge must connect two stages of the definition."
        );
      } else if (edges.has(`${from}>${to}`)) {
        reader.error(`transitions[${index}]`, "Duplicate edge.");
      } else {
        edges.add(`${from}>${to}`);
        transitions.push({ from, to, guards: guards.sort() });
      }
    }
  });

  parent.merge(reader);

  return reader.errors.length > 0 || !initialStageKey
    ? undefined
    : { initialStageKey, stages, transitions };
}

export type CreatePipelineInput = {
  code: string;
  name: string;
  timeZone: string;
  scope: { type: string; id: string } | null;
  definition: PipelineDefinition;
};

/** Accepts only a zone the runtime's IANA database knows. */
export function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(zone);
  } catch {
    return false;
  }
}

export function validateCreatePipeline(
  raw: unknown
): Validated<CreatePipelineInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["code", "name", "timeZone", "scope", "definition"]);
  const code = reader.text("code", {
    required: true,
    max: 40,
    pattern: CODE_PATTERN
  });
  const name = reader.text("name", { required: true, max: 120 });
  const timeZone =
    reader.text("timeZone", { max: 64 }) ?? (undefined as string | undefined);

  if (timeZone && !isKnownTimeZone(timeZone)) {
    reader.error("timeZone", "timeZone must be an IANA time zone.");
  }

  let scope: CreatePipelineInput["scope"] = null;
  const scopeReader = reader.child("scope");

  if (scopeReader) {
    scopeReader.closed(["type", "id"]);
    const type = scopeReader.text("type", {
      required: true,
      max: 40,
      pattern: SCOPE_TYPE_PATTERN
    });
    const id = scopeReader.uuid("id", { required: true });
    reader.merge(scopeReader);

    if (type && id) scope = { type, id };
  }

  const definition = readDefinition(reader, "definition");

  return result(reader, () => ({
    code: code!,
    name: name!,
    timeZone: timeZone ?? "UTC",
    scope,
    definition: definition!
  }));
}

export type PublishRevisionInput = {
  expectedVersion: number;
  definition: PipelineDefinition;
  /** removed stage key -> stage key of the new revision. */
  stageMigrations: Record<string, string>;
  reason: string | null;
};

export function validatePublishRevision(
  raw: unknown
): Validated<PublishRevisionInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion", "definition", "stageMigrations", "reason"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const definition = readDefinition(reader, "definition");
  const reason = reader.text("reason", { max: MAX_REASON_LENGTH });
  const stageMigrations: Record<string, string> = {};
  const migrationsReader = reader.child("stageMigrations");

  if (migrationsReader) {
    const entries = Object.entries(
      raw.stageMigrations as Record<string, unknown>
    );

    if (entries.length > MAX_STAGES_PER_REVISION) {
      reader.error("stageMigrations", "Too many stage migrations.");
    }

    for (const [from, to] of entries) {
      if (
        !STAGE_KEY_PATTERN.test(from) ||
        typeof to !== "string" ||
        !STAGE_KEY_PATTERN.test(to)
      ) {
        reader.error(
          "stageMigrations",
          "Each entry maps a stage key to a stage key."
        );
      } else {
        stageMigrations[from] = to;
      }
    }

    if (definition) {
      const keys = new Set(definition.stages.map((stage) => stage.key));

      for (const [from, to] of Object.entries(stageMigrations)) {
        if (!keys.has(to)) {
          reader.error(
            "stageMigrations",
            "A migration target must be a stage of the new definition."
          );
        }

        if (keys.has(from)) {
          reader.error(
            "stageMigrations",
            "Only a stage REMOVED by the new definition can be migrated."
          );
        }
        // Whether a migration crosses the `converted` boundary depends on the
        // category of the LEADS being moved, which only the database knows:
        // `publishRevision` refuses both directions (ADR-0153 L7).
      }
    }
  }

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    definition: definition!,
    stageMigrations,
    reason: reason ?? null
  }));
}

export type SettingsPatch = {
  enabled?: boolean;
  mergeUndoHours?: number;
  /** Issue #2338: `null` switches the erasure off. */
  retentionConvertedIdentityMonths?: number | null;
};

export function validateSettingsPatch(raw: unknown): Validated<SettingsPatch> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "enabled",
    "mergeUndoHours",
    "retentionConvertedIdentityMonths"
  ]);
  const enabled = reader.bool("enabled");
  const mergeUndoHours = reader.positiveInt("mergeUndoHours", {
    min: 1,
    max: 720
  });
  const identityMonths =
    raw.retentionConvertedIdentityMonths === null
      ? null
      : reader.positiveInt("retentionConvertedIdentityMonths", {
          min: 1,
          max: 120
        });

  if (
    enabled === undefined &&
    mergeUndoHours === undefined &&
    identityMonths === undefined
  ) {
    reader.error("body", "Nothing to change.");
  }

  return result(reader, () => ({
    ...(enabled !== undefined ? { enabled } : {}),
    ...(mergeUndoHours !== undefined ? { mergeUndoHours } : {}),
    ...(identityMonths !== undefined
      ? { retentionConvertedIdentityMonths: identityMonths }
      : {})
  }));
}

// ---------------------------------------------------------------------------
// Leads.
// ---------------------------------------------------------------------------

export type ContactPointInput = {
  kind: ContactPointKind;
  platform: string | null;
  /** NORMALISED value: lower-cased email, digits-only phone, trimmed platform id. */
  normalized: string;
};

function readContactPoint(
  raw: unknown,
  field: string,
  parent: Reader
): ContactPointInput | undefined {
  if (!isRecord(raw)) {
    parent.error(field, "A contact point must be an object.");
    return undefined;
  }

  const reader = new Reader(raw, field);
  reader.closed(["kind", "value", "platform"]);
  const kind = reader.oneOf("kind", CONTACT_POINT_KINDS, true);
  const value = raw.value;
  let platform: string | null = null;

  if (kind === "platform_id") {
    platform =
      reader.text("platform", {
        required: true,
        max: 32,
        pattern: PLATFORM_PATTERN
      }) ?? null;
  } else if (raw.platform !== undefined) {
    reader.error("platform", "platform is only for a platform_id.");
  }

  let normalized: string | undefined;

  if (typeof value !== "string" || value.length === 0 || value.length > 254) {
    reader.error("value", "value is required.");
  } else if (kind === "email") {
    normalized = normalizeIdentifierValue("email", value);
    if (!EMAIL_PATTERN.test(normalized)) {
      reader.error("value", "value is not an email address.");
    }
  } else if (kind === "phone") {
    normalized = normalizeIdentifierValue("phone", value);
    if (!PHONE_PATTERN.test(normalized)) {
      reader.error("value", "value is not a phone number.");
    }
  } else if (kind === "platform_id") {
    normalized = value.trim();
    if (!PLATFORM_ID_PATTERN.test(normalized)) {
      reader.error("value", "value is not a platform id.");
    }
  }

  parent.merge(reader);

  return reader.errors.length === 0 && kind && normalized
    ? { kind, platform, normalized }
    : undefined;
}

function readContactPoints(reader: Reader, name: string): ContactPointInput[] {
  const items = reader.list(name, { max: MAX_CONTACT_POINTS_PER_REQUEST });
  const out: ContactPointInput[] = [];
  const seen = new Set<string>();

  items?.forEach((item, index) => {
    const point = readContactPoint(item, `${name}[${index}]`, reader);

    if (!point) return;

    const identity = `${point.kind}|${point.platform ?? ""}|${point.normalized}`;

    if (!seen.has(identity)) {
      seen.add(identity);
      out.push(point);
    }
  });

  return out;
}

export type SourceInput = {
  kind: IntakeSourceKind;
  externalEventId: string | null;
  channelAccountId: string | null;
  campaignRef: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  landingPath: string | null;
  referrerHost: string | null;
  legalBasis: LegalBasis;
  occurredAt: Date;
};

function readSource(
  parent: Reader,
  name: string,
  now: Date,
  /**
   * Machine intake (Issue #1685): the kind is a property of the ROUTE, never a
   * claim of the caller, so `kind` is not an accepted key at all (an unknown
   * field, like any other) and the source is `api`.
   */
  fixedKind?: typeof MACHINE_INTAKE_SOURCE_KIND
): SourceInput | undefined {
  const reader = parent.child(name, true);

  if (!reader) return undefined;

  reader.closed([
    ...(fixedKind ? [] : ["kind", "channelAccountId", "legalBasis"]),
    "externalEventId",
    "campaignRef",
    "utmSource",
    "utmMedium",
    "utmCampaign",
    "landingPath",
    "referrerHost",
    "occurredAt"
  ]);
  const kind =
    fixedKind ?? reader.oneOf("kind", HTTP_INTAKE_SOURCE_KINDS, true);
  const externalEventId = reader.text("externalEventId", {
    max: 128,
    pattern: REF_PATTERN
  });
  // A machine intake names neither: the route files the source under the
  // recording service account, and the legal basis is `not_stated` (the
  // integration's claim is not a controller's statement, ADR-0153 section 5).
  const channelAccountId = fixedKind
    ? undefined
    : reader.uuid("channelAccountId");
  const campaignRef = reader.text("campaignRef", {
    max: 64,
    pattern: CAMPAIGN_PATTERN
  });
  const utmSource = reader.text("utmSource", {
    max: 100,
    pattern: UTM_PATTERN
  });
  const utmMedium = reader.text("utmMedium", {
    max: 100,
    pattern: UTM_PATTERN
  });
  const utmCampaign = reader.text("utmCampaign", {
    max: 100,
    pattern: UTM_PATTERN
  });
  const landingPath = reader.text("landingPath", {
    max: 200,
    pattern: PATH_PATTERN
  });
  const referrerHost = reader.text("referrerHost", {
    max: 253,
    pattern: HOST_PATTERN
  });
  const legalBasis = fixedKind
    ? undefined
    : reader.oneOf("legalBasis", LEGAL_BASES);
  const occurredAt = reader.instant("occurredAt", now, {
    earliest: EARLIEST_BUSINESS_INSTANT
  });

  // An import or API intake is replayable only if it names its own event id
  // (ADR-0153 L4): without one, a re-uploaded row would be a second lead.
  if ((kind === "import" || kind === "api") && !externalEventId) {
    reader.error(
      "externalEventId",
      "externalEventId is required for an import or api source."
    );
  }

  parent.merge(reader);

  return reader.errors.length > 0 || !kind
    ? undefined
    : {
        kind,
        externalEventId: externalEventId ?? null,
        channelAccountId: channelAccountId ?? null,
        campaignRef: campaignRef ?? null,
        utmSource: utmSource ?? null,
        utmMedium: utmMedium ?? null,
        utmCampaign: utmCampaign ?? null,
        landingPath: landingPath ?? null,
        referrerHost: referrerHost ?? null,
        legalBasis: legalBasis ?? "not_stated",
        occurredAt: occurredAt ?? now
      };
}

export type CreateLeadInput = {
  pipelineId: string;
  displayName: string | null;
  ownerTenantUserId: string | null;
  contactPoints: ContactPointInput[];
  source: SourceInput;
};

export function validateCreateLead(
  raw: unknown,
  now: Date = new Date()
): Validated<CreateLeadInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "pipelineId",
    "displayName",
    "ownerTenantUserId",
    "contactPoints",
    "source"
  ]);
  const pipelineId = reader.uuid("pipelineId", { required: true });
  const displayName = reader.text("displayName", {
    max: MAX_DISPLAY_NAME_LENGTH
  });
  const ownerTenantUserId = reader.uuid("ownerTenantUserId");
  const contactPoints = readContactPoints(reader, "contactPoints");
  const source = readSource(reader, "source", now);

  return result(reader, () => ({
    pipelineId: pipelineId!,
    displayName: displayName ?? null,
    ownerTenantUserId: ownerTenantUserId ?? null,
    contactPoints,
    source: source!
  }));
}

/**
 * The body of a machine-credential intake (Issue #1685): the closed shape of a
 * lead intake MINUS what only a person decides. There is no `ownerTenantUserId`
 * (an integration does not hand a lead to a colleague: the owner is assigned by
 * a person afterwards) and no `source.kind` (the route fixes it to `api`).
 * `source.externalEventId` is required, because a machine caller is the one
 * that retries: without its own event id a replayed delivery would be a second
 * lead (ADR-0153 L4).
 */
export type MachineIntakeInput = Omit<CreateLeadInput, "ownerTenantUserId"> & {
  ownerTenantUserId: null;
};

export function validateMachineIntake(
  raw: unknown,
  now: Date = new Date()
): Validated<MachineIntakeInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["pipelineId", "displayName", "contactPoints", "source"]);
  const pipelineId = reader.uuid("pipelineId", { required: true });
  const displayName = reader.text("displayName", {
    max: MAX_DISPLAY_NAME_LENGTH
  });
  const contactPoints = readContactPoints(reader, "contactPoints");
  const source = readSource(reader, "source", now, "api");

  return result(reader, () => ({
    pipelineId: pipelineId!,
    displayName: displayName ?? null,
    ownerTenantUserId: null,
    contactPoints,
    source: source!
  }));
}

/**
 * The tenant's intake rule for ONE source (Issue #1674, O8): a website source
 * (`website_form`, the kinds `lead` / `contact`) or a Telegram channel account
 * (`inbound_message`, the kind `message` only). `enabled` defaults to FALSE and
 * an enabled rule must state a legal basis other than `not_stated` (the database
 * CHECKs it too). `expectedVersion` is required to change an existing rule and
 * refused for a new one.
 */
export type UpsertIntakeRuleInput = {
  sourceKind: IntakeRuleSourceKind;
  sourceRef: string;
  pipelineId: string;
  kinds: (WebsiteFormLeadKind | InboundMessageRuleKind)[];
  legalBasis: LegalBasis;
  enabled: boolean;
  expectedVersion: number | null;
};

export function validateUpsertIntakeRule(
  raw: unknown
): Validated<UpsertIntakeRuleInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "sourceKind",
    "sourceRef",
    "pipelineId",
    "kinds",
    "legalBasis",
    "enabled",
    "expectedVersion"
  ]);
  const sourceKind = reader.oneOf("sourceKind", INTAKE_RULE_SOURCE_KINDS, true);
  const sourceRef = reader.uuid("sourceRef", { required: true });
  const pipelineId = reader.uuid("pipelineId", { required: true });
  const legalBasis = reader.oneOf("legalBasis", LEGAL_BASES, true);
  const enabled = reader.bool("enabled") ?? false;
  const expectedVersion = reader.positiveInt("expectedVersion");
  // The kinds a rule may name depend on its source: a website rule names the
  // submission kinds, an inbound-message rule names `message` (and nothing else:
  // only a message creates a lead, owner decision of 16 December 2026).
  const allowedKinds: readonly string[] =
    sourceKind === "inbound_message"
      ? INBOUND_MESSAGE_RULE_KINDS
      : WEBSITE_FORM_LEAD_KINDS;
  const rawKinds = reader.list("kinds", {
    required: true,
    min: 1,
    max: allowedKinds.length
  });
  const kinds: (WebsiteFormLeadKind | InboundMessageRuleKind)[] = [];

  rawKinds?.forEach((value) => {
    if (typeof value === "string" && allowedKinds.includes(value)) {
      if (!kinds.includes(value as WebsiteFormLeadKind)) {
        kinds.push(value as WebsiteFormLeadKind);
      }
    } else {
      reader.error(
        "kinds",
        `Each kind must be one of: ${allowedKinds.join(", ")}.`
      );
    }
  });

  if (enabled && legalBasis === "not_stated") {
    reader.error(
      "legalBasis",
      "An enabled rule must state a legal basis other than not_stated."
    );
  }

  return result(reader, () => ({
    sourceKind: sourceKind!,
    sourceRef: sourceRef!,
    pipelineId: pipelineId!,
    kinds,
    legalBasis: legalBasis!,
    enabled,
    expectedVersion: expectedVersion ?? null
  }));
}

export type UpdateLeadInput = {
  expectedVersion: number;
  displayName?: string | null;
  addContactPoints: ContactPointInput[];
  revokeContactPointIds: string[];
};

export function validateUpdateLead(raw: unknown): Validated<UpdateLeadInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "expectedVersion",
    "displayName",
    "addContactPoints",
    "revokeContactPointIds"
  ]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const hasName = reader.has("displayName");
  const displayName = reader.text("displayName", {
    max: MAX_DISPLAY_NAME_LENGTH,
    nullable: true
  });
  const addContactPoints = readContactPoints(reader, "addContactPoints");
  const rawRevoke = reader.list("revokeContactPointIds", {
    max: MAX_CONTACT_POINTS_PER_REQUEST
  });
  const revokeContactPointIds: string[] = [];

  rawRevoke?.forEach((value) => {
    if (isUuid(value)) revokeContactPointIds.push(value.toLowerCase());
    else reader.error("revokeContactPointIds", "Each id must be a UUID.");
  });

  if (
    !hasName &&
    addContactPoints.length === 0 &&
    revokeContactPointIds.length === 0 &&
    reader.errors.length === 0
  ) {
    reader.error("body", "Nothing to change.");
  }

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    ...(hasName ? { displayName: displayName ?? null } : {}),
    addContactPoints,
    revokeContactPointIds
  }));
}

export type AddTouchInput = { source: SourceInput };

export function validateAddTouch(
  raw: unknown,
  now: Date = new Date()
): Validated<AddTouchInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["source"]);
  const source = readSource(reader, "source", now);

  return result(reader, () => ({ source: source! }));
}

export type MoveLeadInput = {
  expectedVersion: number;
  toStageKey: string;
  reason: string | null;
  occurredAt: Date;
};

export function validateMoveLead(
  raw: unknown,
  now: Date = new Date()
): Validated<MoveLeadInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion", "toStageKey", "reason", "occurredAt"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const toStageKey = reader.text("toStageKey", {
    required: true,
    max: 40,
    pattern: STAGE_KEY_PATTERN
  });
  const reason = reader.text("reason", { max: MAX_REASON_LENGTH });
  const occurredAt = reader.instant("occurredAt", now, {
    earliest: EARLIEST_BUSINESS_INSTANT
  });

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    toStageKey: toStageKey!,
    reason: reason ?? null,
    occurredAt: occurredAt ?? now
  }));
}

export type AssignLeadInput = {
  expectedVersion: number;
  ownerTenantUserId: string | null;
};

export function validateAssignLead(raw: unknown): Validated<AssignLeadInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion", "ownerTenantUserId"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });

  if (!reader.has("ownerTenantUserId")) {
    reader.error(
      "ownerTenantUserId",
      "ownerTenantUserId is required (null unassigns)."
    );
  }

  const owner = reader.uuid("ownerTenantUserId", { nullable: true });

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    ownerTenantUserId: owner ?? null
  }));
}

export type LookupInput = {
  kind: ContactPointKind;
  platform: string | null;
  normalized: string;
};

export function validateLookup(raw: unknown): Validated<LookupInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  const point = readContactPoint(raw, "body", reader);

  return result(reader, () => point!);
}

export type MergeInput = {
  survivorLeadId: string;
  absorbedLeadId: string;
  survivorVersion: number;
  absorbedVersion: number;
  note: string;
};

export function validateMerge(raw: unknown): Validated<MergeInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "survivorLeadId",
    "absorbedLeadId",
    "survivorVersion",
    "absorbedVersion",
    "note"
  ]);
  const survivorLeadId = reader.uuid("survivorLeadId", { required: true });
  const absorbedLeadId = reader.uuid("absorbedLeadId", { required: true });
  const survivorVersion = reader.positiveInt("survivorVersion", {
    required: true
  });
  const absorbedVersion = reader.positiveInt("absorbedVersion", {
    required: true
  });
  const note = reader.text("note", { required: true, max: MAX_NOTE_LENGTH });

  if (survivorLeadId && survivorLeadId === absorbedLeadId) {
    reader.error("absorbedLeadId", "A lead cannot be merged into itself.");
  }

  return result(reader, () => ({
    survivorLeadId: survivorLeadId!,
    absorbedLeadId: absorbedLeadId!,
    survivorVersion: survivorVersion!,
    absorbedVersion: absorbedVersion!,
    note: note!
  }));
}

export type ConversionInput = {
  mode: ConversionMode;
  expectedVersion: number;
  externalCustomerRef: string | null;
  evidenceRef: string;
  note: string | null;
  toStageKey: string | null;
  occurredAt: Date;
};

export function validateConversion(
  raw: unknown,
  now: Date = new Date()
): Validated<ConversionInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed([
    "mode",
    "expectedVersion",
    "externalCustomerRef",
    "evidenceRef",
    "note",
    "toStageKey",
    "occurredAt"
  ]);
  const mode = reader.oneOf("mode", CONVERSION_MODES, true);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const externalCustomerRef = reader.text("externalCustomerRef", {
    max: 128,
    pattern: REF_PATTERN
  });
  const evidenceRef = reader.text("evidenceRef", {
    required: true,
    max: 128,
    pattern: REF_PATTERN
  });
  const note = reader.text("note", { max: MAX_NOTE_LENGTH });
  const toStageKey = reader.text("toStageKey", {
    max: 40,
    pattern: STAGE_KEY_PATTERN
  });
  const occurredAt = reader.instant("occurredAt", now, {
    earliest: EARLIEST_BUSINESS_INSTANT
  });

  if (mode === "authority_confirmed" && !externalCustomerRef) {
    reader.error(
      "externalCustomerRef",
      "An authority-confirmed conversion names the authority's customer reference."
    );
  }

  if (mode === "authority_unconfirmed" && !note) {
    reader.error("note", "A manual conversion requires a note.");
  }

  return result(reader, () => ({
    mode: mode!,
    expectedVersion: expectedVersion!,
    externalCustomerRef: externalCustomerRef ?? null,
    evidenceRef: evidenceRef!,
    note: note ?? null,
    toStageKey: toStageKey ?? null,
    occurredAt: occurredAt ?? now
  }));
}

export type ReverseConversionInput = {
  evidenceRef: string;
  reason: string | null;
  occurredAt: Date;
};

export function validateReverseConversion(
  raw: unknown,
  now: Date = new Date()
): Validated<ReverseConversionInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["evidenceRef", "reason", "occurredAt"]);
  const evidenceRef = reader.text("evidenceRef", {
    required: true,
    max: 128,
    pattern: REF_PATTERN
  });
  const reason = reader.text("reason", { max: MAX_REASON_LENGTH });
  const occurredAt = reader.instant("occurredAt", now, {
    earliest: EARLIEST_BUSINESS_INSTANT
  });

  return result(reader, () => ({
    evidenceRef: evidenceRef!,
    reason: reason ?? null,
    occurredAt: occurredAt ?? now
  }));
}

export type CreateMilestoneTypeInput = {
  code: string;
  label: string;
  requiresEvidence: boolean;
};

/** A milestone type (Issue #1680): a tenant-chosen code and label, and whether recording it needs an evidence reference. */
export function validateCreateMilestoneType(
  raw: unknown
): Validated<CreateMilestoneTypeInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["code", "label", "requiresEvidence"]);
  const code = reader.text("code", {
    required: true,
    max: 40,
    pattern: CODE_PATTERN
  });
  const label = reader.text("label", { required: true, max: 120 });
  const requiresEvidence = reader.bool("requiresEvidence");

  return result(reader, () => ({
    code: code!,
    label: label!,
    requiresEvidence: requiresEvidence ?? false
  }));
}

export type UpdateMilestoneTypeInput = {
  expectedVersion: number;
  label?: string;
  requiresEvidence?: boolean;
  status?: MilestoneTypeStatus;
};

/** Relabel, change the evidence flag or archive/reactivate a type; the code never changes (the closed key list refuses it). */
export function validateUpdateMilestoneType(
  raw: unknown
): Validated<UpdateMilestoneTypeInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion", "label", "requiresEvidence", "status"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const label = reader.text("label", { max: 120 });
  const requiresEvidence = reader.bool("requiresEvidence");
  const status = reader.oneOf("status", MILESTONE_TYPE_STATUSES);

  if (
    label === undefined &&
    requiresEvidence === undefined &&
    status === undefined
  ) {
    reader.error("body", "Nothing to change.");
  }

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    ...(label !== undefined && label !== null ? { label } : {}),
    ...(requiresEvidence !== undefined ? { requiresEvidence } : {}),
    ...(status !== undefined ? { status } : {})
  }));
}

export type RecordMilestoneInput = {
  milestoneTypeId: string;
  occurredAt: Date;
  evidenceRef: string | null;
};

/** Recording a milestone on a lead (Issue #1680): its type, when it happened (never in the future), an opaque evidence reference. */
export function validateRecordMilestone(
  raw: unknown,
  now: Date = new Date()
): Validated<RecordMilestoneInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["milestoneTypeId", "occurredAt", "evidenceRef"]);
  const milestoneTypeId = reader.uuid("milestoneTypeId", { required: true });
  const occurredAt = reader.instant("occurredAt", now, {
    earliest: EARLIEST_BUSINESS_INSTANT
  });
  const evidenceRef = reader.text("evidenceRef", {
    max: 128,
    pattern: REF_PATTERN
  });

  return result(reader, () => ({
    milestoneTypeId: milestoneTypeId!,
    occurredAt: occurredAt ?? now,
    evidenceRef: evidenceRef ?? null
  }));
}

// ---------------------------------------------------------------------------
// Typed extensions (Issue #1679, ADR-0153 section 3, O9: NON-PII only).
// ---------------------------------------------------------------------------

const EXTENSION_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
const ENUM_VALUE_PATTERN = /^[a-z0-9_-]{1,40}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type CreateExtensionFieldInput = {
  key: string;
  label: string;
  type: ExtensionFieldType;
  /** Enum only. */
  enumValues: string[] | null;
  /** The declaration's own statement; anything but `false` is refused by the route (O9). */
  pii: boolean;
};

/**
 * Why a declaration is refused as a PII extension (O9, fail-closed), or `null`:
 * `declared_pii` (the declaration says so) or `likely_pii_key` (the key names
 * personal data). The second is a heuristic for careless declarations, not a
 * classifier; the explicit `pii: false` remains the declaration.
 */
export function extensionPiiRefusal(input: {
  key: string;
  pii: boolean;
}): "declared_pii" | "likely_pii_key" | null {
  if (input.pii) return "declared_pii";

  const words = input.key.split("_");

  return PII_KEY_TOKENS.some(
    (token) =>
      words.includes(token) || (token.length >= 5 && input.key.includes(token))
  )
    ? "likely_pii_key"
    : null;
}

export function validateCreateExtensionField(
  raw: unknown
): Validated<CreateExtensionFieldInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  // No `text` type and no `maxLength` (owner decision 2026-12-07, M2): an
  // unknown key is a validation error, so a client still sending either is told.
  reader.closed(["key", "label", "type", "enumValues", "pii"]);
  const key = reader.text("key", {
    required: true,
    max: 40,
    pattern: EXTENSION_KEY_PATTERN
  });
  const label = reader.text("label", { required: true, max: 120 });
  const type = reader.oneOf("type", EXTENSION_FIELD_TYPES, true);
  // Required, with no default: the person declaring says it in so many words.
  const pii = reader.bool("pii");

  if (pii === undefined) reader.error("pii", "pii is required.");

  let enumValues: string[] | undefined;

  if (raw.enumValues !== undefined) {
    const list = reader.list("enumValues", {
      max: MAX_EXTENSION_ENUM_VALUES,
      min: 1
    });

    if (list) {
      const seen = new Set<string>();

      for (const item of list) {
        if (typeof item !== "string" || !ENUM_VALUE_PATTERN.test(item)) {
          reader.error(
            "enumValues",
            "enumValues must be codes of 1 to 40 characters from a-z, 0-9, _ and -."
          );
          break;
        }

        if (seen.has(item)) {
          reader.error("enumValues", "enumValues must be distinct.");
          break;
        }

        seen.add(item);
      }

      enumValues = list as string[];
    }
  }

  if (type === "enum" && enumValues === undefined) {
    reader.error("enumValues", "enumValues is required for an enum field.");
  }

  if (type !== undefined && type !== "enum" && raw.enumValues !== undefined) {
    reader.error("enumValues", "enumValues applies to an enum field only.");
  }

  return result(reader, () => ({
    key: key!,
    label: label!,
    type: type!,
    enumValues: type === "enum" ? (enumValues ?? null) : null,
    pii: pii!
  }));
}

export type UpdateExtensionFieldInput = {
  expectedVersion: number;
  label?: string;
  status?: ExtensionFieldStatus;
};

/** Relabel or archive/reactivate; the key, type, enum values and `pii` are not fields (refused, not ignored). */
export function validateUpdateExtensionField(
  raw: unknown
): Validated<UpdateExtensionFieldInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion", "label", "status"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });
  const label = reader.text("label", { max: 120 });
  const status = reader.oneOf("status", EXTENSION_FIELD_STATUSES);

  if (label === undefined && status === undefined) {
    reader.error("body", "Nothing to change.");
  }

  return result(reader, () => ({
    expectedVersion: expectedVersion!,
    ...(label !== undefined && label !== null ? { label } : {}),
    ...(status !== undefined ? { status } : {})
  }));
}

export type ExtensionScalar = string | number | boolean | null;

export type SetExtensionValuesInput = {
  /** Field key -> value; `null` clears. Whether each key exists and each value fits is decided against the declarations. */
  values: Record<string, ExtensionScalar>;
};

/** The SHAPE of a set-values request: 1 to 50 keys, each a scalar or null. The declarations decide the rest. */
export function validateSetExtensionValues(
  raw: unknown
): Validated<SetExtensionValuesInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["values"]);
  const values: Record<string, ExtensionScalar> = {};
  const holder = reader.child("values", true);

  if (holder) {
    const entries = Object.entries(
      (raw as { values: Record<string, unknown> }).values
    );

    if (
      entries.length === 0 ||
      entries.length > MAX_EXTENSION_VALUES_PER_REQUEST
    ) {
      reader.error(
        "values",
        `values must hold 1 to ${MAX_EXTENSION_VALUES_PER_REQUEST} entries.`
      );
    }

    for (const [key, value] of entries) {
      if (!EXTENSION_KEY_PATTERN.test(key)) {
        reader.error("values", "A key of values is malformed.");
        break;
      }

      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      ) {
        reader.error(
          "values",
          "A value must be a string, number, boolean or null."
        );
        break;
      }

      values[key] = value as ExtensionScalar;
    }
  }

  return result(reader, () => ({ values }));
}

/** The declaration a value is checked against (what the directory reads of `awcms_crm_extension_fields`). */
export type ExtensionFieldRule = {
  type: ExtensionFieldType;
  enumValues: readonly string[] | null;
};

export type CheckedExtensionValue =
  | { ok: true; clear: true }
  | {
      ok: true;
      clear: false;
      column: "text" | "number" | "date" | "boolean";
      value: string | number | boolean;
    }
  | {
      ok: false;
      reason:
        | "wrong_type"
        | "too_long"
        | "not_in_enum"
        | "out_of_range"
        | "invalid_date";
    };

/** One value against its declaration. `null` clears. The reason never echoes the value. */
export function checkExtensionValue(
  field: ExtensionFieldRule,
  raw: ExtensionScalar
): CheckedExtensionValue {
  if (raw === null) return { ok: true, clear: true };

  switch (field.type) {
    case "enum":
      if (typeof raw !== "string") return { ok: false, reason: "wrong_type" };

      return (field.enumValues ?? []).includes(raw)
        ? { ok: true, clear: false, column: "text", value: raw }
        : { ok: false, reason: "not_in_enum" };
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return { ok: false, reason: "wrong_type" };
      }

      return Math.abs(raw) > MAX_EXTENSION_NUMBER
        ? { ok: false, reason: "out_of_range" }
        : { ok: true, clear: false, column: "number", value: raw };
    case "boolean":
      return typeof raw === "boolean"
        ? { ok: true, clear: false, column: "boolean", value: raw }
        : { ok: false, reason: "wrong_type" };
    case "date": {
      if (typeof raw !== "string") return { ok: false, reason: "wrong_type" };

      if (!ISO_DATE_PATTERN.test(raw)) {
        return { ok: false, reason: "invalid_date" };
      }

      const parsed = new Date(`${raw}T00:00:00Z`);

      // Not before 1900: a year PostgreSQL cannot store (0000, 0001) must be
      // this refusal and not a 500 from the insert (audit L2). ISO strings of
      // one length compare in date order.
      return !Number.isNaN(parsed.getTime()) &&
        parsed.toISOString().slice(0, 10) === raw &&
        raw >= EARLIEST_BUSINESS_DATE
        ? { ok: true, clear: false, column: "date", value: raw }
        : { ok: false, reason: "invalid_date" };
    }
    // A declaration of a type the closed list no longer holds (a `text` row
    // made before it was removed, owner decision M2): it takes no value, so it
    // can never be a way to store free text.
    default:
      return { ok: false, reason: "wrong_type" };
  }
}

export type AddLeadNoteInput = { body: string };

/**
 * A staff note on a lead (Issue #1677): free text, trimmed, at most
 * `MAX_LEAD_NOTE_LENGTH` characters, never empty. A NUL character is refused
 * here because PostgreSQL cannot store it (it would be a 500, not a 400). The
 * error text never echoes the note.
 */
export function validateAddLeadNote(raw: unknown): Validated<AddLeadNoteInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["body"]);
  const body = reader.text("body", {
    required: true,
    max: MAX_LEAD_NOTE_LENGTH
  });

  if (typeof body === "string" && body.includes("\u0000")) {
    reader.error("body", "body is malformed.");
  }

  return result(reader, () => ({ body: body as string }));
}

export type ExpectedVersionInput = { expectedVersion: number };

export function validateExpectedVersion(
  raw: unknown
): Validated<ExpectedVersionInput> {
  if (!isRecord(raw)) return notAnObject();

  const reader = new Reader(raw);
  reader.closed(["expectedVersion"]);
  const expectedVersion = reader.positiveInt("expectedVersion", {
    required: true
  });

  return result(reader, () => ({ expectedVersion: expectedVersion! }));
}

/** `If-Match: "3"` or `If-Match: 3` -> 3. Anything else -> null. */
export function parseIfMatchVersion(header: string | null): number | null {
  if (!header) return null;

  const match = /^\s*(?:W\/)?"?([1-9][0-9]{0,9})"?\s*$/.exec(header);

  if (!match) return null;

  const value = Number(match[1]);

  return Number.isSafeInteger(value) && value <= 2_147_483_647 ? value : null;
}

export type LeadCursor = { createdAt: string; id: string };

export function encodeLeadCursor(cursor: LeadCursor): string {
  return Buffer.from(`${cursor.createdAt}|${cursor.id}`, "utf8").toString(
    "base64url"
  );
}

export function decodeLeadCursor(raw: string): LeadCursor | null {
  if (raw.length > 200) return null;

  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const [createdAt, id, extra] = decoded.split("|");

  if (extra !== undefined || !createdAt || !isUuid(id)) return null;
  if (Number.isNaN(new Date(createdAt).getTime())) return null;

  return { createdAt, id: id.toLowerCase() };
}

export type ListLeadsQuery = {
  pipelineId: string | null;
  stageCategory: StageCategory | null;
  ownerTenantUserId: string | null;
  /** Only leads with NO owner (Issue #1673). Never together with `ownerTenantUserId`. */
  unassigned: boolean;
  /** Only leads whose FIRST source touch has this kind (Issue #1673). */
  sourceKind: SourceKind | null;
  /** Only leads whose display name contains this text (Issue #2339). */
  name: string | null;
  includeDeleted: boolean;
  cursor: LeadCursor | null;
  limit: number;
};

const LIST_KEYS = [
  "pipelineId",
  "stageCategory",
  "ownerTenantUserId",
  "unassigned",
  "sourceKind",
  "name",
  "includeDeleted",
  "cursor",
  "limit"
];

/**
 * The filters the list and the per-stage counts share (Issue #1673): pipeline,
 * owner (a person, or nobody) and first source. Pushed to SQL, never applied
 * to rows already loaded. Errors never echo the value.
 */
function readLeadFilters(
  params: URLSearchParams,
  errors: FieldError[]
): {
  pipelineId: string | null;
  ownerTenantUserId: string | null;
  unassigned: boolean;
  sourceKind: SourceKind | null;
} {
  const pipelineId = params.get("pipelineId");
  const owner = params.get("ownerTenantUserId");
  const unassigned = params.get("unassigned");
  const sourceKind = params.get("sourceKind");

  if (pipelineId !== null && !isUuid(pipelineId)) {
    errors.push({ field: "pipelineId", message: "pipelineId must be a UUID." });
  }

  if (owner !== null && !isUuid(owner)) {
    errors.push({
      field: "ownerTenantUserId",
      message: "ownerTenantUserId must be a UUID."
    });
  }

  if (unassigned !== null && !["true", "false"].includes(unassigned)) {
    errors.push({
      field: "unassigned",
      message: "unassigned must be true or false."
    });
  }

  if (unassigned === "true" && owner !== null) {
    errors.push({
      field: "unassigned",
      message:
        "unassigned cannot be combined with ownerTenantUserId: a lead has either an owner or none."
    });
  }

  if (
    sourceKind !== null &&
    !(SOURCE_KINDS as readonly string[]).includes(sourceKind)
  ) {
    errors.push({
      field: "sourceKind",
      message: `sourceKind must be one of: ${SOURCE_KINDS.join(", ")}.`
    });
  }

  return {
    pipelineId: pipelineId?.toLowerCase() ?? null,
    ownerTenantUserId: owner?.toLowerCase() ?? null,
    unassigned: unassigned === "true",
    sourceKind: (sourceKind as SourceKind | null) ?? null
  };
}

/**
 * The part of a name to search for (Issue #2339), trimmed and in composed form,
 * or `null` when the text cannot be searched for: fewer than 3 or more than 120
 * characters, or a control or invisible character (PostgreSQL cannot take a
 * NUL, and a search for a character nobody sees finds nothing for no visible
 * reason).
 */
export function leadNameSearch(value: string): string | null {
  const name = value.trim().normalize("NFC");
  const length = [...name].length;

  return length < MIN_NAME_SEARCH_LENGTH ||
    length > MAX_DISPLAY_NAME_LENGTH ||
    unsearchableAt(name) !== -1
    ? null
    : name;
}

/** The index, in characters, of the first control or invisible one, or -1. */
function unsearchableAt(value: string): number {
  return [...value].findIndex(
    (character) =>
      /\p{Cc}/u.test(character) || stripInvisibleCharacters(character) === ""
  );
}

/**
 * Text typed or pasted into a search box, as it is searched for: a tab or line
 * break between two words is a space, and what nobody sees is dropped. The API
 * refuses such text instead.
 */
export function nameSearchText(value: string): string {
  return stripInvisibleCharacters(value.replace(/\p{Cc}/gu, " ")).replace(
    /\p{Cs}/gu,
    ""
  );
}

/**
 * The `name` filter of the list and of the counts. Not in
 * {@link readLeadFilters}: the export shares that one, and its file never
 * contains a name. The error does not repeat the value.
 */
function readNameFilter(
  params: URLSearchParams,
  errors: FieldError[]
): string | null {
  const raw = params.get("name");

  if (raw === null) return null;

  const name = leadNameSearch(raw);
  // White space around the name, a line break included, is trimmed.
  const start = raw.length - raw.trimStart().length;
  const unsearchable = unsearchableAt(raw.trim());

  if (unsearchable !== -1) {
    errors.push({
      field: "name",
      message: `name must not contain a control or invisible character (position ${start + unsearchable + 1}).`
    });
  } else if (name === null) {
    errors.push({
      field: "name",
      message: `name must be ${MIN_NAME_SEARCH_LENGTH}-${MAX_DISPLAY_NAME_LENGTH} characters.`
    });
  }

  return name;
}

/** Out-of-range values are REJECTED, not clamped. */
export function validateListLeadsQuery(
  params: URLSearchParams
): Validated<ListLeadsQuery> {
  const errors: FieldError[] = [];

  for (const key of params.keys()) {
    if (!LIST_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown query parameter." });
    }
  }

  const filters = readLeadFilters(params, errors);
  const name = readNameFilter(params, errors);
  const stageCategory = params.get("stageCategory");
  const includeDeleted = params.get("includeDeleted");
  const rawCursor = params.get("cursor");
  const rawLimit = params.get("limit");

  if (
    stageCategory !== null &&
    !STAGE_CATEGORIES.includes(stageCategory as StageCategory)
  ) {
    errors.push({
      field: "stageCategory",
      message: `stageCategory must be one of: ${STAGE_CATEGORIES.join(", ")}.`
    });
  }

  if (includeDeleted !== null && !["true", "false"].includes(includeDeleted)) {
    errors.push({
      field: "includeDeleted",
      message: "includeDeleted must be true or false."
    });
  }

  const cursor = rawCursor === null ? null : decodeLeadCursor(rawCursor);

  if (rawCursor !== null && !cursor) {
    errors.push({ field: "cursor", message: "cursor is invalid." });
  }

  const limit = rawLimit === null ? 25 : Number(rawLimit);

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    errors.push({ field: "limit", message: "limit must be 1-100." });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          ...filters,
          name,
          stageCategory: (stageCategory as StageCategory | null) ?? null,
          includeDeleted: includeDeleted === "true",
          cursor,
          limit
        }
      };
}

export type ExportLeadsQuery = {
  pipelineId: string | null;
  stageCategory: StageCategory | null;
  ownerTenantUserId: string | null;
  unassigned: boolean;
  sourceKind: SourceKind | null;
};

const EXPORT_KEYS = [
  "pipelineId",
  "stageCategory",
  "ownerTenantUserId",
  "unassigned",
  "sourceKind"
];

/**
 * The query of `GET /leads/export` (Issue #1675): the list's filters and
 * nothing else. There is no cursor, no limit (the cap is a constant of the
 * module) and no `includeDeleted` (a soft-deleted lead is never exported).
 * Unknown parameters are rejected, never ignored, so a caller who thinks a
 * filter narrowed the file is told that it did not.
 */
export function validateExportLeadsQuery(
  params: URLSearchParams
): Validated<ExportLeadsQuery> {
  const errors: FieldError[] = [];

  for (const key of params.keys()) {
    if (!EXPORT_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown query parameter." });
    }
  }

  const filters = readLeadFilters(params, errors);
  const stageCategory = params.get("stageCategory");

  if (
    stageCategory !== null &&
    !STAGE_CATEGORIES.includes(stageCategory as StageCategory)
  ) {
    errors.push({
      field: "stageCategory",
      message: `stageCategory must be one of: ${STAGE_CATEGORIES.join(", ")}.`
    });
  }

  return errors.length > 0
    ? { valid: false, errors }
    : {
        valid: true,
        value: {
          ...filters,
          stageCategory: (stageCategory as StageCategory | null) ?? null
        }
      };
}

export type StageCountsQuery = {
  pipelineId: string | null;
  ownerTenantUserId: string | null;
  unassigned: boolean;
  sourceKind: SourceKind | null;
  name: string | null;
};

const STAGE_COUNTS_KEYS = [
  "pipelineId",
  "ownerTenantUserId",
  "unassigned",
  "sourceKind",
  "name"
];

/** The query of `GET /leads/stage-counts` (Issue #1673): the list's filters minus the stage category and the paging. */
export function validateStageCountsQuery(
  params: URLSearchParams
): Validated<StageCountsQuery> {
  const errors: FieldError[] = [];

  for (const key of params.keys()) {
    if (!STAGE_COUNTS_KEYS.includes(key)) {
      errors.push({ field: key, message: "Unknown query parameter." });
    }
  }

  const filters = readLeadFilters(params, errors);
  const name = readNameFilter(params, errors);

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, value: { ...filters, name } };
}
