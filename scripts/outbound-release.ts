/**
 * Lifts the outbound hold of a restored database (Issue #2437, ADR-0204).
 *
 *   bun run outbound:release [--accept-open] [--actor=<tenant_code>:<tenant_user_id> ...]
 *   bun run outbound:release --without-replay --reason=<text> [--actor=...]
 *
 * Run with `DATABASE_URL` of the database owner, after `erasures:replay --apply`.
 * It cancels what was queued before the hold began, forgets that a notice
 * before an automatic erasure was queued when its mail is among them, then
 * removes the setting.
 * It refuses while the replay has not completed, and while the replay left
 * entries open unless `--accept-open` says they were checked.
 * `--without-replay` releases where the replay cannot be run at all; the reason
 * is audited, so it must not carry personal data.
 */
import { readOutboundHold } from "../src/lib/database/outbound-hold";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { skipDeliveriesRecordedBefore } from "../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { cancelBookingRemindersDueBefore } from "../src/modules/booking/application/booking-reminder-dispatch";
import { cancelEmailQueuedBefore } from "../src/modules/email/application/email-dispatch";
import { recordAuditEvent } from "../src/modules/logging/application/audit-log";
import { cancelPushQueuedBefore } from "../src/modules/push-delivery/application/push-dispatch";
import { cancelSocialJobsQueuedBefore } from "../src/modules/social-publishing/application/social-publish-dispatch";
import { cancelTelegramQueuedBefore } from "../src/modules/telegram-delivery/application/telegram-dispatch";
import { cancelEngagementQueuedBefore } from "../src/modules/telegram-engagement/application/dispatch";
import { cancelWhatsappQueuedBefore } from "../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import {
  mayWriteOutboundHold,
  missingGrantHint,
  removeOutboundHold,
  unreadableStartHint
} from "./lib/outbound-hold-owner";
import { CONSUMERS_SKIPPED_AT_RELEASE } from "./lib/outbound-release-consumers";

/**
 * A notice before an automatic erasure that reads `queued` counts as told
 * (`sql/1191` for a profile, `sql/1193` for an account; both are rows of the same
 * table). Where the release cancelled its mail, the record goes, so the next run
 * tells the person again and waits its 72 hours again. A queued notice after
 * keeps its record: the erasure happened, and the mail is not repeated.
 */
async function forgetCancelledErasureNotices(
  tx: Bun.SQL,
  tenantId: string,
  mailIds: readonly string[]
): Promise<number> {
  if (mailIds.length === 0) return 0;

  const ids = tx.array([...mailIds], "text");
  const rows = (await tx`
    DELETE FROM awcms_data_lifecycle_erasure_notices
    WHERE tenant_id = ${tenantId} AND after_recorded_at IS NULL
      AND before_message_id = ANY (${ids}::text[]::uuid[])
    RETURNING id
  `) as { id: string }[];
  // A row security policy that hides a row from DELETE removes nothing and
  // raises nothing, so look again. A failure here leaves the hold in place.
  const [left] = (await tx`
    SELECT count(*)::int AS count FROM awcms_data_lifecycle_erasure_notices
    WHERE tenant_id = ${tenantId} AND after_recorded_at IS NULL
      AND before_message_id = ANY (${ids}::text[]::uuid[])
  `) as { count: number }[];

  if (left!.count > 0) {
    throw new Error(
      "outbound:release: this role could not remove the record of a cancelled erasure notice."
    );
  }

  return rows.length;
}

const QUEUES = {
  bookingReminders: cancelBookingRemindersDueBefore,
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Args = {
  acceptOpen: boolean;
  withoutReplay: boolean;
  reason: string;
  actors: [string, string][];
};

/** The parsed arguments, or what is wrong with them. */
function parseArgs(argv: readonly string[]): Args | string {
  const args: Args = {
    acceptOpen: false,
    withoutReplay: false,
    reason: "",
    actors: []
  };

  for (const arg of argv) {
    if (arg === "--accept-open") {
      args.acceptOpen = true;
    } else if (arg === "--without-replay") {
      args.withoutReplay = true;
    } else if (arg.startsWith("--reason=")) {
      args.reason = arg.slice("--reason=".length).trim();
    } else if (arg.startsWith("--actor=")) {
      const [code, user, ...rest] = arg.slice("--actor=".length).split(":");

      if (!code || !user || !UUID.test(user) || rest.length > 0) {
        return "--actor takes <tenant_code>:<tenant_user_id>.";
      }
      args.actors.push([code, user]);
    } else {
      return `unknown argument: ${arg}`;
    }
  }

  if (args.withoutReplay !== (args.reason !== "")) {
    return "--without-replay and --reason=<text> go together.";
  }

  return args;
}

/** The actor of each tenant, or null when one of them is unknown. */
async function resolveActors(
  sql: Bun.SQL,
  actors: Args["actors"]
): Promise<Map<string, string> | null> {
  const byTenant = new Map<string, string>();

  for (const [code, user] of actors) {
    const [tenant] = (await sql`
      SELECT id FROM awcms_tenants WHERE tenant_code = ${code}
    `) as { id: string }[];

    if (!tenant || byTenant.has(tenant.id)) return null;

    const known = await withTenantOrThrow(sql, tenant.id, async (tx) => {
      const rows = await tx`
        SELECT 1 FROM awcms_tenant_users
        WHERE tenant_id = ${tenant.id} AND id = ${user}
      `;

      return rows.length === 1;
    });

    if (!known) return null;
    byTenant.set(tenant.id, user);
  }

  return byTenant;
}

function refuse(message: string): number {
  console.error(`outbound:release: ${message}`);
  return 1;
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);

  if (typeof args === "string") return refuse(args);
  if (!process.env.DATABASE_URL) return refuse("DATABASE_URL is not set.");

  const sql = new Bun.SQL(process.env.DATABASE_URL, { max: 2 });

  try {
    const hold = await sql.begin((tx) => readOutboundHold(tx));

    if (!hold.held) {
      console.log(
        "outbound:release: there is no outbound hold; nothing was cancelled."
      );
      return 0;
    }

    if (hold.since === null) {
      return refuse(`refused. ${await unreadableStartHint(sql)}`);
    }

    if (!(await mayWriteOutboundHold(sql))) {
      return refuse(
        `refused. This role may not lift the hold. ${await missingGrantHint(sql)}`
      );
    }

    if (!args.withoutReplay) {
      if (hold.openErasures === null) {
        return refuse(
          "refused. erasures:replay --apply has not completed for this restore."
        );
      }

      if (hold.openErasures > 0 && !args.acceptOpen) {
        return refuse(
          `refused. The replay left ${hold.openErasures} entries open; check them, then pass --accept-open.`
        );
      }
    }

    const actors = await resolveActors(sql, args.actors);

    if (!actors) {
      return refuse("refused. --actor names an unknown tenant or user.");
    }

    if (args.withoutReplay) {
      console.error(
        "outbound:release: WARNING: releasing without the replay. Erased people may be back in this database and may be contacted."
      );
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
        }

        const mailIds = await cancelEmailQueuedBefore(
          tx,
          tenant.id,
          hold.since!
        );
        cancelled.email = mailIds.length;
        cancelled.erasureNoticesForgotten = await forgetCancelledErasureNotices(
          tx,
          tenant.id,
          mailIds
        );

        for (const [name, count] of Object.entries(cancelled)) {
          totals[name] = (totals[name] ?? 0) + count;
        }

        await recordAuditEvent(tx, {
          tenantId: tenant.id,
          moduleKey: "data_lifecycle",
          action: "outbound.released",
          resourceType: "outbound_hold",
          actorTenantUserId: actors.get(tenant.id),
          severity: "warning",
          message: "The outbound hold of a restore was released.",
          attributes: {
            since: hold.since!.toISOString(),
            openErasures: hold.openErasures,
            ...(args.withoutReplay
              ? { withoutReplay: true, reason: args.reason }
              : {}),
            cancelled
          }
        });
      });
    }

    // Last, so that a run that fails part way leaves the hold in place.
    await removeOutboundHold(sql);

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
