/**
 * Issue #1937 — what the readiness trigger pins promise, checked against the
 * migrations themselves, with no database.
 *
 * `pinTriggerFunction` reads `tgtype` bits, and those bits say nothing about a
 * column list or a `WHEN` condition. A guard recreated as
 * `BEFORE INSERT OR UPDATE OF <some other column>` keeps every bit the pin
 * examines and simply never runs for the write it exists to refuse; `WHEN
 * (false)` does the same even more cheaply. The runtime side of that is pinned
 * in `security-readiness-trigger-pins.test.ts` (database-gated); what this file
 * proves is the paperwork:
 *
 *   * every pin's declared `columns` is exactly what its migration declares,
 *   * no pinned trigger carries a `WHEN` clause in `sql/` (the pin refuses one),
 *   * every table carrying a pinned trigger is listed in
 *     `GUARDED_TABLE_TRIGGER_SETS`, with that table's EXACT trigger set.
 *
 * The expected values are derived from `sql/` rather than written down twice,
 * so a migration that adds, drops or reshapes a trigger fails here until the
 * pin is updated in the same change.
 */
import { readFileSync, readdirSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import {
  EVERY_PINNED_TRIGGER_FAMILY,
  GUARDED_TABLE_TRIGGER_SETS
} from "../scripts/security-readiness";

const READINESS_SOURCE = "scripts/security-readiness.ts";

/** One `PinnedTrigger` literal as the readiness script writes it. */
type SourcePin = {
  table: string;
  trigger: string;
  columns: string[];
};

/**
 * Every `PinnedTrigger` literal in the readiness script, read from inside the
 * `readonly PinnedTrigger[]` exports only.
 *
 * Reading the whole file instead would also pick up
 * `SOCIAL_TOKEN_REFERENCED_TRIGGER`, which has the same shape but is an AFTER
 * CONSTRAINT trigger that `pinTriggerFunction` (BEFORE only) never sees; its
 * own readiness block checks it.
 */
function sourcePins(): SourcePin[] {
  const source = readFileSync(READINESS_SOURCE, "utf8");
  const pins: SourcePin[] = [];
  const literal =
    /table:\s*"([a-z0-9_]+)",\s*\n\s*trigger:\s*"([a-z0-9_]+)",\s*\n\s*fn:\s*"[a-z0-9_]+",([\s\S]*?)body:/g;

  for (const family of source.matchAll(
    /export const [A-Z0-9_]+: readonly PinnedTrigger\[\] =/g
  )) {
    const start = family.index!;
    const end = source.indexOf("\n];", start);

    if (end <= start)
      throw new Error(`${READINESS_SOURCE}: unterminated family at ${start}`);

    const block = source.slice(start, end);
    let match: RegExpExecArray | null;

    literal.lastIndex = 0;
    while ((match = literal.exec(block)) !== null) {
      const declared = /columns:\s*\[([^\]]*)\]/.exec(match[3]!);

      pins.push({
        table: match[1]!,
        trigger: match[2]!,
        columns: declared
          ? [...declared[1]!.matchAll(/"([a-z0-9_]+)"/g)].map((c) => c[1]!)
          : []
      });
    }
  }

  return pins;
}

/** The shape one `CREATE TRIGGER` in `sql/` declares. */
type DeclaredTrigger = {
  table: string;
  trigger: string;
  migration: string;
  columns: string[];
  conditional: boolean;
};

/**
 * Every trigger `sql/` leaves in place, in migration order: each
 * `CREATE TRIGGER` minus every later `DROP TRIGGER`. Line comments are stripped
 * first — `sql/418` mentions "the CREATE TRIGGER below" in one, and a parser
 * that reads prose as a statement invents a trigger named `below`.
 */
function declaredTriggers(): Map<string, DeclaredTrigger> {
  const files = readdirSync("sql")
    .filter((name) => name.endsWith(".sql"))
    .sort(
      (a, b) =>
        Number(a.slice(0, a.indexOf("_"))) - Number(b.slice(0, b.indexOf("_")))
    );
  const live = new Map<string, DeclaredTrigger>();

  for (const file of files) {
    const text = readFileSync(`sql/${file}`, "utf8").replace(/--[^\n]*/g, "");

    for (const dropped of text.matchAll(
      /DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?([a-z0-9_]+)\s+ON\s+([a-z0-9_]+)/gi
    ))
      live.delete(`${dropped[2]}/${dropped[1]}`);

    for (const created of text.matchAll(
      /CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+([a-z0-9_]+)\b([\s\S]*?)\bON\s+([a-z0-9_]+)([\s\S]*?)EXECUTE\s+(?:FUNCTION|PROCEDURE)/gi
    )) {
      const head = created[2]!.replace(/\s+/g, " ");
      const tail = created[4]!.replace(/\s+/g, " ");
      const columns = /UPDATE\s+OF\s+([a-z0-9_,\s]+?)\s*$/i.exec(head);

      live.set(`${created[3]}/${created[1]}`, {
        table: created[3]!,
        trigger: created[1]!,
        migration: `sql/${file.slice(0, file.indexOf("_"))}`,
        columns: columns
          ? columns[1]!.split(",").map((name) => name.trim())
          : [],
        conditional: /\bWHEN\s*\(/i.test(tail)
      });
    }
  }

  return live;
}

const PINS = sourcePins();
const DECLARED = declaredTriggers();

describe("readiness trigger pins match the migrations (Issue #1937)", () => {
  // A regex that stops matching would make every test below vacuously pass.
  // These floors are what the repo carried when this file was written; they go
  // up, never down.
  test("the parsers found the pins and the migrations they describe", () => {
    expect(PINS.length).toBeGreaterThanOrEqual(33);
    expect(DECLARED.size).toBeGreaterThanOrEqual(200);
    expect(GUARDED_TABLE_TRIGGER_SETS.length).toBeGreaterThanOrEqual(27);
  });

  test("every pinned trigger exists in sql/", () => {
    const missing = PINS.filter(
      (pin) => !DECLARED.has(`${pin.table}/${pin.trigger}`)
    ).map((pin) => `${pin.table}.${pin.trigger}`);

    expect(missing).toEqual([]);
  });

  test("each pin declares exactly the column list its migration declares", () => {
    const drift: string[] = [];

    for (const pin of PINS) {
      const declared = DECLARED.get(`${pin.table}/${pin.trigger}`);

      if (!declared) continue;
      if (JSON.stringify(pin.columns) !== JSON.stringify(declared.columns))
        drift.push(
          `${pin.table}.${pin.trigger} (${declared.migration}): pin says [${pin.columns.join(", ")}], the migration says [${declared.columns.join(", ")}]`
        );
    }

    expect(drift).toEqual([]);
  });

  test("the pins that narrow to a column list are the set-once triggers of sql/480 and sql/1110, sql/192's expiry guard, sql/1233's merge guard and sql/1590's archive mark guards", () => {
    const narrowed = PINS.filter((pin) => pin.columns.length > 0);

    expect(narrowed).toEqual([
      ...[
        "awcms_business_scope_assignment_events",
        "awcms_tenant_status_transitions",
        "awcms_domain_event_replays"
      ].map((table) => ({
        table,
        trigger: `${table}_archive_mark_guard`,
        columns: ["archived_at"]
      })),
      {
        table: "awcms_profiles",
        trigger: "awcms_profiles_restriction_merge_guard",
        columns: ["merged_into_profile_id"]
      },
      {
        table: "awcms_reporting_export_runs",
        trigger: "awcms_reporting_export_runs_expiry_guard",
        columns: ["expires_at"]
      },
      {
        table: "awcms_channel_oauth_states",
        trigger: "awcms_channel_oauth_states_origin_set_once",
        columns: ["purpose", "initiated_session_id"]
      },
      {
        table: "awcms_channel_provider_connections",
        trigger: "awcms_channel_provider_connections_purpose_set_once",
        columns: ["purpose"]
      },
      {
        table: "awcms_channel_provider_connections",
        trigger: "awcms_channel_provider_connections_subject_set_once",
        columns: ["external_subject_id"]
      }
    ]);
  });

  test("no pinned trigger carries a WHEN clause (pinTriggerFunction refuses one)", () => {
    const conditional = PINS.filter(
      (pin) => DECLARED.get(`${pin.table}/${pin.trigger}`)?.conditional === true
    ).map((pin) => `${pin.table}.${pin.trigger}`);

    expect(conditional).toEqual([]);
  });

  test("no pinned trigger is given arguments in sql/ (the pin requires none)", () => {
    const source = readdirSync("sql")
      .filter((name) => name.endsWith(".sql"))
      .map((name) =>
        readFileSync(`sql/${name}`, "utf8").replace(/--[^\n]*/g, "")
      )
      .join("\n");
    const withArguments: string[] = [];

    for (const pin of PINS) {
      const call = new RegExp(
        `CREATE\\s+TRIGGER\\s+${pin.trigger}\\b[\\s\\S]*?EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+[a-z0-9_.]+\\s*\\(([^)]*)\\)`,
        "i"
      ).exec(source);

      if (call && call[1]!.trim() !== "")
        withArguments.push(`${pin.trigger} (${call[1]!.trim()})`);
    }

    expect(withArguments).toEqual([]);
  });

  test("every table carrying a pinned trigger is a guarded trigger set", () => {
    const listed = new Set(GUARDED_TABLE_TRIGGER_SETS.map((set) => set.table));
    const unlisted = [...new Set(PINS.map((pin) => pin.table))]
      .filter((table) => !listed.has(table))
      .sort();

    expect(unlisted).toEqual([]);
  });

  test("EVERY_PINNED_TRIGGER_FAMILY holds every family the source declares", () => {
    const source = readFileSync(READINESS_SOURCE, "utf8");
    const exported = [
      ...source.matchAll(
        /export const ([A-Z0-9_]+): readonly PinnedTrigger\[\]/g
      )
    ]
      .map((match) => match[1]!)
      .sort();

    expect(exported.length).toBeGreaterThanOrEqual(19);
    expect(Object.keys(EVERY_PINNED_TRIGGER_FAMILY).sort()).toEqual(exported);
  });

  test("the families together are exactly the pins the source declares", () => {
    const gathered = Object.values(EVERY_PINNED_TRIGGER_FAMILY)
      .flatMap((family) => family.map((pin) => `${pin.table}.${pin.trigger}`))
      .sort();
    const parsed = PINS.map((pin) => `${pin.table}.${pin.trigger}`).sort();

    expect(gathered).toEqual(parsed);
  });

  test("each guarded set is the EXACT trigger set sql/ leaves on its table", () => {
    const drift: string[] = [];

    for (const set of GUARDED_TABLE_TRIGGER_SETS) {
      const derived = [...DECLARED.values()]
        .filter((trigger) => trigger.table === set.table)
        .map((trigger) => trigger.trigger)
        .sort();
      const declared = [...set.triggers].sort();

      if (JSON.stringify(declared) !== JSON.stringify(derived))
        drift.push(
          `${set.table}: set says [${declared.join(", ")}], sql/ leaves [${derived.join(", ")}]`
        );
    }

    expect(drift).toEqual([]);
  });
});
