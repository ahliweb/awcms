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
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DENIED_JOB_GRANTS,
  JOB_SCOPED,
  deniedGrantProblems,
  validateJobScoped,
  type JobScopedSecret
} from "../scripts/jobs-env-allowlist";
import {
  EMAIL_RING_READER,
  EMAIL_REACH_STOP_FILES,
  analyseAllConsumers,
  analyseConsumerEmailReach,
  findEmailRingMarkerProblems,
  staticBindingsOf,
  topLevelDeclarationsOf
} from "../scripts/lib/domain-event-consumer-email-reach";
import { traceImports } from "../scripts/lib/job-import-graph";
import {
  RING_IN_RING_FREE_ENVIRONMENT_MARKER,
  ringVariablesInEnvironment
} from "../scripts/domain-events-dispatch";
import {
  isEmailRecipientRingAvailable,
  emailRecipientHashesFor
} from "../src/modules/email/domain/email-recipient-hash";
import { installEmailRecipientRingFromEnv } from "../src/modules/email/domain/email-recipient-ring-env";
import {
  RingForbiddenInRingFreeJob,
  forbiddenEmailRecipientRingSource,
  installEmailRecipientRingSource
} from "../src/modules/email/domain/email-recipient-ring-source";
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

  test("the e-mail job reports its own consumers; the ring-free job reports every consumer, so a stalled marked consumer is seen even when the e-mail job is not scheduled (audit M-3)", () => {
    expect(
      filterBacklogRowsByPartition(rows, "email_ring").map(
        (r) => r.consumer_name
      )
    ).toEqual(["hr_workforce.attendance_correction_settler"]);
    expect(
      filterBacklogRowsByPartition(rows, "ring_free").map(
        (r) => r.consumer_name
      )
    ).toEqual(rows.map((r) => r.consumer_name));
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
      ["E", "./y"],
      ["c", "./x"]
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
    expect(source).not.toMatch(/email-recipient-ring-env/);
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

// ---------------------------------------------------------------------------
// Audit of #1897 (head 55c2d76a): follow-ups M-1, M-2, M-3, L-1, L-2, L-3.
// ---------------------------------------------------------------------------

/** A throwaway repository root with just enough of `src/modules` to trace. */
const fakeRoots: string[] = [];

function fakeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "reach-"));

  fakeRoots.push(root);
  for (const [file, text] of Object.entries({
    "src/modules/email/domain/email-recipient-hash.ts":
      "export const keyed = 1;\n",
    "src/modules/email/application/notify.ts":
      'import "../domain/email-recipient-hash";\nexport const notify = 1;\n',
    ...files
  })) {
    const target = path.join(root, file);

    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }

  return root;
}

afterAll(() => {
  for (const root of fakeRoots) rmSync(root, { recursive: true, force: true });
});

const SETTLE_REACHING_MAIL =
  'import { notify } from "../../email/application/notify";\nexport async function settleAndMail() { return notify; }\n';

function analyse(
  root: string,
  handle: ModuleDomainEventConsumer["handle"],
  requiresEmailRing: boolean | undefined = undefined
) {
  return analyseConsumerEmailReach(
    {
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
    },
    root
  );
}

/** An inline handler: a function named `handle` whose source text is `text`. */
function inline(text: string): ModuleDomainEventConsumer["handle"] {
  const fn = async () => {};

  Object.defineProperty(fn, "name", { value: "handle" });
  Object.defineProperty(fn, "toString", { value: () => text });

  return fn;
}

/** A reference handler: a function declared under `name`, as `handle: name` would carry. */
function reference(name: string): ModuleDomainEventConsumer["handle"] {
  const fn = async () => {};

  Object.defineProperty(fn, "name", { value: name });

  return fn;
}

describe("audit M-1: a handler with no literal seed is traced through the descriptor, or it fails (never reads as no mail)", () => {
  test("(a) handle IS a function imported statically and reaching the keyed hash: seeded by the import, and an unmarked one fails the gate", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts":
        'import { settleAndMail } from "./application/settle";\nexport const descriptor = { handle: settleAndMail };\n',
      "src/modules/hr-workforce/application/settle.ts": SETTLE_REACHING_MAIL
    });
    const analysis = analyse(root, reference("settleAndMail"));

    expect(analysis.untraceable).toEqual([]);
    expect(analysis.seeds).toEqual([
      "src/modules/hr-workforce/application/settle.ts"
    ]);
    expect(analysis.reachesRing).toBe(true);
    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "is not declared requiresEmailRing: true"
    );
    expect(
      findEmailRingMarkerProblems([
        analyse(root, reference("settleAndMail"), true)
      ])
    ).toEqual([]);
  });

  test("(a') an alias in the descriptor does not hide it: the function keeps its declared name", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts":
        'import { settleAndMail as run } from "./application/settle";\nexport const descriptor = { handle: run };\n',
      "src/modules/hr-workforce/application/settle.ts": SETTLE_REACHING_MAIL
    });

    expect(analyse(root, reference("settleAndMail")).reachesRing).toBe(true);
  });

  test("(b) an inline handler that calls a function declared in the descriptor, which imports the mail path: followed", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts": [
        "async function notifyRequester(id: string) {",
        '  const { notify } = await import("../email/application/notify");',
        "  return [notify, id];",
        "}",
        "",
        "export const descriptor = {",
        "  handle: async (tx: unknown, e: { id: string }) => { await notifyRequester(e.id); }",
        "};",
        ""
      ].join("\n")
    });
    const analysis = analyse(
      root,
      inline("async (tx, e) => { await notifyRequester(e.id); }")
    );

    expect(analysis.reachesRing).toBe(true);
    expect(analysis.seeds).toEqual(["src/modules/email/application/notify.ts"]);
    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "is not declared requiresEmailRing: true"
    );
  });

  test("(b') a local helper that calls another local helper is followed too", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts": [
        "const outer = async () => { await inner(); };",
        "const inner = async () => {",
        '  await import("../email/application/notify");',
        "};",
        ""
      ].join("\n")
    });

    expect(
      analyse(root, inline("async () => { await outer(); }")).reachesRing
    ).toBe(true);
  });

  test("a handler that yields no seed at all FAILS the gate instead of reading as reaching nothing", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts": "export const descriptor = {};\n"
    });
    const analysis = analyse(
      root,
      inline("async () => { await somethingUnknown(); }")
    );

    expect(analysis.seeds).toEqual([]);
    expect(analysis.untraceable.join("\n")).toContain(
      "no file could be traced"
    );
    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "cannot be traced"
    );
  });

  test("a function reference the descriptor neither imports nor declares fails the gate", () => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts": "export const descriptor = {};\n"
    });
    const analysis = analyse(root, reference("ghostHandler"));

    expect(analysis.untraceable.join("\n")).toContain("ghostHandler");
    expect(findEmailRingMarkerProblems([analysis]).length).toBeGreaterThan(0);
  });

  test("topLevelDeclarationsOf reads functions, consts and classes, strings and templates included", () => {
    const declarations = topLevelDeclarationsOf(
      [
        "async function a() { const s = `x ${'}'} }`; return s; }",
        "export const b = async () => { return 1; };",
        "const c = 5;",
        "class D {}",
        ""
      ].join("\n")
    );

    expect([...declarations.keys()]).toEqual(["a", "b", "c", "D"]);
    expect(declarations.get("a")).toContain("return s;");
    expect(declarations.get("c")).toBe("const c = 5;");
  });
});

describe("audit L-2: what the trace cannot follow inside a handler's reach is untraceable, not dropped", () => {
  const descriptor =
    'import { run } from "./application/run";\nexport const descriptor = { handle: run };\n';

  test.each([
    [
      "a computed dynamic import",
      "export async function run() { await import(`./${name}`); }\n",
      "computed dynamic import"
    ],
    [
      "a require call",
      'export function run() { return require("x"); }\n',
      "cannot see"
    ],
    [
      "an import that resolves to no file",
      'import "./missing";\nexport const run = async () => {};\n',
      "cannot resolve"
    ]
  ])("%s", (_label, body, expected) => {
    const root = fakeRoot({
      "src/modules/hr-workforce/module.ts": descriptor,
      "src/modules/hr-workforce/application/run.ts": body
    });
    const analysis = analyse(root, reference("run"));

    expect(analysis.untraceable.join("\n")).toContain(expected);
    expect(findEmailRingMarkerProblems([analysis]).join("\n")).toContain(
      "cannot be traced"
    );
  });
});

describe("audit M-2: the ring-free job throws, loudly, if a consumer reaches the ring after all", () => {
  test("the forbidden source throws a typed error for every reader, and reads no environment", () => {
    installEmailRecipientRingSource(
      forbiddenEmailRecipientRingSource("domain-events:dispatch")
    );

    try {
      expect(() => isEmailRecipientRingAvailable()).toThrow(
        RingForbiddenInRingFreeJob
      );
      expect(() => emailRecipientHashesFor("t", "a@b.example")).toThrow(
        RingForbiddenInRingFreeJob
      );

      try {
        isEmailRecipientRingAvailable();
      } catch (error) {
        expect((error as RingForbiddenInRingFreeJob).code).toBe(
          "RING_FORBIDDEN_IN_RING_FREE_JOB"
        );
        expect((error as Error).message).toContain("requiresEmailRing");
      }
    } finally {
      installEmailRecipientRingFromEnv();
    }

    expect(isEmailRecipientRingAvailable()).toBe(true);
  });

  test("the plain job installs it first in main(), before any database client, and imports no env-reading file for it", () => {
    const source = code(PLAIN_SCRIPT);
    const main = source.slice(source.indexOf("async function main()"));
    const install = main.indexOf("installEmailRecipientRingSource(");

    expect(install).toBeGreaterThan(-1);
    expect(main).toContain(
      'forbiddenEmailRecipientRingSource("domain-events:dispatch")'
    );
    expect(main.search(/getWorkerDatabaseClient\(/)).toBeGreaterThan(install);
    expect(source).toMatch(
      /from "\.\.\/src\/modules\/email\/domain\/email-recipient-ring-source"/
    );
  });

  test("the email job does NOT install the forbidden source (it holds the real ring)", () => {
    expect(code(EMAIL_SCRIPT)).not.toContain(
      "forbiddenEmailRecipientRingSource"
    );
  });
});

describe("audit L-3: the ring-free job says so when it is handed the ring", () => {
  test("any variable with the ring's prefix is reported, by name and never by value", () => {
    const name = ["EMAIL", "RECIPIENT", "HASH", "KEYS"].join("_");

    expect(ringVariablesInEnvironment({})).toEqual([]);
    expect(ringVariablesInEnvironment({ PATH: "x", APP_ENV: "y" })).toEqual([]);
    expect(
      ringVariablesInEnvironment({
        [name]: "k1:secret-material-not-echoed",
        UNRELATED: "z"
      })
    ).toEqual([name]);
    expect(RING_IN_RING_FREE_ENVIRONMENT_MARKER).toBe(
      "domain_events.dispatch.ring_in_environment"
    );
  });

  test("a spawned run handed the ring warns by name before touching the database, and never echoes the value", () => {
    const name = ["EMAIL", "RECIPIENT", "HASH", "KEYS"].join("_");
    const value = "k1:value-that-must-never-be-echoed";
    const result = Bun.spawnSync(["bun", PLAIN_SCRIPT], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        APP_ENV: "development",
        [name]: value
      },
      stdout: "pipe",
      stderr: "pipe"
    });
    const stderr = result.stderr.toString();

    expect(stderr).toContain(RING_IN_RING_FREE_ENVIRONMENT_MARKER);
    expect(stderr).toContain(name);
    expect(stderr).not.toContain(value);
    expect(result.stdout.toString()).not.toContain(value);
  }, 30000);

  test("main() logs the marker line without the value, and the file spells no ring name (it stays out of the env-coverage scanner)", () => {
    const source = code(PLAIN_SCRIPT);

    expect(source).toContain("RING_IN_RING_FREE_ENVIRONMENT_MARKER");
    expect(source).toContain("ringVariablesInEnvironment()");
    expect(source).not.toContain(RING);
    expect(source).not.toMatch(/EMAIL_RECIPIENT/);
  });
});

describe("audit L-1: a denied grant is refused wherever it could come from", () => {
  const scoped: JobScopedSecret = {
    name: RING,
    reason: "a long enough reason for the synthetic entry",
    jobs: [{ target: "domain-events:dispatch", reason: "a reason long enough" }]
  };

  test("through JOB_SCOPED", () => {
    expect(deniedGrantProblems({ scoped: [scoped] }).join("\n")).toContain(
      "JOB_SCOPED"
    );
  });

  test("through the job-only secret file", () => {
    expect(
      deniedGrantProblems({
        scoped: [],
        secretFiles: [
          {
            target: "domain-events:dispatch",
            required: [],
            optional: [RING],
            reason: "synthetic"
          }
        ]
      }).join("\n")
    ).toContain("JOB_SECRET_FILE");
  });

  test("through the global list, which reaches every job", () => {
    expect(
      deniedGrantProblems({ scoped: [], globalNames: [RING, "APP_ENV"] }).join(
        "\n"
      )
    ).toContain("the global list");
  });

  test("a clean set, and a grant to the email job, raise nothing", () => {
    expect(
      deniedGrantProblems({
        scoped: [
          {
            ...scoped,
            jobs: [
              { target: "domain-events:dispatch-email", reason: "reason ok!" }
            ]
          }
        ],
        secretFiles: [],
        globalNames: ["APP_ENV"]
      })
    ).toEqual([]);
  });

  test("validateJobScoped runs the same check (the gate calls it with the live global names)", () => {
    expect(
      validateJobScoped(new Map([[RING, ["x"]]]), [], {
        globalNames: [RING]
      }).join("\n")
    ).toContain("denied by decision");
  });
});
