/**
 * `ModuleDescriptor.environment` (Issue #1466): rules, `.env.example` fragment,
 * computed reads and job scoping declared on a module, held under the central
 * ceiling by `scripts/lib/module-environment.ts`.
 *
 * Every refusal is driven with a planted declaration, so each control has a test
 * that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";

import {
  CENTRAL_COMPUTED_ENV_READS,
  collectEnvReads,
  declaredInEnvExample,
  COMPUTED_ENV_READS,
  descriptorComputedReads,
  descriptorExampleNames
} from "../scripts/env-contract-coverage-check";
import {
  CENTRAL_JOB_SCOPED,
  JOB_SCOPED,
  SECRET_NAME_PATTERN,
  scopedPairs,
  validateDescriptorEnvironment
} from "../scripts/jobs-env-allowlist";
import {
  descriptorEnvironmentRules,
  fragmentNames,
  isDescriptorFile,
  moduleDirectory,
  stripEnvironmentDeclaration,
  validateModuleEnvironment,
  type EnvironmentCeiling
} from "../scripts/lib/module-environment";
import { RULES } from "../scripts/lib/env-rules";
import { validateEnv } from "../scripts/validate-env";
import { listModules } from "../src/modules";

const DIR = moduleDirectory("demo_mod");

const ceiling = (
  over: Partial<EnvironmentCeiling> = {}
): EnvironmentCeiling => ({
  centralRuleNames: new Set(["APP_ENV"]),
  centralScopedNames: new Set(["CENTRAL_SCOPED"]),
  webOnlyNames: new Set(["WEB_ONLY_VAR"]),
  toolingOnlyNames: new Set(["TOOLING_VAR"]),
  globalSecretNames: new Set(["GLOBAL_SECRET"]),
  centralComputed: [{ name: "CENTRAL_COMPUTED", file: "src/lib/x.ts" }],
  envExampleNames: new Set(["IN_EXAMPLE"]),
  reads: new Map([
    ["DEMO_LIMIT", [`${DIR}domain/config.ts`]],
    ["DEMO_TOKEN", [`${DIR}domain/config.ts`]],
    ["DEMO_NOTE", [`${DIR}domain/config.ts`]],
    ["IN_EXAMPLE", [`${DIR}domain/config.ts`]],
    ["APP_ENV", [`${DIR}domain/config.ts`]],
    ["CENTRAL_SCOPED", [`${DIR}domain/config.ts`]],
    ["WEB_ONLY_VAR", [`${DIR}domain/config.ts`]],
    ["TOOLING_VAR", [`${DIR}domain/config.ts`]],
    ["GLOBAL_SECRET", [`${DIR}domain/config.ts`]],
    ["ELSEWHERE", ["src/modules/other/domain/config.ts"]]
  ]),
  packageScripts: { "demo:run": "bun scripts/demo.ts" },
  readSource: (file) =>
    file === `${DIR}domain/config.ts`
      ? 'const k = { m: "DEMO_NOTE_COMPUTED" }; // "COMMENT_ONLY"'
      : null,
  secretNamePattern: SECRET_NAME_PATTERN,
  ...over
});

const mod = (environment: unknown) =>
  [{ key: "demo_mod", environment }] as never;

const problems = (
  environment: unknown,
  over: Partial<EnvironmentCeiling> = {}
) => validateModuleEnvironment(mod(environment), ceiling(over)).join("\n");

describe("rules", () => {
  test("a valid new rule is accepted and read as optional", () => {
    const env = { rules: [{ name: "DEMO_LIMIT", type: "int", min: 1 }] };

    expect(problems(env)).toBe("");
    expect(descriptorEnvironmentRules(mod(env))).toEqual([
      { name: "DEMO_LIMIT", type: "int", min: 1, required: false }
    ]);
  });

  test("a central name, a required flag, a variable the module never reads, a bad type each fail", () => {
    expect(
      problems({ rules: [{ name: "APP_ENV", type: "string" }] })
    ).toContain("central rule already owns");
    expect(
      problems({ rules: [{ name: "DEMO_LIMIT", type: "int", required: true }] })
    ).toContain("cannot declare a variable required");
    expect(
      problems({ rules: [{ name: "ELSEWHERE", type: "string" }] })
    ).toContain("reads this variable");
    expect(
      problems({ rules: [{ name: "DEMO_LIMIT", type: "nope" }] })
    ).toContain("unknown type");
    expect(
      problems({ rules: [{ name: "DEMO_LIMIT", type: "enum" }] })
    ).toContain("needs values");
  });

  test("a declared rule is enforced by validateEnv, and a central one is still enforced", () => {
    const base = { APP_ENV: "development", APP_URL: "http://x.test" };

    expect(
      validateEnv({
        ...base,
        DATABASE_URL: "postgres://a@h/d",
        PUSH_SEND_MAX_RETRIES: "-3"
      }).join("\n")
    ).toContain("PUSH_SEND_MAX_RETRIES harus >= 0");
    expect(
      validateEnv({
        ...base,
        DATABASE_URL: "postgres://a@h/d",
        PUSH_SEND_TIMEOUT_MS: "abc"
      }).join("\n")
    ).toContain("PUSH_SEND_TIMEOUT_MS harus bilangan bulat");
    expect(validateEnv({ ...base, DATABASE_URL: "nope" }).join("\n")).toContain(
      "DATABASE_URL harus URL postgres"
    );
  });

  test("the moved push rules are no longer central, and no live rule name is declared twice", () => {
    expect(RULES.map((rule) => rule.name)).not.toContain(
      "PUSH_SEND_MAX_RETRIES"
    );

    const names = [
      ...RULES.map((rule) => rule.name),
      ...descriptorEnvironmentRules(listModules()).map((rule) => rule.name)
    ];

    expect(new Set(names).size).toBe(names.length);
  });
});

describe("exampleFragment", () => {
  test("names are read from commented or assigned lines", () => {
    expect(fragmentNames("# note\n# DEMO_NOTE=x\nDEMO_LIMIT=5\n")).toEqual([
      "DEMO_NOTE",
      "DEMO_LIMIT"
    ]);
  });

  test("a valid fragment passes and is counted as documentation", () => {
    const env = { exampleFragment: "# DEMO_TOKEN=\nDEMO_LIMIT=5\n" };

    expect(problems(env)).toBe("");
    expect(
      [
        ...descriptorExampleNames([
          { key: "demo_mod", environment: env }
        ] as never)
      ].sort()
    ).toEqual(["DEMO_LIMIT", "DEMO_TOKEN"]);
  });

  test("a secret assigned, a name already in .env.example, an unread name, a stray line each fail", () => {
    expect(problems({ exampleFragment: "DEMO_TOKEN=abc\n" })).toContain(
      "looks like a secret and is assigned"
    );
    expect(problems({ exampleFragment: "# IN_EXAMPLE=\n" })).toContain(
      "already in .env.example"
    );
    expect(problems({ exampleFragment: "# ELSEWHERE=\n" })).toContain(
      "documents a variable that does not exist"
    );
    expect(problems({ exampleFragment: "garbled line\n" })).toContain(
      "unreadable line"
    );
    expect(problems({ exampleFragment: "Garbled line\n" })).toContain(
      "unreadable line"
    );
  });
});

describe("computedReads", () => {
  const read = (over: object = {}) => ({
    computedReads: [
      {
        name: "DEMO_NOTE_COMPUTED",
        file: `${DIR}domain/config.ts`,
        needle: 'm:\\s*"DEMO_NOTE_COMPUTED"',
        reason: "read as env[map[kind]] by the demo loader",
        ...over
      }
    ]
  });

  test("a real shape in the module's own file is accepted and converted to a RegExp", () => {
    expect(problems(read())).toBe("");
    expect(
      descriptorComputedReads(mod(read()) as never)[0]!.needle.test(
        'm: "DEMO_NOTE_COMPUTED"'
      )
    ).toBe(true);
  });

  test("outside the module, a missing file, a name only in a comment, a stale shape and a bad pattern each fail", () => {
    expect(problems(read({ file: "src/lib/x.ts" }))).toContain(
      "outside the module's own directory"
    );
    expect(problems(read({ file: `${DIR}domain/gone.ts` }))).toContain(
      "does not exist"
    );
    expect(
      problems(read({ name: "COMMENT_ONLY", needle: "COMMENT_ONLY" }))
    ).toContain("no longer contains the literal");
    expect(problems(read({ needle: "never-matches" }))).toContain(
      "no longer matches"
    );
    expect(problems(read({ needle: "(" }))).toContain("not a valid pattern");
    expect(problems(read({ reason: "x" }))).toContain("needs a reason");
  });

  test("the merged list is the central list plus the declarations", () => {
    expect(COMPUTED_ENV_READS.length).toBe(
      CENTRAL_COMPUTED_ENV_READS.length +
        descriptorComputedReads(listModules()).length
    );
  });
});

describe("jobScoped", () => {
  const scoped = (over: object = {}) => ({
    jobScoped: [
      {
        name: "DEMO_TOKEN",
        reason: "a demo credential only the demo job needs",
        jobs: [{ target: "demo:run", reason: "the only job that signs" }],
        ...over
      }
    ]
  });

  test("narrowing the module's own secret to a real script is accepted", () => {
    expect(problems(scoped())).toBe("");
  });

  test("central classifications cannot be re-scoped, and a foreign secret cannot be scoped", () => {
    for (const [name, list] of [
      ["CENTRAL_SCOPED", "JOB_SCOPED"],
      ["WEB_ONLY_VAR", "WEB_ONLY"],
      ["TOOLING_VAR", "TOOLING_ONLY"],
      ["GLOBAL_SECRET", "GLOBAL_SECRETS"]
    ] as const) {
      expect(problems(scoped({ name }))).toContain(`central ${list} list`);
    }
    expect(problems(scoped({ name: "ELSEWHERE" }))).toContain(
      "a module can only scope a secret its own code reads"
    );
  });

  test("a job that is not a script, a missing reason and no jobs each fail", () => {
    expect(
      problems(
        scoped({
          jobs: [{ target: "ghost:job", reason: "does not exist at all" }]
        })
      )
    ).toContain("not a package.json script");
    expect(problems(scoped({ reason: "short" }))).toContain("needs a reason");
    expect(problems(scoped({ jobs: [] }))).toContain("at least one job");
  });

  test("two modules cannot claim the same variable", () => {
    const two = [
      { key: "demo_mod", environment: scoped() },
      { key: "demo_mod", environment: scoped() }
    ] as never;

    expect(validateModuleEnvironment(two, ceiling()).join("\n")).toContain(
      "already declared as job-scoped"
    );
  });

  test("the merged JOB_SCOPED holds the push secrets from the descriptor, and the generated pairs are unchanged", () => {
    const central = CENTRAL_JOB_SCOPED.map((entry) => entry.name);

    expect(central).not.toContain("PUSH_VAPID_PRIVATE_KEY");
    expect(JOB_SCOPED.map((entry) => entry.name)).toContain(
      "PUSH_VAPID_PRIVATE_KEY"
    );
    expect(scopedPairs().map((pair) => `${pair.job} ${pair.name}`)).toContain(
      "push:dispatch PUSH_VAPID_PRIVATE_KEY"
    );
  });
});

describe("a deployment that declares nothing", () => {
  test("is untouched", () => {
    expect(
      validateModuleEnvironment([{ key: "demo_mod" }] as never, ceiling())
    ).toEqual([]);
  });
});

describe("descriptor file name block", () => {
  test("identifies descriptor files only", () => {
    expect(isDescriptorFile("src/modules/push-delivery/module.ts")).toBe(true);
    expect(isDescriptorFile("src/modules/push-delivery/domain/x.ts")).toBe(
      false
    );
  });

  test("strips the environment block but keeps a read outside it", () => {
    const source =
      'const a = process.env.REAL_READ;\nexport const m = { environment: { jobScoped: [{ name: "DEMO_TOKEN", reason: "has a } brace" }] }, jobs: [] };';
    const stripped = stripEnvironmentDeclaration(source);

    expect(stripped).toContain("REAL_READ");
    expect(stripped).not.toContain("DEMO_TOKEN");
    expect(stripped).toContain("jobs: []");
  });
});

describe("the live repo", () => {
  test("every module's environment declaration holds under the central ceiling", async () => {
    const reads = await collectEnvReads();
    const found = await validateDescriptorEnvironment(
      reads,
      declaredInEnvExample(await Bun.file(".env.example").text())
    );

    expect(found).toEqual([]);
  }, 30000);
});
