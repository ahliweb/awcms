import { describe, expect, test } from "bun:test";

import { validateJobDescriptor } from "../src/modules/module-management/domain/job-registry";
import { fetchModuleJobs } from "../src/modules/module-management/application/job-registry";
import { listModules } from "../src/modules";

describe("validateJobDescriptor", () => {
  test("accepts a well-formed job descriptor", () => {
    const result = validateJobDescriptor({
      command: "bun run config:validate",
      purpose: "Validate required environment variables."
    });

    expect(result).toEqual({ valid: true });
  });

  test("rejects a command that isn't a bun run script", () => {
    const result = validateJobDescriptor({
      command: "npm run config:validate",
      purpose: "Validate required environment variables."
    });

    expect(result).toMatchObject({ valid: false });
    expect((result as { errors: string[] }).errors[0]).toContain(
      "bun run <script>"
    );
  });

  test("rejects a raw shell command", () => {
    const result = validateJobDescriptor({
      command: "rm -rf /tmp/whatever",
      purpose: "Something"
    });

    expect(result).toMatchObject({ valid: false });
  });

  test("rejects an empty purpose", () => {
    const result = validateJobDescriptor({
      command: "bun run config:validate",
      purpose: "   "
    });

    expect(result).toMatchObject({ valid: false });
  });

  test("collects multiple errors at once", () => {
    const result = validateJobDescriptor({
      command: "not-bun-at-all",
      purpose: ""
    });

    expect(result).toMatchObject({ valid: false });
    expect((result as { errors: string[] }).errors).toHaveLength(2);
  });
});

describe("fetchModuleJobs", () => {
  test("returns null for an unregistered module key", () => {
    expect(fetchModuleJobs("does_not_exist")).toBeNull();
  });

  test("returns an empty list for a registered module with no declared jobs", () => {
    // `tenant_admin` (Core, tenant/office data only) declares no scheduled
    // jobs — a stable "zero jobs" fixture for the base registry.
    expect(fetchModuleJobs("tenant_admin")).toEqual([]);
  });

  test("returns jobs scoped to one module, each tagged with its moduleKey", () => {
    const jobs = fetchModuleJobs("module_management");

    expect(jobs).toEqual([
      expect.objectContaining({
        moduleKey: "module_management",
        command: "bun run config:validate"
      }),
      expect.objectContaining({
        moduleKey: "module_management",
        command: "bun run modules:health-checks:purge"
      })
    ]);
  });

  test("returns every declared job across all modules when no moduleKey is given", () => {
    const jobs = fetchModuleJobs();
    const commands = jobs!.map((job) => job.command).sort();

    expect(commands).toEqual(
      [
        "bun run analytics:purge",
        "bun run analytics:rollup",
        // ADR-0044 §4 Fase 2. The only two entries here that are NOT scheduled:
        // an operator-run migration and the read-only readiness check that
        // gates its irreversible final step. Their descriptors exist so the
        // jobs are discoverable at all, and both retire along with the legacy
        // ad tables they read.
        "bun run blog:ads:drop-readiness",
        "bun run blog:ads:ingest",
        "bun run blog:portable-text:backfill",
        "bun run blog:publish:scheduled",
        "bun run booking:holds:expire",
        "bun run booking:reminders:dispatch",
        "bun run channel-accounts:authorization-notice",
        "bun run channel-accounts:oauth-state:sweep",
        "bun run channel-accounts:secrets:rekey",
        "bun run comments:retention",
        "bun run config:validate",
        // Issue #1165 (ADR-0159): escalations and staff notices of crm_follow_up.
        "bun run crm-follow-up:dispatch",
        "bun run crm-follow-up:retention:purge",
        "bun run crm-leads:contacts:rekey",
        "bun run crm-leads:funnel:refresh",
        "bun run crm-leads:retention:sweep",
        "bun run data-lifecycle:account-erasure-notices:queue",
        "bun run data-lifecycle:archive-purge",
        "bun run data-lifecycle:erasure-notices:queue",
        "bun run data-lifecycle:retained-profile-anonymization:run",
        "bun run data-lifecycle:retention-anonymization:propose",
        "bun run domain-events:deliveries:purge",
        "bun run domain-events:dispatch",
        "bun run domain-events:dispatch-email",
        "bun run domain-events:events:purge",
        "bun run email:dispatch",
        "bun run email:provider:health",
        "bun run email:queue:purge",
        "bun run email:senders:verify",
        "bun run email:templates:seed-defaults",
        "bun run entitlements:backfill",
        "bun run form-drafts:purge",
        "bun run hr-commission:intents:post",
        "bun run identity-access:business-scope:expiry",
        "bun run identity-access:delegated-access:expiry",
        "bun run identity-access:subscription-lifecycle",
        "bun run idn-regions:activate",
        "bun run idn-regions:import",
        "bun run idn-regions:rollback",
        "bun run inventory:balances:reconcile",
        "bun run logs:audit:purge",
        "bun run modules:health-checks:purge",
        "bun run news-media:reconcile",
        "bun run omes:repository-progress:poll",
        "bun run omnichannel-inbox:sla",
        "bun run payroll:catalog-boundary:job",
        "bun run push:auth-secret:backfill",
        "bun run push:auth-secret:rekey",
        "bun run push:dispatch",
        "bun run push:queue:purge",
        "bun run reporting:exports:dispatch",
        // Issue #1969: expired export artifacts and their run rows.
        "bun run reporting:exports:purge",
        "bun run reporting:projections:refresh",
        "bun run site-search:reconcile",
        "bun run social-publishing:dispatch",
        "bun run social-publishing:retention:purge",
        "bun run social-publishing:token-exchange",
        "bun run social-publishing:token-refresh",
        "bun run sync:objects:dispatch",
        "bun run sync:objects:purge",
        // Issue #1695: retention of the two PII sync tables.
        "bun run sync:retention:purge",
        "bun run telegram:chat:rekey",
        "bun run telegram:dispatch",
        "bun run telegram:queue:purge",
        "bun run telegram-engagement:dispatch",
        "bun run tenant-domain:dns:sync",
        "bun run whatsapp:dispatch",
        "bun run whatsapp:media:fetch",
        "bun run whatsapp:meta:preflight",
        "bun run whatsapp:queue:purge",
        "bun run workflow:escalations:dispatch",
        "bun run workflow:purge"
      ].sort()
    );
  });

  test("every real registered job descriptor passes shape validation", () => {
    const jobs = fetchModuleJobs()!;
    expect(jobs.length).toBeGreaterThan(0);

    for (const job of jobs) {
      const result = validateJobDescriptor(job);
      expect(result).toEqual({ valid: true });
    }
  });

  test("every real registered job descriptor's declared moduleKey is an actual registered module", () => {
    const registeredKeys = new Set(listModules().map((d) => d.key));

    for (const job of fetchModuleJobs()!) {
      expect(registeredKeys.has(job.moduleKey)).toBe(true);
    }
  });
});
