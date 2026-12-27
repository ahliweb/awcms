/**
 * Lifts the outbound hold of a restored database (Issue #2437, ADR-0204).
 *
 *   bun run outbound:release [--accept-open]
 *
 * Run with `DATABASE_URL` of the database owner, after `erasures:replay --apply`.
 * It cancels what was queued before the hold began, then removes the setting.
 * It refuses while the replay has not completed, and while the replay left
 * entries open unless `--accept-open` says they were checked.
 */
import {
  readOutboundHold,
  OUTBOUND_HOLD_SETTING
} from "../src/lib/database/outbound-hold";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { skipDeliveriesRecordedBefore } from "../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { cancelEmailQueuedBefore } from "../src/modules/email/application/email-dispatch";
import { recordAuditEvent } from "../src/modules/logging/application/audit-log";
import { cancelPushQueuedBefore } from "../src/modules/push-delivery/application/push-dispatch";
import { cancelSocialJobsQueuedBefore } from "../src/modules/social-publishing/application/social-publish-dispatch";
import { cancelTelegramQueuedBefore } from "../src/modules/telegram-delivery/application/telegram-dispatch";
import { cancelEngagementQueuedBefore } from "../src/modules/telegram-engagement/application/dispatch";
import { cancelWhatsappQueuedBefore } from "../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import { CONSUMERS_SKIPPED_AT_RELEASE } from "./lib/outbound-release-consumers";

const QUEUES = {
  email: cancelEmailQueuedBefore,
  push: cancelPushQueuedBefore,
  whatsapp: cancelWhatsappQueuedBefore,
  telegram: cancelTelegramQueuedBefore,
  telegramEngagement: cancelEngagementQueuedBefore,
  socialPublishing: cancelSocialJobsQueuedBefore,
  eventDeliveries: (tx: Bun.SQL, tenantId: string, before: Date) =>
    skipDeliveriesRecordedBefore(
      tx,
      tenantId,
      CONSUMERS_SKIPPED_AT_RELEASE,
      before
    )
};

async function main(argv: string[]): Promise<number> {
  const unknown = argv.filter((arg) => arg !== "--accept-open");

  if (unknown.length > 0) {
    console.error(`outbound:release: unknown argument: ${unknown[0]}`);
    return 1;
  }

  if (!process.env.DATABASE_URL) {
    console.error("outbound:release: DATABASE_URL is not set.");
    return 1;
  }

  const sql = new Bun.SQL(process.env.DATABASE_URL, { max: 2 });

  try {
    const hold = await sql.begin((tx) => readOutboundHold(tx));

    if (!hold.held) {
      console.log("outbound:release: there is no outbound hold.");
      return 0;
    }

    if (hold.since === null || hold.openErasures === null) {
      console.error(
        "outbound:release: refused. erasures:replay --apply has not completed for this restore."
      );
      return 1;
    }

    if (hold.openErasures > 0 && !argv.includes("--accept-open")) {
      console.error(
        `outbound:release: refused. The replay left ${hold.openErasures} entries open; check them, then pass --accept-open.`
      );
      return 1;
    }

    const tenants = (await sql`
      SELECT id FROM awcms_tenants ORDER BY id
    `) as { id: string }[];
    const totals: Record<string, number> = {};

    for (const tenant of tenants) {
      await withTenantOrThrow(sql, tenant.id, async (tx) => {
        const cancelled: Record<string, number> = {};

        for (const [name, cancel] of Object.entries(QUEUES)) {
          cancelled[name] = await cancel(tx, tenant.id, hold.since!);
          totals[name] = (totals[name] ?? 0) + cancelled[name];
        }

        await recordAuditEvent(tx, {
          tenantId: tenant.id,
          moduleKey: "data_lifecycle",
          action: "outbound.released",
          resourceType: "outbound_hold",
          severity: "warning",
          message: "The outbound hold of a restore was released.",
          attributes: {
            since: hold.since!.toISOString(),
            openErasures: hold.openErasures,
            cancelled
          }
        });
      });
    }

    // Last, so that a run that fails part way leaves the hold in place.
    const [current] = (await sql`
      SELECT quote_ident(current_database()) AS name
    `) as { name: string }[];
    await sql.unsafe(
      `ALTER DATABASE ${current!.name} RESET ${OUTBOUND_HOLD_SETTING}`
    );

    console.log(
      `outbound:release: released. Cancelled ${JSON.stringify(totals)}.`
    );
    return 0;
  } finally {
    await sql.close({ timeout: 1 });
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
