/**
 * Static pins of the confined-caller refusal on the outbox read surface
 * (Issue #1820 L6, ADR-0183 section 5). The behaviour is proved against a real
 * database by `tests/integration/domain-events-scope-confined.integration.test.ts`;
 * this file catches what only a source read can: a route that stops asking, an
 * ordering that lets the caller's input decide the answer, and the restated
 * rollback switch drifting from the one `crm_leads` owns.
 *
 * Pure: no database, no network.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { isCrmLeadsScopeEnforced } from "../src/modules/crm-leads/domain/crm-leads-constants";
import { isDomainEventScopeConfinementEnforced } from "../src/modules/domain-event-runtime/application/confined-caller-guard";

const read = (path: string) => readFileSync(path, "utf8");

/** Every route that returns an event or a delivery (with its event) to the caller. */
const OUTBOX_ROUTES = [
  "src/pages/api/v1/domain-events/events/index.ts",
  "src/pages/api/v1/domain-events/events/[id].ts",
  "src/pages/api/v1/domain-events/deliveries/index.ts",
  "src/pages/api/v1/domain-events/deliveries/[id].ts",
  "src/pages/api/v1/domain-events/deliveries/[id]/replay.ts"
];

describe("the restated rollback switch", () => {
  test("agrees with the one crm_leads owns, for every spelling", () => {
    for (const value of [
      undefined,
      "true",
      "false",
      "FALSE",
      "0",
      "no",
      "off",
      ""
    ]) {
      const env = (
        value === undefined ? {} : { CRM_LEADS_SCOPE_ENFORCED: value }
      ) as NodeJS.ProcessEnv;

      expect(isDomainEventScopeConfinementEnforced(env), String(value)).toBe(
        isCrmLeadsScopeEnforced(env)
      );
    }
  });
});

describe("every outbox read route asks the guard", () => {
  for (const path of OUTBOX_ROUTES) {
    test(`${path}: the refusal comes right after the authorization decision and before anything the caller named is read`, () => {
      const text = read(path);
      const decision = text.indexOf("await authorizeInTransaction(");
      const denied = text.indexOf("return auth.denied;", decision);
      const guard = text.indexOf("await refuseConfinedCaller(", denied);

      expect(decision).toBeGreaterThan(-1);
      expect(denied).toBeGreaterThan(decision);
      expect(guard).toBeGreaterThan(denied);

      // Nothing the caller named is looked at, parsed or validated first: the
      // first use of `url.searchParams`, a cursor, a limit or the id lookup
      // comes AFTER the guard (the id is only read from `params` above it).
      const after = text.slice(denied, guard);

      expect(after).not.toMatch(
        /searchParams|decodeSequenceCursor|decodeDirectionalCursor|parseSearchTerm|fetchDomainEvent|listDomainEvent|findIdempotencyRecord/
      );
    });
  }

  test("the guard is not skipped by any early return on SCOPE_CONFINED's own code", () => {
    const text = read(
      "src/modules/domain-event-runtime/application/confined-caller-guard.ts"
    );

    expect(text).toContain('SCOPE_CONFINED_ERROR_CODE = "SCOPE_CONFINED"');
    // Tenant-wide needs BOTH no confining assignment AND the key held tenant-wide.
    expect(text).toContain("queryCallerScopeConfined");
    expect(text).toContain("holdsTenantWidePermissionKey");
  });
});

describe("the admin screen asks the same question", () => {
  const page = read("src/pages/admin/domain-events.astro");

  test("the events and deliveries panels are gated on isConfinedOutboxReader, the consumers panel is not", () => {
    expect(page).toContain("isConfinedOutboxReader");
    expect(page).toContain('"domain_event_runtime.events.read"');
    expect(page).toContain('"domain_event_runtime.deliveries.read"');
    // The loader reads the filtered flags, never the raw entry answers.
    expect(page).toMatch(/readEvents\s*\?\s*await listDomainEventsPage/);
    expect(page).toMatch(
      /readDeliveries\s*\?\s*await listDomainEventDeliveriesPage/
    );
  });
});
