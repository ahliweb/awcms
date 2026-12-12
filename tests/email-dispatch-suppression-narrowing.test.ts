/**
 * The dispatcher asks the database only about the hashes of the rows it
 * claimed (Issue #2062).
 *
 * `fetchSuppressionIndex` used to read every suppression row of the tenant,
 * once per pass. A pass claims at most `EMAIL_DISPATCH_DEFAULT_LIMIT` (25)
 * rows and often one, so a tenant whose bounces and unsubscribes had
 * accumulated paid for all of them to send one late message. That is the cost
 * PR #2059 left behind, and the claim that a pass amortized it was too
 * generous.
 *
 * These tests pin the narrowing itself. The behaviour it must not change --
 * which suppression holds which purpose (Issue #1161, ADR-0151 section 4) --
 * belongs to `suppressionBlocksPurpose` and is pinned where that lives; what
 * is new here is only WHICH ROWS are read, and that an answer which omits a
 * hash still means "not suppressed".
 */
import { describe, expect, test } from "bun:test";

import { fetchSuppressionIndex } from "../src/modules/email/application/suppression-index";

type Call = { sql: string; values: unknown[] };

/** Records every statement and answers each from a queue. */
function recordingTx(responses: unknown[][]) {
  const calls: Call[] = [];
  let index = 0;

  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join(" ? "), values });

    return Promise.resolve(responses[index++] ?? []);
  }) as unknown as Bun.SQL;

  return { tx, calls };
}

const TENANT = "11111111-1111-1111-1111-111111111111";

function suppressionRow(
  recipientHash: string,
  reason: "bounced" | "complained" | "manual" | "unsubscribed",
  source: "operator" | "provider_report"
) {
  return { recipient_hash: recipientHash, reason, source };
}

describe("fetchSuppressionIndex reads only the hashes it was given", () => {
  // MUTATION-SENSITIVE: drop the `recipient_hash = ANY(...)` predicate and the
  // first two assertions go red; the index would still answer correctly for a
  // small tenant, which is why the STATEMENT is pinned and not only the result.
  test("the statement carries the hash list, not just the tenant", async () => {
    const { tx, calls } = recordingTx([
      [suppressionRow("hash-a", "bounced", "provider_report")]
    ]);

    const index = await fetchSuppressionIndex(tx, TENANT, ["hash-a", "hash-b"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain("recipient_hash = ANY(string_to_array(");
    // The tenant and the comma-joined list, in that order.
    expect(calls[0]!.values).toEqual([TENANT, "hash-a,hash-b"]);
    expect(index.get("hash-a")).toEqual({
      reason: "bounced",
      source: "provider_report"
    });
  });

  test("a hash the answer omits is not suppressed, exactly as a missing entry meant before", async () => {
    const { tx } = recordingTx([
      [suppressionRow("hash-a", "unsubscribed", "operator")]
    ]);

    const index = await fetchSuppressionIndex(tx, TENANT, ["hash-a", "hash-b"]);

    expect(index.has("hash-a")).toBe(true);
    expect(index.get("hash-b")).toBeUndefined();
    expect(index.size).toBe(1);
  });

  // MUTATION-SENSITIVE: remove the empty-list short circuit and this goes red.
  test("an empty list asks nothing at all", async () => {
    const { tx, calls } = recordingTx([]);

    const index = await fetchSuppressionIndex(tx, TENANT, []);

    expect(calls).toHaveLength(0);
    expect(index.size).toBe(0);
  });

  test("an unkeyed legacy hash is carried through unchanged, so it still holds a message", async () => {
    // ADR-0179: a suppression written before the ring carries the plain
    // 64-hex form. The dispatcher compares stored hash with stored hash and
    // computes nothing, so the narrowing must pass that form through as-is --
    // if it did not, legacy suppressions would stop holding on this path.
    const legacy = "a".repeat(64);
    const { tx, calls } = recordingTx([
      [suppressionRow(legacy, "complained", "provider_report")]
    ]);

    const index = await fetchSuppressionIndex(tx, TENANT, [legacy]);

    expect(calls[0]!.values[1]).toBe(legacy);
    expect(index.get(legacy)).toEqual({
      reason: "complained",
      source: "provider_report"
    });
  });

  test("a keyed and a legacy form of the same address are both asked for", async () => {
    const keyed = `k1:${"b".repeat(64)}`;
    const legacy = "c".repeat(64);
    const { tx, calls } = recordingTx([[]]);

    await fetchSuppressionIndex(tx, TENANT, [keyed, legacy]);

    expect(calls[0]!.values[1]).toBe(`${keyed},${legacy}`);
  });
});
