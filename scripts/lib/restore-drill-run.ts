/**
 * One dump -> restore -> verify cycle of the restore drill (Issue #968), shared
 * by the CLI (`scripts/restore-drill.ts`, two clusters) and the integration
 * test (`tests/integration/restore-drill.integration.test.ts`, which tampers
 * with the restored database afterwards).
 */
import { stat } from "node:fs/promises";

import { replayErasures } from "../../src/lib/retention/erasure-replay";
import {
  collectCatalogFacts,
  collectSequences,
  collectTableDigests,
  dumpDatabase,
  provisionRoles,
  restoreDatabase,
  type ConnectionParts,
  type Sql
} from "./restore-drill";
import {
  countWitness,
  writeAfterSnapshot,
  type SeededDrill
} from "./restore-drill-seed";
import { verifyRestore, type RestoreWitness } from "./restore-drill-verify";
import type { DrillCheck } from "./restore-drill";

export type CycleInput = {
  source: ConnectionParts;
  /** Superuser on the source CLUSTER (roles are read from it). */
  sourceRoot: Sql;
  /** Superuser on the source DATABASE. */
  sourceAdmin: Sql;
  /** Login as `awcms_app` on the source database. */
  sourceApp: Sql;
  /** A dedicated single connection that holds the snapshot transaction open. */
  snapshotConnection: Sql;
  seeded: SeededDrill;
  target: ConnectionParts;
  /** Superuser on the target CLUSTER. */
  targetRoot: Sql;
  /** Sets the runtime roles' passwords on the target (what a deployment does with a real secret). */
  activateTargetRoles: () => Promise<void>;
  openTargetAdmin: () => Sql;
  openTargetApp: () => Sql;
  dumpFile: string;
  /** Reservations to commit after the snapshot. */
  postSnapshotWrites?: number;
};

export type CycleResult = {
  witness: RestoreWitness;
  phasesMs: Record<string, number>;
  dumpBytes: number;
  checks: DrillCheck[];
  targetAdmin: Sql;
  targetApp: Sql;
};

async function timed<T>(
  phases: Record<string, number>,
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  const started = performance.now();

  try {
    return await fn();
  } finally {
    phases[name] = Math.round(performance.now() - started);
  }
}

/**
 * An erasure the source records after the dump, repeated on the restore as
 * `awcms_app`. A dry run: the whole erasure executes and is rolled back, so it
 * proves the restored roles and grants can run it and leaves the restore as is.
 */
async function checkErasureReplay(
  targetApp: Sql,
  seeded: SeededDrill,
  backupTakenAt: Date
): Promise<DrillCheck> {
  const tenant = seeded.tenants[0]!;
  const report = await replayErasures({
    sql: targetApp,
    relist: null,
    backupTakenAt,
    actors: new Map([[tenant.tenantId, tenant.actorId]]),
    entries: [
      {
        line: 1,
        tenantId: tenant.tenantId,
        kind: "subject_request",
        id: crypto.randomUUID(),
        scope: "full",
        subjectTenantUserId: tenant.subjectId,
        recipientHashes: null,
        executedAt: new Date().toISOString().replace("Z", "000Z")
      }
    ]
  });
  const counts = JSON.stringify(report.counts.subject_request);

  return {
    id: "erasure_replay",
    ok: report.counts.subject_request.erased === 1,
    detail: `a data subject erasure made after the dump, dry run on the restore: ${[
      counts,
      ...report.notes
    ].join("; ")}`
  };
}

export async function runCycle(input: CycleInput): Promise<CycleResult> {
  const phasesMs: Record<string, number> = {};
  const witness: RestoreWitness = {
    digests: {},
    sequences: {},
    facts: await collectCatalogFacts(input.sourceAdmin),
    tenants: await countWitness(input.sourceApp, input.seeded.tenants),
    postSnapshotReservationIds: []
  };

  const backupTakenAt = new Date();

  // The snapshot transaction stays open while the writes land and the dump runs.
  await input.snapshotConnection.begin(async (tx) => {
    await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");

    const exported = (await tx.unsafe("SELECT pg_export_snapshot() AS id")) as {
      id: string;
    }[];

    witness.digests = await collectTableDigests(tx as unknown as Sql);
    witness.sequences = await collectSequences(tx as unknown as Sql);

    const after = await writeAfterSnapshot(
      input.sourceApp,
      input.seeded.tenants[0]!,
      input.postSnapshotWrites ?? 3
    );

    witness.postSnapshotReservationIds = after.reservationIds;

    await timed(phasesMs, "dumpMs", () =>
      dumpDatabase(input.source, input.dumpFile, exported[0]!.id)
    );
  });

  const dumpBytes = (await stat(input.dumpFile)).size;

  await timed(phasesMs, "provisionRolesMs", async () => {
    await provisionRoles(input.sourceRoot, input.targetRoot);
    await input.activateTargetRoles();
  });
  await timed(phasesMs, "restoreMs", () =>
    restoreDatabase(input.target, input.dumpFile)
  );

  const targetAdmin = input.openTargetAdmin();
  const targetApp = input.openTargetApp();
  const checks = await timed(phasesMs, "verifyMs", async () => [
    ...(await verifyRestore(targetAdmin, targetApp, witness)),
    await checkErasureReplay(targetApp, input.seeded, backupTakenAt)
  ]);

  return { witness, phasesMs, dumpBytes, checks, targetAdmin, targetApp };
}
