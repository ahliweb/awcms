/**
 * Issue #1985 — every dispatcher that re-claims an expired `sending` lease must
 * count the re-claim as an attempt, or a message that kills its worker between
 * CLAIM and FINALIZE is claimed again forever (a poison pill).
 *
 * Tripwire over the SQL text of the lease-based dispatchers, plus a behaviour
 * test for push (the email dispatcher is covered in `email-dispatch-lease`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { dispatchPushQueue } from "../src/modules/push-delivery/application/push-dispatch";
import type { PushProvider } from "../src/modules/push-delivery/domain/push-provider-contract";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2026-12-11T10:00:00.000Z");

/** [file, table alias of the claim UPDATE, counter column the claim must touch] */
const LEASE_DISPATCHERS: Array<[string, string]> = [
  ["src/modules/email/application/email-dispatch.ts", "retry_count"],
  ["src/modules/push-delivery/application/push-dispatch.ts", "retry_count"],
  [
    "src/modules/whatsapp-delivery/application/whatsapp-dispatch.ts",
    "retry_count"
  ],
  [
    "src/modules/telegram-delivery/application/telegram-dispatch.ts",
    "retry_count"
  ]
];

/** Every `SET status = 'sending', next_attempt_at = <lease>` claim statement, up to its FROM. */
function claimStatements(source: string): string[] {
  const statements: string[] = [];
  const pattern =
    /SET status = 'sending', next_attempt_at = \$\{leaseExpiry\}/g;

  for (const match of source.matchAll(pattern)) {
    const rest = source.slice(match.index);
    const end = rest.indexOf("FROM due");

    statements.push(rest.slice(0, end === -1 ? 600 : end));
  }

  return statements;
}

describe("lease re-claim tripwire (Issue #1985)", () => {
  test.each(LEASE_DISPATCHERS)(
    "%s: every `status = 'sending' AND next_attempt_at <= ...` claim also moves the attempt counter",
    (file, column) => {
      const source = readFileSync(file, "utf8");
      const claims = claimStatements(source);

      // The dispatcher has a lease claim at all (guards the tripwire itself).
      expect(claims.length).toBeGreaterThan(0);

      for (const statement of claims) {
        expect(statement).toMatch(
          new RegExp(
            `${column} = [a-z]+\\.${column}\\s*\\+\\s*CASE WHEN [a-z]+\\.status = 'sending' THEN 1 ELSE 0 END`
          )
        );
      }
    }
  );
});

type PushRow = {
  id: string;
  correlation_id: string | null;
  category: string;
  subscription_id: string;
  recipient_tenant_user_id: string | null;
  title: string;
  body: string;
  target_path: string | null;
  data: null;
  retry_count: number;
  reclaimed: boolean;
};

function pushRow(overrides: Partial<PushRow>): PushRow {
  return {
    id: "33333333-3333-3333-3333-333333333333",
    correlation_id: null,
    category: "system.notice",
    subscription_id: "44444444-4444-4444-4444-444444444444",
    recipient_tenant_user_id: null,
    title: "t",
    body: "b",
    target_path: null,
    data: null,
    retry_count: 0,
    reclaimed: false,
    ...overrides
  };
}

function fakePushSql(claimed: PushRow[]) {
  const queries: { text: string; values: unknown[] }[] = [];
  const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(" ? ").replace(/\s+/g, " ").trim();

    queries.push({ text, values });

    if (
      text.includes("UPDATE awcms_push_messages") &&
      text.includes("SET status = 'sending'")
    ) {
      return Promise.resolve(claimed);
    }

    return Promise.resolve([]);
  };

  run.unsafe = () => Promise.resolve([]);
  // The dispatcher reads the outbound hold in a savepoint; none is set here.
  run.savepoint = (callback: (sp: unknown) => Promise<unknown>) =>
    callback(run);
  run.begin = (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
    callback(run as unknown as Bun.TransactionSQL);

  return { sql: run as unknown as Bun.SQL, queries };
}

const PUSH_ENV = {
  PUSH_ENABLED: "true",
  PUSH_SEND_MAX_RETRIES: "3"
} as unknown as NodeJS.ProcessEnv;

describe("push dispatcher lease re-claim (Issue #1985)", () => {
  test("the claim increments retry_count only for a `sending` row and reports `reclaimed`", async () => {
    const { sql, queries } = fakePushSql([]);

    await dispatchPushQueue(sql, TENANT_ID, { now: NOW, env: PUSH_ENV });

    const claim = queries.find((q) =>
      q.text.includes("SET status = 'sending'")
    );

    expect(claim!.text).toContain(
      "retry_count = t.retry_count + CASE WHEN t.status = 'sending' THEN 1 ELSE 0 END"
    );
    expect(claim!.text).toContain("(status = 'sending') AS reclaimed");
  });

  test("a re-claimed row at the cap FAILS with LEASE_EXPIRED_RETRY_CAP and the provider is never called", async () => {
    let providerCalls = 0;
    const provider = {
      supportedTransports: ["web_push"],
      send: async () => {
        providerCalls += 1;

        return { ok: true };
      }
    } as unknown as PushProvider;
    const { sql, queries } = fakePushSql([
      pushRow({ reclaimed: true, retry_count: 3 })
    ]);

    const result = await dispatchPushQueue(sql, TENANT_ID, {
      now: NOW,
      env: PUSH_ENV,
      resolveProvider: () => provider
    });

    expect(providerCalls).toBe(0);
    expect(result).toMatchObject({ claimed: 1, failed: 1, sent: 0 });

    const failed = queries.find(
      (q) =>
        q.text.includes("UPDATE awcms_push_messages") &&
        q.text.includes("SET status = 'failed'")
    );

    expect(failed).toBeDefined();
    expect(JSON.stringify(failed!.values)).toContain("LEASE_EXPIRED_RETRY_CAP");

    const ledger = queries.find((q) =>
      q.text.includes("INSERT INTO awcms_push_delivery_attempts")
    );

    expect(ledger!.values).toContain(4);
  });
});
