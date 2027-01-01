/**
 * Which tenants a retention job walks (Issue #1939, epic #1397; owner decision
 * of 10 December 2026: the retention policy applies to every tenant that still
 * holds data, not only the `active` ones).
 *
 * A sweep that enumerates `WHERE status = 'active'` keeps personal data past its
 * window for exactly the tenants nobody is looking at: a suspended or inactive
 * tenant. Each retention job is bounded by its own predicate (and the database's
 * retention floor and the legal hold guard), never by tenant status.
 *
 * Pure: a fake SQL client for the helper, and source text for the jobs. The
 * behaviour against a real PostgreSQL is in
 * `tests/integration/retention-inactive-tenants.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";

import {
  fetchActiveTenants,
  fetchRetentionTenants
} from "../src/lib/jobs/batching";
import { stripComments } from "../scripts/lib/source-text";

const TENANTS = [
  { id: "t-active", status: "active" },
  { id: "t-suspended", status: "suspended" },
  { id: "t-inactive", status: "inactive" }
];

/** A minimal tagged-template client that answers `awcms_tenants` reads by their WHERE clause. */
function fakeTenantSql(): Bun.SQL {
  const client = (strings: TemplateStringsArray) => {
    const text = strings.join("?");

    if (!text.includes("FROM awcms_tenants")) {
      throw new Error(`unexpected statement: ${text}`);
    }

    const rows = /status\s*=\s*'active'/.test(text)
      ? TENANTS.filter((tenant) => tenant.status === "active")
      : TENANTS;

    return Promise.resolve(rows.map((tenant) => ({ id: tenant.id })));
  };

  return client as unknown as Bun.SQL;
}

describe("fetchRetentionTenants", () => {
  test("returns suspended and inactive tenants as well as active ones", async () => {
    const ids = (await fetchRetentionTenants(fakeTenantSql())).map(
      (tenant) => tenant.id
    );

    expect(ids).toEqual(["t-active", "t-suspended", "t-inactive"]);
  });

  test("the dispatch-side helper still returns only active tenants", async () => {
    const ids = (await fetchActiveTenants(fakeTenantSql())).map(
      (tenant) => tenant.id
    );

    expect(ids).toEqual(["t-active"]);
  });
});

/** Files whose tenant list comes from the shared `fetchRetentionTenants`. */
const SHARED_HELPER_JOBS = [
  "scripts/audit-log-purge.ts",
  "scripts/comments-retention.ts",
  "scripts/email-queue-purge.ts",
  "scripts/form-draft-purge.ts",
  "scripts/object-queue-purge.ts",
  "scripts/push-queue-purge.ts",
  "scripts/visitor-analytics-purge.ts",
  "src/modules/crm-leads/application/lead-retention-job.ts",
  "src/modules/data-lifecycle/application/account-erasure-notices.ts",
  "src/modules/data-lifecycle/application/archive-purge-job.ts",
  "src/modules/data-lifecycle/application/profile-erasure-notices-job.ts",
  "src/modules/data-lifecycle/application/retained-profile-anonymization-job.ts",
  "src/modules/data-lifecycle/application/retention-anonymization-job.ts",
  "src/modules/hr-payroll/application/hr-payroll-payout-retention-job.ts",
  "src/modules/media-library/application/media-registry-purge.ts",
  "src/modules/workflow-approval/application/workflow-retention-purge.ts"
];

/** Scripts that read `awcms_tenants` themselves, with no status predicate. */
const OWN_ALL_TENANT_QUERY_JOBS = [
  "scripts/crm-follow-up-retention-purge.ts",
  "scripts/domain-event-deliveries-purge.ts",
  "scripts/domain-event-events-purge.ts",
  "scripts/reporting-exports-purge.ts",
  "scripts/social-publishing-retention-purge.ts",
  "scripts/sync-retention-purge.ts",
  "scripts/telegram-queue-purge.ts",
  "scripts/whatsapp-queue-purge.ts"
];

/** Thin entrypoints: the tenant list is in the module job they run (listed above). */
const DELEGATING_ENTRYPOINTS: Record<string, string> = {
  "scripts/crm-leads-retention-sweep.ts":
    "src/modules/crm-leads/application/lead-retention-job.ts",
  "scripts/data-lifecycle-archive-purge.ts":
    "src/modules/data-lifecycle/application/archive-purge-job.ts",
  "scripts/data-lifecycle-retained-profile-anonymization.ts":
    "src/modules/data-lifecycle/application/retained-profile-anonymization-job.ts",
  "scripts/data-lifecycle-retention-anonymization-propose.ts":
    "src/modules/data-lifecycle/application/retention-anonymization-job.ts",
  "scripts/hr-payroll-payout-accounts-purge.ts":
    "src/modules/hr-payroll/application/hr-payroll-payout-retention-job.ts",
  "scripts/workflow-purge.ts":
    "src/modules/workflow-approval/application/workflow-retention-purge.ts"
};

/** Jobs that keep the `active` filter on purpose, each with the written reason. */
const ACTIVE_ONLY_WITH_REASON: Record<string, string> = {
  "scripts/edge-cache-purge.ts":
    "Delivery job first: it sends Varnish BANs for a live site, and its retention pass prunes only done/failed surrogate-key rows, which carry no personal data. A tenant that is off serves no site to invalidate.",
  "src/modules/channel-accounts/application/oauth-state-sweep-job.ts":
    "Expires short-lived OAuth handshake state of a connect flow nobody can complete for a tenant that is off; the rows hold no personal data."
};

const read = (path: string): string =>
  stripComments(readFileSync(path, "utf8"));

/** Any way of reading `awcms_tenants` with a status predicate, or the active-only helper. */
const ACTIVE_FILTER =
  /fetchActiveTenants|FROM\s+awcms_tenants\s+WHERE\s+status|awcms_tenants[^;`]*status\s*=\s*'active'/i;

describe("every retention job walks every tenant", () => {
  test.each(SHARED_HELPER_JOBS)("%s uses fetchRetentionTenants", (path) => {
    const source = read(path);

    expect(source).toContain("fetchRetentionTenants(");
    expect(source).not.toMatch(ACTIVE_FILTER);
  });

  test.each(SHARED_HELPER_JOBS)(
    "%s never lets iterateTenantsInBatches default to active tenants",
    (path) => {
      const source = read(path);
      const calls = source.split("iterateTenantsInBatches").length - 1;

      if (calls === 0) return;

      // Imports count once; every call site must hand it a `tenants` list.
      const callSites = [
        ...source.matchAll(/iterateTenantsInBatches(?:<[^>]*>)?\(/g)
      ];

      for (const site of callSites) {
        const start = site.index! + site[0].length;
        let depth = 1;
        let end = start;

        // The argument list, found by matching parentheses.
        while (end < source.length && depth > 0) {
          if (source[end] === "(") depth += 1;
          if (source[end] === ")") depth -= 1;
          end += 1;
        }

        expect(
          source.slice(start, end),
          `${path}: a call site has no tenants option`
        ).toMatch(/\btenants\b/);
      }
    }
  );

  test.each(OWN_ALL_TENANT_QUERY_JOBS)(
    "%s reads awcms_tenants with no status predicate",
    (path) => {
      const source = read(path);

      expect(source).toMatch(/FROM awcms_tenants/);
      expect(source).not.toMatch(ACTIVE_FILTER);
    }
  );

  test.each(Object.entries(DELEGATING_ENTRYPOINTS))(
    "%s delegates to a job that is itself covered",
    (entry, target) => {
      expect(existsSync(entry)).toBe(true);
      expect(SHARED_HELPER_JOBS).toContain(target);
      expect(readFileSync(entry, "utf8")).toContain(
        target.replace(/^src\//, "../src/").replace(/\.ts$/, "")
      );
    }
  );

  test("no retention entrypoint is left unclassified", () => {
    const classified = new Set([
      ...SHARED_HELPER_JOBS,
      ...OWN_ALL_TENANT_QUERY_JOBS,
      ...Object.keys(DELEGATING_ENTRYPOINTS),
      ...Object.keys(ACTIVE_ONLY_WITH_REASON),
      // The entrypoint of the OAuth state sweep; its job file is the one above.
      "scripts/channel-accounts-oauth-state-sweep.ts"
    ]);
    const found = readdirSync("scripts")
      .filter((name) => /\.ts$/.test(name))
      .filter((name) => /purge|retention|anonymi[sz]ation|sweep/.test(name))
      .map((name) => `scripts/${name}`);

    expect(found.filter((path) => !classified.has(path))).toEqual([]);
  });

  test("an active-only retention-adjacent job carries a written reason and still filters", () => {
    for (const [path, reason] of Object.entries(ACTIVE_ONLY_WITH_REASON)) {
      expect(reason.length, path).toBeGreaterThan(40);
      expect(read(path), path).toMatch(ACTIVE_FILTER);
    }
  });
});
