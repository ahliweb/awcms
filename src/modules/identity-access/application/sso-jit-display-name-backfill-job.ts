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
 * All of these, together:
 *
 * 1. the identity has an SSO link (`awcms_external_identities`) whose
 *    `linked_at` is within {@link JIT_LINK_WINDOW_MINUTES} minutes of the
 *    identity's `created_at`. JIT writes the identity and its link in one
 *    transaction, so a link made long after the account is somebody else's;
 * 2. the account has NO trace of another creation path: no invitation (any
 *    status) and no self-registration request for the same login identifier
 *    (compared case-folded and trimmed), and no registration request naming the
 *    identity as the one it created. An account that was invited or registered
 *    and then signed in through SSO within minutes (a fresh invitation, an
 *    approval followed by an immediate login) is inside the window of rule 1 but
 *    its name was chosen by an inviter or an applicant, not defaulted. This is
 *    the only positive evidence the schema holds; those rows are aged out by the
 *    data-lifecycle purge, so for an account whose trace has already been
 *    purged the window of rule 1 is the sole guard (a documented residual);
 * 3. the profile is live (`deleted_at IS NULL`), is a person, and its name equals
 *    the login identifier, case-folded and trimmed;
 * 4. the name still equals it at write time, and the profile has not been edited
 *    since it was created (`updated_at = created_at`); rules 3 and 4 are
 *    re-asserted atomically in the write (`neutraliseLoginIdentifierDisplayNames`).
 *
 * Tenants: only `active` ones by default. A suspended tenant is skipped on
 * purpose (suspension means "do not touch its data"); `includeSuspended`
 * (`--include-suspended`) adds them for an operator who wants the repair there
 * too. `inactive` tenants are never visited.
 *
 * It rewrites only to {@link SSO_PLACEHOLDER_DISPLAY_NAME}. It cannot recover
 * the IdP name: that claim is only present in a live ID token, and the next login
 * does not rewrite an existing profile.
 *
 * ## Second source: delegated-access profiles (Issue #1908)
 *
 * Redeeming a delegated-access code (`redeemDelegatedAccess`) used to name the
 * new membership's profile after the partner's email as well, and those profiles
 * have no SSO link, so rule 1 above never matches them. They are selected by
 * their own signature instead: the membership behind the identity has
 * `principal_kind = 'delegated'`, a value only the redemption path writes. Rules
 * 2 to 4 apply unchanged (no invitation or registration trace, the name still
 * equals the login identifier, never edited, live), the write is the same
 * guarded statement, and the rewrite is the same placeholder. The grant row is
 * deliberately NOT required: it is aged out by the data-lifecycle purge, and the
 * `principal_kind` marker plus a never-edited profile whose name is the address
 * is already positive evidence that nobody chose that name. A person who
 * renamed themselves has `updated_at > created_at` and is left alone.
 *
 * One job, two sources, chosen with `--source sso-jit | delegated | all`
 * (default `all`) rather than a second job: the selection safeguards, the
 * tenant filter, the batching, the audit shape and the failure isolation are
 * the same code, and a second command would be a second runbook step an operator
 * could forget. The audit action names the source.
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

/** Which creation path's rows a run repairs. */
export type DisplayNameBackfillSource = "sso-jit" | "delegated";

export const DISPLAY_NAME_BACKFILL_SOURCES: readonly DisplayNameBackfillSource[] =
  ["sso-jit", "delegated"];

/** One value-free audit action per source, so an operator can tell them apart. */
export const DISPLAY_NAME_BACKFILL_AUDIT_ACTIONS: Record<
  DisplayNameBackfillSource,
  string
> = {
  "sso-jit": "sso_jit_profile.display_name_neutralised",
  delegated: "delegated_profile.display_name_neutralised"
};

export type SsoJitBackfillTenantOutcome = {
  tenantId: string;
  tenantCode: string;
  /** Profiles that match the selection (dry-run) or were rewritten (commit), all sources together. */
  affected: number;
  /** The same count split by source. */
  bySource: Record<DisplayNameBackfillSource, number>;
  /** Set when this tenant's pass failed; the rest of the run is unaffected. The error CLASS only, never a message (it can quote a value). */
  error?: string;
  /** PostgreSQL SQLSTATE of the failure when it was a database error: five characters, no message, no value. */
  sqlState?: string;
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
  options: {
    commit: boolean;
    tenantCode?: string;
    includeSuspended?: boolean;
    /** Defaults to every source. */
    sources?: readonly DisplayNameBackfillSource[];
  }
): Promise<SsoJitBackfillResult> {
  const sources = options.sources ?? DISPLAY_NAME_BACKFILL_SOURCES;
  // `awcms_tenants` is a root table without RLS, so this listing runs outside a
  // tenant context, like every per-tenant job here.
  const statuses = options.includeSuspended
    ? ["active", "suspended"]
    : ["active"];
  const tenantRows = (
    options.tenantCode
      ? await sql`
          SELECT id, tenant_code FROM awcms_tenants
          WHERE status = ANY(${sql.array(statuses, "text")})
            AND tenant_code = ${options.tenantCode}
          ORDER BY created_at, id
        `
      : await sql`
          SELECT id, tenant_code FROM awcms_tenants
          WHERE status = ANY(${sql.array(statuses, "text")})
          ORDER BY created_at, id
        `
  ) as TenantRow[];

  const tenants: SsoJitBackfillTenantOutcome[] = [];

  for (const tenant of tenantRows) {
    try {
      const bySource: Record<DisplayNameBackfillSource, number> = {
        "sso-jit": 0,
        delegated: 0
      };

      for (const source of sources) {
        bySource[source] = await backfillTenant(
          sql,
          tenant.id,
          options.commit,
          source
        );
      }

      tenants.push({
        tenantId: tenant.id,
        tenantCode: tenant.tenant_code,
        affected: bySource["sso-jit"] + bySource.delegated,
        bySource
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
        bySource: { "sso-jit": 0, delegated: 0 },
        error: error instanceof Error ? error.name : "Error",
        sqlState: sqlStateOf(error)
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

/** Bun.SQL carries the SQLSTATE in `errno`. Accepted only in its five-character shape: nothing else from the error is ever surfaced. */
function sqlStateOf(error: unknown): string | undefined {
  const candidate = (error as { errno?: unknown } | null)?.errno;

  return typeof candidate === "string" && /^[0-9A-Z]{5}$/.test(candidate)
    ? candidate
    : undefined;
}

/**
 * The candidate page of one source: profile ids above `afterId`, in id order.
 * Both statements apply the SAME safeguards (live person profile, never edited,
 * name equals the login identifier, no invitation or registration trace); they
 * differ only in the creation-path signature.
 */
async function selectCandidates(
  tx: Bun.SQL,
  tenantId: string,
  afterId: string,
  source: DisplayNameBackfillSource
): Promise<{ id: string }[]> {
  if (source === "delegated") {
    return (await tx`
      SELECT p.id
      FROM awcms_profiles p
      JOIN awcms_identities i
        ON i.tenant_id = p.tenant_id AND i.profile_id = p.id
      WHERE p.tenant_id = ${tenantId}
        AND p.profile_type = 'person'
        AND p.deleted_at IS NULL
        AND p.id > ${afterId}
        AND p.updated_at = p.created_at
        AND lower(btrim(p.display_name)) = lower(btrim(i.login_identifier))
        AND EXISTS (
          SELECT 1 FROM awcms_tenant_users tu
          WHERE tu.tenant_id = i.tenant_id
            AND tu.identity_id = i.id
            AND tu.principal_kind = 'delegated'
        )
        AND NOT EXISTS (
          SELECT 1 FROM awcms_invitations v
          WHERE v.tenant_id = i.tenant_id
            AND lower(btrim(v.login_identifier)) = lower(btrim(i.login_identifier))
        )
        AND NOT EXISTS (
          SELECT 1 FROM awcms_registration_requests r
          WHERE r.tenant_id = i.tenant_id
            AND (r.created_identity_id = i.id
                 OR lower(btrim(r.login_identifier)) = lower(btrim(i.login_identifier)))
        )
      ORDER BY p.id
      LIMIT ${BATCH_SIZE}
    `) as { id: string }[];
  }

  return (await tx`
    SELECT p.id
    FROM awcms_profiles p
    JOIN awcms_identities i
      ON i.tenant_id = p.tenant_id AND i.profile_id = p.id
    WHERE p.tenant_id = ${tenantId}
      AND p.profile_type = 'person'
      AND p.deleted_at IS NULL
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
      AND NOT EXISTS (
        SELECT 1 FROM awcms_invitations v
        WHERE v.tenant_id = i.tenant_id
          AND lower(btrim(v.login_identifier)) = lower(btrim(i.login_identifier))
      )
      AND NOT EXISTS (
        SELECT 1 FROM awcms_registration_requests r
        WHERE r.tenant_id = i.tenant_id
          AND (r.created_identity_id = i.id
               OR lower(btrim(r.login_identifier)) = lower(btrim(i.login_identifier)))
      )
    ORDER BY p.id
    LIMIT ${BATCH_SIZE}
  `) as { id: string }[];
}

async function backfillTenant(
  sql: Bun.SQL,
  tenantId: string,
  commit: boolean,
  source: DisplayNameBackfillSource
): Promise<number> {
  let affected = 0;
  let afterId = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    // One transaction per batch: a large tenant never holds one open, and a
    // failure rolls back only the batch it happened in (the rewrite and its
    // audit rows always commit together).
    const page = await withTenantOrThrow(sql, tenantId, async (tx) => {
      const candidates = await selectCandidates(tx, tenantId, afterId, source);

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
          action: DISPLAY_NAME_BACKFILL_AUDIT_ACTIONS[source],
          resourceType: "profile",
          resourceId: profileId,
          severity: "info" as const,
          message:
            "A profile name that was the login identifier was replaced with the neutral placeholder.",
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
