/**
 * The `push.delivery.progress` realtime topic (Issue #1597, a slice of #1171,
 * ADR-0178): live delivery progress of the tenant's push queue, projected from
 * `awcms_push_messages` — the outbox that already is the system of record.
 *
 * Nothing here writes, enqueues, or calls a provider (ADR-0148 I10, R2). A frame
 * is derived from committed rows; a row is never derived from a frame. It
 * follows `whatsapp.sender.progress` (ADR-0154) with two differences that are
 * deliberate, not drift:
 *
 * - There is no sender or other owning resource: a push queue belongs to the
 *   tenant, and `push_delivery.diagnostics.read` already shows every row of it.
 *   So, like `inbox.status.progress`, the topic has ONE resource per tenant and
 *   no path id. A path id is "not found".
 * - There is no business scope on a push message, so there is no row filter.
 *   Who may see the topic is exactly who holds `push_delivery.progress.read`
 *   (default-deny through the chokepoint, decided at open AND on every tick).
 *
 * ## What a frame may carry (R7)
 *
 * Counts per status, and per changed message only its id, its status and when it
 * changed. Never the subscription, the endpoint or token (raw, masked or
 * hashed), the recipient, the title, the body, the target path, the data, the
 * provider name or message id, or an error text.
 *
 * ## The cursor
 *
 * `psh1.<updated_at in epoch microseconds>.<message id>` — a keyset position
 * over `(updated_at, id)` for this tenant, computed by PostgreSQL
 * (microsecond-exact; a JS `Date` would truncate to milliseconds and re-send or
 * skip rows at the boundary). A cursor naming a row of another tenant (RLS
 * hides it) or a purged row fails `isPushCursorHonourable` and the client is
 * told to re-fetch the snapshot.
 *
 * ### The limit of a timestamp keyset, stated plainly
 *
 * `updated_at = now()` is the start of the WRITING transaction, so a transaction
 * that began before a tick and commits after it lands BEHIND the cursor and the
 * change list will not report that message. The counters are recomputed from the
 * table on every tick and are always right; the change list is a hint, and the
 * REST snapshot is the authority. The dispatcher finalises each row in its own
 * short transaction (the provider call is outside any transaction, ADR-0006), so
 * the window is the length of one finalise.
 */
import type {
  ProgressChangesPage,
  ProgressTopic,
  ProgressTopicContext
} from "../../_shared/progress-sse-route";
import { PUSH_DELIVERY_PROGRESS_TOPIC } from "../../_shared/realtime-topics";
import {
  PUSH_MESSAGE_STATUSES,
  type PushMessageStatus
} from "./push-diagnostics";

export const PUSH_PROGRESS_GUARD = {
  moduleKey: "push_delivery",
  activityCode: "progress",
  action: "read"
} as const;

/** The one resource of this topic: the tenant's push queue. */
export const PUSH_PROGRESS_RESOURCE_ID = "push";

/**
 * The counting window: counters cover messages CREATED in the last seven days.
 */
export const PUSH_PROGRESS_COUNT_WINDOW_DAYS = 7;

/**
 * The counting cap, per status. A push fan-out puts hundreds of thousands of
 * rows of one tenant inside the window, and every open stream counts on every
 * tick, so the cost of a count must not grow with the burst. Each status is
 * counted by a probe that stops after this many rows (an index-only walk of
 * `awcms_push_messages_progress_window_idx`, `sql/495`): a count EQUAL to the
 * cap means "at least this many", never "exactly". The snapshot carries the cap
 * so a client can say "1000+"; below it the count is exact.
 */
export const PUSH_PROGRESS_COUNT_CAP = 1_000;

export type PushProgressCounts = Record<PushMessageStatus, number>;

export type PushProgressChange = {
  id: string;
  status: PushMessageStatus;
  updatedAt: string;
};

/** The topic has no per-resource state: seeing the topic is the permission. */
export type PushProgressResource = {
  resourceId: typeof PUSH_PROGRESS_RESOURCE_ID;
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CURSOR_PATTERN = new RegExp(`^psh1\\.(0|[1-9][0-9]{0,17})\\.(${UUID})$`);
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** The route has no path parameter; anything supplied is "not found". */
export function parsePushProgressResourceId(
  raw: string | undefined
): string | null {
  return raw === undefined || raw === "" ? PUSH_PROGRESS_RESOURCE_ID : null;
}

export type ParsedPushCursor = { micros: string; messageId: string };

export function encodePushCursor(cursor: ParsedPushCursor): string {
  return `psh1.${cursor.micros}.${cursor.messageId}`;
}

export function parsePushCursor(raw: string): ParsedPushCursor | null {
  const match = CURSOR_PATTERN.exec(raw);

  return match ? { micros: match[1]!, messageId: match[2]! } : null;
}

/** "Nothing seen yet". */
export function zeroPushCursor(): string {
  return encodePushCursor({ micros: "0", messageId: NIL_UUID });
}

function isStatus(value: string): value is PushMessageStatus {
  return (PUSH_MESSAGE_STATUSES as readonly string[]).includes(value);
}

function emptyCounts(): PushProgressCounts {
  return Object.fromEntries(
    PUSH_MESSAGE_STATUSES.map((status) => [status, 0])
  ) as PushProgressCounts;
}

/**
 * The topic's one resource. The permission was already decided by the route's
 * guard (and by the stream on every tick); the tenant is decided by RLS and the
 * explicit `tenant_id` predicates below.
 */
export async function resolvePushProgressResource(
  _context: ProgressTopicContext
): Promise<PushProgressResource | null> {
  return { resourceId: PUSH_PROGRESS_RESOURCE_ID };
}

export async function readPushHead(
  tx: Bun.SQL,
  tenantId: string
): Promise<string> {
  const rows = (await tx`
    SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros,
           id::text AS id
    FROM awcms_push_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `) as { micros: string; id: string }[];
  const row = rows[0];

  return row
    ? encodePushCursor({ micros: row.micros, messageId: row.id })
    : zeroPushCursor();
}

export async function isPushCursorHonourable(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string
): Promise<boolean> {
  const parsed = parsePushCursor(cursor);

  if (!parsed) return false;
  if (parsed.micros === "0") return parsed.messageId === NIL_UUID;

  // The row must still exist in THIS tenant (RLS) and not have been stamped
  // earlier than the position claims: a fabricated future position is refused
  // rather than silently skipping changes.
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_push_messages
    WHERE tenant_id = ${tenantId}
      AND id = ${parsed.messageId}
      AND updated_at >= timestamptz 'epoch' + (${parsed.micros}::bigint * interval '1 microsecond')
    LIMIT 1
  `) as { present: number }[];

  return rows.length > 0;
}

export async function readPushChangesSince(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string,
  limit: number
): Promise<ProgressChangesPage<PushProgressChange>> {
  const parsed = parsePushCursor(cursor);

  // Unreachable through the route (the cursor was validated or produced by the
  // server); answered as "too much to describe" rather than as "no changes".
  if (!parsed) return { items: [], more: true };

  const rows = (await tx`
    SELECT id::text AS id,
           status,
           updated_at,
           ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros
    FROM awcms_push_messages
    WHERE tenant_id = ${tenantId}
      AND (updated_at, id) > (
        timestamptz 'epoch' + (${parsed.micros}::bigint * interval '1 microsecond'),
        ${parsed.messageId}::uuid
      )
    ORDER BY updated_at, id
    LIMIT ${limit + 1}
  `) as {
    id: string;
    status: string;
    updated_at: Date | string;
    micros: string;
  }[];

  const more = rows.length > limit;
  const items = rows.slice(0, limit).flatMap((row) =>
    isStatus(row.status)
      ? [
          {
            cursor: encodePushCursor({
              micros: row.micros,
              messageId: row.id
            }),
            change: {
              id: row.id,
              status: row.status,
              updatedAt: new Date(row.updated_at).toISOString()
            }
          }
        ]
      : []
  );

  return { items, more };
}

/**
 * Counts per status over the counting window, each capped at
 * `PUSH_PROGRESS_COUNT_CAP` (see there). ONE statement: one bounded probe per
 * status, driven from the closed status list, every value bound exactly as the
 * stream binds it.
 */
export async function readPushCounts(
  tx: Bun.SQL,
  tenantId: string
): Promise<PushProgressCounts> {
  const rows = (await tx`
    SELECT s.status,
           (SELECT count(*)::int
            FROM (
              SELECT 1
              FROM awcms_push_messages m
              WHERE m.tenant_id = ${tenantId}
                AND m.status = s.status
                AND m.created_at >= now() - make_interval(days => ${PUSH_PROGRESS_COUNT_WINDOW_DAYS}::int)
              LIMIT ${PUSH_PROGRESS_COUNT_CAP}
            ) AS bounded) AS n
    FROM unnest(${tx.array([...PUSH_MESSAGE_STATUSES], "text")}::text[]) AS s(status)
  `) as { status: string; n: number }[];
  const counts = emptyCounts();

  for (const row of rows) {
    if (isStatus(row.status)) counts[row.status] = Number(row.n);
  }

  return counts;
}

/** The cursor's commit-time in ms, for the frame-lag metric. */
export function pushCursorTimestampMs(cursor: string): number | null {
  const parsed = parsePushCursor(cursor);

  if (!parsed || parsed.micros === "0") return null;

  return Math.floor(Number(parsed.micros) / 1000);
}

export const pushDeliveryProgressTopic: ProgressTopic<
  PushProgressResource,
  PushProgressCounts,
  PushProgressChange
> = {
  topic: PUSH_DELIVERY_PROGRESS_TOPIC,
  moduleKey: "push_delivery",
  authorize: PUSH_PROGRESS_GUARD,
  parseResourceId: parsePushProgressResourceId,
  resolveResource: (context) => resolvePushProgressResource(context),
  readHead: (context) => readPushHead(context.tx, context.tenantId),
  isCursorHonourable: (context, _resource, cursor) =>
    isPushCursorHonourable(context.tx, context.tenantId, cursor),
  readChangesSince: (context, _resource, cursor, limit) =>
    readPushChangesSince(context.tx, context.tenantId, cursor, limit),
  readCounts: (context) => readPushCounts(context.tx, context.tenantId),
  cursorTimestampMs: pushCursorTimestampMs
};

/** What the REST snapshot returns: the same projection the stream frames carry. */
export type PushProgressSnapshot = {
  v: 1;
  topic: string;
  resourceId: string;
  cursor: string;
  at: string;
  counts: PushProgressCounts;
  /** The counting window of `counts`, in days (messages created within it). */
  countWindowDays: number;
  /** Each count is capped here: a count equal to it means "at least this many". */
  countCap: number;
  /** The most recently changed messages (id, status, when), newest first. */
  recent: PushProgressChange[];
};

export async function readPushProgressSnapshot(
  context: ProgressTopicContext,
  recentLimit: number
): Promise<PushProgressSnapshot> {
  const { tx, tenantId } = context;
  // Head first, then counts: anything committed in between appears in the
  // counts and again later as a change, never the other way round.
  const cursor = await readPushHead(tx, tenantId);
  const counts = await readPushCounts(tx, tenantId);
  const rows = (await tx`
    SELECT id::text AS id, status, updated_at
    FROM awcms_push_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${recentLimit}
  `) as { id: string; status: string; updated_at: Date | string }[];

  return {
    v: 1,
    topic: PUSH_DELIVERY_PROGRESS_TOPIC,
    resourceId: PUSH_PROGRESS_RESOURCE_ID,
    cursor,
    at: context.now.toISOString(),
    counts,
    countWindowDays: PUSH_PROGRESS_COUNT_WINDOW_DAYS,
    countCap: PUSH_PROGRESS_COUNT_CAP,
    recent: rows.flatMap((row) =>
      isStatus(row.status)
        ? [
            {
              id: row.id,
              status: row.status,
              updatedAt: new Date(row.updated_at).toISOString()
            }
          ]
        : []
    )
  };
}
