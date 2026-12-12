/**
 * `fetchSuppressedRecipientHashes` asks the database only about the addresses
 * the caller is sending to (Issue #2058).
 *
 * It used to answer through `fetchSuppressionIndex`, which reads every
 * suppression row of the tenant, so one invitation cost O(suppressions). The
 * candidate forms are now filtered in SQL. These tests pin both halves: the
 * statement really carries the candidate list, and the purpose semantics of
 * `suppressionBlocksPurpose` (Issue #1161, ADR-0151 section 4) are unchanged.
 */
import { describe, expect, test } from "bun:test";

import { fetchSuppressedRecipientHashes } from "../src/modules/email/application/suppression-directory";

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

describe("fetchSuppressedRecipientHashes filters candidates in the database", () => {
  test("the statement carries the candidate list, not just the tenant", async () => {
    const { tx, calls } = recordingTx([
      [suppressionRow("hash-a", "bounced", "provider_report")]
    ]);

    const blocked = await fetchSuppressedRecipientHashes(
      tx,
      TENANT,
      "transactional",
      ["hash-a", "hash-b"]
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain("recipient_hash = ANY(string_to_array(");
    // The tenant and the comma-joined candidate list, in that order.
    expect(calls[0]!.values).toEqual([TENANT, "hash-a,hash-b"]);
    expect([...blocked]).toEqual(["hash-a"]);
  });

  test("no candidates means no statement at all", async () => {
    const { tx, calls } = recordingTx([]);

    const blocked = await fetchSuppressedRecipientHashes(
      tx,
      TENANT,
      "transactional",
      []
    );

    expect(calls).toHaveLength(0);
    expect(blocked.size).toBe(0);
  });

  test("a hash the query does not return is not blocked", async () => {
    const { tx } = recordingTx([
      [suppressionRow("hash-a", "manual", "operator")]
    ]);

    const blocked = await fetchSuppressedRecipientHashes(
      tx,
      TENANT,
      "transactional",
      ["hash-a", "hash-b"]
    );

    expect(blocked.has("hash-a")).toBe(true);
    expect(blocked.has("hash-b")).toBe(false);
  });
});

describe("the purpose rules survive the narrowing", () => {
  test("every reason blocks transactional mail", async () => {
    const { tx } = recordingTx([
      [
        suppressionRow("h-bounced", "bounced", "provider_report"),
        suppressionRow("h-unsub", "unsubscribed", "operator"),
        suppressionRow("h-manual", "manual", "operator")
      ]
    ]);

    const blocked = await fetchSuppressedRecipientHashes(
      tx,
      TENANT,
      "transactional",
      ["h-bounced", "h-unsub", "h-manual"]
    );

    expect(blocked.size).toBe(3);
  });

  test("security mail is held back only by an operator entry that is not an unsubscribe", async () => {
    const { tx } = recordingTx([
      [
        // Held back: an operator said so, and not by unsubscribing.
        suppressionRow("h-operator-manual", "manual", "operator"),
        // Not held back: an unauthenticated provider report must not stop a
        // security notice.
        suppressionRow("h-provider-bounce", "bounced", "provider_report"),
        // Not held back: a marketing unsubscribe must not stop one either.
        suppressionRow("h-operator-unsub", "unsubscribed", "operator")
      ]
    ]);

    const blocked = await fetchSuppressedRecipientHashes(
      tx,
      TENANT,
      "security",
      ["h-operator-manual", "h-provider-bounce", "h-operator-unsub"]
    );

    expect([...blocked]).toEqual(["h-operator-manual"]);
  });
});
