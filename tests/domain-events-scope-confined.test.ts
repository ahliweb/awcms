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

/**
 * Every route that returns an event or a delivery (with its event) to the
 * caller, or that pauses or resumes a consumer for every brand (same
 * tenant-wide effect as a replay; the pause answer carries cross-brand counts).
 */
const OUTBOX_ROUTES = [
  "src/pages/api/v1/domain-events/events/index.ts",
  "src/pages/api/v1/domain-events/events/[id].ts",
  "src/pages/api/v1/domain-events/deliveries/index.ts",
  "src/pages/api/v1/domain-events/deliveries/[id].ts",
  "src/pages/api/v1/domain-events/deliveries/[id]/replay.ts",
  "src/pages/api/v1/domain-events/consumers/[name]/pause.ts",
  "src/pages/api/v1/domain-events/consumers/[name]/resume.ts"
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

describe("every outbox route asks the guard", () => {
  for (const path of OUTBOX_ROUTES) {
    test(`${path}: the decision and the refusal come first, and nothing the caller named is parsed or validated before them`, () => {
      const text = read(path);
      const handler = text.search(/export const (GET|POST)\b/);
      const gate = text.indexOf("await authorizeOutboxReader(", handler);

      expect(handler).toBeGreaterThan(-1);
      expect(gate).toBeGreaterThan(handler);
      // The route no longer decides by hand: a hand-written decision would not
      // be refused for a confined caller, nor write the one deny row.
      expect(text).not.toContain("authorizeInTransaction(");
      expect(text).toContain("if (!gate.ok)");

      // Before the guard only the protocol and presence checks may run: tenant
      // header, route-param presence, bearer presence, the body-size ceiling
      // and the raw header/body reads. A parse, a validation, a lookup or a
      // value check there would let a caller who is confined, or who may not
      // read, tell a good input from a bad one by the status (400 versus 403).
      const before = text.slice(handler, gate);

      expect(before).not.toMatch(
        /searchParams|VALID_[A-Z_]+|decodeSequenceCursor|decodeDirectionalCursor|parseSearchTerm|Number\(|Number\.is|fetchDomainEvent|listDomainEvent|findIdempotencyRecord|\.length\s*(===|>|<)|\.has\(/
      );

      // The only 400s allowed above the guard are the ones about the REQUEST
      // ITSELF being incomplete (no tenant header, no route param), which a
      // caller learns identically whoever they are.
      for (const match of before.matchAll(/fail\(\s*400,\s*"([A-Z_]+)"/g)) {
        expect(["TENANT_REQUIRED", "VALIDATION_ERROR"]).toContain(match[1]!);
      }

      const validations = [
        ...before.matchAll(/fail\(\s*400,\s*"VALIDATION_ERROR",\s*"([^"]+)"/g)
      ].map((match) => match[1]!);

      for (const message of validations) {
        expect(message, `${path}: ${message}`).toMatch(/ is required\.$/);
      }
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
