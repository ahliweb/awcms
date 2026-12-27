/**
 * The consent producer of the automatic follow-up stop (Issue #1485 O2, ADR-0187
 * slice S3, owner decision 2): a contact linked to a lead withdraws consent for
 * ANY purpose, or blocks the sender, so the staff cadence of that lead stops.
 *
 * ## Why a sweep of the log and not a subscription
 *
 * `awcms.telegram_engagement.consent.changed` is appended by roles that hold no
 * delivery INSERT (`awcms_telegram_engagement_dispatch`, sql/374: a block or a
 * provider 403 is recorded by the dispatcher itself), so no module may subscribe
 * to it (`tests/domain-event-delivery-forbidden-subscriptions.test.ts`): a
 * consumer would make the producer fail and a blocked bot's consent would never
 * be recorded. The omnichannel inbox reads the same event back from the log for
 * the same reason. This sweep does too, inside `crm_follow_up`'s own unattended
 * pass, BEFORE the escalation and the notices of that pass: a withdrawal
 * recorded before the pass is applied before any notice of the same pass is
 * handed over (the dispatch re-check reads the stop under the same per-lead
 * lock), so the lag is bounded by the dispatch interval and no longer than that.
 *
 * ## What it reads, and what it trusts
 *
 * Only `opt_out` events of the consent envelope that were produced by
 * `telegram_engagement`, whose aggregate IS the contact the payload names (a
 * forged event that points its payload at another contact than its own
 * aggregate is ignored). The candidate set is DRIVEN FROM THE ACTIVE LINKS,
 * which `crm_leads` serves through `CrmLeadPort.listActiveContactLinks` (one
 * keyset page at a time: this module reads no lead table, ADR-0183 section 1,
 * and what "active" means stays in one place with `listLeadIdsLinkedToContact`):
 * each page of links is joined to the consent events of exactly that (channel
 * account, contact) pair. A contact with no active link stops nothing and is not
 * an error. Nothing is guessed (ADR-0148 invariant I7). Each event is then handed
 * to the SAME port the reply path uses (`recordContactStop`), so the link is
 * resolved again, the ordering rule is the same one predicate, and the audit row
 * is the same.
 *
 * ## The event is a trigger, the LEDGER is the state (audit of #1904, MEDIUM-A)
 *
 * An event names a contact the sweep has not yet looked at; it does not prove
 * the contact is opted out (the dispatcher role may append an event of any
 * payload). So a candidate is kept only while the AUTHORITATIVE consent ledger,
 * through the `consent_state` port (`awcms_telegram_engagement_contact_opted_out`),
 * says the contact is opted out NOW: a forged event stops nothing, and an
 * opt-out that a later opt-in already lifted needs no stop.
 *
 * ## Ordering
 *
 * The ordering rule of sql/970 still filters here in SQL: an `opt_out` ordered
 * BEFORE the start of a cadence that is already running writes nothing; one
 * ordered after it stops the lead; an unknown start means the stop applies.
 * What an opt-out in force does to a cadence that is about to START is the
 * creation guard's job (ADR-0187 S3, owner decision of 9 December 2026, sql/972):
 * it holds it, and a consent stop applies only while the opt-out is in force.
 * Order is the event's insertion-order `event_sequence`, never a clock.
 *
 * ## Bounded, and every row is eventually reached
 *
 * At most `CONSENT_SWEEP_BATCH` events per tenant per pass, oldest sequence
 * first within a page of links, and the SQL keeps ONLY the events that will
 * actually be processed: an event that already has its stop row, or that is
 * ordered before the cadence (`ignored`), is not selected, and a revoked or
 * erased link, or a lead that is not open, never reaches the query at all (the
 * port filters them). So a processed event leaves the set for good, nothing can
 * occupy the batch without making progress, and the batch loop of the job
 * repeats the pass while it does (`count` includes the stops). The walk over the
 * links stops as soon as the batch is full; an idle pass reads every page once.
 *
 * ## Failure
 *
 * Each event runs in its own savepoint: one that throws is rolled back, logged
 * (class and code, never the contact), counted as `failed` and LEFT PENDING, so
 * the next pass retries it, and it never blocks the tenant's escalations and
 * notices that run in the same pass. This is not "swallowing": the event stays
 * in the candidate set, which is the retry. (A persistent per-event failure is
 * not expected: the SQL has already validated the shapes the port checks.)
 *
 * Runs as `awcms_worker` on the column-level grants of sql/970; writes only
 * through `recordStopSignal` (the CHECK of sql/971 bounds the values).
 */
import { log } from "../../../lib/logging/logger";
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import type { CrmFollowUpContactStopKind } from "../../_shared/ports/crm-follow-up-stop-port";
import {
  CONSENT_CHANGED_AGGREGATE_TYPE,
  CONSENT_CHANGED_EVENT,
  CONSENT_CHANGED_PRODUCER_MODULE,
  CONSENT_SWEEP_BATCH,
  CRM_FOLLOW_UP_MODULE_KEY,
  SENDER_BLOCKED_METHODS
} from "../domain/crm-follow-up-constants";
import { recordContactStop } from "./contact-stop";

type Sql = Bun.SQL;

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Links read per page; the candidate query joins a page of them to the event log. */
const LINK_PAGE_SIZE = 200;

type ActiveLeadPort = Pick<CrmLeadPort, "listActiveContactLinks">;

/** What the sweep needs: the stop port's own lookup, and the walk over the active links. */
export type ConsentSweepDeps = {
  leadPort: Pick<
    CrmLeadPort,
    "listLeadIdsLinkedToContact" | "listActiveContactLinks"
  >;
  correlationId?: string;
};

export type ConsentSweepResult = {
  /** Events handed to the port this pass. */
  events: number;
  /** Stops newly recorded (one per lead). */
  stopped: number;
  /** Events whose handling failed and stays pending for the next pass. */
  failed: number;
};

type Candidate = {
  event_id: string;
  seq: string;
  occurred_at: Date;
  channel_account_id: string;
  contact_ref: string;
  method: string | null;
};

export function stopKindForConsentMethod(
  method: string | null
): CrmFollowUpContactStopKind {
  return (SENDER_BLOCKED_METHODS as readonly string[]).includes(method ?? "")
    ? "sender_blocked"
    : "consent_withdrawn";
}

/**
 * The events still owed a stop, for ONE page of active links: the consent events
 * of exactly those contacts (aggregate index), keeping only an event that has no
 * stop row yet for the lead and is not ordered before the lead's cadence.
 */
async function pendingConsentEventsOfLinks(
  tx: Sql,
  tenantId: string,
  links: { leadId: string; channelAccountId: string; contactRef: string }[],
  limit: number,
  excluded: readonly string[]
): Promise<Candidate[]> {
  // Telegram contacts are uuids; another channel's opaque reference is not an
  // aggregate id of this envelope and cannot match.
  const usable = links.filter((link) => UUID_SHAPE.test(link.contactRef));

  if (usable.length === 0) return [];

  return (await tx`
    SELECT DISTINCT e.id AS event_id, e.event_sequence::text AS seq,
           e.event_sequence AS order_seq, e.occurred_at,
           l.channel_account_id::text AS channel_account_id,
           e.aggregate_id::text AS contact_ref,
           e.payload->>'method' AS method
    FROM unnest(
           ${tx.array(
             usable.map((link) => link.leadId),
             "uuid"
           )}::uuid[],
           ${tx.array(
             usable.map((link) => link.channelAccountId),
             "uuid"
           )}::uuid[],
           ${tx.array(
             usable.map((link) => link.contactRef.toLowerCase()),
             "uuid"
           )}::uuid[]
         ) AS l(lead_id, channel_account_id, contact)
    JOIN awcms_domain_events e
      ON e.tenant_id = ${tenantId}
     AND e.aggregate_type = ${CONSENT_CHANGED_AGGREGATE_TYPE}
     AND e.aggregate_id = l.contact
    WHERE e.id <> ALL(${tx.array([...excluded], "uuid")}::uuid[])
      AND e.event_type = ${CONSENT_CHANGED_EVENT}
      AND e.event_version = '1.0'
      AND e.producer_module = ${CONSENT_CHANGED_PRODUCER_MODULE}
      AND e.payload->>'action' = 'opt_out'
      AND lower(e.payload->>'contactRef') = e.aggregate_id::text
      AND lower(e.payload->>'channelAccountId') = l.channel_account_id::text
      AND NOT EXISTS (
        SELECT 1 FROM awcms_crm_follow_up_stop_signals s
        WHERE s.tenant_id = e.tenant_id AND s.source_event_id = e.id
          AND s.lead_id = l.lead_id)
      AND NOT awcms_crm_follow_up_reply_precedes_cadence(
            e.tenant_id, l.lead_id, e.event_sequence)
      AND awcms_telegram_engagement_contact_opted_out(
            e.tenant_id, l.channel_account_id, e.aggregate_id::text)
    ORDER BY order_seq, e.id
    LIMIT ${limit}
  `) as Candidate[];
}

/**
 * Walks the active links one keyset page at a time and collects the events owed
 * a stop, at most `limit` of them (`null`: all, for `--dry-run`).
 */
async function pendingConsentEvents(
  tx: Sql,
  tenantId: string,
  deps: ActiveLeadPort,
  limit: number | null,
  excluded: readonly string[] = []
): Promise<Candidate[]> {
  const found: Candidate[] = [];
  const seen = new Set<string>();
  let after: { channelAccountId: string; contactRef: string } | null = null;

  for (;;) {
    const page = await deps.listActiveContactLinks(tx, tenantId, {
      after,
      limit: LINK_PAGE_SIZE
    });
    const room: number = limit === null ? 100_000 : limit - found.length;

    for (const candidate of await pendingConsentEventsOfLinks(
      tx,
      tenantId,
      page.links,
      room,
      excluded
    )) {
      if (!seen.has(candidate.event_id)) {
        seen.add(candidate.event_id);
        found.push(candidate);
      }
    }

    if (page.next === null || (limit !== null && found.length >= limit)) {
      return found;
    }

    after = page.next;
  }
}

/** `--dry-run`: how many events are owed a stop, without recording any. */
export async function countPendingConsentStops(
  tx: Sql,
  tenantId: string,
  deps: ActiveLeadPort
): Promise<number> {
  return (await pendingConsentEvents(tx, tenantId, deps, null)).length;
}

/** Attempts per pass, failures included: the bound that keeps a pass finite when events keep failing. */
const MAX_ATTEMPTS_PER_PASS = CONSENT_SWEEP_BATCH * 5;

export async function sweepConsentWithdrawals(
  tx: Bun.TransactionSQL,
  tenantId: string,
  deps: ConsentSweepDeps
): Promise<ConsentSweepResult> {
  const result: ConsentSweepResult = { events: 0, stopped: 0, failed: 0 };
  const failedIds: string[] = [];
  let handled = 0;

  // A failed event is EXCLUDED for the rest of this pass and the batch is
  // refilled behind it (the cap stays at CONSENT_SWEEP_BATCH handled events and
  // MAX_ATTEMPTS_PER_PASS attempts), so a head of failing events cannot keep
  // the healthy ones behind it from ever being reached. A failed event stays
  // pending: the next pass retries it.
  while (
    handled < CONSENT_SWEEP_BATCH &&
    result.events < MAX_ATTEMPTS_PER_PASS
  ) {
    const candidates = await pendingConsentEvents(
      tx,
      tenantId,
      deps.leadPort,
      Math.min(
        CONSENT_SWEEP_BATCH - handled,
        MAX_ATTEMPTS_PER_PASS - result.events
      ),
      failedIds
    );

    if (candidates.length === 0) break;

    let failedInRound = 0;

    for (const candidate of candidates) {
      result.events += 1;

      try {
        const counts = await tx.savepoint((sp) =>
          recordContactStop(
            sp,
            tenantId,
            {
              channelAccountId: candidate.channel_account_id,
              contactRef: candidate.contact_ref,
              kind: stopKindForConsentMethod(candidate.method),
              sourceEventId: candidate.event_id,
              sourceSequence: candidate.seq,
              occurredAt: candidate.occurred_at,
              producerModule: CONSENT_CHANGED_PRODUCER_MODULE
            },
            deps
          )
        );

        result.stopped += counts.stopped;
        handled += 1;
      } catch (error) {
        const errno = (error as { errno?: unknown } | null)?.errno;

        result.failed += 1;
        failedInRound += 1;
        failedIds.push(candidate.event_id);
        log("error", "crm_follow_up.consent_sweep_event_failed", {
          tenantId,
          moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
          eventId: candidate.event_id,
          errorClass:
            error instanceof Error ? error.constructor.name : typeof error,
          ...(typeof errno === "string" ? { errorCode: errno } : {})
        });
      }
    }

    if (failedInRound === 0) break;
  }

  return result;
}
