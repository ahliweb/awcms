/**
 * The deletion by age of visits and the anonymization of old comments wait while
 * the processing of that person's data is restricted (Issue #2463 step 3,
 * ADR-0203), against a real PostgreSQL, on the role the jobs run as in
 * production (`awcms_worker`) and with two tenants.
 *
 * MUTATION PROOFS each test is written against (not run locally; CI only):
 *
 * - Drop the clause of any statement -> "stay, and go after" goes RED.
 * - Drop the question about the session of an event, or about the events of a
 *   session -> "a session and its events are tied both ways" goes RED.
 * - Move a clause after the LIMIT -> "takes no place in a batch" goes RED.
 * - Drop the clause of the session DELETE -> "without events" goes RED.
 * - Drop an `[erased]` pass-through -> "already erased" goes RED.
 * - Drop `requested` from the status list -> the request tests go RED.
 * - Ask in a separate step that reads a failure as "nobody" -> "nothing is
 *   touched when the question cannot be answered" goes RED.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  anonymizeAgedComments,
  previewCommentsRetention
} from "../../src/modules/comments/application/comment-retention";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { ANONYMIZED_TEXT } from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { purgeVisitorAnalyticsData } from "../../src/modules/visitor-analytics/application/retention-purge";
import { VISITOR_ANALYTICS_SETTINGS_DEFAULTS } from "../../src/modules/visitor-analytics/domain/visitor-analytics-settings";

const T1 = "b2463300-0000-4000-8000-00000000000a";
const T2 = "b2463300-0000-4000-8000-00000000000b";

/** Past every period: session deletion (395 days) is the longest. */
const OLD_DAYS = 400;
/** Past the anonymize window (90 days) and the comment period used here. */
const IDLE_DAYS = 100;

type Person = { identityId: string; userId: string; profileId: string };

let counter = 0;
const staff = new Map<string, string>();

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error("awcms_worker is not activated, so nothing was tested.");
  }

  return false;
}

async function insertedId(rows: unknown): Promise<string> {
  return (rows as { id: string }[])[0]!.id;
}

async function person(tenant: string): Promise<Person> {
  counter += 1;

  const admin = getAdminSql();
  const profileId = await insertedId(
    await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenant}, 'person', ${`Person ${counter}`}) RETURNING id
    `
  );
  const identityId = await insertedId(
    await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenant}, ${profileId}, ${`v-${counter}@example.test`}, 'hash')
      RETURNING id
    `
  );
  const userId = await insertedId(
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenant}, ${identityId}) RETURNING id
    `
  );

  return { identityId, userId, profileId };
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function session(
  tenant: string,
  identityId: string | null,
  days: number
): Promise<string> {
  counter += 1;

  const at = daysAgo(days);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_visitor_sessions
        (tenant_id, visitor_key_hash, identity_id, area, ip_hash, ip_address,
         first_seen_at, last_seen_at, created_at)
      VALUES (${tenant}, ${`sha256:${counter}`}, ${identityId}, 'public',
              'sha256:ip', '198.51.100.7', ${at}, ${at}, ${at})
      RETURNING id
    `
  );
}

async function visit(
  tenant: string,
  sessionId: string,
  identityId: string | null,
  days: number
): Promise<string> {
  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_visit_events
        (tenant_id, visitor_session_id, identity_id, occurred_at, method, area,
         path_sanitized, human_status)
      VALUES (${tenant}, ${sessionId}, ${identityId}, ${daysAgo(days)}, 'GET',
              'public', '/', 'human')
      RETURNING id
    `
  );
}

/** An old session with one old event, and an idle session without events. */
type Visits = { session: string; event: string; idle: string };

async function oldVisits(
  tenant: string,
  who: Person | null,
  days: number = OLD_DAYS
): Promise<Visits> {
  const identityId = who?.identityId ?? null;
  const sessionId = await session(tenant, identityId, days);

  return {
    session: sessionId,
    event: await visit(tenant, sessionId, identityId, days),
    idle: await session(tenant, identityId, IDLE_DAYS)
  };
}

async function sessionState(
  id: string
): Promise<"absent" | "untouched" | "changed"> {
  const [row] = (await getAdminSql()`
    SELECT visitor_key_hash, ip_hash, host(ip_address) AS ip
    FROM awcms_visitor_sessions WHERE id = ${id}
  `) as {
    visitor_key_hash: string;
    ip_hash: string | null;
    ip: string | null;
  }[];

  if (!row) return "absent";

  return row.ip !== null &&
    row.ip_hash !== null &&
    !row.visitor_key_hash.startsWith("anonymized:")
    ? "untouched"
    : "changed";
}

async function eventExists(id: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_visit_events WHERE id = ${id}
  `) as unknown[];

  return rows.length > 0;
}

async function visitState(visits: Visits) {
  return {
    session: await sessionState(visits.session),
    event: await eventExists(visits.event),
    idle: await sessionState(visits.idle)
  };
}

const KEPT = { session: "untouched", event: true, idle: "untouched" } as const;
const GONE = { session: "absent", event: false, idle: "changed" } as const;

async function comment(
  tenant: string,
  author: Person | null,
  days: number = IDLE_DAYS
): Promise<string> {
  counter += 1;

  const admin = getAdminSql();
  const threadId = await insertedId(
    await admin`
      INSERT INTO awcms_comments_threads (tenant_id, resource_type, resource_id, locale, url)
      VALUES (${tenant}, 'blog_post', ${`r-${counter}`}, 'en', '/r')
      RETURNING id
    `
  );
  const at = daysAgo(days);

  return insertedId(
    await admin`
      INSERT INTO awcms_comments_comments
        (tenant_id, thread_id, body_text, author_kind, author_user_id,
         author_display_name, author_ip_hash, created_at, updated_at)
      VALUES (${tenant}, ${threadId}, 'Body',
              ${author ? "registered" : "anonymous"}, ${author?.userId ?? null},
              'Name', 'sha256:ip', ${at}, ${at})
      RETURNING id
    `
  );
}

/** Does the comment still name its author? */
async function named(id: string): Promise<boolean> {
  const [row] = (await getAdminSql()`
    SELECT author_display_name FROM awcms_comments_comments WHERE id = ${id}
  `) as { author_display_name: string | null }[];

  return row!.author_display_name !== null;
}

async function restrict(tenant: string, profileId: string): Promise<string> {
  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_processing_restrictions
        (tenant_id, profile_id, received_at, request_note, recorded_by)
      VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.', ${staff.get(tenant)!})
      RETURNING id
    `
  );
}

async function apply(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
}

async function lift(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

async function refuse(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'refused', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The law forbids it.', refusal_ground = 'law_forbids'
    WHERE id = ${id}
  `;
}

async function purgeVisits(tenant: string, batchLimit?: number): Promise<void> {
  await withTenantOrThrow(getWorkerRoleSql(), tenant, (tx) =>
    purgeVisitorAnalyticsData(
      tx,
      tenant,
      VISITOR_ANALYTICS_SETTINGS_DEFAULTS,
      new Date(),
      legalHoldGuardPortAdapter,
      batchLimit === undefined ? {} : { batchLimit }
    )
  );
}

async function anonymizeComments(
  tenant: string,
  batchLimit?: number
): Promise<number> {
  const result = await withTenantOrThrow(getWorkerRoleSql(), tenant, (tx) =>
    anonymizeAgedComments(tx, tenant, legalHoldGuardPortAdapter, {
      retentionDays: 90,
      ...(batchLimit === undefined ? {} : { batchLimit })
    })
  );

  return result.anonymizedCount;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("visits, comments and a processing restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [T1, "vis2463-a"],
      [T2, "vis2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
      staff.set(id, (await person(id)).userId);
    }
  });

  test("visits of a restricted person stay, and go after the restriction ends", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const kept = await oldVisits(T1, restricted);
    const others = await oldVisits(T1, await person(T1));
    const anonymous = await oldVisits(T1, null);
    const elsewhere = await oldVisits(T2, await person(T2));
    const request = await restrict(T1, restricted.profileId);

    // A request that waits for a decision already counts.
    await purgeVisits(T1);
    await purgeVisits(T2);

    expect(await visitState(kept)).toEqual(KEPT);
    expect(await visitState(others)).toEqual(GONE);
    expect(await visitState(anonymous)).toEqual(GONE);
    expect(await visitState(elsewhere)).toEqual(GONE);

    await apply(request);
    await purgeVisits(T1);

    expect(await visitState(kept)).toEqual(KEPT);

    await lift(request);
    await purgeVisits(T1);

    expect(await visitState(kept)).toEqual(GONE);
  });

  test("a session and its events are tied both ways", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // The session names the account, its event does not.
    const bySession = await session(T1, restricted.identityId, OLD_DAYS);
    const unnamedEvent = await visit(T1, bySession, null, OLD_DAYS);
    // The event names the account, its session does not.
    const unnamedSession = await session(T1, null, OLD_DAYS);
    const byEvent = await visit(
      T1,
      unnamedSession,
      restricted.identityId,
      OLD_DAYS
    );

    await restrict(T1, restricted.profileId);
    await purgeVisits(T1);

    expect(await eventExists(unnamedEvent)).toBe(true);
    expect(await eventExists(byEvent)).toBe(true);
    expect(await sessionState(bySession)).toBe("untouched");
    expect(await sessionState(unnamedSession)).toBe("untouched");
  });

  test("an old session of a restricted person without events is not deleted", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const empty = await session(T1, restricted.identityId, OLD_DAYS);

    await restrict(T1, restricted.profileId);
    await purgeVisits(T1);

    expect(await sessionState(empty)).toBe("untouched");
  });

  test("rows already erased at the person's request are not held", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const erased = await oldVisits(T1, restricted);
    // An event without an account, in a session that will be marked.
    const unnamed = await visit(T1, erased.session, null, OLD_DAYS);
    const written = await comment(T1, restricted);
    const admin = getAdminSql();

    // What the subject erasure writes into these columns.
    await admin`
      UPDATE awcms_visitor_sessions
      SET visitor_key_hash = ${ANONYMIZED_TEXT}, ip_hash = ${ANONYMIZED_TEXT},
          user_agent_hash = ${ANONYMIZED_TEXT},
          login_identifier_snapshot = ${ANONYMIZED_TEXT}, ip_address = NULL
      WHERE identity_id = ${restricted.identityId}
    `;
    await admin`
      UPDATE awcms_visit_events
      SET ip_hash = ${ANONYMIZED_TEXT}, user_agent_hash = ${ANONYMIZED_TEXT},
          geo = '{}'::jsonb
      WHERE identity_id = ${restricted.identityId}
    `;
    await admin`
      UPDATE awcms_comments_comments
      SET author_ip_hash = ${ANONYMIZED_TEXT},
          author_display_name = ${ANONYMIZED_TEXT}
      WHERE id = ${written}
    `;

    await restrict(T1, restricted.profileId);
    await purgeVisits(T1);

    expect(await eventExists(erased.event)).toBe(false);
    expect(await eventExists(unnamed)).toBe(false);
    expect(await sessionState(erased.session)).toBe("absent");

    const [idle] = (await admin`
      SELECT visitor_key_hash, identity_id, login_identifier_snapshot
      FROM awcms_visitor_sessions WHERE id = ${erased.idle}
    `) as {
      visitor_key_hash: string;
      identity_id: string | null;
      login_identifier_snapshot: string | null;
    }[];

    expect(idle!.visitor_key_hash).toStartWith("anonymized:");
    expect(idle!.identity_id).toBeNull();
    expect(idle!.login_identifier_snapshot).toBeNull();

    expect(await anonymizeComments(T1)).toBe(1);
    expect(await named(written)).toBe(false);
  });

  test("a restricted person takes no place in a batch of visits", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // The oldest rows of both tables are the restricted person's.
    const kept = await oldVisits(T1, restricted, OLD_DAYS + 10);
    const others = await oldVisits(T1, await person(T1));

    await restrict(T1, restricted.profileId);
    await purgeVisits(T1, 1);

    expect(await visitState(kept)).toEqual(KEPT);
    expect((await visitState(others)).event).toBe(false);
    expect(await sessionState(others.session)).toBe("absent");
  });

  test("comments of a restricted author keep the name until the restriction ends", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const kept = await comment(T1, restricted, IDLE_DAYS + 10);
    const others = await comment(T1, await person(T1));
    const anonymous = await comment(T1, null);
    const elsewhere = await comment(T2, await person(T2));
    const request = await restrict(T1, restricted.profileId);

    const preview = await withTenantOrThrow(getWorkerRoleSql(), T1, (tx) =>
      previewCommentsRetention(tx, T1, legalHoldGuardPortAdapter, {
        retentionDays: 90
      })
    );

    expect(preview.wouldAnonymize).toBe(2);

    // The oldest comment is the restricted one: it takes no place in the batch.
    expect(await anonymizeComments(T1, 1)).toBe(1);
    expect(await anonymizeComments(T1)).toBe(1);
    await anonymizeComments(T2);

    expect(await named(kept)).toBe(true);
    expect(await named(others)).toBe(false);
    expect(await named(anonymous)).toBe(false);
    expect(await named(elsewhere)).toBe(false);

    await apply(request);

    expect(await anonymizeComments(T1)).toBe(0);

    await lift(request);

    expect(await anonymizeComments(T1)).toBe(1);
    expect(await named(kept)).toBe(false);
  });

  test("a refused request holds nothing", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const visits = await oldVisits(T1, who);
    const written = await comment(T1, who);

    await refuse(await restrict(T1, who.profileId));
    await purgeVisits(T1);
    await anonymizeComments(T1);

    expect(await visitState(visits)).toEqual(GONE);
    expect(await named(written)).toBe(false);
  });

  test("nothing is touched when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const visits = await oldVisits(T1, who);
    const written = await comment(T1, who);
    const admin = getAdminSql();

    await admin.unsafe(
      "REVOKE SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions FROM awcms_worker"
    );

    try {
      await assertRejected(purgeVisits(T1), "purgeVisitorAnalyticsData");
      await assertRejected(anonymizeComments(T1), "anonymizeAgedComments");

      expect(await visitState(visits)).toEqual(KEPT);
      expect(await named(written)).toBe(true);
    } finally {
      await admin.unsafe(
        "GRANT SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions TO awcms_worker"
      );
    }
  });
});
