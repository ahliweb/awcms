/**
 * whatsapp-media-fetch.ts — `bun run whatsapp:media:fetch` (Issue #2359).
 *
 * Fetches the files people sent over WhatsApp that a module of the app asked
 * for, and hands them to it
 * (`src/modules/whatsapp-delivery/application/whatsapp-media-fetch.ts`). Run on
 * a schedule, never exposed over HTTP.
 *
 * Apart from `whatsapp:dispatch`, so that a slow file never holds up a message.
 * It logs in as the same database role and needs the same key ring
 * (`CHANNEL_SECRETS_ENCRYPTION_KEYS`): owner decision of 27 December 2026.
 *
 * Does nothing, and exits 0, unless `WHATSAPP_ENABLED` and
 * `WHATSAPP_MEDIA_FETCH_ENABLED` are both `"true"`.
 */
import { listModules } from "../src/modules";
import { installExtensionPointSource } from "../src/modules/_shared/extension-point-source";
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  createQueueHealthRecorder,
  formatQueueHealthLine
} from "../src/lib/observability/queue-health";
import { channelAccountPortAdapter } from "../src/modules/channel-accounts/application/channel-account-port-adapter";
import { channelSenderCredentialAdapter } from "../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { snapshotSecretDecryptCounts } from "../src/modules/channel-accounts/application/secret-store";
import { fetchWhatsappMedia } from "../src/modules/whatsapp-delivery/application/whatsapp-media-fetch";

// Composition root (ADR-0164): the receivers are declared in module descriptors.
installExtensionPointSource(listModules);

async function main() {
  const sql = getWorkerDatabaseClient();

  try {
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active'
    `) as { id: string }[];
    let failedTenants = 0;
    const result = await fetchWhatsappMedia(
      sql,
      tenants.map(({ id }) => id),
      {
        senders: channelAccountPortAdapter,
        credentials: channelSenderCredentialAdapter,
        onTenantError: async (_tenantId, error) => {
          failedTenants += 1;
          logScriptFailure("whatsapp:media:fetch tenant pass FAILED", error);
        }
      }
    );
    const queueHealth = createQueueHealthRecorder("whatsapp_media");

    for (const { id } of tenants) await queueHealth.observeTenant(sql, id);

    const queueSnapshot = queueHealth.flush();

    if (queueSnapshot !== null) {
      console.log(formatQueueHealthLine("whatsapp:media:fetch", queueSnapshot));
    }

    console.log(
      `whatsapp:media:fetch complete — tenants=${tenants.length} ` +
        Object.entries(result)
          .map(([name, count]) => `${name}=${count}`)
          .join(" ") +
        // As in `whatsapp:dispatch`: a count, never a value.
        ` senderCredentialDecrypts=${snapshotSecretDecryptCounts().reduce((sum, row) => sum + row.count, 0)}` +
        ` failedTenants=${failedTenants}`
    );
  } catch (error) {
    logScriptFailure("whatsapp:media:fetch FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
