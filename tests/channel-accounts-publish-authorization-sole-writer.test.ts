/**
 * The "may publish" marker of a Telegram bot (`publish_authorized`, sql/660,
 * Issue #1712) has ONE writer in `src/`:
 * `src/modules/channel-accounts/application/publish-authorization-directory.ts`
 * (the audited route's setter and the credential path's withdrawal). The header
 * of that file says so; this test is what makes the sentence true.
 *
 * Why it matters: the database refuses the worst writes itself (an INSERT
 * already marked, a raise on anything but a connected bot, sql/660's guard), but
 * the guard cannot know whether a person decided. A second code path that
 * raised the marker would raise it without the permission, the step-up, the
 * owner assignment, the idempotency record and the audit row of the route.
 *
 * Static, no database. A write is an `UPDATE awcms_channel_accounts ... SET`
 * naming the column, an `INSERT INTO awcms_channel_accounts (...)` listing it,
 * or an `ON CONFLICT ... DO UPDATE SET` naming it. A read (`SELECT`, a
 * `RETURNING` list, a join condition) is not. The detector is itself tested on
 * synthetic statements, so it cannot go hollow.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const SOLE_WRITER =
  "src/modules/channel-accounts/application/publish-authorization-directory.ts";
const COLUMN = /\bpublish_authorized(?:_at)?\b/i;

/** Whether `source` holds a SQL statement that WRITES the marker column(s). */
function writesMarker(source: string): boolean {
  for (const update of source.matchAll(
    /UPDATE\s+awcms_channel_accounts\b([\s\S]*?)(?:\bWHERE\b|`|;|$)/gi
  )) {
    const set = update[1]!
      .split(/\bSET\b/i)
      .slice(1)
      .join(" ");

    if (COLUMN.test(set)) return true;
  }

  for (const insert of source.matchAll(
    /INSERT\s+INTO\s+awcms_channel_accounts\s*\(([^)]*)\)/gi
  )) {
    if (COLUMN.test(insert[1]!)) return true;
  }

  for (const upsert of source.matchAll(
    /DO\s+UPDATE\s+SET\b([\s\S]*?)(?:\bWHERE\b|`|;|RETURNING|$)/gi
  )) {
    if (COLUMN.test(upsert[1]!)) return true;
  }

  return false;
}

async function sourceFiles(): Promise<string[]> {
  const files: string[] = [];

  for await (const path of new Bun.Glob("src/**/*.{ts,tsx,astro,js,mjs}").scan(
    "."
  )) {
    files.push(path);
  }

  return files.sort();
}

describe("the detector (so the scan below cannot be hollow)", () => {
  test("flags an UPDATE that sets the marker, an INSERT that lists it and an upsert that sets it", () => {
    expect(
      writesMarker(
        "UPDATE awcms_channel_accounts SET publish_authorized = true WHERE id = 1"
      )
    ).toBe(true);
    expect(
      writesMarker(
        "UPDATE awcms_channel_accounts\n    SET status = 'connected',\n        publish_authorized_at = now()\n    WHERE id = 1"
      )
    ).toBe(true);
    expect(
      writesMarker(
        "INSERT INTO awcms_channel_accounts (tenant_id, publish_authorized) VALUES (1, true)"
      )
    ).toBe(true);
    expect(
      writesMarker(
        "INSERT INTO awcms_channel_accounts (tenant_id) VALUES (1) ON CONFLICT (id) DO UPDATE SET publish_authorized = true"
      )
    ).toBe(true);
  });

  test("does not flag reads, a RETURNING list, a join condition or an unrelated update", () => {
    expect(
      writesMarker(
        "SELECT publish_authorized FROM awcms_channel_accounts WHERE id = 1"
      )
    ).toBe(false);
    expect(
      writesMarker(
        "INSERT INTO awcms_channel_accounts (tenant_id, provider) VALUES (1, 'x') RETURNING id, publish_authorized, publish_authorized_at"
      )
    ).toBe(false);
    expect(
      writesMarker(
        "UPDATE awcms_channel_accounts SET secret_id = 1 WHERE id = 2 AND publish_authorized"
      )
    ).toBe(false);
    expect(
      writesMarker(
        "SELECT 1 FROM awcms_channel_accounts b WHERE b.publish_authorized"
      )
    ).toBe(false);
  });
});

describe("the marker has one writer in src/", () => {
  test("the sole writer does write it (the scan is not looking at the wrong thing)", () => {
    expect(writesMarker(readFileSync(SOLE_WRITER, "utf8"))).toBe(true);
  });

  test("no other source file writes publish_authorized or publish_authorized_at", async () => {
    const writers: string[] = [];

    for (const path of await sourceFiles()) {
      if (path === SOLE_WRITER) continue;

      if (writesMarker(readFileSync(path, "utf8"))) writers.push(path);
    }

    expect(writers).toEqual([]);
  });
});
