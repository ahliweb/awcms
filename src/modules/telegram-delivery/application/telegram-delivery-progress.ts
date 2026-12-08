/**
 * The `telegram.delivery.progress` realtime topic (Issue #1597, a slice of #1171,
 * ADR-0178): live delivery progress of the tenant's Telegram queue, projected from
 * `awcms_telegram_messages` — the outbox that already is the system of record.
 *
 * Nothing here writes, enqueues, or calls a provider (ADR-0148 I10, R2). A frame
 * is derived from committed rows; a row is never derived from a frame. It
 * follows `whatsapp.sender.progress` (ADR-0154) with two differences that are
 * deliberate, not drift:
 *
 * - There is no sender or other owning resource: a Telegram queue belongs to the
 *   tenant, and `telegram_delivery.messages.read` already shows every row of it.
 *   So, like `inbox.status.progress`, the topic has ONE resource per tenant and
 *   no path id. A path id is "not found".
 * - There is no business scope on a Telegram message (no office, branch or
 *   business-scope column exists on `awcms_telegram_messages`; a message is
 *   addressed to a tenant user through a binding, and `messages.read` already
 *   shows every row of the queue to its holders), so there is no row filter.
 *   Who may see the topic is exactly who holds `telegram_delivery.progress.read`
 *   (default-deny through the chokepoint, decided at open AND on every tick).
 *
 * ## What a frame may carry (R7)
 *
 * Counts per status, and per changed message only its id, its status and when it
 * changed. Never the chat id (raw, ciphertext, hash or mask), the binding id, the
 * recipient (principal) id, the template key or its variables, the body, the
 * provider message id, the failure code or an error text.
 *
 * ## The cursor
 *
 * `tgm1.<updated_at in epoch microseconds>.<message id>` — a keyset position
 * over `(updated_at, id)` for this tenant, computed by PostgreSQL
 * (microsecond-exact; a JS `Date` would truncate to milliseconds and re-send or
 * skip rows at the boundary). A cursor naming a row of another tenant (RLS
 * hides it) or a purged row fails `isTelegramCursorHonourable` and the client is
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
import { TELEGRAM_DELIVERY_PROGRESS_TOPIC } from "../../_shared/realtime-topics";
import {
  TELEGRAM_MESSAGE_STATUSES,
  type TelegramMessageStatus
} from "../domain/telegram-constants";

export const TELEGRAM_PROGRESS_GUARD = {
  moduleKey: "telegram_delivery",
  activityCode: "progress",
  action: "read"
} as const;

/** The one resource of this topic: the tenant's Telegram queue. */
export const TELEGRAM_PROGRESS_RESOURCE_ID = "telegram";

/**
 * The counting window: counters cover messages CREATED in the last seven days.
 * A burst lives inside it; an all-time count would grow with the queue's whole
 * retention and be paid on every tick of every open stream.
 */
export const TELEGRAM_PROGRESS_COUNT_WINDOW_DAYS = 7;

/**
 * The cost ceiling of one count (audit M-1). A window of seven days can still
 * hold a very large queue, and the counts run on every tick of every open
 * stream, so a plain `GROUP BY` over the window is a scan whose size follows
 * the data. Each status is instead counted over AT MOST this many index
 * entries (`awcms_telegram_messages_progress_status_idx`, `sql/520`), so a tick
 * costs at most `statuses x cap` index entries however large the queue is.
 * A counter that equals the cap means "at least this many": the REST snapshot
 * and every frame state `countCap` so a client can render `10000+`.
 */
export const TELEGRAM_PROGRESS_COUNT_CAP = 10_000;

export type TelegramProgressCounts = Record<TelegramMessageStatus, number>;

export type TelegramProgressChange = {
  id: string;
  status: TelegramMessageStatus;
  updatedAt: string;
};

/** The topic has no per-resource state: seeing the topic is the permission. */
export type TelegramProgressResource = {
  resourceId: typeof TELEGRAM_PROGRESS_RESOURCE_ID;
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CURSOR_PATTERN = new RegExp(`^tgm1\\.(0|[1-9][0-9]{0,17})\\.(${UUID})$`);
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** The route has no path parameter; anything supplied is "not found". */
export function parseTelegramProgressResourceId(
  raw: string | undefined
): string | null {
  return raw === undefined || raw === "" ? TELEGRAM_PROGRESS_RESOURCE_ID : null;
}

export type ParsedTelegramCursor = { micros: string; messageId: string };

export function encodeTelegramCursor(cursor: ParsedTelegramCursor): string {
  return `tgm1.${cursor.micros}.${cursor.messageId}`;
}

export function parseTelegramCursor(raw: string): ParsedTelegramCursor | null {
  const match = CURSOR_PATTERN.exec(raw);

  return match ? { micros: match[1]!, messageId: match[2]! } : null;
}

/** "Nothing seen yet". */
export function zeroTelegramCursor(): string {
  return encodeTelegramCursor({ micros: "0", messageId: NIL_UUID });
}

function isStatus(value: string): value is TelegramMessageStatus {
  return (TELEGRAM_MESSAGE_STATUSES as readonly string[]).includes(value);
}

function emptyCounts(): TelegramProgressCounts {
  return Object.fromEntries(
    TELEGRAM_MESSAGE_STATUSES.map((status) => [status, 0])
  ) as TelegramProgressCounts;
}

/**
 * The topic's one resource. The permission was already decided by the route's
 * guard (and by the stream on every tick); the tenant is decided by RLS and the
 * explicit `tenant_id` predicates below.
 */
export async function resolveTelegramProgressResource(
  _context: ProgressTopicContext
): Promise<TelegramProgressResource | null> {
  return { resourceId: TELEGRAM_PROGRESS_RESOURCE_ID };
}

export async function readTelegramHead(
  tx: Bun.SQL,
  tenantId: string
): Promise<string> {
  const rows = (await tx`
    SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros,
           id::text AS id
    FROM awcms_telegram_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `) as { micros: string; id: string }[];
  const row = rows[0];

  return row
    ? encodeTelegramCursor({ micros: row.micros, messageId: row.id })
    : zeroTelegramCursor();
}

export async function isTelegramCursorHonourable(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string
): Promise<boolean> {
  const parsed = parseTelegramCursor(cursor);

  if (!parsed) return false;
  if (parsed.micros === "0") return parsed.messageId === NIL_UUID;

  // The row must still exist in THIS tenant (RLS) and not have been stamped
  // earlier than the position claims: a fabricated future position is refused
  // rather than silently skipping changes.
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_telegram_messages
    WHERE tenant_id = ${tenantId}
      AND id = ${parsed.messageId}
      AND updated_at >= timestamptz 'epoch' + (${parsed.micros}::bigint * interval '1 microsecond')
    LIMIT 1
  `) as { present: number }[];

  return rows.length > 0;
}

export async function readTelegramChangesSince(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string,
  limit: number
): Promise<ProgressChangesPage<TelegramProgressChange>> {
  const parsed = parseTelegramCursor(cursor);

  // Unreachable through the route (the cursor was validated or produced by the
  // server); answered as "too much to describe" rather than as "no changes".
  if (!parsed) return { items: [], more: true };

  const rows = (await tx`
    SELECT id::text AS id,
           status,
           updated_at,
           ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros
    FROM awcms_telegram_messages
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
            cursor: encodeTelegramCursor({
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
 * Counts per status over the counting window. ONE statement with every value
 * bound exactly as the stream binds it.
 */
export async function readTelegramCounts(
  tx: Bun.SQL,
  tenantId: string
): Promise<TelegramProgressCounts> {
  // The status list is a literal (a bound array would arrive as joined text,
  // the Bun.SQL array trap); `tests/telegram-delivery-progress.test.ts` pins it
  // to `TELEGRAM_MESSAGE_STATUSES`. Each status is counted over a LIMITed index
  // range, so the cost is bounded by the cap, not by the queue.
  const rows = (await tx`
    SELECT s.status,
           (SELECT count(*)::int
            FROM (
              SELECT 1
              FROM awcms_telegram_messages AS m
              WHERE m.tenant_id = ${tenantId}
                AND m.status = s.status
                AND m.created_at >= now() - make_interval(days => ${TELEGRAM_PROGRESS_COUNT_WINDOW_DAYS}::int)
              LIMIT ${TELEGRAM_PROGRESS_COUNT_CAP}
            ) AS bounded) AS n
    FROM (VALUES ('queued'), ('retry_wait'), ('sending'), ('sent'),
                 ('failed'), ('cancelled'), ('expired')) AS s(status)
  `) as { status: string; n: number }[];
  const counts = emptyCounts();

  for (const row of rows) {
    if (isStatus(row.status)) counts[row.status] = Number(row.n);
  }

  return counts;
}

/** The cursor's commit-time in ms, for the frame-lag metric. */
export function telegramCursorTimestampMs(cursor: string): number | null {
  const parsed = parseTelegramCursor(cursor);

  if (!parsed || parsed.micros === "0") return null;

  return Math.floor(Number(parsed.micros) / 1000);
}

export const telegramDeliveryProgressTopic: ProgressTopic<
  TelegramProgressResource,
  TelegramProgressCounts,
  TelegramProgressChange
> = {
  topic: TELEGRAM_DELIVERY_PROGRESS_TOPIC,
  moduleKey: "telegram_delivery",
  authorize: TELEGRAM_PROGRESS_GUARD,
  parseResourceId: parseTelegramProgressResourceId,
  resolveResource: (context) => resolveTelegramProgressResource(context),
  readHead: (context) => readTelegramHead(context.tx, context.tenantId),
  isCursorHonourable: (context, _resource, cursor) =>
    isTelegramCursorHonourable(context.tx, context.tenantId, cursor),
  readChangesSince: (context, _resource, cursor, limit) =>
    readTelegramChangesSince(context.tx, context.tenantId, cursor, limit),
  readCounts: (context) => readTelegramCounts(context.tx, context.tenantId),
  cursorTimestampMs: telegramCursorTimestampMs
};

/** What the REST snapshot returns: the same projection the stream frames carry. */
export type TelegramProgressSnapshot = {
  v: 1;
  topic: string;
  resourceId: string;
  cursor: string;
  at: string;
  counts: TelegramProgressCounts;
  /** The counting window of `counts`, in days (messages created within it). */
  countWindowDays: number;
  /** A counter equal to this is a lower bound ("at least"), not an exact count. */
  countCap: number;
  /** The most recently changed messages (id, status, when), newest first. */
  recent: TelegramProgressChange[];
};

export async function readTelegramProgressSnapshot(
  context: ProgressTopicContext,
  recentLimit: number
): Promise<TelegramProgressSnapshot> {
  const { tx, tenantId } = context;
  // Head first, then counts: anything committed in between appears in the
  // counts and again later as a change, never the other way round.
  const cursor = await readTelegramHead(tx, tenantId);
  const counts = await readTelegramCounts(tx, tenantId);
  const rows = (await tx`
    SELECT id::text AS id, status, updated_at
    FROM awcms_telegram_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${recentLimit}
  `) as { id: string; status: string; updated_at: Date | string }[];

  return {
    v: 1,
    topic: TELEGRAM_DELIVERY_PROGRESS_TOPIC,
    resourceId: TELEGRAM_PROGRESS_RESOURCE_ID,
    cursor,
    at: context.now.toISOString(),
    counts,
    countWindowDays: TELEGRAM_PROGRESS_COUNT_WINDOW_DAYS,
    countCap: TELEGRAM_PROGRESS_COUNT_CAP,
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
