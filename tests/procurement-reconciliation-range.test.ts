import { describe, expect, test } from "bun:test";

import {
  DEFAULT_RECONCILIATION_DAYS,
  MAX_RECONCILIATION_DAYS,
  resolveReconciliationScope
} from "../src/modules/procurement/application/procurement-reconciliation-range";
import { reconcileDocuments } from "../src/modules/procurement/application/procurement-reporting";

const NOW = new Date("2026-12-15T10:30:00Z");
const DOC = "11111111-1111-4111-8111-111111111111";

function resolve(
  input: Partial<{ documentId: string; from: string; to: string }>
) {
  return resolveReconciliationScope(
    {
      documentId: input.documentId ?? null,
      from: input.from ?? null,
      to: input.to ?? null
    },
    NOW
  );
}

describe("resolveReconciliationScope (Issue #1989)", () => {
  test("defaults to the last 31 days ending today (UTC)", () => {
    const result = resolve({});

    expect(DEFAULT_RECONCILIATION_DAYS).toBe(31);
    expect(result).toEqual({
      ok: true,
      scope: {
        documentId: null,
        range: {
          from: "2026-11-15",
          to: "2026-12-15",
          fromTimestamp: "2026-11-15T00:00:00.000Z",
          toExclusiveTimestamp: "2026-12-16T00:00:00.000Z"
        }
      }
    });
  });

  test("an explicit range is kept, with an exclusive upper bound the day after `to`", () => {
    const result = resolve({ from: "2026-01-01", to: "2026-01-31" });

    expect(result).toMatchObject({
      ok: true,
      scope: {
        range: {
          from: "2026-01-01",
          to: "2026-01-31",
          fromTimestamp: "2026-01-01T00:00:00.000Z",
          toExclusiveTimestamp: "2026-02-01T00:00:00.000Z"
        }
      }
    });
  });

  test("only `from` runs to today; only `to` reaches 30 days back", () => {
    expect(resolve({ from: "2026-12-01" })).toMatchObject({
      ok: true,
      scope: { range: { from: "2026-12-01", to: "2026-12-15" } }
    });
    expect(resolve({ to: "2026-06-30" })).toMatchObject({
      ok: true,
      scope: { range: { from: "2026-05-31", to: "2026-06-30" } }
    });
  });

  test("exactly 92 days is accepted, 93 is rejected", () => {
    expect(MAX_RECONCILIATION_DAYS).toBe(92);
    // 2026-01-01 .. 2026-04-02 is 92 days inclusive.
    expect(resolve({ from: "2026-01-01", to: "2026-04-02" }).ok).toBe(true);

    const tooWide = resolve({ from: "2026-01-01", to: "2026-04-03" });

    expect(tooWide).toMatchObject({ ok: false, field: "to" });
  });

  test("an inverted range is rejected", () => {
    expect(resolve({ from: "2026-02-01", to: "2026-01-01" })).toMatchObject({
      ok: false,
      field: "from"
    });
  });

  test("a lone `from` far in the past is rejected, not silently clamped", () => {
    expect(resolve({ from: "2020-01-01" })).toMatchObject({ ok: false });
  });

  test("documentId without a range is not bounded by date", () => {
    expect(resolve({ documentId: DOC })).toEqual({
      ok: true,
      scope: { documentId: DOC, range: null }
    });
  });

  test("documentId with a range still validates and applies the range", () => {
    expect(
      resolve({ documentId: DOC, from: "2026-01-01", to: "2026-12-31" })
    ).toMatchObject({ ok: false });
    expect(
      resolve({ documentId: DOC, from: "2026-12-01", to: "2026-12-10" })
    ).toMatchObject({ ok: true, scope: { range: { from: "2026-12-01" } } });
  });
});

/** A fake tagged-template `tx` that records the SQL and its bound values. */
function recordingTx() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");

    calls.push({ sql, values });

    return Promise.resolve(
      sql.includes("count(*)::int AS n") ? [{ n: 0 }] : []
    );
  }) as unknown as Bun.SQL;

  (tx as unknown as { unsafe: (text: string) => string }).unsafe = (text) =>
    text;

  return { tx, calls };
}

describe("reconcileDocuments query shape (Issue #1989)", () => {
  test("both scans carry a bound finalisation/creation range", async () => {
    const { tx, calls } = recordingTx();
    const scope = resolve({ from: "2026-12-01", to: "2026-12-10" });

    if (!scope.ok) {
      throw new Error("scope must resolve");
    }

    const report = await reconcileDocuments(tx, "tenant", scope.scope);

    expect(report.range).toEqual({ from: "2026-12-01", to: "2026-12-10" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toContain("d.finalised_at >=");
    expect(calls[0]!.sql).toContain("d.finalised_at <");
    expect(calls[0]!.values).toContain("2026-12-01T00:00:00.000Z");
    expect(calls[0]!.values).toContain("2026-12-11T00:00:00.000Z");
    expect(calls[1]!.sql).toContain("im.created_at >=");
    expect(calls[1]!.sql).toContain("im.created_at <");
  });

  test("a single-document lookup binds no date range", async () => {
    const { tx, calls } = recordingTx();
    const scope = resolve({ documentId: DOC });

    if (!scope.ok) {
      throw new Error("scope must resolve");
    }

    const report = await reconcileDocuments(tx, "tenant", scope.scope);

    expect(report.range).toBeNull();
    expect(calls[0]!.values).toContain(DOC);
    expect(calls[0]!.values.filter((value) => value === null)).toHaveLength(4);
  });
});
