/**
 * Who may hold the email recipient-hash ring (Issue #1663, ADR-0179 section 2 as
 * amended by slice 2b). Source-text only.
 *
 * The ring is read in ONE file (`email-recipient-ring-env.ts`) that only a
 * composition root imports, and a composition root installs the source the
 * hashing code resolves from. Three properties hold that together, and each test
 * below goes RED when the property is broken:
 *
 * 1. no other file in `src/` names the variable (a second reader would make every
 *    job that reaches it look like a holder of the ring, or hide one that is);
 * 2. only the listed composition roots import the env file;
 * 3. every job script that can ENQUEUE mail installs the source and is granted the
 *    ring, and `email:dispatch` (the job that SENDS) does neither: it compares
 *    stored hashes by equality and stays key-free (ADR-0179 section 4.4);
 * 4. the web entry (`src/middleware.ts`) CALLS the install at module level (audit
 *    M-3 of #1828: the test preload installs a random ring for every test
 *    process, so a forgotten call in the middleware would stay green everywhere
 *    and fail closed only in production, as a 503 on every admin path).
 *
 * `jobs:env-allowlist:check` / `tests/jobs-env-scoped-reach.test.ts` prove the
 * same from the import graph; this file proves the part the graph cannot: that a
 * job which enqueues really installs a source (without one it fails closed, and
 * only a log line says why).
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { OPERATOR_ONLY_TARGETS } from "../scripts/jobs-env-allowlist";
import { stripEnvironmentDeclaration } from "../scripts/lib/module-environment";
import { stripComments } from "../scripts/lib/source-text";
import { listModules } from "../src/modules";

const ENV_FILE = "src/modules/email/domain/email-recipient-ring-env.ts";
const INSTALL = "installEmailRecipientRingFromEnv";

/** The composition roots that may import the env file (outside tests). */
const COMPOSITION_ROOTS: readonly string[] = [
  "src/middleware.ts",
  "scripts/channel-accounts-authorization-notice.ts",
  "scripts/crm-follow-up-dispatch.ts",
  "scripts/data-lifecycle-account-erasure-notices.ts",
  "scripts/data-lifecycle-erasure-notices.ts",
  "scripts/data-lifecycle-retained-profile-anonymization.ts",
  "scripts/domain-events-dispatch-email.ts",
  // Operator command after a restore, not a job: a repeated removal of a
  // suppressed newsletter address keeps its keyed hash (ADR-0210).
  "scripts/erasure-replay.ts",
  "scripts/omnichannel-inbox-sla.ts",
  // Shared by the three erasure-notice jobs above: the preflight only.
  "scripts/lib/erasure-notice-dependencies.ts",
  // Operator tooling that validates or inspects the ring; neither is a job.
  "scripts/security-readiness.ts",
  "scripts/validate-env.ts"
];

/** Files whose import means "this script enqueues email". */
const ENQUEUE_ENTRY_POINTS = [
  "email/application/workflow-notification-port-adapter",
  "email/application/auth-notification-port-adapter",
  "email/application/announcement-directory",
  "email/application/direct-address-notification",
  // Queues no mail itself: it hands the keyed hash to the function that does (#2405).
  "email/application/erasure-notice-mail-adapter"
];

const READ =
  /["'`]EMAIL_RECIPIENT_HASH_KEYS["'`]|\.EMAIL_RECIPIENT_HASH_KEYS\b|\bEMAIL_RECIPIENT_HASH_KEYS\s*:/;

const code = (file: string) => stripComments(readFileSync(file, "utf8"));

function files(pattern: string): string[] {
  return [...new Glob(pattern).scanSync(".")].sort();
}

const RELATIVE_IMPORT = /from\s+["'](\.{1,2}\/[^"']+)["']/g;

/**
 * Whether `file` imports an enqueue entry point, directly or through the
 * relative imports it makes into `scripts/` (a job's composition module).
 * Imports into `src/` are not followed: the entry points ARE in `src/`, and
 * following them would count every module that the adapters themselves reach.
 */
function reachesEntryPoint(file: string, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);

  const source = code(file);
  if (ENQUEUE_ENTRY_POINTS.some((entry) => source.includes(entry))) return true;

  for (const [, specifier] of source.matchAll(RELATIVE_IMPORT)) {
    const target = join(dirname(file), specifier!).replace(/(\.ts)?$/, ".ts");
    if (target.startsWith("scripts/") && existsSync(target)) {
      if (reachesEntryPoint(target, seen)) return true;
    }
  }

  return false;
}

describe("the ring is read in one file, imported by composition roots only", () => {
  test("no file in src/ other than the env file names the variable (descriptor declarations aside)", () => {
    const offenders = files("src/**/*.ts").filter((file) => {
      if (file === ENV_FILE) return false;

      const source = file.endsWith("/module.ts")
        ? stripEnvironmentDeclaration(code(file))
        : code(file);

      // A READ of the variable, in the shapes the job env guard counts: the
      // name as a string literal, `env.NAME`, or an object key. A sentence that
      // merely names it (an error message) is not a read.
      return READ.test(source);
    });

    expect(offenders).toEqual([]);
  });

  test("only the listed composition roots import the env file", () => {
    const importers = [
      ...files("src/**/*.ts"),
      ...files("scripts/**/*.ts")
    ].filter(
      (file) => file !== ENV_FILE && /email-recipient-ring-env/.test(code(file))
    );

    expect([...importers].sort()).toEqual([...COMPOSITION_ROOTS].sort());
  });
});

describe("the jobs that enqueue install the source and hold the ring; the job that sends does neither", () => {
  const scripts = files("scripts/*.ts");

  test("every script that imports an enqueue entry point installs the source", () => {
    // A job may build its graph in a `scripts/lib/` composition module (the
    // crm_follow_up dispatcher does, #1485 S3), so the entry point is followed
    // through relative imports, not only looked for in the job file itself.
    const enqueuing = scripts.filter((file) => reachesEntryPoint(file));

    expect(enqueuing.length).toBeGreaterThanOrEqual(2);

    for (const file of enqueuing) {
      expect(code(file).includes(`${INSTALL}(`), `${file} enqueues mail`).toBe(
        true
      );
    }
  });

  test("the installing scripts are exactly the jobs the email descriptor grants the ring", () => {
    const installing = scripts.filter((file) =>
      code(file).includes(`${INSTALL}(`)
    );
    const packageScripts: Record<string, string> = JSON.parse(
      readFileSync("package.json", "utf8")
    ).scripts;
    const targetsOf = (file: string) =>
      Object.entries(packageScripts)
        .filter(([, command]) => command.trim() === `bun ${file}`)
        .map(([target]) => target)
        // Run by hand with the application's environment; not a job.
        .filter(
          (target) =>
            !OPERATOR_ONLY_TARGETS.some((entry) => entry.target === target)
        );
    const installingTargets = installing.flatMap(targetsOf).sort();
    const email = listModules().find((module) => module.key === "email")!;
    const granted = (email.environment?.jobScoped ?? [])
      .filter((entry) => entry.name === "EMAIL_RECIPIENT_HASH_KEYS")
      .flatMap((entry) => entry.jobs.map((job) => job.target))
      .sort();

    expect(installingTargets.length).toBeGreaterThanOrEqual(3);
    expect(granted).toEqual(installingTargets);
  });

  test("email:dispatch (the job that SENDS) installs no source, imports no env file and is granted no ring", () => {
    const source = code("scripts/email-dispatch.ts");

    expect(source.includes(INSTALL)).toBe(false);
    expect(/email-recipient-ring/.test(source)).toBe(false);

    const email = listModules().find((module) => module.key === "email")!;
    const granted = (email.environment?.jobScoped ?? []).flatMap((entry) =>
      entry.name === "EMAIL_RECIPIENT_HASH_KEYS"
        ? entry.jobs.map((job) => job.target)
        : []
    );

    expect(granted).not.toContain("email:dispatch");
  });

  test("the dispatcher's suppression read imports nothing from the ring", () => {
    const index = code("src/modules/email/application/suppression-index.ts");

    expect(/email-recipient/.test(index)).toBe(false);
    // Issue #2062: the index now shares the query-shape invariant with the
    // ring's callers, through a module whose path says no `email-recipient` on
    // purpose. That is only safe while THAT file can never reach the ring
    // either, so it may import nothing at all -- not the ring, not a module
    // that grows an import of it later. Checked here rather than trusted,
    // because this is the one allowance the rule above now has.
    const param = code("src/modules/email/domain/hash-list-param.ts");

    expect(/^\s*import\s/m.test(param)).toBe(false);
    expect(/require\(/.test(param)).toBe(false);
    expect(/process\.env/.test(param)).toBe(false);
    expect(index).toContain('from "../domain/hash-list-param"');
    expect(
      /from "\.\/suppression-index"/.test(
        code("src/modules/email/application/email-dispatch.ts")
      )
    ).toBe(true);
    expect(
      /from "\.\/suppression-directory"/.test(
        code("src/modules/email/application/email-dispatch.ts")
      )
    ).toBe(false);
  });
});

describe("the web entry installs the ring source (audit M-3 of #1828)", () => {
  // Comments stripped, so a sentence that names the call is not the call.
  const middleware = code("src/middleware.ts");

  test("src/middleware.ts imports AND calls the install, at module level", () => {
    expect(middleware).toContain(`import { ${INSTALL} }`);
    // A call at column 0 is a module-level statement: it runs once when the
    // middleware is first loaded, before any request, not inside a handler
    // (where an early return could skip it) and not behind a condition.
    expect(new RegExp(`^${INSTALL}\\(\\);?\\s*$`, "m").test(middleware)).toBe(
      true
    );
  });

  test("the call is not the import line, a string or a comment", () => {
    const withoutImport = middleware.replace(
      new RegExp(`import \\{ ${INSTALL} \\}[^;]*;`),
      ""
    );

    expect(withoutImport.includes(`${INSTALL}(`)).toBe(true);
  });
});
