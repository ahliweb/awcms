/**
 * The payroll DPIA-addendum go-live gate (Issue #1449).
 *
 * Every control here is tested by breaking it: the module-key list, the env
 * shape, the artifact checks, the template coherence in both languages, and the
 * two enforcement points (`enableTenantModule` and the chokepoint source).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listModules } from "../src/modules";
import {
  PAYROLL_ADDENDUM_DIRECTORY,
  PAYROLL_ADDENDUM_GATED_MODULE_KEYS,
  PAYROLL_ADDENDUM_REQUIRED_SECTIONS,
  PAYROLL_DPIA_DOCUMENT,
  PAYROLL_DPIA_VERSION,
  PAYROLL_DPIA_VERSION_DATE,
  evaluatePayrollAddendumRequirement,
  parsePayrollAddendumGateRecord,
  parsePayrollDpiaVersion,
  payrollAddendumArtifactProblems,
  readPayrollAddendumFromEnv
} from "../src/modules/_shared/payroll-dpia-addendum-gate";
import {
  checkPayrollAddendumArtifact,
  sha256Hex
} from "../scripts/lib/payroll-addendum-artifact";
import { checkPayrollAddendumOnRecord } from "../scripts/security-readiness";
import { validateEnv } from "../scripts/validate-env";

const NOW = new Date("2027-01-10T00:00:00.000Z");
const SHA = "a".repeat(64);
const goodEnv = {
  HR_PAYROLL_DPIA_ADDENDUM_REF: "acme-prod-2026",
  HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2027-01-05",
  HR_PAYROLL_DPIA_ADDENDUM_SHA256: SHA,
  HR_PAYROLL_DPIA_ADOPTED_VERSION: PAYROLL_DPIA_VERSION
};

const TEMPLATE = readFileSync(
  "docs/awcms/dpia-addendum-hr-payroll-template.md",
  "utf8"
);
const DPIA = readFileSync(PAYROLL_DPIA_DOCUMENT, "utf8");
const DPIA_ID = readFileSync(
  PAYROLL_DPIA_DOCUMENT.replace(/\.md$/, ".id.md"),
  "utf8"
);

const TEMPLATE_ID = readFileSync(
  "docs/awcms/dpia-addendum-hr-payroll-template.id.md",
  "utf8"
);

/** The template completed the way a controller would. */
function completed(source: string, approvedOn = "2027-01-05"): string {
  return source
    .replace(/- status: draft/, "- status: approved")
    .replace(/- o5-outcome: .*/, "- o5-outcome: A")
    .replace(/- approved-on: .*/, `- approved-on: ${approvedOn}`)
    .replace(
      /- controller-signed-by: .*/,
      "- controller-signed-by: A. Person, director"
    )
    .replace(/- controller-signed-on: .*/, "- controller-signed-on: 2027-01-04")
    .replace(/- counsel-reviewed-on: .*/, "- counsel-reviewed-on: 2027-01-03")
    .replace(/- dpia-version: .*/, `- dpia-version: ${PAYROLL_DPIA_VERSION}`)
    .replace(/- dpia-adopted-on: .*/, "- dpia-adopted-on: 2027-01-02")
    .replace(/- dpia-adopted-by-role: .*/, "- dpia-adopted-by-role: director")
    .replace(/\[\[[^\]]*\]\]/g, "filled");
}

const expected = {
  ref: "acme-prod-2026",
  approvedOn: "2027-01-05",
  sha256: SHA,
  dpiaVersion: PAYROLL_DPIA_VERSION
};

function problemsFor(
  markdown: string,
  dpiaMarkdown: string | null = DPIA
): string[] {
  return payrollAddendumArtifactProblems({
    markdown,
    actualSha256: SHA,
    expected,
    dpiaMarkdown,
    now: NOW
  });
}

const gateLine = (source: string, key: string, value: string | null) =>
  source.replace(
    new RegExp(`- ${key}: .*\n`),
    value === null ? "" : `- ${key}: ${value}\n`
  );

describe("the gated module list", () => {
  test("hr_payroll is gated and an ordinary module is not", () => {
    expect(PAYROLL_ADDENDUM_GATED_MODULE_KEYS).toContain("hr_payroll");
    expect(
      evaluatePayrollAddendumRequirement("hr_payroll", {}, NOW)
    ).not.toBeNull();
    expect(
      evaluatePayrollAddendumRequirement("tenant_admin", {}, NOW)
    ).toBeNull();
  });

  test("a registered module key that mentions payroll is gated (a rename cannot escape)", () => {
    const escaped = listModules()
      .map((descriptor) => descriptor.key)
      .filter(
        (key) =>
          /payroll/.test(key) &&
          !PAYROLL_ADDENDUM_GATED_MODULE_KEYS.includes(key)
      );

    expect(escaped).toEqual([]);
  });
});

describe("env shape (runtime half)", () => {
  test("no variable set: refused, and not 'configured'", () => {
    const result = readPayrollAddendumFromEnv({}, NOW);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.configured).toBe(false);
    expect(
      evaluatePayrollAddendumRequirement("hr_payroll", {}, NOW)?.matchedPolicy
    ).toBe("payroll_dpia_addendum_required");
  });

  test("all four well formed: allowed", () => {
    expect(
      evaluatePayrollAddendumRequirement("hr_payroll", goodEnv, NOW)
    ).toBeNull();
  });

  test.each([
    ["ref missing", { HR_PAYROLL_DPIA_ADDENDUM_REF: "" }],
    ["ref has a path separator", { HR_PAYROLL_DPIA_ADDENDUM_REF: "../x" }],
    ["ref uppercase", { HR_PAYROLL_DPIA_ADDENDUM_REF: "Acme-Prod" }],
    ["date not a date", { HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-13-40" }],
    [
      "date in the future",
      { HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2027-01-11" }
    ],
    ["digest too short", { HR_PAYROLL_DPIA_ADDENDUM_SHA256: "abc" }],
    ["digest uppercase", { HR_PAYROLL_DPIA_ADDENDUM_SHA256: "A".repeat(64) }],
    ["DPIA version missing", { HR_PAYROLL_DPIA_ADOPTED_VERSION: "" }],
    ["DPIA version malformed", { HR_PAYROLL_DPIA_ADOPTED_VERSION: "v1" }],
    ["DPIA version newer", { HR_PAYROLL_DPIA_ADOPTED_VERSION: "99.0" }],
    ["DPIA version older", { HR_PAYROLL_DPIA_ADOPTED_VERSION: "0.9" }]
  ])("%s: refused", (_label, override) => {
    expect(
      evaluatePayrollAddendumRequirement(
        "hr_payroll",
        { ...goodEnv, ...override },
        NOW
      )
    ).not.toBeNull();
  });

  test("the adopted version alone counts as configured, not as off", () => {
    const result = readPayrollAddendumFromEnv(
      { HR_PAYROLL_DPIA_ADOPTED_VERSION: PAYROLL_DPIA_VERSION },
      NOW
    );

    expect(result.ok === false && result.configured).toBe(true);
  });

  test("config:validate rejects a half-set group and accepts none or all", () => {
    const base = {
      APP_ENV: "development",
      APP_URL: "http://localhost:4321",
      DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
    };

    expect(validateEnv(base)).toEqual([]);
    expect(
      validateEnv({
        ...base,
        HR_PAYROLL_DPIA_ADDENDUM_REF: "acme-prod-2026"
      }).some((p) => p.startsWith("Payroll DPIA addendum"))
    ).toBe(true);
    // `config:validate` reads the real clock, so the approval date is a past one.
    expect(
      validateEnv({
        ...base,
        ...goodEnv,
        HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-11-20"
      })
    ).toEqual([]);
  });
});

describe("artifact (deploy-time half)", () => {
  test("a completed copy of the template, in both languages, passes", () => {
    expect(problemsFor(completed(TEMPLATE))).toEqual([]);
    expect(problemsFor(completed(TEMPLATE_ID))).toEqual([]);
  });

  test("the template itself never passes (draft and unfilled)", () => {
    expect(problemsFor(TEMPLATE).length).toBeGreaterThan(0);
    expect(problemsFor(TEMPLATE_ID).length).toBeGreaterThan(0);
  });

  test("the template carries exactly the sections the gate requires, in both languages", () => {
    for (const source of [TEMPLATE, TEMPLATE_ID]) {
      const found = [
        ...source.matchAll(/<!-- addendum-section: ([a-z0-9-]+) -->/g)
      ].map((match) => match[1]);

      expect(found.sort()).toEqual(
        [...PAYROLL_ADDENDUM_REQUIRED_SECTIONS].sort()
      );
    }
  });

  test("the gate record parses in both languages", () => {
    expect(
      parsePayrollAddendumGateRecord(completed(TEMPLATE))["o5-outcome"]
    ).toBe("A");
    expect(
      parsePayrollAddendumGateRecord(completed(TEMPLATE_ID))["o5-outcome"]
    ).toBe("A");
  });

  test.each([
    [
      "status draft",
      (s: string) => s.replace("- status: approved", "- status: draft")
    ],
    [
      "o5 outcome undecided",
      (s: string) => s.replace("- o5-outcome: A", "- o5-outcome: C")
    ],
    [
      "no signatory",
      (s: string) =>
        s.replace(/- controller-signed-by: .*/, "- controller-signed-by: TBD")
    ],
    [
      "empty counsel date",
      (s: string) => gateLine(s, "counsel-reviewed-on", "")
    ],
    [
      "counsel date that is no date",
      (s: string) => gateLine(s, "counsel-reviewed-on", "2026-13-40")
    ],
    [
      "counsel date in the future",
      (s: string) => gateLine(s, "counsel-reviewed-on", "2027-01-11")
    ],
    [
      "bad signed date",
      (s: string) =>
        s.replace(
          "- controller-signed-on: 2027-01-04",
          "- controller-signed-on: yesterday"
        )
    ],
    [
      "a section deleted",
      (s: string) => s.replace("<!-- addendum-section: retention -->", "")
    ],
    ["a leftover marker", (s: string) => `${s}\nnote [[fill me]]\n`],
    [
      "approved-on differs from the env",
      (s: string) =>
        s.replace("- approved-on: 2027-01-05", "- approved-on: 2027-01-06")
    ]
  ])("%s: refused", (_label, mutate) => {
    expect(problemsFor(mutate(completed(TEMPLATE))).length).toBeGreaterThan(0);
  });

  test.each([
    ["absent", null],
    ["none", "none"]
  ])("counsel review %s: accepted", (_label, value) => {
    expect(
      problemsFor(gateLine(completed(TEMPLATE), "counsel-reviewed-on", value))
    ).toEqual([]);
  });

  test.each([
    ["dpia-version", null],
    ["dpia-version", ""],
    ["dpia-version", "two"],
    ["dpia-version", "0.9"],
    ["dpia-version", "99.0"],
    ["dpia-adopted-on", null],
    ["dpia-adopted-on", "yesterday"],
    ["dpia-adopted-on", "2027-01-11"],
    ["dpia-adopted-by-role", null],
    ["dpia-adopted-by-role", ""],
    ["dpia-adopted-by-role", "TBD"],
    ["template-version", null],
    ["template-version", "1"],
    ["template-version", "3"]
  ])("%s set to %p: refused, naming the key", (key, value) => {
    const problems = problemsFor(gateLine(completed(TEMPLATE), key, value));

    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toContain(`'${key}'`);
  });

  test("an addendum written for the old template says what to do", () => {
    let old = gateLine(completed(TEMPLATE), "template-version", "1");

    for (const key of [
      "dpia-version",
      "dpia-adopted-on",
      "dpia-adopted-by-role"
    ]) {
      old = gateLine(old, key, null);
    }

    expect(problemsFor(old).join(" ")).toContain("current template");
  });

  test.each([
    ["the DPIA document is missing", null],
    ["the DPIA document states no version", "# DPIA\n"]
  ])("%s: refused", (_label, dpiaMarkdown) => {
    expect(problemsFor(completed(TEMPLATE), dpiaMarkdown).join(" ")).toContain(
      "states no version"
    );
  });

  test("a newer DPIA closes the gate for an earlier adoption", () => {
    const newer = DPIA.replace(/\*\*\d+\.\d+\*\*/, "**99.0**");

    expect(problemsFor(completed(TEMPLATE), newer).join(" ")).toContain(
      "the controller must adopt that version"
    );
  });

  test("the adopted version in the environment must be the record's", () => {
    const problems = payrollAddendumArtifactProblems({
      markdown: completed(TEMPLATE),
      actualSha256: SHA,
      expected: { ...expected, dpiaVersion: "99.0" },
      dpiaMarkdown: DPIA,
      now: NOW
    });

    expect(problems.join(" ")).toContain("HR_PAYROLL_DPIA_ADOPTED_VERSION");
  });

  test("the version the runtime accepts is the DPIA's own, in both languages", () => {
    expect(parsePayrollDpiaVersion(DPIA)).toBe(PAYROLL_DPIA_VERSION);
    expect(parsePayrollDpiaVersion(DPIA_ID)).toBe(PAYROLL_DPIA_VERSION);
  });

  test("no problem message repeats what a gate record value says", () => {
    const source = completed(TEMPLATE);
    const keys = Object.keys(parsePayrollAddendumGateRecord(source));

    expect(keys.length).toBeGreaterThan(8);

    for (const key of keys) {
      const markdown = `${gateLine(source, key, "Zed Example")}\nnote [[Zed Example]]\n`;

      expect([key, problemsFor(markdown).join(" ")]).toEqual([
        key,
        expect.not.stringContaining("Zed Example")
      ]);
    }
  });

  test.each([
    [
      "a key given twice",
      (s: string) =>
        s.replace("- status: approved", "- status: draft\n- status: approved")
    ],
    [
      "an unknown key given twice",
      (s: string) =>
        s.replace(
          "- status: approved",
          "- zed-example: 1\n- zed-example: 2\n- status: approved"
        )
    ],
    [
      "a second gate record heading",
      (s: string) => `${s}\n## Gate record\n\n- status: approved\n`
    ],
    [
      "a second heading in the other language",
      (s: string) => `${s}\n## Catatan gerbang\n`
    ]
  ])("%s: refused", (_label, mutate) => {
    const problems = problemsFor(mutate(completed(TEMPLATE))).join(" ");

    expect(problems).toContain("more than once");
    expect(problems).not.toContain("zed-example");
  });

  test.each([
    ["a code fence", "```", "```"],
    ["a tilde fence", "~~~~", "~~~~"],
    ["an HTML comment", "<!--", "-->"]
  ])("a value inside %s does not count", (_label, open, close) => {
    const hidden = completed(TEMPLATE).replace(
      "- status: approved",
      `${open}\n- status: approved\n${close}`
    );

    expect(parsePayrollAddendumGateRecord(hidden).status).toBeUndefined();
    expect(problemsFor(hidden).join(" ")).toContain("'status'");
  });

  test("a commented line beside the real one is neither a value nor a duplicate", () => {
    const markdown = completed(TEMPLATE).replace(
      "- status: approved",
      "<!-- - status: draft -->\n```\n## Gate record\n- status: draft\n```\n- status: approved"
    );

    expect(problemsFor(markdown)).toEqual([]);
  });

  test.each([
    [
      "adopted before the version existed",
      "dpia-adopted-on",
      "2026-12-26",
      "'dpia-adopted-on'"
    ],
    [
      "adopted after the addendum was approved",
      "dpia-adopted-on",
      "2027-01-06",
      "'dpia-adopted-on'"
    ],
    [
      "signed in the future",
      "controller-signed-on",
      "2027-01-11",
      "'controller-signed-on'"
    ]
  ])("%s: refused", (_label, key, value, named) => {
    expect(
      problemsFor(gateLine(completed(TEMPLATE), key, value)).join(" ")
    ).toContain(named);
  });

  test.each([PAYROLL_DPIA_VERSION_DATE, "2027-01-05"])(
    "adopted on %s: accepted",
    (value) => {
      expect(
        problemsFor(gateLine(completed(TEMPLATE), "dpia-adopted-on", value))
      ).toEqual([]);
    }
  );

  test("an older adopted version is told both ways out", () => {
    const answer = readPayrollAddendumFromEnv(
      { ...goodEnv, HR_PAYROLL_DPIA_ADOPTED_VERSION: "1.0" },
      NOW
    );
    const text = answer.ok ? "" : answer.problems.join(" ");

    expect(text).toContain(`adopt version ${PAYROLL_DPIA_VERSION}`);
    expect(text).toContain("unset the four variables");
  });

  test("the version date is the one the DPIA states for the version", () => {
    const date = new Date(`${PAYROLL_DPIA_VERSION_DATE}T00:00:00.000Z`);
    const written = (locale: string) =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "long",
        timeZone: "UTC"
      }).format(date);

    for (const [document, locale] of [
      [DPIA, "en-GB"],
      [DPIA_ID, "id-ID"]
    ] as const) {
      expect(document).toContain(
        `**${PAYROLL_DPIA_VERSION}**, ${written(locale)}`
      );
    }
  });

  // Any edit of the document lands here, so that somebody decides what it was.
  test("the DPIA text is the one the current version number stands for", () => {
    const pinned =
      "32e3b64d3a2be881a0735b38dea99ad49f2142296a495369e06549606c022c16";

    expect(
      sha256Hex(new TextEncoder().encode(DPIA)),
      `${PAYROLL_DPIA_DOCUMENT} changed. Decide: an editorial change only updates this hash. A change of risk, purposes, data, recipients or measures also raises PAYROLL_DPIA_VERSION and PAYROLL_DPIA_VERSION_DATE (and the document's Version row), and every adopted deployment must adopt again. A planned measure that became built, with no score changed and nothing weakened, does not raise it. Write the decision in the pull request; an agent does not decide a rise alone.`
    ).toBe(pinned);
  });

  test("a changed file no longer matches the recorded digest", () => {
    const problems = payrollAddendumArtifactProblems({
      markdown: completed(TEMPLATE),
      actualSha256: "b".repeat(64),
      expected,
      dpiaMarkdown: DPIA,
      now: NOW
    });

    expect(problems.some((p) => p.includes("changed after approval"))).toBe(
      true
    );
  });

  test("end to end on a real directory: off, missing file, then approved", async () => {
    const root = mkdtempSync(join(tmpdir(), "payroll-addendum-"));

    mkdirSync(join(root, PAYROLL_ADDENDUM_DIRECTORY), { recursive: true });
    expect(
      (await checkPayrollAddendumArtifact({}, { root, now: NOW })).state
    ).toBe("off");

    const missing = await checkPayrollAddendumArtifact(goodEnv, {
      root,
      now: NOW
    });

    expect(missing.state).toBe("invalid");

    const text = completed(TEMPLATE);

    writeFileSync(
      join(root, PAYROLL_ADDENDUM_DIRECTORY, "acme-prod-2026.md"),
      text
    );
    writeFileSync(join(root, PAYROLL_DPIA_DOCUMENT), DPIA);

    const digest = sha256Hex(new TextEncoder().encode(text));
    const env = { ...goodEnv, HR_PAYROLL_DPIA_ADDENDUM_SHA256: digest };

    expect(
      (await checkPayrollAddendumArtifact(env, { root, now: NOW })).state
    ).toBe("approved");

    // Edit after approval: the same env is now refused.
    writeFileSync(
      join(root, PAYROLL_ADDENDUM_DIRECTORY, "acme-prod-2026.md"),
      `${text}\nedited\n`
    );
    expect(
      (await checkPayrollAddendumArtifact(env, { root, now: NOW })).state
    ).toBe("invalid");
  });
});

describe("security:readiness check", () => {
  test("payroll off with no enabled row passes; with an enabled row fails", async () => {
    const off = await checkPayrollAddendumOnRecord(
      {},
      { listEnabledRows: async () => 0 }
    );
    const leaked = await checkPayrollAddendumOnRecord(
      {},
      { listEnabledRows: async () => 2 }
    );

    expect(off.status).toBe("pass");
    expect(leaked.status).toBe("fail");
    expect(leaked.severity).toBe("critical");
  });

  test("an unreadable count is reported as not checked, never as off", async () => {
    const result = await checkPayrollAddendumOnRecord(
      {},
      {
        listEnabledRows: async () => {
          throw new Error("connection refused");
        }
      }
    );

    expect(result.status).toBe("fail");
    expect(result.evidence).toStartWith("Not checked:");
  });

  test("a half-set group fails", async () => {
    const result = await checkPayrollAddendumOnRecord(
      { HR_PAYROLL_DPIA_ADDENDUM_REF: "acme-prod-2026" },
      { listEnabledRows: async () => 0 }
    );

    expect(result.status).toBe("fail");
  });
});

describe("enforcement points", () => {
  test("the chokepoint refuses a gated module before permissions are looked up", () => {
    const source = readFileSync(
      "src/modules/identity-access/application/access-guard.ts",
      "utf8"
    );
    const gate = source.indexOf("evaluatePayrollAddendumRequirement(");
    const permissions = source.indexOf("fetchGrantedPermissionKeys(");

    expect(gate).toBeGreaterThan(-1);
    // The refusal is unconditional on anything but the denial itself: a
    // `false &&` or an extra tenant exemption in front of it must fail here.
    expect(source).toMatch(
      /if \(addendumDenial\) \{[\s\S]*?denied: fail\(403, "PAYROLL_DPIA_ADDENDUM_REQUIRED"/
    );
    expect(source).toMatch(
      /evaluatePayrollAddendumRequirement\(\s*guard\.moduleKey,\s*process\.env\s*\)/
    );
    expect(gate).toBeLessThan(permissions);
  });

  test("the enable path refuses before it writes", () => {
    const source = readFileSync(
      "src/modules/module-management/application/tenant-module-lifecycle.ts",
      "utf8"
    );
    const gate = source.indexOf("evaluatePayrollAddendumRequirement(");
    const write = source.indexOf("INSERT INTO awcms_tenant_modules");

    expect(gate).toBeGreaterThan(-1);
    expect(source).toMatch(
      /if \(addendumDenial\) \{\s*return \{\s*outcome: "rejected"/
    );
    expect(gate).toBeLessThan(write);
  });
});

/**
 * Issues #957 to #961 will add code to a payroll-gated module. Its request
 * paths pass `authorizeInTransaction`; a job or an event consumer does not, so
 * each has to ask the gate itself.
 */
function ungatedBackgroundPaths(
  modules: readonly {
    key: string;
    jobs?: readonly { command: string }[];
    domainEventConsumers?: readonly { name: string; handle: unknown }[];
  }[],
  sourceOfJob: (command: string) => string
): string[] {
  const asks = (source: string) =>
    source.includes("evaluatePayrollAddendumRequirement");

  return modules
    .filter((module) => PAYROLL_ADDENDUM_GATED_MODULE_KEYS.includes(module.key))
    .flatMap((module) => [
      ...(module.jobs ?? [])
        .filter((job) => !asks(sourceOfJob(job.command)))
        .map((job) => job.command),
      ...(module.domainEventConsumers ?? [])
        .filter((consumer) => !asks(String(consumer.handle)))
        .map((consumer) => consumer.name)
    ]);
}

describe("a payroll-gated module has no background path around the gate", () => {
  const scripts = (
    JSON.parse(readFileSync("package.json", "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  const sourceOfJob = (command: string) => {
    const script = scripts[command.replace("bun run ", "").split(" ")[0]!];
    const file = /scripts\/[\w.-]+\.ts/.exec(script ?? "")?.[0];

    return file ? readFileSync(file, "utf8") : "";
  };

  test("every registered job and consumer of one asks the gate", () => {
    expect(ungatedBackgroundPaths(listModules(), sourceOfJob)).toEqual([]);
  });

  test("the check finds a job and a consumer that do not", () => {
    const fake = {
      key: "hr_payroll",
      jobs: [{ command: "bun run payroll:run" }, { command: "bun run ok" }],
      domainEventConsumers: [
        { name: "hr_payroll.post", handle: async () => {} }
      ]
    };

    expect(
      ungatedBackgroundPaths([fake], (command) =>
        command === "bun run ok" ? "evaluatePayrollAddendumRequirement(" : ""
      )
    ).toEqual(["bun run payroll:run", "hr_payroll.post"]);
  });
});
