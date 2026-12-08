import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { recordAuditEvents } from "../../logging/application/audit-log";
import { neutraliseLoginIdentifierDisplayNames } from "../../profile-identity/application/person-profile";
import { SSO_PLACEHOLDER_DISPLAY_NAME } from "../domain/sso-display-name";

/**
 * One-shot repair for profiles that SSO JIT provisioning named after the login
 * email (Issue #1901). The provisioning code is fixed in the same change; this
 * walks the rows it wrote before then.
 *
 * ## Why a job and not a migration
 *
 * - A migration cannot be dry-run, and what it rewrites is a person's visible
 *   name: the operator should see the count first.
 * - A migration runs as the schema owner. This runs as `awcms_app` through
 *   `withTenantOrThrow`, so FORCE RLS applies to every statement exactly as it
 *   does on a request.
 * - One audit row per rewritten profile belongs in the SAME transaction as the
 *   rewrite; a migration has no application audit writer.
 * - Migrations are immutable once applied. A selection rule that turns out too
 *   loose could not be tightened.
 *
 * Dry-run by DEFAULT, in the shape `identity-access:permissions:backfill` uses.
 *
 * ## What counts as "JIT-provisioned and never named by a human"
 *
 * All of these, together (the first two come from the row, the last two are
 * re-asserted atomically in the write, see `neutraliseLoginIdentifierDisplayNames`):
 *
 * 1. the identity has an SSO link (`awcms_external_identities`) whose
 *    `linked_at` is within {@link JIT_LINK_WINDOW_MINUTES} minutes of the
 *    identity's `created_at`. JIT writes the identity and its link in one
 *    transaction; an account that existed first and was auto-linked or linked by
 *    hand later is somebody else's (its name came from an invitation, a
 *    registration form, an admin) and is not touched;
 * 2. the profile name equals the login identifier, case-folded and trimmed;
 * 3. the name still equals it at write time; and
 * 4. the profile has not been edited since it was created.
 *
 * It rewrites only to {@link SSO_PLACEHOLDER_DISPLAY_NAME}. It cannot recover
 * the IdP name: that claim is only present in a live ID token, and the next login
 * does not rewrite an existing profile.
 *
 * ## Shape
 *
 * Keyset-paged by profile id, never by "what is left": the dry run changes
 * nothing, and a row the write guard refuses (renamed between the SELECT and
 * the UPDATE) would otherwise be re-selected forever. A failure in one tenant is
 * recorded and the others still run.
 */

/** JIT inserts identity and link in one transaction; minutes absorb the app/DB clock gap (the link carries the app clock, the identity the database one). */
export const JIT_LINK_WINDOW_MINUTES = 10;

const BATCH_SIZE = 200;

export type SsoJitBackfillTenantOutcome = {
  tenantId: string;
  tenantCode: string;
  /** Profiles that match the selection (dry-run) or were rewritten (commit). */
  affected: number;
  /** Set when this tenant's pass failed; the rest of the run is unaffected. */
  error?: string;
};

export type SsoJitBackfillResult = {
  committed: boolean;
  tenants: SsoJitBackfillTenantOutcome[];
  totalAffected: number;
  failedTenants: number;
};

type TenantRow = { id: string; tenant_code: string };

export async function runSsoJitDisplayNameBackfill(
  sql: Bun.SQL,
  options: { commit: boolean; tenantCode?: string }
): Promise<SsoJitBackfillResult> {
  // `awcms_tenants` is a root table without RLS, so this listing runs outside a
  // tenant context, like every per-tenant job here.
  const tenantRows = (
    options.tenantCode
      ? await sql`
          SELECT id, tenant_code FROM awcms_tenants
          WHERE status = 'active' AND tenant_code = ${options.tenantCode}
          ORDER BY created_at, id
        `
      : await sql`
          SELECT id, tenant_code FROM awcms_tenants
          WHERE status = 'active'
          ORDER BY created_at, id
        `
  ) as TenantRow[];

  const tenants: SsoJitBackfillTenantOutcome[] = [];

  for (const tenant of tenantRows) {
    try {
      const affected = await backfillTenant(sql, tenant.id, options.commit);

      tenants.push({
        tenantId: tenant.id,
        tenantCode: tenant.tenant_code,
        affected
      });
    } catch (error) {
      // tx-swallow-ok: pooled `sql`, autocommit: no transaction is open here.
      // Each batch of `backfillTenant` opens, commits or rolls back its OWN
      // transaction, so a failure leaves nothing half-written and one tenant
      // failing must not stop the others (reported, and the exit code is non-zero).
      tenants.push({
        tenantId: tenant.id,
        tenantCode: tenant.tenant_code,
        affected: 0,
        error: error instanceof Error ? error.name : "Error"
      });
    }
  }

  return {
    committed: options.commit,
    tenants,
    totalAffected: tenants.reduce((sum, tenant) => sum + tenant.affected, 0),
    failedTenants: tenants.filter((tenant) => tenant.error).length
  };
}

async function backfillTenant(
  sql: Bun.SQL,
  tenantId: string,
  commit: boolean
): Promise<number> {
  let affected = 0;
  let afterId = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    // One transaction per batch: a large tenant never holds one open, and a
    // failure rolls back only the batch it happened in (the rewrite and its
    // audit rows always commit together).
    const page = await withTenantOrThrow(sql, tenantId, async (tx) => {
      const candidates = (await tx`
        SELECT p.id
        FROM awcms_profiles p
        JOIN awcms_identities i
          ON i.tenant_id = p.tenant_id AND i.profile_id = p.id
        WHERE p.tenant_id = ${tenantId}
          AND p.profile_type = 'person'
          AND p.id > ${afterId}
          AND p.updated_at = p.created_at
          AND lower(btrim(p.display_name)) = lower(btrim(i.login_identifier))
          AND EXISTS (
            SELECT 1 FROM awcms_external_identities e
            WHERE e.tenant_id = i.tenant_id
              AND e.identity_id = i.id
              AND e.linked_at BETWEEN
                    i.created_at - make_interval(mins => ${JIT_LINK_WINDOW_MINUTES})
                AND i.created_at + make_interval(mins => ${JIT_LINK_WINDOW_MINUTES})
          )
        ORDER BY p.id
        LIMIT ${BATCH_SIZE}
      `) as { id: string }[];

      if (candidates.length === 0) {
        return { lastId: null, changed: 0 };
      }

      const lastId = candidates[candidates.length - 1]!.id;

      if (!commit) {
        return { lastId, changed: candidates.length };
      }

      const rewritten = await neutraliseLoginIdentifierDisplayNames(
        tx,
        tenantId,
        candidates.map((row) => row.id),
        SSO_PLACEHOLDER_DISPLAY_NAME
      );

      // Neither the old nor the new name is recorded: the old value IS the
      // address, which audit rows must never carry.
      await recordAuditEvents(
        tx,
        rewritten.map((profileId) => ({
          tenantId,
          moduleKey: "identity_access",
          action: "sso_jit_profile.display_name_neutralised",
          resourceType: "profile",
          resourceId: profileId,
          severity: "info" as const,
          message:
            "A profile name that was the SSO login identifier was replaced with the neutral placeholder.",
          attributes: { reason: "display_name_was_login_identifier" }
        }))
      );

      return { lastId, changed: rewritten.length };
    });

    if (page.lastId === null) {
      return affected;
    }

    affected += page.changed;
    afterId = page.lastId;
  }
}
