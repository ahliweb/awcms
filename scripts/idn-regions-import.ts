/**
 * idn-regions-import.ts — `bun run idn-regions:import`.
 *
 * ADR-0046 §5 — imports the vendored Indonesia administrative region dump
 * (`data/idn-admin-regions/upstream/cahyadsn-wilayah/db/wilayah.sql`) as a NEW
 * dataset version. Runs as the least-privilege `awcms_worker` role (grants in
 * `sql/080`), reads a repo file, and touches no network — safe on an
 * offline/LAN deployment.
 *
 * ```bash
 * bun run idn-regions:import             # dry run: parse, validate, report, write nothing
 * bun run idn-regions:import --commit    # write one new dataset version
 * ```
 *
 * ## Dry run is the default, and it is not a different code path
 *
 * `--commit` runs the same plan the dry run printed, then writes it. There is no
 * faster, looser validation path that could disagree with the real one.
 *
 * A dump that fails validation writes no region. With `--commit` it leaves a
 * `rejected` dataset row with the reasons, so the console can show the attempt
 * (Issue #768).
 *
 * ## The import never activates what it imports
 *
 * A new dataset lands `validated`. Deciding which version the platform SERVES is
 * a separate operator job (`bun run idn-regions:activate`), because it changes
 * what every address form in the product returns — for EVERY tenant at once —
 * and someone has to own that. ADR-0052 moved it off HTTP: a global action has
 * no tenant subject for an ABAC guard to evaluate, which is the same reason this
 * import is a job (ADR-0046 §5).
 *
 * NOT tenant-scoped: this is global reference data, so the write runs on a plain
 * transaction rather than `withTenant` — there is no tenant to scope it to (and
 * the tables have no `tenant_id` for RLS to key on).
 */
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  commitDatasetImport,
  planDatasetImport,
  recordRejectedImport,
  type DatasetImportPlan
} from "../src/modules/idn-admin-regions/application/dataset-import";

function formatCounts(counts: Record<string, number>): string {
  return (["province", "regency", "district", "village"] as const)
    .map((type) => `${type}=${counts[type] ?? 0}`)
    .join(" ");
}

const DATABASE_STEPS = {
  plan: () => planDatasetImport({}),
  commit: (plan: DatasetImportPlan) =>
    getWorkerDatabaseClient().begin((tx) =>
      commitDatasetImport(tx as Bun.TransactionSQL, plan)
    ),
  // Its own statement, outside any transaction (see `recordRejectedImport`).
  reject: (plan: DatasetImportPlan) =>
    recordRejectedImport(getWorkerDatabaseClient(), plan)
};

export async function main(
  argv: readonly string[],
  steps: typeof DATABASE_STEPS = DATABASE_STEPS
): Promise<void> {
  const commit = argv.includes("--commit");

  const plan = await steps.plan();

  console.log(`source        : ${plan.sourceFile}`);
  console.log(`upstream commit: ${plan.sourceCommitSha}`);
  console.log(`file sha256   : ${plan.sourceFileSha256}`);
  console.log(`decree        : ${plan.decreeReference}`);
  console.log(`dataset code  : ${plan.datasetCode}`);
  console.log(
    `rows          : ${plan.rowCount} (${formatCounts(plan.countsByType)})`
  );

  if (plan.errors.length > 0) {
    console.error(
      `idn-regions:import FAILED — ${plan.errors.length} problem(s):`
    );
    for (const problem of plan.errors) console.error(`  - ${problem}`);
    process.exitCode = 1;

    if (commit) {
      try {
        const rejected = await steps.reject(plan);

        console.error(
          `recorded as rejected dataset ${rejected.datasetCode} (${rejected.datasetId}); no region was written.`
        );
      } catch (error) {
        logScriptFailure("idn-regions:import", error);
      }
    }

    return;
  }

  if (!commit) {
    console.log(
      "dry run OK — nothing written. Re-run with --commit to import this dataset (it will land as `validated`, not active)."
    );
    return;
  }

  try {
    const result = await steps.commit(plan);

    console.log(
      `imported dataset ${result.datasetCode} (${result.datasetId}) with ${result.rowCount} regions — status ${result.status}.`
    );
    console.log(
      "Activate it explicitly (`bun run idn-regions:activate -- --dataset <code> --commit`) — importing never changes which dataset is served."
    );
  } catch (error) {
    // A second import of identical bytes collides on the deterministic dataset
    // code. That is the intended outcome, not a failure worth a stack trace:
    // the dataset is already there.
    if (
      error instanceof Error &&
      /awcms_idn_region_datasets_dataset_code_key/.test(error.message)
    ) {
      console.log(
        `dataset ${plan.datasetCode} is already imported — nothing to do (re-importing identical bytes is a no-op by design).`
      );
      return;
    }

    logScriptFailure("idn-regions:import", error);
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
