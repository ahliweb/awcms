/**
 * Repeats a processing restriction against a restored database (ADR-0210, Issue
 * #2437), inside the caller's transaction, through the same steps as the first
 * time. The list names the person only: no note, no reason and no processing that
 * goes on. So a repeated restriction covers everything, and a person narrows it
 * again where that is wanted. Nothing is ever lifted.
 */
import {
  decideRestriction,
  recordRestriction,
  type RestrictionActor
} from "./processing-restriction-service";

const NOTE = "Repeated by the replay after a restore from backup.";

export async function replayProcessingRestriction(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: RestrictionActor,
  kind: "processing_restriction_requested" | "processing_restriction_applied",
  profileId: string,
  recordedAt: Date
): Promise<"stopped" | "already" | "missing" | "manual"> {
  const [profile] = (await tx`
    SELECT merged_into_profile_id IS NOT NULL AS merged FROM awcms_profiles
    WHERE tenant_id = ${tenantId} AND id = ${profileId}
  `) as { merged: boolean }[];

  if (!profile) return "missing";
  // A restriction cannot be put on a merged profile. Who it now stands for is
  // for a person to decide.
  if (profile.merged) return "manual";

  const [open] = (await tx`
    SELECT id, status, continues = '{}'::jsonb AS everything
    FROM awcms_processing_restrictions
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
      AND status IN ('requested', 'applied')
    FOR UPDATE
  `) as { id: string; status: string; everything: boolean }[];
  const applies = kind === "processing_restriction_applied";

  if (open?.status === "applied") {
    // The restored one may be older and narrower than the one that was lost.
    return applies && !open.everything ? "manual" : "already";
  }
  if (open && !applies) return "already";

  let id = open?.id;

  if (!id) {
    const recorded = await recordRestriction(tx, tenantId, actor, {
      profileId,
      receivedAt: recordedAt,
      note: NOTE
    });

    if (!recorded.ok) throw new Error(`restriction ${recorded.refused}`);
    id = recorded.restriction.id;
  }

  if (applies) {
    const applied = await decideRestriction(tx, tenantId, actor, id, {
      decision: "apply",
      reason: NOTE,
      continues: {}
    });

    if (!applied.ok) throw new Error(`restriction ${applied.refused}`);
  }

  return "stopped";
}
