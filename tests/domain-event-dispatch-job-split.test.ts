/**
 * The domain-event dispatcher is split in two jobs by the descriptor marker
 * `requiresEmailRing` (Issue #1869, ADR-0179 section 2 as amended 2026-12-09).
 * Source and registry only, no database (the DB half is in
 * `tests/integration/domain-event-consumer-registry.integration.test.ts`).
 *
 * What goes red, and when:
 *
 * 1. a consumer is lost or runs twice: the two partitions must cover the whole
 *    registry with an empty intersection;
 * 2. a consumer that can enqueue mail is not marked (it would run in the job that
 *    holds no ring and consume its pending work), or a marked consumer cannot
 *    enqueue mail (a stale marker): `findEmailRingMarkerProblems` on the real
 *    registry AND on synthetic consumers, so the gate itself is proven live;
 * 3. the ring comes back into `domain-events:dispatch`: its script, its import
 *    closure, its job-scoped grant, the generated env file and the crontab are
 *    each held to "no ring", and the ring is present, only, in the email job.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  DENIED_JOB_GRANTS,
  JOB_SCOPED,
  validateJobScoped,
  type JobScopedSecret
} from "../scripts/jobs-env-allowlist";
import {
  EMAIL_RING_READER,
  EMAIL_REACH_STOP_FILES,
  analyseAllConsumers,
  analyseConsumerEmailReach,
  findEmailRingMarkerProblems,
  staticBindingsOf
} from "../scripts/lib/domain-event-consumer-email-reach";
import { traceImports } from "../scripts/lib/job-import-graph";
import { stripComments } from "../scripts/lib/source-text";
import { listModules } from "../src/modules";
import type { ModuleDomainEventConsumer } from "../src/modules/_shared/domain-event-consumer-contract";
import {
  filterBacklogRowsByPartition,
  type DomainEventBacklogRow
} from "../src/modules/domain-event-runtime/application/dispatch-domain-events";
import {
  DOMAIN_EVENT_CONSUMER_PARTITIONS,
  DOMAIN_EVENT_JOB_PARTITIONS,
  consumerInPartition
} from "../src/modules/domain-event-runtime/domain/consumer-partition";
import {
  collectDeclaredDomainEventConsumers,
  validateDomainEventConsumerDeclarations
} from "../src/modules/domain-event-runtime/domain/consumer-declarations";
import {
  buildDomainEventConsumerRegistry,
  listDomainEventConsumers,
  listDomainEventConsumersForPartition
} from "../src/modules/domain-event-runtime/infrastructure/consumer-registry";

const PLAIN_SCRIPT = "scripts/domain-events-dispatch.ts";
const EMAIL_SCRIPT = "scripts/domain-events-dispatch-email.ts";
const RING_ENV_FILE = "src/modules/email/domain/email-recipient-ring-env.ts";
const RING = "EMAIL_RECIPIENT_HASH_KEYS";

const code = (file: string) => stripComments(readFileSync(file, "utf8"));
const names = (consumers: readonly { name: string }[]) =>
  consumers.map((consumer) => consumer.name).sort();

describe("the two partitions cover the registry exactly once", () => {
  const all = listDomainEventConsumers();
  const ringFree = listDomainEventConsumersForPartition("ring_free");
  const emailRing = listDomainEventConsumersForPartition("email_ring");

  test("the registry is not vacuous and both job partitions have members", () => {
    expect(all.length).toBeGreaterThanOrEqual(8);
    expect(ringFree.length).toBeGreaterThan(0);
    expect(emailRing.length).toBeGreaterThan(0);
  });

  test("union is the whole registry, intersection is empty, and `all` is the registry", () => {
    const union = new Set([...names(ringFree), ...names(emailRing)]);

    expect([...union].sort()).toEqual(names(all));
    expect(ringFree.length + emailRing.length).toBe(all.length);
    expect(names(ringFree).filter((n) => names(emailRing).includes(n))).toEqual(
      []
    );
    expect(names(listDomainEventConsumersForPartition("all"))).toEqual(
      names(all)
    );
  });

  test("every consumer satisfies exactly one job partition", () => {
    for (const consumer of all) {
      const hits = DOMAIN_EVENT_JOB_PARTITIONS.filter((partition) =>
        consumerInPartition(consumer, partition)
      );

      expect(hits, consumer.name).toHaveLength(1);
    }
  });

  test("the marker is fail-closed: only an explicit true is an e-mail-ring consumer", () => {
    for (const value of [undefined, false, "true" as never, 1 as never]) {
      expect(
        consumerInPartition({ requiresEmailRing: value }, "email_ring")
      ).toBe(false);
      expect(
        consumerInPartition({ requiresEmailRing: value }, "ring_free")
      ).toBe(true);
    }
    expect(consumerInPartition({ requiresEmailRing: true }, "email_ring")).toBe(
      true
    );
    expect(consumerInPartition({ requiresEmailRing: true }, "ring_free")).toBe(
      false
    );
    expect(DOMAIN_EVENT_CONSUMER_PARTITIONS).toEqual([
      "ring_free",
      "email_ring",
      "all"
    ]);
  });

  test("hr_workforce's attendance-correction settler is the marked consumer today", () => {
    expect(names(emailRing)).toEqual([
      "hr_workforce.attendance_correction_settler"
    ]);
  });

  test("a non-boolean marker is refused by the registry validator", () => {
    const modules = listModules().map((module) =>
      module.key === "hr_workforce"
        ? {
            ...module,
            domainEventConsumers: (module.domainEventConsumers ?? []).map(
              (consumer): ModuleDomainEventConsumer => ({
                ...consumer,
                requiresEmailRing: "yes" as never
              })
            )
          }
        : module
    );
    const result = validateDomainEventConsumerDeclarations(modules);

    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.message).join("\n")).toContain(
      "requiresEmailRing must be a boolean"
    );
    expect(() => buildDomainEventConsumerRegistry(modules)).toThrow();
  });
});

describe("backlog gauges: each job reports its own consumers", () => {
  const row = (consumer_name: string): DomainEventBacklogRow => ({
    consumer_name,
    status: "pending",
    row_count: 1,
    oldest_age_seconds: 1
  });
  const rows = [
    row("hr_workforce.attendance_correction_settler"),
    row("reporting.event_activity_projector"),
    row("retired.consumer_no_longer_declared")
  ];

  test("marked consumers belong to the e-mail job; everything else, a retired name included, to the other", () => {
    expect(
      filterBacklogRowsByPartition(rows, "email_ring").map(
        (r) => r.consumer_name
      )
    ).toEqual(["hr_workforce.attendance_correction_settler"]);
    expect(
      filterBacklogRowsByPartition(rows, "ring_free").map(
        (r) => r.consumer_name
      )
    ).toEqual([
      "reporting.event_activity_projector",
      "retired.consumer_no_longer_declared"
    ]);
    expect(filterBacklogRowsByPartition(rows, "all")).toHaveLength(3);
  });
});

describe("the marker is held to the handlers (domain-events:consumers:check)", () => {
  const declared = collectDeclaredDomainEventConsumers(listModules());
  const analyses = analyseAllConsumers(declared);

  test("on the real registry every marker matches the code, and every consumer is traceable", () => {
    expect(findEmailRingMarkerProblems(analyses)).toEqual([]);
    expect(analyses.every((a) => a.untraceable.length === 0)).toBe(true);
    expect(analyses.every((a) => a.seeds.length > 0)).toBe(true);
  });

  test("exactly the settler reaches the keyed hash, and it is the marked one", () => {
    expect(
      analyses.filter((a) => a.reachesRing).map((a) => a.consumerName)
    ).toEqual(["hr_workforce.attendance_correction_settler"]);
    expect(analyses.filter((a) => a.marked).map((a) => a.consumerName)).toEqual(
      ["hr_workforce.attendance_correction_settler"]
    );
  });

  test("the registry stop is what keeps crm_follow_up.contact_signals out: without it the same seed reaches the ring", () => {
    const contactSignals = analyses.find(
      (a) => a.consumerName === "crm_follow_up.contact_signals"
    )!;

    expect(contactSignals.reachesRing).toBe(false);
    expect(
      contactSignals.seeds.some((seed) =>
        traceImports(seed).files.includes(EMAIL_RING_READER)
      )
    ).toBe(true);
    expect(EMAIL_REACH_STOP_FILES).toContain("src/modules/index.ts");
  });

  // Synthetic consumers: the handler's source text is the closure's own
  // (`handle.toString()`), so a stub that carries the text of an `import(...)`
  // is what the analysis reads, without the test importing anything.
  const synthetic = (
    handlerSource: string,
    requiresEmailRing: boolean | undefined
  ) => {
    const handle = Object.assign(async () => {}, {
      toString: () => handlerSource
    });

    return analyseConsumerEmailReach({
      ownerModuleKey: "hr_workforce",
      ownerStatus: "active",
      declaration: {
        name: "hr_workforce.synthetic",
        description: "synthetic",
        eventTypes: [],
        eventVersions: [],
        requiresEmailRing,
        handle
      } as ModuleDomainEventConsumer
    });
  };

  const MAIL = "../email/application/direct-address-notification";
  const WORKFLOW_MAIL =
    "../email/application/workflow-notification-port-adapter";

  test("an UNMARKED consumer whose handler imports the mail enqueue path fails the gate", () => {
    for (const specifier of [MAIL, WORKFLOW_MAIL]) {
      const analysis = synthetic(
        `async (tx) => { const m = await import("${specifier}"); await m.go(tx); }`,
        undefined
      );

      expect(analysis.reachesRing).toBe(true);
      expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
        "is not declared requiresEmailRing: true"
      );
    }
  });

  test("the same consumer, marked, passes", () => {
    const analysis = synthetic(
      `async (tx) => { await import("${MAIL}"); }`,
      true
    );

    expect(findEmailRingMarkerProblems([analysis])).toEqual([]);
  });

  test("a MARKED consumer that cannot reach mail is a stale marker and fails the gate", () => {
    const analysis = synthetic(
      'async (tx) => { await import("./application/hr-attendance-settlement"); }',
      true
    );

    expect(analysis.reachesRing).toBe(false);
    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "declared requiresEmailRing: true but its handler reaches no keyed"
    );
  });

  test("a computed import in a handler cannot be traced, so the gate fails instead of guessing", () => {
    const analysis = synthetic(
      "async (tx) => { await import(`../email/${which}`); }",
      undefined
    );
    const problems = findEmailRingMarkerProblems([analysis]);

    expect(problems.join("\n")).toContain("cannot be traced");
    expect(problems.join("\n")).toContain("computed dynamic import");
  });

  test("an import that resolves to no file fails the gate", () => {
    const analysis = synthetic(
      'async () => { await import("./application/not-a-file"); }',
      undefined
    );

    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "resolves to no file"
    );
  });

  test("a name the descriptor imported statically and the handler uses is a seed too", () => {
    expect(
      [
        ...staticBindingsOf(
          'import { A, type B, c as D } from "./x";\nimport E from "./y";\nimport type { F } from "./z";\nimport { G } from "pkg";'
        )
      ].sort()
    ).toEqual([
      ["A", "./x"],
      ["D", "./x"],
      ["E", "./y"]
    ]);

    const analysis = synthetic(
      "async () => { HR_WORKFORCE_MODULE_KEY; }",
      false
    );

    expect(analysis.seeds).toContain(
      "src/modules/hr-workforce/domain/hr-workforce-permissions.ts"
    );
  });
});

describe("domain-events:dispatch holds no ring; the email job is the only dispatcher that does", () => {
  test("the plain script names no ring, installs none and runs no preflight", () => {
    const source = code(PLAIN_SCRIPT);

    expect(source).not.toContain(RING);
    expect(source).not.toMatch(/email-recipient-ring/);
    expect(source).not.toContain("installEmailRecipientRingFromEnv");
    expect(source).not.toContain("emailRecipientRingPreflightRefusal");
    expect(source).toContain('jobName: "domain-events:dispatch"');
    expect(source).toContain('partition: "ring_free"');
  });

  test("the plain script's import closure never reaches the ring env file; the email script's does", () => {
    expect(traceImports(PLAIN_SCRIPT).files).not.toContain(RING_ENV_FILE);

    const email = traceImports(EMAIL_SCRIPT).files;

    expect(email).toContain(RING_ENV_FILE);
    expect(email).toContain(PLAIN_SCRIPT);
  });

  test("the email script installs the ring, preflights, and drains the marked partition", () => {
    const source = code(EMAIL_SCRIPT);

    expect(source).toContain("installEmailRecipientRingFromEnv();");
    expect(source).toContain("emailRecipientRingPreflightRefusal(");
    expect(source).toContain('partition: "email_ring"');
    expect(source).toContain(
      'DOMAIN_EVENTS_DISPATCH_EMAIL_JOB = "domain-events:dispatch-email"'
    );
  });

  test("the descriptor grants the ring to the email job and not to the plain one", () => {
    const email = listModules().find((module) => module.key === "email")!;
    const granted = (email.environment?.jobScoped ?? [])
      .filter((entry) => entry.name === RING)
      .flatMap((entry) => entry.jobs.map((job) => job.target));

    expect(granted).toContain("domain-events:dispatch-email");
    expect(granted).not.toContain("domain-events:dispatch");
  });

  test("the generated scoped env file hands the ring to the email job only", () => {
    const lines = readFileSync("ops/awcms-jobs.env-scoped", "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));

    expect(
      lines.filter(
        ([job, name]) => name === RING && job?.startsWith("domain-events:")
      )
    ).toEqual([["domain-events:dispatch-email", RING]]);
    expect(lines.some(([job]) => job === "domain-events:dispatch")).toBe(false);
  });

  test("the ring is not in the global env file either", () => {
    const global = readFileSync("ops/awcms-jobs.env-global", "utf8");

    expect(global.split("\n")).not.toContain(RING);
  });

  test("both jobs are scheduled, each under its own lock and log", () => {
    const crontab = readFileSync("ops/awcms-jobs.crontab", "utf8");
    const jobLines = crontab
      .split("\n")
      .filter((line) => /\bdomain-events:dispatch(-email)?\b/.test(line))
      .filter((line) => !line.startsWith("#"));

    expect(jobLines).toHaveLength(2);
    expect(
      jobLines.map((line) => /\$AWCMS_RUN_JOB (\S+)/.exec(line)?.[1])
    ).toEqual(["domain-events:dispatch", "domain-events:dispatch-email"]);
    expect(jobLines[0]).toContain("domain-events-dispatch.lock");
    expect(jobLines[1]).toContain("domain-events-dispatch-email.lock");
    expect(jobLines[0]).toContain("* * * * *");
    expect(jobLines[1]).toContain("* * * * *");
  });

  test("the deploy manifest runs the email job with the ring env file and the plain one without it", () => {
    const manifest = readFileSync("deploy/cron/awcms.crontab", "utf8");
    const lines = manifest.split("\n");
    const assignment = (name: string) =>
      lines.find((line) => line.startsWith(`${name}=`)) ?? "";
    const jobLine = (target: string) =>
      lines.find(
        (line) =>
          !line.startsWith("#") &&
          new RegExp(`\\s${target}\\s`).test(`${line} `)
      ) ?? "";

    expect(assignment("AWCMS_RUN")).not.toContain("email-ring.env");
    expect(assignment("AWCMS_RUN_EMAIL_RING")).toContain(
      "--env-file /etc/awcms/email-ring.env"
    );
    expect(jobLine("domain-events:dispatch")).toContain("$AWCMS_RUN ");
    expect(jobLine("domain-events:dispatch-email")).toContain(
      "$AWCMS_RUN_EMAIL_RING "
    );
  });

  test("package.json has both targets", () => {
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;

    expect(scripts["domain-events:dispatch"]).toBe(`bun ${PLAIN_SCRIPT}`);
    expect(scripts["domain-events:dispatch-email"]).toBe(`bun ${EMAIL_SCRIPT}`);
  });
});

describe("a grant of the ring to domain-events:dispatch is refused by decision", () => {
  const reads = new Map<string, string[]>([[RING, ["x"]]]);
  const grant = (target: string): JobScopedSecret => ({
    name: RING,
    reason: "a long enough reason for the synthetic entry",
    jobs: [{ target, reason: "a reason that is long enough" }]
  });

  test("the live map has no such grant", () => {
    expect(
      DENIED_JOB_GRANTS.filter((denied) =>
        JOB_SCOPED.some(
          (secret) =>
            secret.name === denied.name &&
            secret.jobs.some((job) => job.target === denied.target)
        )
      )
    ).toEqual([]);
  });

  test("a synthetic grant to the plain dispatcher fails validateJobScoped; one to the email job does not", () => {
    expect(
      validateJobScoped(reads, [grant("domain-events:dispatch")]).join("\n")
    ).toContain("denied by decision");
    expect(
      validateJobScoped(reads, [grant("domain-events:dispatch-email")])
    ).toEqual([]);
  });
});
