/**
 * Typed lead extensions (Issue #1679, ADR-0153 section 3, O9): the tenant's
 * declarations of extra typed fields and the values set on leads.
 *
 * NON-PII ONLY in v1 (fail-closed, O9 is undecided): a declaration that says
 * `pii`, or whose key names personal data, is refused by the route before it
 * gets here, and `sql/810` refuses it for every role. There is no free-text
 * type (owner decision 2026-12-07, audit M2, `sql/822`): the types are number,
 * date, boolean and enum, because a free-text value cannot be proven non-PII. Values are validated on
 * write against their declaration (`checkExtensionValue`, and the trigger of
 * `sql/810` says it again), stored in a typed column, bounded, and erased with
 * the lead's anonymisation.
 *
 * - The catalogue carries no business scope and no lead (configuration, like the
 *   pipeline catalogue, ADR-0181 section 8): at most `MAX_EXTENSION_FIELDS_PER_TENANT`
 *   declarations per tenant, counted under an advisory lock per tenant.
 * - A declaration is fixed once made except its label and status (a trigger).
 * - A value belongs to a lead: setting needs an open lead and ACTIVE fields, all
 *   or nothing in one transaction; `null` clears in place (no DELETE exists) and
 *   is also allowed on an ARCHIVED field (audit L6).
 *   The lead's own scope is decided by the routes, before any of this runs.
 */
import {
  MAX_EXTENSION_FIELDS_PER_TENANT,
  type ExtensionFieldStatus,
  type ExtensionFieldType
} from "../domain/crm-leads-constants";
import {
  checkExtensionValue,
  type CreateExtensionFieldInput,
  type ExtensionScalar,
  type UpdateExtensionFieldInput
} from "../domain/crm-leads-validation";
import {
  lockLead,
  writeRefusal,
  type LeadWriteRefusal
} from "./lead-directory";

type Sql = Bun.SQL;

export type ExtensionFieldView = {
  id: string;
  key: string;
  label: string;
  type: ExtensionFieldType;
  enumValues: string[] | null;
  /** Always `false` in v1 (O9): the database refuses anything else. */
  pii: boolean;
  status: ExtensionFieldStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
};

type FieldRow = {
  id: string;
  key: string;
  label: string;
  field_type: ExtensionFieldType;
  enum_values: string[] | null;
  pii: boolean;
  status: ExtensionFieldStatus;
  version: number;
  created_at: Date;
  updated_at: Date;
};

function toFieldView(row: FieldRow): ExtensionFieldView {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    type: row.field_type,
    enumValues: row.enum_values,
    pii: row.pii,
    status: row.status,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

/** The tenant's declarations (active and archived), by key: at most `MAX_EXTENSION_FIELDS_PER_TENANT`. */
export async function listExtensionFields(
  tx: Sql,
  tenantId: string
): Promise<ExtensionFieldView[]> {
  const rows = (await tx`
    SELECT id, key, label, field_type, enum_values, pii, status,
           version, created_at, updated_at
    FROM awcms_crm_extension_fields
    WHERE tenant_id = ${tenantId}
    ORDER BY key
    LIMIT ${MAX_EXTENSION_FIELDS_PER_TENANT}
  `) as FieldRow[];

  return rows.map(toFieldView);
}

export type CreateExtensionFieldResult =
  | { outcome: "created"; field: ExtensionFieldView }
  | { outcome: "key_taken" }
  | { outcome: "limit_reached" };

export async function createExtensionField(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: CreateExtensionFieldInput
): Promise<CreateExtensionFieldResult> {
  // Two concurrent declarers of one tenant take turns, so the count below cannot
  // be passed by both.
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`crm_leads:extension_fields:${tenantId}`}, 0))
  `;

  const counted = (await tx`
    SELECT count(*)::int AS count FROM awcms_crm_extension_fields
    WHERE tenant_id = ${tenantId}
  `) as { count: number }[];

  if ((counted[0]?.count ?? 0) >= MAX_EXTENSION_FIELDS_PER_TENANT) {
    return { outcome: "limit_reached" };
  }

  const rows = (await tx`
    INSERT INTO awcms_crm_extension_fields
      (tenant_id, key, label, field_type, enum_values, pii,
       created_by, updated_by)
    VALUES (${tenantId}, ${input.key}, ${input.label}, ${input.type},
            ${input.enumValues === null ? null : tx.array(input.enumValues, "text")},
            false, ${actor}, ${actor})
    ON CONFLICT (tenant_id, key) DO NOTHING
    RETURNING id, key, label, field_type, enum_values, pii, status,
              version, created_at, updated_at
  `) as FieldRow[];

  return rows[0]
    ? { outcome: "created", field: toFieldView(rows[0]) }
    : { outcome: "key_taken" };
}

export type UpdateExtensionFieldResult =
  | { outcome: "updated"; field: ExtensionFieldView; changed: string[] }
  | { outcome: "not_found" }
  | { outcome: "version_conflict"; currentVersion: number };

export async function updateExtensionField(
  tx: Sql,
  tenantId: string,
  actor: string,
  fieldId: string,
  input: UpdateExtensionFieldInput
): Promise<UpdateExtensionFieldResult> {
  const found = (await tx`
    SELECT id, key, label, field_type, enum_values, pii, status,
           version, created_at, updated_at
    FROM awcms_crm_extension_fields
    WHERE tenant_id = ${tenantId} AND id = ${fieldId}
    FOR UPDATE
  `) as FieldRow[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };

  if (current.version !== input.expectedVersion) {
    return { outcome: "version_conflict", currentVersion: current.version };
  }

  const label = input.label ?? current.label;
  const status = input.status ?? current.status;
  const changed: string[] = [];

  if (label !== current.label) changed.push("label");
  if (status !== current.status) changed.push("status");

  if (changed.length === 0) {
    return { outcome: "updated", field: toFieldView(current), changed };
  }

  const rows = (await tx`
    UPDATE awcms_crm_extension_fields
    SET label = ${label}, status = ${status}, version = version + 1,
        updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${fieldId}
    RETURNING id, key, label, field_type, enum_values, pii, status,
              version, created_at, updated_at
  `) as FieldRow[];

  return { outcome: "updated", field: toFieldView(rows[0]!), changed };
}

export type LeadExtensionView = {
  fieldId: string;
  key: string;
  label: string;
  type: ExtensionFieldType;
  /** `true` once the field was archived: its old value still reads, and takes no new one. */
  archived: boolean;
  value: string | number | boolean;
  updatedAt: string;
};

type ValueRow = {
  field_id: string;
  key: string;
  label: string;
  field_type: ExtensionFieldType;
  status: ExtensionFieldStatus;
  value_text: string | null;
  value_number: string | null;
  value_date: string | null;
  value_boolean: boolean | null;
  updated_at: Date;
};

/** The values set on a lead (a cleared one is absent), by key: at most one per declaration. */
export async function listLeadExtensions(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadExtensionView[]> {
  const rows = (await tx`
    SELECT e.field_id, f.key, f.label, f.field_type, f.status, e.value_text,
           e.value_number::text AS value_number,
           e.value_date::text AS value_date, e.value_boolean, e.updated_at
    FROM awcms_crm_lead_extensions e
    JOIN awcms_crm_extension_fields f
      ON f.tenant_id = e.tenant_id AND f.id = e.field_id
    WHERE e.tenant_id = ${tenantId} AND e.lead_id = ${leadId}
      AND num_nonnulls(e.value_text, e.value_number, e.value_date, e.value_boolean) = 1
    ORDER BY f.key
    LIMIT ${MAX_EXTENSION_FIELDS_PER_TENANT}
  `) as ValueRow[];

  return rows.map((row) => ({
    fieldId: row.field_id,
    key: row.key,
    label: row.label,
    type: row.field_type,
    archived: row.status === "archived",
    value:
      row.value_text ??
      (row.value_number !== null ? Number(row.value_number) : null) ??
      row.value_date ??
      row.value_boolean!,
    updatedAt: row.updated_at.toISOString()
  }));
}

export type SetLeadExtensionsResult =
  | { outcome: "set"; keys: string[]; cleared: number }
  | { outcome: "field_not_found" }
  | { outcome: "value_invalid"; key: string; reason: string }
  | LeadWriteRefusal;

/**
 * Sets (or, with `null`, clears) values on a lead, all or nothing. A value may
 * only be SET on an ACTIVE declaration of the tenant, read `FOR SHARE` so an
 * archive cannot slip in between the check and the write; clearing (`null`) is
 * also allowed on an ARCHIVED one, because `sql/810` says clearing is always
 * allowed and an archived field must not hold on to a value nobody can remove
 * (audit L6). Every value is checked against its declaration. The first
 * failure answers and writes nothing.
 */
export async function setLeadExtensions(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  values: Record<string, ExtensionScalar>
): Promise<SetLeadExtensionsResult> {
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, null);

  if (refused) return refused;

  const keys = Object.keys(values).sort();
  // Active AND archived declarations are read: an archived one is usable only
  // to clear a value, decided per key below.
  const fields = (await tx`
    SELECT id, key, field_type, enum_values, status
    FROM awcms_crm_extension_fields
    WHERE tenant_id = ${tenantId}
      AND key = ANY(${tx.array(keys, "text")})
    ORDER BY key
    FOR SHARE
  `) as {
    id: string;
    key: string;
    field_type: ExtensionFieldType;
    enum_values: string[] | null;
    status: ExtensionFieldStatus;
  }[];
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const plan: {
    fieldId: string;
    checked: ReturnType<typeof checkExtensionValue>;
  }[] = [];

  for (const key of keys) {
    const field = byKey.get(key);
    const value = values[key]!;

    // An unknown key and an archived key that is being SET answer alike.
    if (!field || (field.status !== "active" && value !== null)) {
      return { outcome: "field_not_found" };
    }

    const checked = checkExtensionValue(
      { type: field.field_type, enumValues: field.enum_values },
      value
    );

    if (!checked.ok) {
      return { outcome: "value_invalid", key, reason: checked.reason };
    }

    plan.push({ fieldId: field.id, checked });
  }

  let cleared = 0;

  for (const { fieldId, checked } of plan) {
    if (!checked.ok) continue;

    if (checked.clear) {
      cleared += 1;
      await tx`
        UPDATE awcms_crm_lead_extensions
        SET value_text = NULL, value_number = NULL, value_date = NULL,
            value_boolean = NULL, updated_at = now(), updated_by = ${actor}
        WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
          AND field_id = ${fieldId}
      `;
      continue;
    }

    const text = checked.column === "text" ? (checked.value as string) : null;
    const number = checked.column === "number" ? String(checked.value) : null;
    const date = checked.column === "date" ? (checked.value as string) : null;
    const bool =
      checked.column === "boolean" ? (checked.value as boolean) : null;

    await tx`
      INSERT INTO awcms_crm_lead_extensions
        (tenant_id, lead_id, field_id, value_text, value_number, value_date,
         value_boolean, updated_by)
      VALUES (${tenantId}, ${leadId}, ${fieldId}, ${text}, ${number}::numeric,
              ${date}::date, ${bool}::boolean, ${actor})
      ON CONFLICT (tenant_id, lead_id, field_id) DO UPDATE
      SET value_text = EXCLUDED.value_text,
          value_number = EXCLUDED.value_number,
          value_date = EXCLUDED.value_date,
          value_boolean = EXCLUDED.value_boolean,
          updated_at = now(), updated_by = EXCLUDED.updated_by
    `;
  }

  return { outcome: "set", keys, cleared };
}
