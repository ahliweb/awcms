/**
 * The `email.delivery.progress` realtime topic (Issue #1597, a slice of #1171,
 * ADR-0178): live delivery progress of the tenant's email queue, projected from
 * `awcms_email_messages` — the outbox that already is the system of record.
 *
 * Nothing here writes, enqueues, or calls a provider (ADR-0148 I10, R2). A frame
 * is derived from committed rows; a row is never derived from a frame. It
 * follows `whatsapp.sender.progress` (ADR-0154) with two differences that are
 * deliberate, not drift:
 *
 * - There is no sender or other owning resource: the email queue belongs to the
 *   tenant, and `email.message.read` already shows every row of it. So, like
 *   `inbox.status.progress`, the topic has ONE resource per tenant and no path
 *   id. A path id is "not found".
 * - There is NO row filter, deliberately and stated plainly: a message CAN carry
 *   a business scope (`business_scope_type`/`business_scope_id`, `sql/346`), but
 *   `GET /api/v1/email/messages` (`email.message.read`) does not confine rows by
 *   it either, and this topic exposes strictly less than that list (counts, an
 *   id, a status and a time; never an address, subject, sender or scope). A
 *   holder of `email.progress.read` sees the tenant's whole queue in counts, and
 *   nothing of another tenant. Confining rows to a caller's business scopes, as
 *   `whatsapp.sender.progress` does, is an open decision recorded in the module
 *   README. Who may see the topic is exactly who holds `email.progress.read`
 *   (default-deny through the chokepoint, decided at open AND on every tick).
 *
 * ## What a frame may carry (R7)
 *
 * Counts per status, and per changed message only its id, its status and when it
 * changed. Never the recipient address (raw, masked or hashed), the subject, the
 * template variables, the sender, the business scope, the provider name or
 * message id, the category, the correlation id or an error text.
 *
 * ## The cursor
 *
 * `eml1.<updated_at in epoch microseconds>.<message id>` — a keyset position
 * over `(updated_at, id)` for this tenant, computed by PostgreSQL
 * (microsecond-exact; a JS `Date` would truncate to milliseconds and re-send or
 * skip rows at the boundary). A cursor naming a row of another tenant (RLS
 * hides it) or a purged row fails `isEmailCursorHonourable` and the client is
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
import { EMAIL_DELIVERY_PROGRESS_TOPIC } from "../../_shared/realtime-topics";
import type { EmailMessageStatus } from "./email-message-directory";

/**
 * The statuses of `awcms_email_messages.status` (the CHECK of `sql/014`), in
 * that order. `tests/email-delivery-progress.test.ts` pins this list to the
 * CHECK, to the `EmailMessageStatus` union and to the literal list of the count.
 */
export const EMAIL_PROGRESS_STATUSES = [
  "queued",
  "sending",
  "sent",
  "failed",
  "retry_wait",
  "cancelled",
  "suppressed"
] as const satisfies readonly EmailMessageStatus[];

export const EMAIL_PROGRESS_GUARD = {
  moduleKey: "email",
  activityCode: "progress",
  action: "read"
} as const;

/** The one resource of this topic: the tenant's email queue. */
export const EMAIL_PROGRESS_RESOURCE_ID = "email";

/**
 * The counting window: counters cover messages CREATED in the last seven days.
 * A burst lives inside it; an all-time count would grow with the queue's whole
 * retention and be paid on every tick of every open stream.
 */
export const EMAIL_PROGRESS_COUNT_WINDOW_DAYS = 7;

/**
 * The cost ceiling of one count (audit M-1). A window of seven days can still
 * hold a very large queue, and the counts run on every tick of every open
 * stream, so a plain `GROUP BY` over the window is a scan whose size follows
 * the data. Each status is instead counted over AT MOST this many index
 * entries (`awcms_email_messages_progress_status_idx`, `sql/590`), so a tick
 * costs at most `statuses x cap` index entries however large the queue is.
 * A counter that equals the cap means "at least this many": the REST snapshot
 * and every frame state `countCap` so a client can render `10000+`.
 */
export const EMAIL_PROGRESS_COUNT_CAP = 10_000;

export type EmailProgressCounts = Record<EmailMessageStatus, number>;

export type EmailProgressChange = {
  id: string;
  status: EmailMessageStatus;
  updatedAt: string;
};

/** The topic has no per-resource state: seeing the topic is the permission. */
export type EmailProgressResource = {
  resourceId: typeof EMAIL_PROGRESS_RESOURCE_ID;
};

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CURSOR_PATTERN = new RegExp(`^eml1\\.(0|[1-9][0-9]{0,17})\\.(${UUID})$`);
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** The route has no path parameter; anything supplied is "not found". */
export function parseEmailProgressResourceId(
  raw: string | undefined
): string | null {
  return raw === undefined || raw === "" ? EMAIL_PROGRESS_RESOURCE_ID : null;
}

export type ParsedEmailCursor = { micros: string; messageId: string };

export function encodeEmailCursor(cursor: ParsedEmailCursor): string {
  return `eml1.${cursor.micros}.${cursor.messageId}`;
}

export function parseEmailCursor(raw: string): ParsedEmailCursor | null {
  const match = CURSOR_PATTERN.exec(raw);

  return match ? { micros: match[1]!, messageId: match[2]! } : null;
}

/** "Nothing seen yet". */
export function zeroEmailCursor(): string {
  return encodeEmailCursor({ micros: "0", messageId: NIL_UUID });
}

function isStatus(value: string): value is EmailMessageStatus {
  return (EMAIL_PROGRESS_STATUSES as readonly string[]).includes(value);
}

function emptyCounts(): EmailProgressCounts {
  return Object.fromEntries(
    EMAIL_PROGRESS_STATUSES.map((status) => [status, 0])
  ) as EmailProgressCounts;
}

/**
 * The topic's one resource. The permission was already decided by the route's
 * guard (and by the stream on every tick); the tenant is decided by RLS and the
 * explicit `tenant_id` predicates below.
 */
export async function resolveEmailProgressResource(
  _context: ProgressTopicContext
): Promise<EmailProgressResource | null> {
  return { resourceId: EMAIL_PROGRESS_RESOURCE_ID };
}

export async function readEmailHead(
  tx: Bun.SQL,
  tenantId: string
): Promise<string> {
  const rows = (await tx`
    SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros,
           id::text AS id
    FROM awcms_email_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `) as { micros: string; id: string }[];
  const row = rows[0];

  return row
    ? encodeEmailCursor({ micros: row.micros, messageId: row.id })
    : zeroEmailCursor();
}

export async function isEmailCursorHonourable(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string
): Promise<boolean> {
  const parsed = parseEmailCursor(cursor);

  if (!parsed) return false;
  if (parsed.micros === "0") return parsed.messageId === NIL_UUID;

  // The row must still exist in THIS tenant (RLS) and not have been stamped
  // earlier than the position claims: a fabricated future position is refused
  // rather than silently skipping changes.
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_email_messages
    WHERE tenant_id = ${tenantId}
      AND id = ${parsed.messageId}
      AND updated_at >= timestamptz 'epoch' + (${parsed.micros}::bigint * interval '1 microsecond')
    LIMIT 1
  `) as { present: number }[];

  return rows.length > 0;
}

export async function readEmailChangesSince(
  tx: Bun.SQL,
  tenantId: string,
  cursor: string,
  limit: number
): Promise<ProgressChangesPage<EmailProgressChange>> {
  const parsed = parseEmailCursor(cursor);

  // Unreachable through the route (the cursor was validated or produced by the
  // server); answered as "too much to describe" rather than as "no changes".
  if (!parsed) return { items: [], more: true };

  const rows = (await tx`
    SELECT id::text AS id,
           status,
           updated_at,
           ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros
    FROM awcms_email_messages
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
            cursor: encodeEmailCursor({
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
export async function readEmailCounts(
  tx: Bun.SQL,
  tenantId: string
): Promise<EmailProgressCounts> {
  // The status list is a literal (a bound array would arrive as joined text,
  // the Bun.SQL array trap); `tests/email-progress.test.ts` pins it
  // to `EMAIL_PROGRESS_STATUSES`. Each status is counted over a LIMITed index
  // range, so the cost is bounded by the cap, not by the queue.
  const rows = (await tx`
    SELECT s.status,
           (SELECT count(*)::int
            FROM (
              SELECT 1
              FROM awcms_email_messages AS m
              WHERE m.tenant_id = ${tenantId}
                AND m.status = s.status
                AND m.created_at >= now() - make_interval(days => ${EMAIL_PROGRESS_COUNT_WINDOW_DAYS}::int)
              LIMIT ${EMAIL_PROGRESS_COUNT_CAP}
            ) AS bounded) AS n
    FROM (VALUES ('queued'), ('sending'), ('sent'), ('failed'),
                 ('retry_wait'), ('cancelled'), ('suppressed')) AS s(status)
  `) as { status: string; n: number }[];
  const counts = emptyCounts();

  for (const row of rows) {
    if (isStatus(row.status)) counts[row.status] = Number(row.n);
  }

  return counts;
}

/** The cursor's commit-time in ms, for the frame-lag metric. */
export function emailCursorTimestampMs(cursor: string): number | null {
  const parsed = parseEmailCursor(cursor);

  if (!parsed || parsed.micros === "0") return null;

  return Math.floor(Number(parsed.micros) / 1000);
}

export const emailDeliveryProgressTopic: ProgressTopic<
  EmailProgressResource,
  EmailProgressCounts,
  EmailProgressChange
> = {
  topic: EMAIL_DELIVERY_PROGRESS_TOPIC,
  moduleKey: "email",
  authorize: EMAIL_PROGRESS_GUARD,
  parseResourceId: parseEmailProgressResourceId,
  resolveResource: (context) => resolveEmailProgressResource(context),
  readHead: (context) => readEmailHead(context.tx, context.tenantId),
  isCursorHonourable: (context, _resource, cursor) =>
    isEmailCursorHonourable(context.tx, context.tenantId, cursor),
  readChangesSince: (context, _resource, cursor, limit) =>
    readEmailChangesSince(context.tx, context.tenantId, cursor, limit),
  readCounts: (context) => readEmailCounts(context.tx, context.tenantId),
  cursorTimestampMs: emailCursorTimestampMs
};

/** What the REST snapshot returns: the same projection the stream frames carry. */
export type EmailProgressSnapshot = {
  v: 1;
  topic: string;
  resourceId: string;
  cursor: string;
  at: string;
  counts: EmailProgressCounts;
  /** The counting window of `counts`, in days (messages created within it). */
  countWindowDays: number;
  /** A counter equal to this is a lower bound ("at least"), not an exact count. */
  countCap: number;
  /** The most recently changed messages (id, status, when), newest first. */
  recent: EmailProgressChange[];
};

export async function readEmailProgressSnapshot(
  context: ProgressTopicContext,
  recentLimit: number
): Promise<EmailProgressSnapshot> {
  const { tx, tenantId } = context;
  // Head first, then counts: anything committed in between appears in the
  // counts and again later as a change, never the other way round.
  const cursor = await readEmailHead(tx, tenantId);
  const counts = await readEmailCounts(tx, tenantId);
  const rows = (await tx`
    SELECT id::text AS id, status, updated_at
    FROM awcms_email_messages
    WHERE tenant_id = ${tenantId}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${recentLimit}
  `) as { id: string; status: string; updated_at: Date | string }[];

  return {
    v: 1,
    topic: EMAIL_DELIVERY_PROGRESS_TOPIC,
    resourceId: EMAIL_PROGRESS_RESOURCE_ID,
    cursor,
    at: context.now.toISOString(),
    counts,
    countWindowDays: EMAIL_PROGRESS_COUNT_WINDOW_DAYS,
    countCap: EMAIL_PROGRESS_COUNT_CAP,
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
