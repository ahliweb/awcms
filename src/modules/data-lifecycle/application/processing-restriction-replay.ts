/**
 * Repeats a processing restriction against a restored database (ADR-0210, Issue
 * #2437), inside the caller's transaction, through the same steps as the first
 * time. The list names the person only: no note, no reason and no processing that
 * goes on. So a repeated restriction covers everything; where less is wanted, a
 * person lifts it and records a new one. Nothing is ever lifted here.
 */
import {
  decideRestriction,
  recordRestriction,
  type RestrictionActor
} from "./processing-restriction-service";

/** A step the service refused. The replay prints the code. */
class ReplayRefusal extends Error {
  constructor(readonly refusal: string) {
    super(`restriction ${refusal}`);
  }
}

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

  // The restored one may be older and narrower than the one that was lost, and
  // so may a newer request with its own 72 hours.
  if (open?.status === "applied") {
    return open.everything ? "already" : "manual";
  }
  if (open && !applies) return "already";

  let id = open?.id;

  if (!id) {
    const recorded = await recordRestriction(tx, tenantId, actor, {
      profileId,
      receivedAt: recordedAt,
      note: NOTE
    });

    if (!recorded.ok) throw new ReplayRefusal(recorded.refused);
    id = recorded.restriction.id;
  }

  if (applies) {
    const applied = await decideRestriction(tx, tenantId, actor, id, {
      decision: "apply",
      reason: NOTE,
      continues: {}
    });

    if (!applied.ok) throw new ReplayRefusal(applied.refused);
  }

  return "stopped";
}
