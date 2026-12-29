/**
 * The thin reads of the admin screens about restrictions of processing (Issue
 * #2403, ADR-0203 section 4): who is restricted now, and the name that goes with
 * a profile id.
 *
 * This is for showing, not for deciding whether to process: it takes no lock, so
 * its answer can be stale a moment later. A module that processes asks through
 * `processing-restriction-port-adapter.ts`.
 *
 * A mark is a yes or no. None of these reads returns a note or a reason.
 */

/** Which of `profileIds` have a restriction in force (status `applied`). */
export async function restrictedProfileIds(
  tx: Bun.SQL,
  tenantId: string,
  profileIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (profileIds.length === 0) return new Set();

  const rows = (await tx`
    SELECT profile_id FROM awcms_processing_restrictions
    WHERE tenant_id = ${tenantId}
      AND profile_id = ANY(${tx.array([...new Set(profileIds)], "uuid")})
      AND status = 'applied'
  `) as { profile_id: string }[];

  return new Set(rows.map((row) => row.profile_id));
}

export type TenantUserPerson = { profileId: string; restricted: boolean };

/** The profile behind each tenant user, and whether it is restricted. */
export async function personsOfTenantUsers(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserIds: readonly string[]
): Promise<ReadonlyMap<string, TenantUserPerson>> {
  if (tenantUserIds.length === 0) return new Map();

  const rows = (await tx`
    SELECT tu.id, i.profile_id,
      EXISTS (
        SELECT 1 FROM awcms_processing_restrictions r
        WHERE r.tenant_id = tu.tenant_id AND r.profile_id = i.profile_id
          AND r.status = 'applied'
      ) AS restricted
    FROM awcms_tenant_users tu
    JOIN awcms_identities i
      ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
    WHERE tu.tenant_id = ${tenantId}
      AND tu.id = ANY(${tx.array([...new Set(tenantUserIds)], "uuid")})
  `) as { id: string; profile_id: string; restricted: boolean }[];

  return new Map(
    rows.map((row) => [
      row.id,
      { profileId: row.profile_id, restricted: row.restricted }
    ])
  );
}

/**
 * The display names of profiles, for a viewer the caller has already checked for
 * `profile_identity.profile_management.read`. A name that looks like an address
 * (an SSO profile is created with one) is left out, so that the screen shows the
 * id instead.
 */
export async function namesOfProfiles(
  tx: Bun.SQL,
  tenantId: string,
  profileIds: readonly string[]
): Promise<ReadonlyMap<string, string>> {
  if (profileIds.length === 0) return new Map();

  const rows = (await tx`
    SELECT id, display_name FROM awcms_profiles
    WHERE tenant_id = ${tenantId}
      AND id = ANY(${tx.array([...new Set(profileIds)], "uuid")})
  `) as { id: string; display_name: string }[];

  return new Map(
    rows
      // NFKC first: a full-width at sign is one to a reader.
      .filter((row) => !row.display_name.normalize("NFKC").includes("@"))
      .map((row) => [row.id, row.display_name])
  );
}
