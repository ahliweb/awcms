/**
 * channel-accounts-secrets-rekey.ts — `bun run channel-accounts:secrets:rekey`.
 *
 * Issue #1140 / ADR-0148 section 5. Manual key-rotation job: re-encrypts every
 * `awcms_channel_secrets` row whose envelope key id is not the ACTIVE (first)
 * key of `CHANNEL_SECRETS_ENCRYPTION_KEYS`, so an old key can be retired. The
 * ring must still contain the old key. See
 * `src/modules/channel-accounts/application/secret-rekey.ts` for the contract.
 *
 * ## It runs as its own role, `awcms_channel_secret_rekey` (Issue #2352)
 *
 * Connected through `CHANNEL_SECRETS_REKEY_DATABASE_URL`, with NO fallback: the
 * job opens every channel credential, so it holds neither the app nor the worker
 * login (the runner withholds them, and the job refuses to start beside one). The
 * role may move a row to another key and nothing else (sql/1086).
 *
 * Exits 1 when it refuses to start (no valid ring, no login of its own, a shared
 * login, another role) or fails, 2 when a tenant still has readable rows on an
 * old key, 3 when rows could not be decrypted under the ring. The summary counts
 * every secret of every tenant once: `total` is the sum of the other four. Never
 * prints key material, ciphertext or a credential.
 */
import {
  assertConnectedAsChannelSecretRekeyRole,
  assertNoSharedLogins,
  getChannelSecretRekeyDatabaseClient
} from "../src/lib/database/channel-secrets-rekey-client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  rekeyChannelSecretsForTenant,
  type ChannelSecretRekeyCounts
} from "../src/modules/channel-accounts/application/secret-rekey";
import { resolveChannelSecretsRing } from "../src/modules/channel-accounts/domain/channel-accounts-config";

/** The job's own connection, or `null` (logged, exit 1): never a broader fallback. */
async function openRekeyConnection(): Promise<Bun.SQL | null> {
  try {
    assertNoSharedLogins();

    const connection = getChannelSecretRekeyDatabaseClient();

    await assertConnectedAsChannelSecretRekeyRole(connection);

    return connection;
  } catch (error) {
    logScriptFailure("channel-accounts:secrets:rekey REFUSED", error);
    process.exitCode = 1;

    return null;
  }
}

async function main() {
  const ring = resolveChannelSecretsRing(process.env);

  if (!ring.ok) {
    console.error(
      `channel-accounts:secrets:rekey REFUSED — ${ring.reason} Set CHANNEL_SECRETS_ENCRYPTION_KEYS first.`
    );
    process.exitCode = 1;

    return;
  }

  const sql = await openRekeyConnection();

  if (sql === null) return;

  const correlationId = crypto.randomUUID();

  try {
    const tenants = (await sql`
      SELECT id FROM awcms_tenants ORDER BY id
    `) as { id: string }[];
    const totals: ChannelSecretRekeyCounts = {
      total: 0,
      rekeyed: 0,
      alreadyActive: 0,
      undecryptable: 0,
      remaining: 0
    };
    let incomplete = 0;

    for (const tenant of tenants) {
      const counts = await rekeyChannelSecretsForTenant(sql, tenant.id, ring, {
        correlationId
      });

      totals.total += counts.total;
      totals.rekeyed += counts.rekeyed;
      totals.alreadyActive += counts.alreadyActive;
      totals.undecryptable += counts.undecryptable;
      totals.remaining += counts.remaining;

      if (counts.remaining > 0) incomplete += 1;
    }

    console.log(
      `channel-accounts:secrets:rekey complete — correlationId=${correlationId} ` +
        `tenants=${tenants.length} total=${totals.total} rekeyed=${totals.rekeyed} ` +
        `alreadyActive=${totals.alreadyActive} undecryptable=${totals.undecryptable} ` +
        `remaining=${totals.remaining} incompleteTenants=${incomplete}`
    );

    if (incomplete > 0) {
      process.exitCode = 2;
    } else if (totals.undecryptable > 0) {
      process.exitCode = 3;
    }
  } catch (error) {
    logScriptFailure("channel-accounts:secrets:rekey FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
