import {
  identifierHashCandidates,
  identifierWriteLockName,
  protectIdentifierValue,
  type IdentifierRings,
  type ProtectedIdentifierColumns
} from "../../../lib/security/identifier-protection";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  hashIdentifierValue,
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../domain/identifier";
import {
  isProtectedProfileIdentifierType,
  profileIdentifierPurpose,
  resolveProfileIdentifierRings
} from "../domain/identifier-protection";
import type {
  AddIdentifierInput,
  ResolveProfileQuery
} from "../domain/identifier-validation";
import {
  toPartyMaskedAdminDTO,
  type PartyMaskedAdminDTO
} from "../domain/projection";
import type { IdentifierType } from "../domain/identifier";
import { fetchPartyById } from "./party-directory";

export type ProfileIdentifierMaskedDTO = {
  id: string;
  profileId: string;
  identifierType: string;
  maskedValue: string;
  isPrimary: boolean;
  verificationStatus: string;
};

type IdentifierRow = {
  id: string;
  profile_id: string;
  identifier_type: string;
  masked_value: string;
  is_primary: boolean;
  verification_status: string;
};

function toIdentifierDTO(row: IdentifierRow): ProfileIdentifierMaskedDTO {
  return {
    id: row.id,
    profileId: row.profile_id,
    identifierType: row.identifier_type,
    maskedValue: row.masked_value,
    isPrimary: row.is_primary,
    verificationStatus: row.verification_status
  };
}

/**
 * Issue #150 — the partial unique index on
 * `awcms_profile_identifiers (tenant_id, identifier_type, value_hash)`
 * (`sql/003_awcms_central_profile_schema.sql`) is a caller-visible rule, not
 * an internal invariant: re-attaching an identifier that already exists is a
 * conflict the client can act on, so it must not surface as an unhandled
 * `PostgresError` (500).
 */
export class DuplicateIdentifierError extends Error {
  constructor() {
    super(
      "An identifier of this type with the same value already exists for this tenant."
    );
    this.name = "DuplicateIdentifierError";
  }
}

/**
 * ADR-0182 (Issue #1704): a protected identifier (`national_id`, `tax_id`) was
 * written on a deployment whose profile_identity key rings are missing,
 * malformed or overlapping. The write is REFUSED: there is no plaintext
 * fallback, because a NIK stored as plaintext "until the keys arrive" is the
 * exposure this change removes. The message is fixed and names no ring, key or
 * type, so the answer is the same for every cause.
 */
export class IdentifierProtectionUnconfiguredError extends Error {
  constructor() {
    super("Identifier protection keys are not configured on this deployment.");
    this.name = "IdentifierProtectionUnconfiguredError";
  }
}

const POSTGRES_UNIQUE_VIOLATION = "23505";

/**
 * Whether a LIVE identifier of this tenant and type already holds the value, in
 * EITHER form (ADR-0182 section 8, release N): the legacy unkeyed hash, or any
 * keyed hash a ring key could have written. One statement, equality only.
 *
 * Both forms because the two unique indexes cannot see each other: a row
 * written before release N (legacy hash only), or under a ring key that has
 * since rotated out of first place, collides with a new keyed insert on
 * neither. Exported so a test can prove each form on its own.
 */
export async function liveProfileIdentifierExists(
  tx: Bun.SQL,
  tenantId: string,
  identifierType: IdentifierType,
  legacyHash: string,
  keyedCandidates: readonly string[]
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 AS present FROM awcms_profile_identifiers
    WHERE tenant_id = ${tenantId} AND identifier_type = ${identifierType}
      AND deleted_at IS NULL
      AND (
        value_hash = ${legacyHash}
        OR value_hash_keyed = ANY(${tx.array([...keyedCandidates], "text")})
      )
    LIMIT 1
  `) as { present: number }[];

  return rows.length > 0;
}

export async function addIdentifierToProfile(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actorTenantUserId: string,
  profileId: string,
  input: AddIdentifierInput,
  correlationId?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ProfileIdentifierMaskedDTO | null> {
  // The rings are resolved BEFORE any read, so a deployment without them answers
  // the same refusal whether or not the profile exists (no existence oracle) and
  // no work that would touch the value happens first. Only a protected type
  // needs them: email, phone and WhatsApp identifiers never do.
  let rings: IdentifierRings | null = null;

  if (isProtectedProfileIdentifierType(input.identifierType)) {
    const resolved = resolveProfileIdentifierRings(env);

    if (!resolved.ok) throw new IdentifierProtectionUnconfiguredError();

    rings = resolved.rings;
  }

  const profile = await fetchPartyById(tx, tenantId, profileId);
  if (!profile) return null;

  const normalizedValue = normalizeIdentifierValue(
    input.identifierType,
    input.value
  );
  const valueHash = hashIdentifierValue(normalizedValue);
  const maskedValue = maskIdentifierValue(
    normalizedValue,
    input.identifierType
  );

  // The row id is chosen HERE, before the insert: the ciphertext is bound to
  // it (AAD), so it must be known at encryption time.
  const rowId = crypto.randomUUID();
  let protection: ProtectedIdentifierColumns | null = null;

  if (rings) {
    const purpose = profileIdentifierPurpose(input.identifierType);

    protection = protectIdentifierValue(
      normalizedValue,
      { purpose, tenantId, rowId },
      rings
    );

    // A per-tenant lock, then the duplicate check in both hash forms: the two
    // unique indexes do not see each other (ADR-0182 section 8), so without the
    // lock two writers could both pass the check. Released at COMMIT/ROLLBACK.
    await tx`
      SELECT pg_advisory_xact_lock(hashtextextended(${identifierWriteLockName("profile_identity", tenantId)}, 0))
    `;

    if (
      await liveProfileIdentifierExists(
        tx,
        tenantId,
        input.identifierType,
        valueHash,
        identifierHashCandidates(normalizedValue, { purpose, tenantId }, rings)
      )
    ) {
      throw new DuplicateIdentifierError();
    }
  }

  let rows: IdentifierRow[];

  try {
    rows = (await tx.savepoint(
      (sp) => sp`
      INSERT INTO awcms_profile_identifiers
        (id, tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value, is_primary,
         value_encrypted, value_hash_keyed)
      VALUES (
        ${rowId}, ${tenantId}, ${profileId}, ${input.identifierType}, ${normalizedValue}, ${valueHash},
        ${maskedValue}, ${input.isPrimary},
        ${protection?.valueEncrypted ?? null}, ${protection?.valueHashKeyed ?? null}
      )
      RETURNING id, profile_id, identifier_type, masked_value, is_primary, verification_status
    `
    )) as IdentifierRow[];
  } catch (error) {
    if (
      error instanceof Bun.SQL.PostgresError &&
      String(error.errno) === POSTGRES_UNIQUE_VIOLATION
    ) {
      throw new DuplicateIdentifierError();
    }

    throw error;
  }

  const record = toIdentifierDTO(rows[0]!);

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: "profile_identity",
    action: "identifier_added",
    resourceType: "profile_identifier",
    resourceId: record.id,
    message: `Identifier attached to profile ${profileId}.`,
    attributes: { identifierType: input.identifierType },
    correlationId
  });

  return record;
}

export async function resolveProfileByIdentifier(
  tx: Bun.SQL,
  tenantId: string,
  query: ResolveProfileQuery
): Promise<PartyMaskedAdminDTO | null> {
  const normalizedValue = normalizeIdentifierValue(
    query.identifierType,
    query.value
  );
  const valueHash = hashIdentifierValue(normalizedValue);

  const identifierRows = await tx`
    SELECT profile_id FROM awcms_profile_identifiers
    WHERE tenant_id = ${tenantId} AND identifier_type = ${query.identifierType}
      AND value_hash = ${valueHash} AND deleted_at IS NULL
  `;
  const profileId = (identifierRows[0] as { profile_id: string } | undefined)
    ?.profile_id;

  if (!profileId) return null;

  const profile = await fetchPartyById(tx, tenantId, profileId);

  return profile ? toPartyMaskedAdminDTO(profile) : null;
}

export type ProfileEntityLinkDTO = {
  id: string;
  moduleKey: string;
  entityType: string;
  entityId: string;
  linkRole: string;
  createdAt: string;
};

export async function listProfileEntityLinks(
  tx: Bun.SQL,
  tenantId: string,
  profileId: string
): Promise<ProfileEntityLinkDTO[]> {
  const rows = (await tx`
    SELECT id, module_key, entity_type, entity_id, link_role, created_at
    FROM awcms_profile_entity_links
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
    ORDER BY created_at ASC
  `) as Array<{
    id: string;
    module_key: string;
    entity_type: string;
    entity_id: string;
    link_role: string;
    created_at: Date;
  }>;

  return rows.map((row) => ({
    id: row.id,
    moduleKey: row.module_key,
    entityType: row.entity_type,
    entityId: row.entity_id,
    linkRole: row.link_role,
    createdAt: row.created_at.toISOString()
  }));
}
