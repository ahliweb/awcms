/**
 * What only the database owner does to the outbound hold (Issue #2437,
 * ADR-0204), shared by `erasures:replay` and `outbound:release`. The mark of a
 * completed replay is `<since>;open=<entries left open>`.
 */
import { OUTBOUND_HOLD_SETTING } from "../../src/lib/database/outbound-hold";

/** Whether this role may set or reset the hold; ask before changing anything. */
export async function mayWriteOutboundHold(sql: Bun.SQL): Promise<boolean> {
  const [row] = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
      OR (pg_has_role(current_user, datdba, 'USAGE')
          AND has_parameter_privilege(${OUTBOUND_HOLD_SETTING}, 'SET')) AS may
    FROM pg_database WHERE datname = current_database()
  `) as { may: boolean }[];

  return row!.may;
}

async function quotedNames(
  sql: Bun.SQL
): Promise<{ database: string; role: string }> {
  const [row] = (await sql`
    SELECT quote_ident(current_database()) AS database,
           quote_ident(current_user) AS role
  `) as { database: string; role: string }[];

  return row!;
}

/** For a refusal: how to repair a start that cannot be read. */
export async function unreadableStartHint(sql: Bun.SQL): Promise<string> {
  const { database } = await quotedNames(sql);

  return `The start of the hold cannot be read. Set the UTC time the restore began, then run this again: ALTER DATABASE ${database} SET ${OUTBOUND_HOLD_SETTING} = '<as 2026-01-31T12:00:00Z>';`;
}

/** For a refusal: what gives this role the right to write the hold. */
export async function missingGrantHint(sql: Bun.SQL): Promise<string> {
  const { role } = await quotedNames(sql);

  return `It must own the database, and a superuser must run once: GRANT SET ON PARAMETER ${OUTBOUND_HOLD_SETTING} TO ${role};`;
}

/** `open` is null for a replay that has not completed: the mark is taken away. */
export async function writeReplayMark(
  sql: Bun.SQL,
  since: Date,
  open: number | null
): Promise<void> {
  const { database } = await quotedNames(sql);
  const mark = open === null ? "" : `;open=${open}`;

  // `ALTER DATABASE` takes no parameters; both parts are a time and a number.
  await sql.unsafe(
    `ALTER DATABASE ${database} SET ${OUTBOUND_HOLD_SETTING} = '${since.toISOString()}${mark}'`
  );
}

export async function removeOutboundHold(sql: Bun.SQL): Promise<void> {
  const { database } = await quotedNames(sql);

  await sql.unsafe(`ALTER DATABASE ${database} RESET ${OUTBOUND_HOLD_SETTING}`);
}
