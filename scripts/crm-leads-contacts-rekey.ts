/**
 * crm-leads-contacts-rekey.ts — `bun run crm-leads:contacts:rekey`.
 *
 * Issue #1683 (ADR-0153 section 5, ADR-0137 section 3, ADR-0182 section 9).
 * Operator-run key-rotation job: re-encrypts and re-hashes every live
 * `awcms_crm_lead_contact_points` row that is not under the ACTIVE (first) key
 * of `CRM_LEADS_ENCRYPTION_KEYS` (ciphertext) or `CRM_LEADS_HASH_KEYS` (keyed
 * hash), so an old key can be retired. Both rings must still contain the old
 * keys while it runs. See
 * `src/modules/crm-leads/application/contact-point-rekey.ts` for the contract.
 * Built on the shared job runner (advisory lock, timeout, SIGTERM/SIGINT-aware
 * cancellation, JSON telemetry), not exposed over HTTP, not on a timer.
 *
 * ## It runs as its own role, `awcms_crm_lead_rekey`
 *
 * Connected through `CRM_LEADS_REKEY_DATABASE_URL`, with NO fallback: the job
 * decrypts every contact value, so it holds neither the app nor the worker
 * login (the runner withholds them, `dedicatedRoleTargets`, and the job refuses
 * to start next to one). The role may rewrite only `value_encrypted` and
 * `value_hash` of a live row (sql/954).
 *
 * `--dry-run`: decrypts and checks every row that is due, counts what a real run
 * would rewrite, per kind of outcome, and writes nothing.
 *
 * Exit codes (the job runner's): 0 only when a real run left NO live row off the
 * active key of either ring and nothing needs a person (an operator retires an
 * old key on a green exit); non-zero ("partial") when a tenant failed or did not
 * finish, a row was lost to a race, an audit row could not be written, or when
 * rows could not be decrypted under the rings, whose stored hash does not match
 * their ciphertext, or that collide with another live copy of the same value on
 * the same lead. A dry run is green unless work is unfinished or needs a person.
 * Never prints key material, ciphertext, a hash or a contact value.
 */
import {
  assertConnectedAsCrmLeadRekeyRole,
  assertNoSharedLogins,
  getCrmLeadRekeyDatabaseClient
} from "../src/lib/database/crm-leads-rekey-client";
import {
  applyJobExitCode,
  formatJobOutcomeLine,
  isJobResultOk,
  parseJobCliArgs,
  printJobTelemetry,
  runJob,
  writeJobTelemetry,
  type JobHandlerResult
} from "../src/lib/jobs/job-runner";
import { logScriptFailure } from "../src/lib/logging/error-log";
import { log } from "../src/lib/logging/logger";
import {
  countContactPointKeyIds,
  mergeKeyIdCounts,
  recordContactPointRekeyAudit,
  rekeyContactPointsForTenant,
  rekeyRunStatus,
  rowsOffActiveKey
} from "../src/modules/crm-leads/application/contact-point-rekey";
import {
  resolveCrmLeadsRings,
  type CrmLeadsRings
} from "../src/modules/crm-leads/domain/crm-leads-config";
import { CRM_LEADS_MODULE_KEY } from "../src/modules/crm-leads/domain/crm-leads-constants";

/** The job's own connection, or `null` (logged, exit 1): never a broader fallback, and never unless the server says it is the rekey role. */
async function openRekeyConnection(): Promise<Bun.SQL | null> {
  try {
    assertNoSharedLogins();

    const connection = getCrmLeadRekeyDatabaseClient();

    await assertConnectedAsCrmLeadRekeyRole(connection);

    return connection;
  } catch (error) {
    logScriptFailure("crm-leads:contacts:rekey REFUSED", error);
    process.exitCode = 1;

    return null;
  }
}

function formatKeyIds(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );

  return entries.length === 0
    ? "none"
    : entries.map(([keyId, rows]) => `${keyId}=${rows}`).join(",");
}

async function main() {
  const resolved = resolveCrmLeadsRings();

  if (!resolved.ok) {
    console.error(
      `crm-leads:contacts:rekey REFUSED — ${resolved.reason} Set CRM_LEADS_ENCRYPTION_KEYS and CRM_LEADS_HASH_KEYS first.`
    );
    process.exitCode = 1;

    return;
  }

  const rings: CrmLeadsRings = resolved.rings;
  const sql = await openRekeyConnection();

  if (sql === null) return;

  const cliOptions = parseJobCliArgs(process.argv.slice(2));

  try {
    const result = await runJob(
      {
        name: "crm-leads:contacts:rekey",
        description:
          "Moves every live lead contact point onto the active key of both rings: re-encrypts the ciphertext under the first CRM_LEADS_ENCRYPTION_KEYS key and re-derives the keyed hash under the first CRM_LEADS_HASH_KEYS key, so an old key can be retired. Operator-run after a rotation; idempotent and resumable.",
        handler: async (ctx): Promise<JobHandlerResult> => {
          const tenants = (await sql`
            SELECT id FROM awcms_tenants ORDER BY id
          `) as { id: string }[];
          const failedTenants: string[] = [];
          const auditFailures: string[] = [];
          const unfinishedTenants: string[] = [];
          const encryptionKeyIds: Record<string, number> = {};
          const hashKeyIds: Record<string, number> = {};
          const totals = {
            converted: 0,
            undecryptable: 0,
            hashMismatch: 0,
            blockedDuplicates: 0,
            raced: 0
          };
          let tenantsChecked = 0;
          let aborted = false;

          for (const tenant of tenants) {
            if (ctx.signal.aborted) {
              aborted = true;
              break;
            }

            try {
              const outcome = await rekeyContactPointsForTenant(
                sql,
                tenant.id,
                rings,
                {
                  dryRun: ctx.dryRun,
                  signal: ctx.signal,
                  correlationId: ctx.correlationId
                }
              );
              const counts = await countContactPointKeyIds(sql, tenant.id);

              mergeKeyIdCounts(encryptionKeyIds, counts.encryption);
              mergeKeyIdCounts(hashKeyIds, counts.hash);

              // One audit row per tenant run that found something due (a dry
              // run writes nothing). Its own transaction, after the rewrites
              // committed: a failure is reported, never undone.
              if (!ctx.dryRun && outcome.scanned > 0) {
                try {
                  await recordContactPointRekeyAudit(
                    sql,
                    tenant.id,
                    {
                      rekeyed: outcome.converted,
                      undecryptable: outcome.undecryptable,
                      hashMismatch: outcome.hashMismatch,
                      blockedDuplicates: outcome.blockedDuplicates,
                      raced: outcome.raced,
                      offActiveEncryption: rowsOffActiveKey(
                        counts.encryption,
                        rings.encryption.keys[0]!.id
                      ),
                      offActiveHash: rowsOffActiveKey(
                        counts.hash,
                        rings.hash.keys[0]!.id
                      )
                    },
                    ctx.correlationId
                  );
                } catch (error) {
                  // tx-swallow-ok: `sql` here is the pooled job client, not a
                  // transaction; the audit insert ran in its own transaction,
                  // which has rolled back, and the rewrites it describes
                  // committed earlier.
                  auditFailures.push(tenant.id);
                  log("error", "crm_leads.contact_points.rekey_audit_failed", {
                    tenantId: tenant.id,
                    moduleKey: CRM_LEADS_MODULE_KEY,
                    errorClass:
                      error instanceof Error
                        ? error.constructor.name
                        : "unknown",
                    correlationId: ctx.correlationId
                  });
                }
              }

              totals.converted += outcome.converted;
              totals.undecryptable += outcome.undecryptable;
              totals.hashMismatch += outcome.hashMismatch;
              totals.blockedDuplicates += outcome.blockedDuplicates;
              totals.raced += outcome.raced;
              tenantsChecked += 1;

              if (!outcome.complete) unfinishedTenants.push(tenant.id);
            } catch (error) {
              // Class only: a message could carry a statement parameter.
              log("error", "crm_leads.contact_points.rekey_failed", {
                tenantId: tenant.id,
                moduleKey: CRM_LEADS_MODULE_KEY,
                errorClass:
                  error instanceof Error ? error.constructor.name : "unknown",
                correlationId: ctx.correlationId
              });
              failedTenants.push(tenant.id);
            }
          }

          const offActiveEncryption = rowsOffActiveKey(
            encryptionKeyIds,
            rings.encryption.keys[0]!.id
          );
          const offActiveHash = rowsOffActiveKey(
            hashKeyIds,
            rings.hash.keys[0]!.id
          );
          const needsAPerson =
            totals.undecryptable > 0 ||
            totals.hashMismatch > 0 ||
            totals.blockedDuplicates > 0;
          const status = rekeyRunStatus({
            dryRun: ctx.dryRun,
            failedTenants: failedTenants.length,
            unfinishedTenants: unfinishedTenants.length,
            auditFailures: auditFailures.length,
            aborted,
            totals,
            offActiveEncryption,
            offActiveHash
          });

          console.log(
            `crm-leads:contacts:rekey complete — correlationId=${ctx.correlationId} ` +
              `tenants=${tenantsChecked}/${tenants.length} ` +
              `${ctx.dryRun ? "wouldRekey" : "rekeyed"}=${totals.converted} ` +
              `undecryptable=${totals.undecryptable} hashMismatch=${totals.hashMismatch} ` +
              `blockedDuplicates=${totals.blockedDuplicates} raced=${totals.raced} ` +
              `failedTenants=${failedTenants.length} unfinishedTenants=${unfinishedTenants.length} ` +
              `liveRowsByEncryptionKey=${formatKeyIds(encryptionKeyIds)} ` +
              `liveRowsByHashKey=${formatKeyIds(hashKeyIds)}` +
              (ctx.dryRun ? " (dry-run: nothing was written)" : "")
          );

          return {
            status,
            itemCounts: {
              tenantsChecked,
              [ctx.dryRun ? "wouldRekey" : "rekeyed"]: totals.converted,
              undecryptable: totals.undecryptable,
              hashMismatch: totals.hashMismatch,
              blockedDuplicates: totals.blockedDuplicates,
              raced: totals.raced,
              failedTenants: failedTenants.length,
              unfinishedTenants: unfinishedTenants.length,
              auditFailures: auditFailures.length,
              liveRowsOffActiveEncryptionKey: offActiveEncryption,
              liveRowsOffActiveHashKey: offActiveHash
            },
            detail:
              failedTenants.length > 0
                ? `Tenant pass FAILED (error class logged, no message) for: ${failedTenants.join(", ")}`
                : unfinishedTenants.length > 0
                  ? `The batch bound stopped these tenants before they ran out of rows (run again): ${unfinishedTenants.join(", ")}`
                  : aborted
                    ? "Cancelled before every tenant was visited."
                    : needsAPerson
                      ? "Some rows were left untouched (undecryptable under the rings, a stored hash that does not match its ciphertext, or a duplicate live copy on one lead); an old key cannot be retired until a person has dealt with them."
                      : status === "partial"
                        ? auditFailures.length > 0
                          ? `The audit row could not be written for: ${auditFailures.join(", ")} (the rewrites committed)`
                          : "Live rows remain off the active key (a row changed under the job, or a batch lost a race): run it again; do not retire an old key until liveRowsOffActive* are 0."
                        : undefined
          };
        }
      },
      { sql, dryRun: cliOptions.dryRun }
    );

    printJobTelemetry(result);
    await writeJobTelemetry(result, cliOptions.jsonOutputPath);

    if (!isJobResultOk(result)) {
      console.error(formatJobOutcomeLine(result));
    }

    applyJobExitCode(result);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
