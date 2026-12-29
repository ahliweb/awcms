/**
 * The hold on outbound messages of a restored database (Issue #2437, ADR-0204).
 *
 * The switch is a database setting, written with `ALTER DATABASE ... SET
 * awcms.outbound_hold = '<start of the restore>'` by `restore-postgres.sh`
 * before it restores anything, and removed by `bun run outbound:release`. It is
 * not part of a dump, so a restore neither carries it in nor takes it away.
 *
 * Dispatchers read it from the catalog (`pg_db_role_setting`), not with
 * `current_setting`: a session or a pooled server connection opened before the
 * setting was written never sees the new value, and a session can override it.
 *
 * Every doubt holds: a catalog that cannot be read, or a value that is not a
 * timestamp, means nothing at all is sent.
 */
import { log } from "../logging/logger";

export const OUTBOUND_HOLD_SETTING = "awcms.outbound_hold";

export type OutboundHold =
  | { held: false }
  /**
   * `since` is null when the start is not known: then nothing may be sent.
   * `openErasures` is null until `erasures:replay --apply` has completed, then
   * the number of entries it left open.
   */
  | { held: true; since: Date | null; openErasures: number | null };

const START_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function replayMark(mark: string | undefined): number | null {
  const found = /^open=(\d{1,9})$/.exec(mark ?? "");

  return found ? Number(found[1]) : null;
}

/** `value` as stored in the database setting; `undefined` when it is not set. */
export function parseOutboundHold(value: string | undefined): OutboundHold {
  if (value === undefined) {
    return { held: false };
  }

  const [start, ...marks] = value.split(";");
  const since = START_PATTERN.test(start!) ? new Date(start!) : null;

  return {
    held: true,
    since: since === null || Number.isNaN(since.getTime()) ? null : since,
    openErasures: replayMark(marks[0])
  };
}

// A dispatcher is one process for one run, so one line per process is one per run.
let reported = false;

function report(hold: OutboundHold): void {
  if (!hold.held || reported) return;

  reported = true;
  log("warning", "outbound.hold.active", {
    since: hold.since === null ? "unknown" : hold.since.toISOString()
  });
}

/**
 * Reads the hold inside the claim transaction of a dispatcher. A dispatcher
 * that gets `held` claims nothing (email: see `dispatchEmailQueue`).
 */
export async function readOutboundHold(
  tx: Bun.TransactionSQL
): Promise<OutboundHold> {
  let hold: OutboundHold;

  try {
    // A savepoint, so that a failed read leaves the claim transaction usable.
    const rows = (await tx.savepoint(
      async (sp) => sp`
        SELECT substr(entry, length(${OUTBOUND_HOLD_SETTING}) + 2) AS value
        FROM pg_db_role_setting AS s
        JOIN pg_database AS d
          ON d.oid = s.setdatabase AND d.datname = current_database()
        CROSS JOIN LATERAL unnest(s.setconfig) AS entry
        WHERE s.setrole = 0
          AND split_part(entry, '=', 1) = ${OUTBOUND_HOLD_SETTING}
      `
    )) as { value: string }[];

    hold = parseOutboundHold(rows[0]?.value);
  } catch {
    // Not an ordinary hold: somebody has to look at it.
    log("error", "outbound.hold.read_failed", {});

    return { held: true, since: null, openErasures: null };
  }

  report(hold);

  return hold;
}
