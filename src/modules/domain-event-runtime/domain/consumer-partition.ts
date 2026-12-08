/**
 * Which dispatcher job runs which consumer (Issue #1869, ADR-0179 section 2 as
 * amended 2026-12-09). Pure: no I/O.
 *
 * A consumer that enqueues e-mail hashes the recipient under the keyed ring
 * (`EMAIL_RECIPIENT_HASH_KEYS`, ADR-0179). The ring is a secret whose holder can
 * test an address against a database copy, so only the process that NEEDS it holds
 * it. The consumers are therefore split into two disjoint sets, each drained by
 * its own job:
 *
 * - `ring_free`  -> `domain-events:dispatch`        (no ring in its environment)
 * - `email_ring` -> `domain-events:dispatch-email`  (the ring, and nothing else added)
 *
 * The split key is the descriptor's own `requiresEmailRing` marker, and a gate
 * (`domain-events:consumers:check`) holds the marker to the code in both
 * directions. Every consumer lands in EXACTLY one of the two sets: the union is
 * the whole registry and the intersection is empty
 * (`tests/domain-event-consumer-partition.test.ts`).
 *
 * `all` exists for tests and tools that hold the ring themselves and want the
 * whole registry in one process; no scheduled job uses it.
 */
export type DomainEventConsumerPartition = "ring_free" | "email_ring" | "all";

export const DOMAIN_EVENT_CONSUMER_PARTITIONS: readonly DomainEventConsumerPartition[] =
  ["ring_free", "email_ring", "all"];

/** The two real job partitions: every consumer is in exactly one of them. */
export const DOMAIN_EVENT_JOB_PARTITIONS = ["ring_free", "email_ring"] as const;

export function isDomainEventConsumerPartition(
  value: unknown
): value is DomainEventConsumerPartition {
  return (
    typeof value === "string" &&
    (DOMAIN_EVENT_CONSUMER_PARTITIONS as readonly string[]).includes(value)
  );
}

/** Fail-closed on the marker: only an explicit `true` makes a consumer an e-mail-ring consumer. */
export function consumerRequiresEmailRing(consumer: {
  requiresEmailRing?: boolean;
}): boolean {
  return consumer.requiresEmailRing === true;
}

export function consumerInPartition(
  consumer: { requiresEmailRing?: boolean },
  partition: DomainEventConsumerPartition
): boolean {
  if (partition === "all") return true;

  const needsRing = consumerRequiresEmailRing(consumer);

  return partition === "email_ring" ? needsRing : !needsRing;
}

export function filterConsumersByPartition<
  T extends { requiresEmailRing?: boolean }
>(consumers: readonly T[], partition: DomainEventConsumerPartition): T[] {
  return consumers.filter((consumer) =>
    consumerInPartition(consumer, partition)
  );
}
