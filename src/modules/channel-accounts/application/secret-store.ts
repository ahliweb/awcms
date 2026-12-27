/**
 * `SecretStorePort` and its first adapter, the application key ring
 * (Issue #1140, ADR-0148 section 5, pack section 6).
 *
 * ## The port, and why it is shaped this way
 *
 * Callers hold an OPAQUE REFERENCE (`secretId`), never a value. The port has
 * exactly one method that returns plaintext, {@link SecretStorePort.resolve}, and
 * it is for the dispatcher and provider adapters of LATER issues, inside the
 * call that needs the credential, for the claimed row's tenant, in memory. No
 * route in `src/pages` imports it (`tests/channel-accounts-secret-handling.test.ts`
 * holds that), so no API response, log line, event, audit row or job payload can
 * be built from a decrypted value by accident.
 *
 * A KMS or vault adapter replaces {@link createKeyRingSecretStore} without
 * changing a caller: the stored reference is the same uuid, and the seam
 * `resolveKeyRing()` already provides is the only thing that changes.
 *
 * ## The web process reads one kind of value
 *
 * It checks the signature of inbound webhooks, so it opens
 * `webhook_signing_secret` and nothing else. {@link webhookSecretStore} does that
 * through the function of `sql/1085` instead of the table (Issue #2352); the jobs
 * that open the other kinds log in as their own role and use
 * {@link defaultSecretStore}.
 *
 * ## Fail closed
 *
 * No ring means no write and no read: `KEY_RING_UNAVAILABLE`, never a plaintext
 * fallback, never a default key. A ciphertext that does not authenticate (wrong
 * tenant, wrong row, wrong purpose, a retired key) is `DECRYPT_FAILED`; the error
 * carries a fixed message and never the value or key material.
 *
 * ## Decrypt telemetry (T11)
 *
 * Every resolution is counted per tenant and purpose in process. The counter is
 * the signal a dispatcher run compares against its own expectation; a compromised
 * worker enumerating credentials shows up as a rate nobody scheduled.
 */
import type {
  KeyRing,
  KeyRingResult
} from "../../../lib/security/field-encryption";
import { log } from "../../../lib/logging/logger";
import {
  decryptChannelSecret,
  encryptChannelSecret,
  type ChannelSecretContext
} from "../domain/channel-secret-crypto";
import type { ChannelSecretPurpose } from "../domain/channel-accounts-constants";
import { resolveChannelSecretsRing } from "../domain/channel-accounts-config";
import { SecretStoreError } from "./secret-store-error";

export type SecretRef = { secretId: string; version: number; keyId: string };

export {
  SecretStoreError,
  type SecretStoreErrorCode
} from "./secret-store-error";

export interface SecretStorePort {
  /** Stores a NEW credential and returns its reference. */
  put(
    tx: Bun.SQL,
    input: {
      tenantId: string;
      purpose: ChannelSecretPurpose;
      plaintext: string;
      createdBy: string | null;
    }
  ): Promise<SecretRef>;

  /** Overwrites an existing credential in place (same reference, version + 1). Returns `null` for an unknown reference. There is no "show". */
  replace(
    tx: Bun.SQL,
    input: {
      tenantId: string;
      secretId: string;
      purpose: ChannelSecretPurpose;
      plaintext: string;
    }
  ): Promise<SecretRef | null>;

  /**
   * Decrypts. FOR DISPATCHERS AND PROVIDER ADAPTERS ONLY, inside the call that
   * needs it. Throws {@link SecretStoreError}.
   */
  resolve(
    tx: Bun.SQL,
    input: {
      tenantId: string;
      secretId: string;
      purpose: ChannelSecretPurpose;
    }
  ): Promise<string>;

  /** Hard-deletes the ciphertext. The caller must already have cleared every reference to it. */
  remove(tx: Bun.SQL, tenantId: string, secretId: string): Promise<void>;
}

/** The read half of the port, for a caller that stores nothing. */
export type SecretResolver = Pick<SecretStorePort, "resolve">;

// ---------------------------------------------------------------------------
// Decrypt telemetry
// ---------------------------------------------------------------------------

const decryptCounts = new Map<string, number>();

function countDecrypt(tenantId: string, purpose: string): void {
  const key = `${tenantId}|${purpose}`;

  decryptCounts.set(key, (decryptCounts.get(key) ?? 0) + 1);
}

/** Counts of successful `resolve` calls since the last reset, per tenant and purpose. Counts only; never a value. */
export function snapshotSecretDecryptCounts(): {
  tenantId: string;
  purpose: string;
  count: number;
}[] {
  return [...decryptCounts.entries()].map(([key, count]) => {
    const [tenantId, purpose] = key.split("|") as [string, string];

    return { tenantId, purpose, count };
  });
}

export function resetSecretDecryptCounts(): void {
  decryptCounts.clear();
}

// ---------------------------------------------------------------------------
// The application key-ring adapter
// ---------------------------------------------------------------------------

function requireRing(ringProvider: () => KeyRingResult): KeyRing {
  const ring = ringProvider();

  if (!ring.ok) throw new SecretStoreError("KEY_RING_UNAVAILABLE");

  return ring;
}

/** Decrypts what a store read, and counts it. */
function openCiphertext(
  ciphertext: string,
  context: ChannelSecretContext,
  ring: KeyRing
): string {
  let plaintext: string;

  try {
    plaintext = decryptChannelSecret(ciphertext, context, ring);
  } catch {
    throw new SecretStoreError("DECRYPT_FAILED");
  }

  countDecrypt(context.tenantId, context.purpose);

  return plaintext;
}

export function createKeyRingSecretStore(
  ringProvider: () => KeyRingResult
): SecretStorePort {
  return {
    async put(tx, input) {
      const ring = requireRing(ringProvider);
      // The id is chosen BEFORE encrypting because the associated data binds the
      // ciphertext to its own row.
      const secretId = crypto.randomUUID();
      const { ciphertext, keyId } = encryptChannelSecret(
        input.plaintext,
        {
          tenantId: input.tenantId,
          secretId,
          purpose: input.purpose
        },
        ring
      );

      await tx`
        INSERT INTO awcms_channel_secrets
          (id, tenant_id, purpose, ciphertext, key_id, created_by)
        VALUES (${secretId}, ${input.tenantId}, ${input.purpose},
                ${ciphertext}, ${keyId}, ${input.createdBy})
      `;

      return { secretId, version: 1, keyId };
    },

    async replace(tx, input) {
      const ring = requireRing(ringProvider);
      const { ciphertext, keyId } = encryptChannelSecret(
        input.plaintext,
        {
          tenantId: input.tenantId,
          secretId: input.secretId,
          purpose: input.purpose
        },
        ring
      );
      const rows = (await tx`
        UPDATE awcms_channel_secrets
        SET ciphertext = ${ciphertext}, key_id = ${keyId},
            version = version + 1, rotated_at = now(), updated_at = now()
        WHERE tenant_id = ${input.tenantId} AND id = ${input.secretId}
          AND purpose = ${input.purpose}
        RETURNING version
      `) as { version: number }[];

      return rows.length === 0
        ? null
        : { secretId: input.secretId, version: rows[0]!.version, keyId };
    },

    async resolve(tx, input) {
      const ring = requireRing(ringProvider);
      const rows = (await tx`
        SELECT ciphertext FROM awcms_channel_secrets
        WHERE tenant_id = ${input.tenantId} AND id = ${input.secretId}
          AND purpose = ${input.purpose}
      `) as { ciphertext: string }[];

      if (rows.length === 0) throw new SecretStoreError("SECRET_NOT_FOUND");

      return openCiphertext(rows[0]!.ciphertext, input, ring);
    },

    async remove(tx, tenantId, secretId) {
      await tx`
        DELETE FROM awcms_channel_secrets
        WHERE tenant_id = ${tenantId} AND id = ${secretId}
      `;
    }
  };
}

const UNDEFINED_FUNCTION = "42883";

let missingFunctionReported = false;

/** Test-only: the next missing function is reported again. */
export function resetMissingFunctionWarningForTests(): void {
  missingFunctionReported = false;
}

/**
 * The ciphertext of one webhook secret, through the function of `sql/1085`.
 *
 * THIS RELEASE ONLY (Issue #2352): new code may run for a moment on a database
 * that has not been migrated yet, and refusing every webhook until then would
 * lose deliveries. So a missing function, and nothing else, falls back to the
 * table read of the release before, for the same purpose. The savepoint keeps
 * the caller's transaction usable. The release that narrows the grant of
 * `awcms_app` removes the fallback, the savepoint and the warning.
 */
async function readWebhookCiphertext(
  tx: Bun.SQL,
  tenantId: string,
  secretId: string
): Promise<string | null> {
  // The tenant setting lasts for one transaction, so a handle that can read a
  // secret at all is one.
  const trx = tx as Bun.TransactionSQL;

  try {
    const rows = (await trx.savepoint(
      (sp) => sp`
        SELECT awcms_channel_webhook_secret_ciphertext(
          ${tenantId}::uuid, ${secretId}::uuid) AS ciphertext
      `
    )) as { ciphertext: string | null }[];

    return rows[0]?.ciphertext ?? null;
  } catch (error) {
    if (
      String((error as { errno?: unknown } | null)?.errno) !==
      UNDEFINED_FUNCTION
    ) {
      throw error;
    }
  }

  if (!missingFunctionReported) {
    missingFunctionReported = true;
    log("warning", "channel_accounts.webhook_secret_function_missing", {
      moduleKey: "channel_accounts",
      hint: "sql/1085 is not applied; run the migrations before the new code"
    });
  }

  const rows = (await tx`
    SELECT ciphertext FROM awcms_channel_secrets
    WHERE tenant_id = ${tenantId} AND id = ${secretId}
      AND purpose = ${"webhook_signing_secret"}
  `) as { ciphertext: string }[];

  return rows[0]?.ciphertext ?? null;
}

/**
 * Opens webhook signing secrets, for the web process (Issue #2352): the function
 * of `sql/1085` answers a webhook secret of the transaction tenant and NULL for
 * everything else. A request for another purpose is refused here without a
 * query. The table is read only while that function is missing
 * ({@link readWebhookCiphertext}).
 */
export function createWebhookSecretStore(
  ringProvider: () => KeyRingResult
): SecretResolver {
  return {
    async resolve(tx, input) {
      const ring = requireRing(ringProvider);

      if (input.purpose !== "webhook_signing_secret") {
        throw new SecretStoreError("SECRET_NOT_FOUND");
      }

      const ciphertext = await readWebhookCiphertext(
        tx,
        input.tenantId,
        input.secretId
      );

      if (ciphertext === null) throw new SecretStoreError("SECRET_NOT_FOUND");

      return openCiphertext(ciphertext, input, ring);
    }
  };
}

/** What the webhook endpoints use; the ring is re-read on every call, as below. */
export const webhookSecretStore: SecretResolver = createWebhookSecretStore(() =>
  resolveChannelSecretsRing()
);

/**
 * The store routes and jobs use: the application key ring from
 * `CHANNEL_SECRETS_ENCRYPTION_KEYS`, re-read on every call so a rotated
 * environment takes effect without a restart of long-lived code.
 */
export const defaultSecretStore: SecretStorePort = createKeyRingSecretStore(
  () => resolveChannelSecretsRing()
);
