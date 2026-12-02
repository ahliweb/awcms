/**
 * The `telegram.delivery.progress` topic, checked without a database (Issue
 * #1597, ADR-0178). The behavioural proof is
 * `tests/integration/realtime-telegram-progress-stream.integration.test.ts`;
 * these are the structural pins that fail fast and that a mutation of the
 * control turns red.
 *
 * - The migration seeds the permission, adds only two indexes and two wake-hint
 *   triggers, and widens NOTHING: no GRANT, no role, no policy, no table.
 * - The wake triggers carry the status-change predicate and the OFF switch in
 *   the WHEN clause, and name exactly the topic.
 * - The projection selects only id, status and time per message: no chat,
 *   binding, principal, template, body, provider or error column.
 * - The routes are guarded by the one permission, and the topic is admitted.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { REALTIME_TOPICS } from "../src/modules/_shared/realtime-topics";
import {
  encodeTelegramCursor,
  parseTelegramCursor,
  parseTelegramProgressResourceId,
  TELEGRAM_PROGRESS_COUNT_CAP,
  TELEGRAM_PROGRESS_GUARD,
  zeroTelegramCursor
} from "../src/modules/telegram-delivery/application/telegram-delivery-progress";
import { TELEGRAM_MESSAGE_STATUSES } from "../src/modules/telegram-delivery/domain/telegram-constants";
import { telegramDeliveryModule } from "../src/modules/telegram-delivery/module";

const MIGRATION = "sql/520_awcms_telegram_delivery_progress_stream.sql";
const migration = readFileSync(MIGRATION, "utf8");
const code = migration
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("--"))
  .join("\n");
const projection = readFileSync(
  "src/modules/telegram-delivery/application/telegram-delivery-progress.ts",
  "utf8"
);
const NIL = "00000000-0000-0000-0000-000000000000";

describe("sql/520 widens nothing", () => {
  test("no grant, role, policy, table or function is created or changed", () => {
    for (const forbidden of [
      /\bGRANT\b/i,
      /\bREVOKE\b/i,
      /CREATE\s+(OR\s+REPLACE\s+)?(ROLE|POLICY|TABLE|FUNCTION)/i,
      /ALTER\s+(ROLE|TABLE|POLICY)/i,
      /DISABLE\s+ROW\s+LEVEL/i
    ]) {
      expect(forbidden.test(code)).toBe(false);
    }
  });

  test("seeds exactly the one permission, with ON CONFLICT DO NOTHING", () => {
    expect(code).toContain("('telegram_delivery', 'progress', 'read',");
    expect(code.match(/INSERT INTO awcms_permissions/g)).toHaveLength(1);
    expect(code).toContain(
      "ON CONFLICT (module_key, activity_code, action) DO NOTHING"
    );
  });

  test("two tenant-first indexes, no CONCURRENTLY (the runner wraps a transaction)", () => {
    expect(code).toContain(
      "ON awcms_telegram_messages (tenant_id, updated_at, id)"
    );
    expect(code).toContain(
      "ON awcms_telegram_messages (tenant_id, status, created_at)"
    );
    expect(code.match(/CREATE INDEX IF NOT EXISTS/g)).toHaveLength(2);
    expect(/CONCURRENTLY/i.test(code)).toBe(false);
  });
});

describe("sql/520 lock discipline and bounded counts (audit M-1, L-3)", () => {
  test("no DROP TRIGGER (ACCESS EXCLUSIVE) and a lock_timeout guards the locks it does take", () => {
    expect(/DROP\s+TRIGGER/i.test(code)).toBe(false);
    expect(code).toContain("SET LOCAL lock_timeout");
    // The header must say what the locks are, not that they are cheap.
    expect(migration).toContain("ACCESS EXCLUSIVE");
    expect(migration).toContain("SHARE ROW EXCLUSIVE");
  });

  test("the count is capped per status over a LIMITed range, never a bare GROUP BY over the window", () => {
    const counts = projection.slice(
      projection.indexOf("export async function readTelegramCounts")
    );

    expect(counts).toContain("LIMIT ${TELEGRAM_PROGRESS_COUNT_CAP}");
    expect(
      /GROUP BY/i.test(counts.slice(0, counts.indexOf("return counts")))
    ).toBe(false);
    expect(TELEGRAM_PROGRESS_COUNT_CAP).toBe(10_000);
  });

  test("the literal status list of the count is exactly TELEGRAM_MESSAGE_STATUSES", () => {
    const values = projection.match(
      /FROM \(VALUES ([\s\S]*?)\) AS s\(status\)/
    );
    const listed = [...(values?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map(
      (m) => m[1]
    );

    expect(listed).toEqual([...TELEGRAM_MESSAGE_STATUSES]);
  });
});

describe("the wake-hint triggers", () => {
  const collapsed = code.replace(/\s+/g, " ");

  test("INSERT trigger: OFF switch in WHEN, topic fixed, function reused", () => {
    expect(collapsed).toContain(
      "CREATE TRIGGER awcms_telegram_messages_wake_insert AFTER INSERT ON awcms_telegram_messages FOR EACH ROW WHEN (pg_catalog.current_setting('awcms.realtime_wake', true) = 'on') EXECUTE FUNCTION awcms_realtime_wake_hint('telegram.delivery.progress')"
    );
  });

  test("UPDATE trigger fires on a STATUS change only (never on a lease or bookkeeping update)", () => {
    expect(collapsed).toContain(
      "CREATE TRIGGER awcms_telegram_messages_wake_update AFTER UPDATE ON awcms_telegram_messages FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND pg_catalog.current_setting('awcms.realtime_wake', true) = 'on') EXECUTE FUNCTION awcms_realtime_wake_hint('telegram.delivery.progress')"
    );
    expect(collapsed).not.toContain("UPDATE OF");
  });
});

describe("the projection", () => {
  test("a changed message is selected as id, status and time only", () => {
    const selects = [
      ...projection.matchAll(/SELECT([\s\S]*?)FROM awcms_telegram_messages/g)
    ].map((m) => m[1]!);

    expect(selects.length).toBeGreaterThanOrEqual(4);

    for (const list of selects) {
      for (const column of [
        "chat",
        "binding",
        "principal",
        "template",
        "variables",
        "body",
        "provider",
        "failure",
        "error",
        "correlation",
        "idempotency"
      ]) {
        expect(list.toLowerCase()).not.toContain(column);
      }
    }
  });

  test("every read is bounded to the tenant explicitly (on top of RLS)", () => {
    const reads = projection.match(/FROM awcms_telegram_messages/g) ?? [];
    const scoped =
      projection.match(/(?:WHERE|AND) (?:m\.)?tenant_id = \$\{tenantId\}/g) ??
      [];

    expect(reads.length).toBe(scoped.length);
  });

  test("the cursor round-trips, and only a well-formed one parses", () => {
    const cursor = encodeTelegramCursor({
      micros: "1700000000000001",
      messageId: "123e4567-e89b-42d3-a456-426614174000"
    });

    expect(parseTelegramCursor(cursor)).toEqual({
      micros: "1700000000000001",
      messageId: "123e4567-e89b-42d3-a456-426614174000"
    });
    expect(parseTelegramCursor(zeroTelegramCursor())).toEqual({
      micros: "0",
      messageId: NIL
    });

    for (const bad of [
      "",
      "garbage",
      "psh1.1." + NIL,
      "tgm1.01." + NIL,
      "tgm1.1.NOT-A-UUID",
      `tgm1.${"9".repeat(19)}.${NIL}`,
      `${cursor} `,
      `tgm1.1.${NIL}\n`
    ]) {
      expect(parseTelegramCursor(bad)).toBeNull();
    }
  });

  test("the topic has no path id: any id is 'not found'", () => {
    expect(parseTelegramProgressResourceId(undefined)).toBe("telegram");
    expect(parseTelegramProgressResourceId("")).toBe("telegram");
    expect(parseTelegramProgressResourceId("telegram")).toBeNull();
    expect(parseTelegramProgressResourceId(NIL)).toBeNull();
  });
});

describe("the surface", () => {
  const snapshotRoute = readFileSync(
    "src/pages/api/v1/telegram/progress.ts",
    "utf8"
  );
  const streamRoute = readFileSync(
    "src/pages/api/v1/telegram/progress/stream.ts",
    "utf8"
  );

  test("one permission, declared by the module, enforced by both routes", () => {
    expect(TELEGRAM_PROGRESS_GUARD).toEqual({
      moduleKey: "telegram_delivery",
      activityCode: "progress",
      action: "read"
    });
    expect(
      telegramDeliveryModule.permissions?.some(
        (p) => p.activityCode === "progress" && p.action === "read"
      )
    ).toBe(true);
    expect(snapshotRoute).toContain("authorize: TELEGRAM_PROGRESS_GUARD");
    expect(streamRoute).toContain("defineProgressSseRoute(");
    expect(streamRoute).toContain("telegramDeliveryProgressTopic");
  });

  test("the topic is admitted with its two paths and the same permission", () => {
    const entry = REALTIME_TOPICS.find(
      (t) => t.topic === "telegram.delivery.progress"
    );

    expect(entry).toEqual({
      topic: "telegram.delivery.progress",
      moduleKey: "telegram_delivery",
      permission: { activityCode: "progress", action: "read" },
      streamPath: "/api/v1/telegram/progress/stream",
      snapshotPath: "/api/v1/telegram/progress"
    });
  });

  test("the stream's numbers are the ones the other topics use", () => {
    for (const fragment of [
      "tickIntervalMs: 5_000",
      "heartbeatMs: 15_000",
      "maxConnectionMs: 600_000",
      "maxChangesPerFrame: 50",
      "maxFrameBytes: 16_384"
    ]) {
      expect(streamRoute).toContain(fragment);
    }
  });
});
