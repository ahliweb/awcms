/**
 * The structural half of the contact reveal and of the send destination (Issue
 * #2336, ADR-0153 addendum of 26 December 2026). Pure: no database. The
 * behavioural half is `tests/integration/crm-leads-contact-reveal.*` and
 * `tests/integration/crm-lead-contact-destination.*`.
 *
 * Each assertion names the mutation it answers:
 *   - count the attempts in the shared rate limiter         -> "PostgreSQL" fails;
 *   - look the lead up before the attempt is counted        -> "order" fails;
 *   - decide the second permission only when the first holds -> "order" fails;
 *   - read before writing the refusal's audit stamp         -> "one statement" fails;
 *   - read a key ring inside the shared port adapter        -> "jobs" fails;
 *   - import the decrypting adapter anywhere unreviewed     -> "importers" fails;
 *   - give the shared adapter a key ring somewhere else     -> "key ring" fails;
 *   - ask for `leads.read` after the attempt, or not at all -> "order" fails;
 *   - grant the permission to a role in the migration       -> "seed" fails.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";

import { stripComments } from "../scripts/lib/source-text";
import { CAPABILITY_CONTRACT_VERSIONS } from "../src/modules/_shared/capability-contract-versions";
import { CRM_LEADS_GUARDS } from "../src/modules/crm-leads/domain/crm-leads-constants";
import { crmLeadsModule } from "../src/modules/crm-leads/module";
import {
  isHighRiskAction,
  permissionKey
} from "../src/modules/identity-access/domain/access-control";

const APPLICATION = "src/modules/crm-leads/application";
const ROUTE =
  "src/pages/api/v1/crm-leads/leads/[id]/contact-points/[contactPointId]/reveal.ts";
const BUDGET = `${APPLICATION}/contact-reveal.ts`;
const SHARED_ADAPTER = `${APPLICATION}/crm-lead-port-adapter.ts`;
const DECRYPTING_ADAPTER = `${APPLICATION}/crm-lead-contact-port-adapter.ts`;
const source = (path: string) => stripComments(readFileSync(path, "utf8"));
const importsOf = (text: string) =>
  [...text.matchAll(/^import (type )?[\s\S]*?from "([^"]+)";/gm)].map(
    (match) => ({ typeOnly: Boolean(match[1]), from: match[2]! })
  );

/**
 * The files that may build an adapter able to decrypt a contact value. Empty
 * now: AWCMS itself sends to no lead. A product's composition root is added
 * here by a reviewed change, together with what it does with the value (see
 * `CrmLeadPort.resolveContactDestination`).
 */
const DECRYPTING_ADAPTER_IMPORTERS: readonly string[] = [];

describe("contact reveal: permission (Issue #2336)", () => {
  test("its own high-risk key, declared once, seeded, and given to no role by the migration", () => {
    const guard = CRM_LEADS_GUARDS.revealContactPoints;

    expect(
      permissionKey(guard.moduleKey, guard.activityCode, guard.action)
    ).toBe("crm_leads.contact_points.reveal");
    expect(isHighRiskAction(guard.action)).toBe(true);

    const declared = (crmLeadsModule.permissions ?? []).filter(
      (entry) => entry.activityCode === guard.activityCode
    );

    expect(declared.map((entry) => entry.action)).toEqual(["reveal"]);
    // Decided in the plan review: the two reveals that exist ask for no second
    // factor, and the flag would lock the feature out where MFA is off.
    expect(declared[0]!.requiresMfaEnrolment).toBeUndefined();

    const seed = readFileSync(
      "sql/1022_awcms_crm_leads_contact_reveal_permission.sql",
      "utf8"
    )
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(seed).toContain("('crm_leads', 'contact_points', 'reveal',");
    expect(seed).not.toMatch(/awcms_role_permissions|awcms_access_policies/);
  });
});

describe("contact reveal: the route", () => {
  const route = source(ROUTE);

  test("a machine credential is refused by declaration, and the limit is not the shared limiter's", () => {
    expect(route).toContain('machineWrite: "refuse"');
    expect(route).toContain("authorize: CRM_LEADS_GUARDS.revealContactPoints");

    // The 30 per hour is counted in PostgreSQL: a Redis outage must not turn
    // it into a limit per process.
    for (const text of [route, source(BUDGET)]) {
      expect(
        importsOf(text).filter(({ from }) => /rate-limit/.test(from))
      ).toEqual([]);
    }
  });

  test("order: switch, leads.read, keys, id shape, attempt, then BOTH decisions and the lookup, and only then the value and its audit row", () => {
    const steps = [
      "mutationRefusal(auth)",
      "authorizeInTransaction(",
      "return read.denied",
      "requireRings()",
      "badId(",
      "takeRevealSlot(",
      "CRM_LEADS_GUARDS.readLeads,\n      leadId",
      "CRM_LEADS_GUARDS.revealContactPoints,\n      leadId",
      "readRevealableContact(",
      "decryptFieldToString(",
      '"crm_leads.contact_point.reveal"'
    ];
    const handler = route.slice(route.indexOf("handler:"));
    const positions = steps.map((step) => handler.indexOf(step));

    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // Neither decision may be skipped because of the other.
    expect(handler).not.toMatch(/leadVisible\([\s\S]{0,160}\)\)?\s*(&&|\|\|)/);
  });

  test("it is not idempotent on purpose: a stored replay would keep the value 30 days", () => {
    expect(route).not.toMatch(/idempoten/i);
  });
});

describe("contact reveal: the count", () => {
  const budget = source(BUDGET);

  test("one statement takes the attempt, and one statement takes the refusal's audit stamp", () => {
    const writes = [...budget.matchAll(/\b(INSERT INTO|UPDATE)\s+awcms_/g)];

    expect(writes).toHaveLength(2);
    expect(budget).toMatch(
      /INSERT INTO awcms_crm_lead_contact_reveal_budgets[\s\S]*?ON CONFLICT[\s\S]*?DO UPDATE[\s\S]*?WHERE[\s\S]*?RETURNING/
    );
    expect(budget).toMatch(
      /UPDATE awcms_crm_lead_contact_reveal_budgets\s+SET refusal_audited_at[\s\S]*?WHERE[\s\S]*?refusal_audited_at IS NULL[\s\S]*?RETURNING/
    );
  });

  test("the database holds the same number as the code", () => {
    const table = readFileSync(
      "sql/1021_awcms_crm_lead_contact_reveal_budgets.sql",
      "utf8"
    );
    const limit = /REVEAL_LIMIT = (\d+)/.exec(budget)?.[1];

    expect(limit).toBe("30");
    expect(table).toMatch(
      new RegExp(`cardinality\\(attempted_at\\) <= ${limit}\\b`)
    );
  });
});

describe("the send destination", () => {
  test("jobs: the shared port adapter takes the ring as an argument and reads no environment", () => {
    const shared = source(SHARED_ADAPTER);

    expect(
      importsOf(shared).filter(
        ({ from, typeOnly }) => from.endsWith("crm-leads-config") && !typeOnly
      )
    ).toEqual([]);
    expect(shared).not.toContain("process.env");
  });

  test("importers of the adapter that decrypts are a reviewed list", () => {
    const importers: string[] = [];

    for (const root of ["src", "scripts"]) {
      for (const file of new Bun.Glob("**/*.{ts,tsx,mjs,astro}").scanSync(
        root
      )) {
        const path = `${root}/${file}`;

        if (path === DECRYPTING_ADAPTER) continue;
        if (source(path).includes("crm-lead-contact-port-adapter")) {
          importers.push(path);
        }
      }
    }

    expect(importers.sort()).toEqual([...DECRYPTING_ADAPTER_IMPORTERS].sort());
  });

  test("the shared adapter gets a key ring from the decrypting adapter only", () => {
    const callers: string[] = [];

    for (const root of ["src", "scripts"]) {
      for (const file of new Bun.Glob("**/*.{ts,tsx,mjs,astro}").scanSync(
        root
      )) {
        const path = `${root}/${file}`;

        if (path === SHARED_ADAPTER) continue;
        if (/\bcreateCrmLeadPortAdapter\(\s*[^\s)]/.test(source(path))) {
          callers.push(path);
        }
      }
    }

    expect(callers).toEqual([DECRYPTING_ADAPTER]);
  });

  test("the port is a new minor version", () => {
    expect(CAPABILITY_CONTRACT_VERSIONS.crm_lead).toBe("1.4.0");
    expect(readFileSync("awcms-family-compatibility.yaml", "utf8")).toContain(
      '    crm_lead: "1.4.0"'
    );
  });
});

describe("the contract", () => {
  test("the operation declares every answer, 429 with Retry-After included, and no Idempotency-Key", () => {
    const spec = parseYaml(
      readFileSync("openapi/modules/crm-leads.openapi.yaml", "utf8")
    ) as any;
    const operation =
      spec.paths[
        "/api/v1/crm-leads/leads/{id}/contact-points/{contactPointId}/reveal"
      ]?.post;

    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "429",
      "500",
      "503"
    ]);
    expect(operation.requestBody).toBeUndefined();
    expect(JSON.stringify(operation)).not.toContain("Idempotency-Key");
  });
});
