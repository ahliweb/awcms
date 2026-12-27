/**
 * Key rotation for `awcms_channel_secrets` (Issue #1140, ADR-0148 section 5,
 * pack section 6): "prepend a new key, run the re-encrypt job, retire the old
 * key when no row and no restorable backup needs it". Unlike a keyed hash,
 * ciphertext CAN be re-encrypted.
 *
 * Re-encrypts every secret whose envelope key id is not the ring's ACTIVE
 * (first) key. Idempotent (a converted row no longer matches), resumable
 * (progress is the data plus a keyset cursor), batched (one transaction per
 * batch), race-safe (`FOR UPDATE` plus a compare-and-swap on the exact old
 * ciphertext, so a concurrent revoke that deleted the row is never resurrected).
 * A row that cannot be decrypted under the ring is left untouched and counted.
 * The associated data (purpose, tenant, secret id) is unchanged, so only the key
 * id, IV and tag differ. Never logs or returns a value.
 *
 * Runs as `awcms_channel_secret_rekey` (`sql/1086`, Issue #2352), the role of
 * `channel-accounts:secrets:rekey` alone. A guard trigger bounds what it writes:
 * another key id that matches the envelope, and the next version.
 */
import type { KeyRing } from "../../../lib/security/field-encryption";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { safeErrorDetail } from "../../../lib/logging/error-sanitizer";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { ChannelSecretPurpose } from "../domain/channel-accounts-constants";
import {
  decryptChannelSecret,
  encryptChannelSecret
} from "../domain/channel-secret-crypto";

export const CHANNEL_SECRET_REKEY_DEFAULT_LIMIT = 200;
export const CHANNEL_SECRET_REKEY_DEFAULT_MAX_BATCHES = 1000;

export type RekeyChannelSecretsBatchResult = {
  convertedIds: string[];
  undecryptableIds: string[];
  complete: boolean;
  lastId: string | null;
};

/** Every secret of one tenant, counted once: `total` is the sum of the other four. */
export type ChannelSecretRekeyCounts = {
  total: number;
  rekeyed: number;
  alreadyActive: number;
  /** Still on another key, and not readable under the ring. */
  undecryptable: number;
  /** Still on another key although readable: run the job again. */
  remaining: number;
};

type SecretRow = {
  id: string;
  purpose: ChannelSecretPurpose;
  ciphertext: string;
};

export async function rekeyChannelSecretsBatch(
  sql: Bun.SQL,
  tenantId: string,
  ring: KeyRing,
  options: { afterId?: string | null; limit?: number } = {}
): Promise<RekeyChannelSecretsBatchResult> {
  const limit = options.limit ?? CHANNEL_SECRET_REKEY_DEFAULT_LIMIT;
  const afterId = options.afterId ?? null;
  const activeKeyId = ring.keys[0]!.id;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT id, purpose, ciphertext
        FROM awcms_channel_secrets
        WHERE tenant_id = ${tenantId}
          AND key_id <> ${activeKeyId}
          AND (${afterId}::uuid IS NULL OR id > ${afterId}::uuid)
        ORDER BY id
        LIMIT ${limit}
        FOR UPDATE
      `) as SecretRow[];

      const convertedIds: string[] = [];
      const undecryptableIds: string[] = [];

      for (const row of rows) {
        const context = {
          tenantId,
          secretId: row.id,
          purpose: row.purpose
        };
        let fresh: { ciphertext: string; keyId: string };

        try {
          fresh = encryptChannelSecret(
            decryptChannelSecret(row.ciphertext, context, ring),
            context,
            ring
          );
        } catch {
          undecryptableIds.push(row.id);
          continue;
        }

        const updated = (await tx`
          UPDATE awcms_channel_secrets
          SET ciphertext = ${fresh.ciphertext}, key_id = ${fresh.keyId},
              version = version + 1, rotated_at = now(), updated_at = now()
          WHERE tenant_id = ${tenantId} AND id = ${row.id}
            AND ciphertext = ${row.ciphertext}
          RETURNING id
        `) as { id: string }[];

        convertedIds.push(...updated.map((entry) => entry.id));
      }

      return {
        convertedIds,
        undecryptableIds,
        complete: rows.length < limit,
        lastId: rows.length > 0 ? rows[rows.length - 1]!.id : afterId
      };
    },
    { workClass: "maintenance" }
  );
}

/** One snapshot of the tenant, so a row that came or went during the run is counted as it is now. */
async function countAfterRekey(
  sql: Bun.SQL,
  tenantId: string,
  ring: KeyRing,
  converted: ReadonlySet<string>,
  undecryptable: ReadonlySet<string>
): Promise<ChannelSecretRekeyCounts> {
  const activeKeyId = ring.keys[0]!.id;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (
            WHERE key_id = ${activeKeyId}
              AND id = ANY(${tx.array([...converted], "uuid")})
          )::int AS rekeyed,
          count(*) FILTER (
            WHERE key_id = ${activeKeyId}
              AND NOT (id = ANY(${tx.array([...converted], "uuid")}))
          )::int AS already_active,
          count(*) FILTER (
            WHERE key_id <> ${activeKeyId}
              AND id = ANY(${tx.array([...undecryptable], "uuid")})
          )::int AS undecryptable,
          count(*) FILTER (
            WHERE key_id <> ${activeKeyId}
              AND NOT (id = ANY(${tx.array([...undecryptable], "uuid")}))
          )::int AS remaining
        FROM awcms_channel_secrets
        WHERE tenant_id = ${tenantId}
      `) as {
        total: number;
        rekeyed: number;
        already_active: number;
        undecryptable: number;
        remaining: number;
      }[];
      const row = rows[0]!;

      return {
        total: row.total,
        rekeyed: row.rekeyed,
        alreadyActive: row.already_active,
        undecryptable: row.undecryptable,
        remaining: row.remaining
      };
    },
    { workClass: "maintenance" }
  );
}

/** Counts the tenant, and writes one log line and one audit row when something was due. */
async function recordRekeyRun(
  sql: Bun.SQL,
  tenantId: string,
  ring: KeyRing,
  converted: ReadonlySet<string>,
  undecryptable: ReadonlySet<string>,
  correlationId: string | undefined
): Promise<ChannelSecretRekeyCounts> {
  const counts = await countAfterRekey(
    sql,
    tenantId,
    ring,
    converted,
    undecryptable
  );

  if (counts.rekeyed + counts.undecryptable + counts.remaining > 0) {
    log("info", "channel_accounts.secrets.rekeyed", {
      tenantId,
      moduleKey: "channel_accounts",
      ...counts,
      ...(correlationId ? { correlationId } : {})
    });

    // Its own transaction, after the batches committed. The policy of sql/1086
    // admits this action, this message and these five counters only.
    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) =>
        recordAuditEvent(tx, {
          tenantId,
          moduleKey: "channel_accounts",
          action: "secrets_rekey",
          resourceType: "channel_secrets",
          severity: "info",
          message: "Channel secret rekey of a tenant run.",
          attributes: { ...counts },
          ...(correlationId ? { correlationId } : {})
        }),
      { workClass: "maintenance" }
    );
  }

  return counts;
}

/**
 * Moves every secret of one tenant onto the active key. It walks the table again
 * until a pass converts nothing, so a row that another process wrote under the
 * old key behind the cursor is moved too. `maxBatches` bounds the whole run; what
 * it leaves is `remaining`. A tenant that had something due gets one audit row,
 * also when an error ends the run: the batches before it are committed. A killed
 * process writes none.
 */
export async function rekeyChannelSecretsForTenant(
  sql: Bun.SQL,
  tenantId: string,
  ring: KeyRing,
  options: { limit?: number; maxBatches?: number; correlationId?: string } = {}
): Promise<ChannelSecretRekeyCounts> {
  const maxBatches =
    options.maxBatches ?? CHANNEL_SECRET_REKEY_DEFAULT_MAX_BATCHES;
  const converted = new Set<string>();
  const undecryptable = new Set<string>();
  let afterId: string | null = null;
  let convertedInPass = 0;

  const record = () =>
    recordRekeyRun(
      sql,
      tenantId,
      ring,
      converted,
      undecryptable,
      options.correlationId
    );

  try {
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const result: RekeyChannelSecretsBatchResult =
        await rekeyChannelSecretsBatch(sql, tenantId, ring, {
          afterId,
          ...(options.limit === undefined ? {} : { limit: options.limit })
        });

      for (const id of result.convertedIds) converted.add(id);
      for (const id of result.undecryptableIds) undecryptable.add(id);

      convertedInPass += result.convertedIds.length;
      afterId = result.lastId;

      if (result.complete) {
        if (convertedInPass === 0) break;

        afterId = null;
        convertedInPass = 0;
      }
    }
  } catch (error) {
    // The error of the batch is the one to report, whatever happens here.
    await record().catch((auditError: unknown) => {
      log("error", "channel_accounts.secrets.rekey_audit_failed", {
        tenantId,
        moduleKey: "channel_accounts",
        error: safeErrorDetail(auditError)
      });
    });

    throw error;
  }

  return record();
}

/** Secrets per key id for one tenant (counts only), for `security:readiness` and the rotation runbook. */
export async function countChannelSecretsByKeyId(
  sql: Bun.SQL,
  tenantId: string
): Promise<Record<string, number>> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT key_id, count(*)::int AS rows
        FROM awcms_channel_secrets
        WHERE tenant_id = ${tenantId}
        GROUP BY key_id
      `) as { key_id: string; rows: number }[];

      return Object.fromEntries(rows.map((row) => [row.key_id, row.rows]));
    },
    { workClass: "maintenance" }
  );
}
