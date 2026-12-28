/**
 * `channel-accounts:authorization-notice` (Issue #2358, ADR-0205): one email per
 * conversation grant that ended, to the people responsible for the account.
 *
 * Without it a person finds out from customers who get no answer. The screen
 * shows the same fact; this reaches somebody who is not looking at it.
 *
 * ## Once per grant
 *
 * The stamp `ended_notice_at` is written in the transaction that queues the
 * email, on a row this run locked, so two runs at the same time queue one. A
 * grant that ends is replaced by a new row when the person authorizes again, so
 * the next incident is told again.
 *
 * ## When nothing can be queued
 *
 * No template, a suppressed address or nobody active: the grant stays due and is
 * tried again for {@link NOTICE_WINDOW_DAYS} days, and the run reports it as
 * `undelivered`. After that the screen is the only place that says it.
 *
 * It runs as `awcms_worker` on column grants (sql/1111): it reads no token, calls
 * no provider and can write nothing but the stamp.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { fetchActiveTenants } from "../../../lib/jobs/batching";
import { log } from "../../../lib/logging/logger";
import type { WorkflowNotificationPort } from "../../_shared/ports/workflow-notification-port";
import { isChannelAccountsEnabled } from "../domain/channel-accounts-config";

export const AUTHORIZATION_ENDED_TEMPLATE_KEY = "channel.authorization_ended";
export const NOTICE_WINDOW_DAYS = 7;
/** Per tenant and run; the next run continues. */
export const NOTICE_BATCH = 100;

/** Brand names, the same in every language. */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  facebook: "Facebook",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube"
};

export type AuthorizationNoticeSummary = {
  inert: boolean;
  aborted: boolean;
  tenantsChecked: number;
  tenantsErrored: number;
  /** Grants that ended and nobody was told about yet. */
  due: number;
  notified: number;
  /** Due, but no email could be queued; tried again by the next run. */
  undelivered: number;
};

type DueGrant = {
  id: string;
  provider: string;
  connected_by: string | null;
  account_id: string;
  display_name: string;
};

/** The next grant that is due, locked for this transaction. */
async function nextDue(
  tx: Bun.SQL,
  tenantId: string,
  seen: readonly string[]
): Promise<DueGrant | null> {
  const rows = (await tx`
    SELECT c.id, c.provider, c.connected_by,
           a.id AS account_id, a.display_name
    FROM awcms_channel_provider_connections AS c
    JOIN LATERAL (
      SELECT x.id, x.display_name
      FROM awcms_channel_accounts AS x
      WHERE x.tenant_id = c.tenant_id AND x.connection_id = c.id
        AND x.deleted_at IS NULL AND x.status <> 'revoked'
      ORDER BY x.id
      LIMIT 1
    ) AS a ON true
    WHERE c.tenant_id = ${tenantId}
      AND c.purpose = 'conversation'
      AND c.grant_state = 'expired'
      AND c.ended_notice_at IS NULL
      AND c.updated_at > now() - ${NOTICE_WINDOW_DAYS}::int * interval '1 day'
      AND c.id <> ALL(${tx.array([...seen], "uuid")})
    ORDER BY c.id
    LIMIT 1
    FOR UPDATE OF c SKIP LOCKED
  `) as DueGrant[];

  return rows[0] ?? null;
}

/** Tells the owners of the account, else the person who connected it. */
async function tell(
  tx: Bun.SQL,
  notifier: WorkflowNotificationPort,
  tenantId: string,
  grant: DueGrant,
  correlationId: string
): Promise<boolean> {
  const owners = (await tx`
    SELECT tenant_user_id FROM awcms_channel_account_assignments
    WHERE tenant_id = ${tenantId} AND account_id = ${grant.account_id}
      AND kind = 'owner'
    ORDER BY tenant_user_id
  `) as { tenant_user_id: string }[];

  for (const recipientTenantUserIds of [
    owners.map((owner) => owner.tenant_user_id),
    grant.connected_by === null ? [] : [grant.connected_by]
  ]) {
    if (recipientTenantUserIds.length === 0) continue;

    const { queued } = await notifier.enqueueNotification(tx, {
      tenantId,
      templateKey: AUTHORIZATION_ENDED_TEMPLATE_KEY,
      recipientTenantUserIds,
      variables: {
        accountName: grant.display_name,
        providerName: PROVIDER_NAMES[grant.provider] ?? grant.provider
      },
      correlationId
    });

    if (queued > 0) return true;
  }

  return false;
}

export async function runAuthorizationNoticeJob(
  sql: Bun.SQL,
  ports: { notifier: WorkflowNotificationPort },
  options: {
    correlationId: string;
    env?: NodeJS.ProcessEnv;
    dryRun?: boolean;
    signal?: AbortSignal;
  }
): Promise<AuthorizationNoticeSummary> {
  const summary: AuthorizationNoticeSummary = {
    inert: !isChannelAccountsEnabled(options.env ?? process.env),
    aborted: false,
    tenantsChecked: 0,
    tenantsErrored: 0,
    due: 0,
    notified: 0,
    undelivered: 0
  };

  if (summary.inert) return summary;

  for (const tenant of await fetchActiveTenants(sql)) {
    if (options.signal?.aborted) break;

    summary.tenantsChecked += 1;

    const seen: string[] = [];

    try {
      while (seen.length < NOTICE_BATCH && !options.signal?.aborted) {
        const outcome = await withTenantOrThrow(
          sql,
          tenant.id,
          async (tx) => {
            const grant = await nextDue(tx, tenant.id, seen);

            if (!grant) return null;
            if (options.dryRun) return { id: grant.id, told: null };

            const told = await tell(
              tx,
              ports.notifier,
              tenant.id,
              grant,
              options.correlationId
            );

            if (told) {
              await tx`
              UPDATE awcms_channel_provider_connections
              SET ended_notice_at = now()
              WHERE tenant_id = ${tenant.id} AND id = ${grant.id}
            `;
            }

            return { id: grant.id, told };
          },
          { workClass: "maintenance" }
        );

        if (!outcome) break;

        seen.push(outcome.id);
        summary.due += 1;

        if (outcome.told === true) summary.notified += 1;
        if (outcome.told === false) summary.undelivered += 1;
      }
    } catch (error) {
      // tx-swallow-ok: `sql` is the pooled client here; the failing tenant's own
      // transaction was rolled back by withTenantOrThrow, and the next tenant runs.
      summary.tenantsErrored += 1;
      log("error", "channel_accounts.authorization_notice.tenant_error", {
        tenantId: tenant.id,
        errorName: error instanceof Error ? error.name : "unknown"
      });
    }
  }

  summary.aborted = options.signal?.aborted ?? false;

  return summary;
}
