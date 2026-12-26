/**
 * whatsapp-dispatch.ts — `bun run whatsapp:dispatch`.
 *
 * Issue #963 (ADR-0133). Internal worker entrypoint for the WhatsApp dispatcher
 * (`src/modules/whatsapp-delivery/application/whatsapp-dispatch.ts`) — run on a
 * schedule, never exposed over HTTP. Mirrors `scripts/push-dispatch.ts`:
 * iterates every `active` tenant and drains its due `awcms_whatsapp_messages`
 * backlog in batches, looping per tenant until a batch claims nothing or
 * `MAX_PASSES_PER_TENANT` is hit.
 *
 * No-op (claims nothing, exits 0) when `WHATSAPP_ENABLED` is not `"true"` — see
 * `dispatchWhatsappQueue`'s own early return — which is what makes it safe to
 * schedule on every deployment profile including offline/LAN.
 *
 * A pass that throws for one tenant is recorded as a `whatsapp.dispatch.failed`
 * event for THAT tenant and does not stop the other tenants.
 *
 * ## Composition root of the sender ports (Issue #1141)
 *
 * This script is the ONLY place the credential port is composed: it is what
 * hands `dispatchWhatsappQueue` the means to decrypt a tenant-owned sender's
 * credential (`CHANNEL_SECRETS_ENCRYPTION_KEYS`, granted to this job alone in
 * `scripts/jobs-env-allowlist.ts`). Without it every tenant-owned sender lane is
 * held (fail closed) and the deployment sender is unaffected. The key ring is
 * read in memory inside the dispatch call, for the claimed row's tenant, and a
 * decrypt count is printed in the summary line (telemetry only: it lives in
 * this process, so it bounds nothing against a compromised one; Issue #1233).
 */
import { installExtensionPointSource } from "../src/modules/_shared/extension-point-source";
import { listModules } from "../src/modules";
import { getWorkerDatabaseClient } from "../src/lib/database/client";
import { logScriptFailure } from "../src/lib/logging/error-log";
import {
  createQueueHealthRecorder,
  formatQueueHealthLine
} from "../src/lib/observability/queue-health";
import { channelAccountPortAdapter } from "../src/modules/channel-accounts/application/channel-account-port-adapter";
import { channelSenderCredentialAdapter } from "../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { snapshotSecretDecryptCounts } from "../src/modules/channel-accounts/application/secret-store";
import { dispatchWhatsappAttachments } from "../src/modules/whatsapp-delivery/application/whatsapp-attachment-run";
import {
  dispatchWhatsappQueue,
  recordWhatsappDispatchFailure,
  type DispatchWhatsappQueueResult
} from "../src/modules/whatsapp-delivery/application/whatsapp-dispatch";

const MAX_PASSES_PER_TENANT = 20;

type TenantRow = { id: string };

// Composition root (ADR-0164): this process renders or sends declared
// categories/templates, so it installs the descriptor source itself.
installExtensionPointSource(listModules);

async function main() {
  const sql = getWorkerDatabaseClient();
  // A consumer's templates (booking's reminders) are declared in its module
  // descriptor and loaded by the template registry on first lookup (ADR-0164):
  // nothing to import or register here.
  const correlationId = crypto.randomUUID();

  try {
    const tenants = (await sql`
      SELECT id FROM awcms_tenants WHERE status = 'active'
    `) as TenantRow[];

    let totalClaimed = 0;
    let totalSent = 0;
    let totalRetried = 0;
    let totalFailed = 0;
    let totalExpired = 0;
    let totalCancelled = 0;
    let totalSuppressed = 0;
    let totalHeld = 0;
    let failedTenants = 0;

    const addToTotals = (result: DispatchWhatsappQueueResult) => {
      totalClaimed += result.claimed;
      totalSent += result.sent;
      totalRetried += result.retried;
      totalFailed += result.failed;
      totalExpired += result.expired;
      totalCancelled += result.cancelled;
      totalSuppressed += result.recipientsSuppressed;
      totalHeld += result.held;
    };
    const reportTenantFailure = async (tenantId: string, error: unknown) => {
      failedTenants += 1;
      logScriptFailure("whatsapp:dispatch tenant pass FAILED", error);

      try {
        await recordWhatsappDispatchFailure(sql, tenantId, "dispatch_error");
      } catch (recordError) {
        logScriptFailure(
          "whatsapp:dispatch could not record the failure event",
          recordError
        );
      }
    };

    for (const tenant of tenants) {
      try {
        for (let pass = 0; pass < MAX_PASSES_PER_TENANT; pass += 1) {
          const result = await dispatchWhatsappQueue(sql, tenant.id, {
            correlationId,
            senders: channelAccountPortAdapter,
            credentials: channelSenderCredentialAdapter
          });

          addToTotals(result);

          if (result.claimed === 0) {
            break;
          }
        }
      } catch (error) {
        await reportTenantFailure(tenant.id, error);
      }
    }

    // Messages with a file, after the texts of every tenant (Issue #2342).
    await dispatchWhatsappAttachments(
      sql,
      tenants.map((tenant) => tenant.id),
      {
        correlationId,
        senders: channelAccountPortAdapter,
        credentials: channelSenderCredentialAdapter,
        onResult: addToTotals,
        onTenantError: reportTenantFailure
      }
    );

    // Issue #1412: after draining, what is LEFT is the outage signal — the
    // oldest overdue row and any expired claim lease, as gauges on the
    // existing metrics port. Observing never fails the dispatch.
    const queueHealth = createQueueHealthRecorder("whatsapp");

    for (const tenant of tenants) {
      await queueHealth.observeTenant(sql, tenant.id);
    }

    const queueSnapshot = queueHealth.flush();

    if (queueSnapshot !== null) {
      console.log(formatQueueHealthLine("whatsapp:dispatch", queueSnapshot));
    }

    console.log(
      `whatsapp:dispatch complete — correlationId=${correlationId} ` +
        `tenants=${tenants.length} claimed=${totalClaimed} sent=${totalSent} ` +
        `retried=${totalRetried} failed=${totalFailed} expired=${totalExpired} ` +
        `cancelled=${totalCancelled} recipientsSuppressed=${totalSuppressed} ` +
        `held=${totalHeld} ` +
        // A count per tenant and purpose, never a value: a compromised worker
        // enumerating credentials shows up as a rate nobody scheduled.
        `senderCredentialDecrypts=${snapshotSecretDecryptCounts().reduce((sum, row) => sum + row.count, 0)} ` +
        `failedTenants=${failedTenants}`
    );
  } catch (error) {
    logScriptFailure("whatsapp:dispatch FAILED", error);
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  await main();
}
