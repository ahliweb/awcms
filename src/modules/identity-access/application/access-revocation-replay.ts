/**
 * Repeats one final revocation of access against a restored database (ADR-0208,
 * Issue #2437), inside the caller's transaction. It only takes access away: a
 * row that the backup does not hold, or holds as ended, is left alone.
 */
import type { RevocationKind } from "../../../lib/retention/erasure-list";
import { revokeAccessPolicy } from "./access-policy-writer";
import { replayBusinessScopeRevocation } from "./business-scope-assignment-service";
import { revokeDelegatedAccess } from "./delegated-access-store";
import { revokeMachineCredential } from "./machine-credential-directory";

const REASON = "replay of a revocation made before the restore";

export type RevocationOutcome =
  "revoked" | "already" | "missing" | "would_widen";

const SCOPED_OUTCOMES = {
  revoked: "revoked",
  not_found: "missing",
  not_active: "already",
  last_confinement: "would_widen"
} as const;

export async function replayRevocation(
  tx: Bun.SQL,
  tenantId: string,
  kind: RevocationKind,
  id: string,
  actorTenantUserId: string,
  now: Date
): Promise<RevocationOutcome> {
  switch (kind) {
    case "access_policy_revoked":
      return SCOPED_OUTCOMES[
        await revokeAccessPolicy(
          tx,
          tenantId,
          id,
          actorTenantUserId,
          now,
          REASON
        )
      ];
    case "scope_assignment_revoked":
      return SCOPED_OUTCOMES[
        await replayBusinessScopeRevocation(
          tx,
          tenantId,
          id,
          actorTenantUserId,
          REASON
        )
      ];
    case "machine_credential_revoked": {
      const { outcome } = await revokeMachineCredential(
        tx,
        tenantId,
        id,
        actorTenantUserId,
        now
      );

      if (outcome === "not_found") return "missing";
      return outcome === "revoked" ? "revoked" : "already";
    }
    case "delegated_grant_revoked": {
      const [grant] = (await tx`
        SELECT 1 AS ok FROM awcms_delegated_access_grants
        WHERE tenant_id = ${tenantId} AND id = ${id}
      `) as { ok: number }[];

      if (!grant) return "missing";

      const { revoked } = await revokeDelegatedAccess(
        tx,
        tenantId,
        id,
        actorTenantUserId,
        REASON,
        now
      );

      return revoked ? "revoked" : "already";
    }
  }
}
