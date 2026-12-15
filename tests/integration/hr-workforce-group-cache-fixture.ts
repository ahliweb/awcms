/**
 * Bulk fixture for the closed-week aggregate cache tests (Issue #1990): a tenant
 * with `employees` employments spread over `offices` offices (plus none without
 * an office), each with one published 8-hour work shift on the Tuesday of the
 * fixture week and a punctual clock-in and clock-out.
 *
 * Rows are written by the superuser channel with `session_replication_role =
 * replica`, so the per-row guards (attendance back-dating bound, shift overlap)
 * do not run: this is a seed, not a path under test.
 */
import { getAdminSql } from "./harness";

/** Monday 00:00Z of the fixture week, and the Monday after it. */
export const FIXTURE_WEEK_FROM = new Date("2026-11-02T00:00:00.000Z");
export const FIXTURE_WEEK_TO = new Date("2026-11-09T00:00:00.000Z");
/** Long after the week closed AND settled (week end + 24 h + margin). */
export const FIXTURE_NOW_SETTLED = new Date("2026-11-20T12:00:00.000Z");
/** The week has ended, but its settle window has not elapsed. */
export const FIXTURE_NOW_UNSETTLED = new Date("2026-11-09T10:00:00.000Z");

const TUESDAY = new Date("2026-11-03T00:00:00.000Z");

const hex12 = (prefix: string) => `md5($1::text || '${prefix}' || g::text)`;

export type FixtureTenant = {
  tenantId: string;
  officeIds: string[];
  employees: number;
};

export async function seedWorkforceTenant(input: {
  tenantId: string;
  code: string;
  employees: number;
  offices: number;
  /** Employments whose shift/attendance rows are written (the rest have none). */
  withShifts?: number;
}): Promise<FixtureTenant> {
  const admin = getAdminSql();
  const { tenantId } = input;
  const withShifts = input.withShifts ?? input.employees;

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${input.code}, ${input.code})
  `;

  const officeIds: string[] = [];

  for (let index = 0; index < input.offices; index += 1) {
    const office = (await admin`
      INSERT INTO awcms_offices (tenant_id, office_code, office_name)
      VALUES (${tenantId}, ${`o${index}`}, ${`Office ${index}`}) RETURNING id
    `) as { id: string }[];

    officeIds.push(office[0]!.id);
  }

  const startsAt = new Date(TUESDAY.getTime() + 8 * 3_600_000).toISOString();
  const endsAt = new Date(TUESDAY.getTime() + 16 * 3_600_000).toISOString();

  await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    await tx.unsafe(
      `INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
       SELECT (${hex12("a")})::uuid, $1::uuid, 'person', 'Fixture ' || g
         FROM generate_series(1, $2::int) AS g`,
      [tenantId, input.employees]
    );
    await tx.unsafe(
      `INSERT INTO awcms_hr_employments
         (id, tenant_id, profile_id, employee_no, hired_on)
       SELECT (${hex12("b")})::uuid, $1::uuid, (${hex12("a")})::uuid,
              'F' || g, DATE '2026-01-05'
         FROM generate_series(1, $2::int) AS g`,
      [tenantId, input.employees]
    );
    await tx.unsafe(
      `INSERT INTO awcms_hr_employment_terms
         (tenant_id, employment_id, office_id, employment_type, status,
          effective_from)
       SELECT $1::uuid, (${hex12("b")})::uuid,
              ($3::uuid[])[1 + (g % $4::int)], 'permanent', 'active',
              DATE '2026-01-05'
         FROM generate_series(1, $2::int) AS g`,
      [tenantId, input.employees, officeIds, input.offices]
    );
    await tx.unsafe(
      `INSERT INTO awcms_hr_shift_assignments
         (tenant_id, employment_id, kind, starts_at, ends_at, time_zone,
          status, published_at)
       SELECT $1::uuid, (${hex12("b")})::uuid, 'work', $3::timestamptz,
              $4::timestamptz, 'UTC', 'published', now()
         FROM generate_series(1, $2::int) AS g`,
      [tenantId, withShifts, startsAt, endsAt]
    );
    await tx.unsafe(
      `INSERT INTO awcms_hr_attendance_events
         (tenant_id, employment_id, kind, occurred_at, source, client_event_key)
       SELECT $1::uuid, (${hex12("b")})::uuid, k.kind, k.at::timestamptz,
              'kiosk', k.kind || '-' || g
         FROM generate_series(1, $2::int) AS g,
              (VALUES ('clock_in', $3::text), ('clock_out', $4::text)) AS k(kind, at)`,
      [tenantId, withShifts, startsAt, endsAt]
    );
  });

  // Production tables carry statistics (autovacuum analyzes them); a freshly
  // bulk-loaded fixture does not, and the planner would choose for empty tables.
  await admin.unsafe(
    "ANALYZE awcms_hr_employments, awcms_hr_employment_terms, awcms_hr_shift_assignments, awcms_hr_attendance_events"
  );

  return { tenantId, officeIds, employees: input.employees };
}

/** The employment id of the `n`th employee (1-based), by its employee number. */
export async function fixtureEmploymentId(
  tenantId: string,
  n: number
): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_hr_employments
    WHERE tenant_id = ${tenantId} AND employee_no = ${`F${n}`}
  `) as { id: string }[];

  return rows[0]!.id;
}
