/**
 * Who may pass `recordDecision: false` to `authorizeInTransaction` (#1363
 * audit, Low). It skips a repeated ALLOW row, so only the scope probes (the
 * progress-SSE streams, and the crm_leads covered-scope list, Issue #1820)
 * probes may use it. A new file that needs it must be added here on purpose,
 * with a reason, rather than by accident.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ALLOWED = new Set([
  "src/modules/omnichannel-inbox/application/inbox-status-progress.ts",
  "src/modules/channel-accounts/application/channel-accounts-route-support.ts",
  "src/modules/crm-leads/application/lead-scope.ts",
  // Issue #1154: the /admin/channel-accounts register form offers only the
  // offices (and parent connections) the caller's create guard covers. Each
  // candidate is a scope probe for an option list, not an action: one ALLOW row
  // per office would flood the decision log on every page view, while a DENY is
  // still recorded by the chokepoint.
  "src/modules/channel-accounts/application/registration-screen.ts",
  "src/pages/admin/channel-accounts.astro",
  // Issue #1965: the `canShow()` probe handed to admin screens (NOT `can()`,
  // which keeps logging) decides only whether a button/section is shown (a
  // projection, not resource access). Its ALLOW rows flooded the decision log (one per probe, per
  // render); a DENY is still recorded, and the screen's entry decision and
  // every endpoint remain logged. API endpoints and resource reads may NOT use
  // the quiet option: this is the only addition, and it is pinned to one file.
  "src/lib/auth/admin-screen.ts"
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|astro)$/.test(name)) out.push(path);
  }
  return out;
}

describe("recordDecision: false allow-list", () => {
  test("only the scope-probe files pass the quiet option", () => {
    const offenders = walk("src")
      .filter((file) =>
        /recordDecision:\s*false/.test(
          readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
        )
      )
      .filter((file) => !ALLOWED.has(file));

    expect(offenders).toEqual([]);
  });

  test("admin-screen.ts uses the quiet option only inside canShow()", () => {
    const source = readFileSync("src/lib/auth/admin-screen.ts", "utf8").replace(
      /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
      ""
    );
    expect(source.match(/recordDecision:\s*false/g)).toHaveLength(1);
    expect(source).not.toContain("recordDecision: true");
    const start = source.indexOf("const canShow = async");
    const end = source.indexOf("const data = await config.load");
    const at = source.indexOf("recordDecision: false");
    expect(start).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(end);
    // `can` (the logging probe) is declared before and never mentions it.
    const canBlock = source.slice(source.indexOf("const can = async"), start);
    expect(canBlock).not.toContain("recordDecision");
    // canShow takes no ownership grant: a grant widens access.
    expect(source.slice(start, end)).not.toContain("ownershipGrant");
  });

  test("the chokepoint only skips an ALLOW", () => {
    const source = readFileSync(
      "src/modules/identity-access/application/access-guard.ts",
      "utf8"
    );
    expect(source).toContain("quietAllow && outcome.allowed");
  });
});

describe("module availability is memoised per render, not shared", () => {
  const guard = readFileSync(
    "src/modules/identity-access/application/access-guard.ts",
    "utf8"
  );

  test("the availability read goes through the caller-supplied read cache, keyed by tenant and module", () => {
    expect(guard).toMatch(
      /cachedRead\(\s*readCache,\s*`module-availability:\$\{tenantId\}:\$\{guard\.moduleKey\}:/
    );
  });

  test("the cache is created per render inside loadAdminScreen, never at module scope", () => {
    const screen = readFileSync("src/lib/auth/admin-screen.ts", "utf8");
    expect(screen.match(/createAuthorizationReadCache\(\)/g)).toHaveLength(1);
    // Inside the transaction callback, i.e. after withTenantOrThrow starts.
    expect(screen.indexOf("createAuthorizationReadCache()")).toBeGreaterThan(
      screen.indexOf("withTenantOrThrow(")
    );
  });
});

describe("canShow() never records an allow and never hides a deny", () => {
  test("the skip lives only on the allow branch of the chokepoint", () => {
    const guard = readFileSync(
      "src/modules/identity-access/application/access-guard.ts",
      "utf8"
    );
    expect(guard).toContain("quietAllow && outcome.allowed");
  });
});

describe("call sites that gate a data read keep the LOGGING can()", () => {
  // Each entry: file and the exact guard expression whose truthiness leads to a
  // query. Reviewed in Issue #1965; converting any of these to `canShow` would
  // leave an allowed resource read unrecorded (#1363 / #1171 M-1).
  const GATING: [string, RegExp][] = [
    [
      "src/modules/omnichannel-inbox/application/screen-loaders.ts",
      /\(await can\(input\.readNotesGuard\)\)/
    ],
    [
      "src/modules/omnichannel-inbox/application/screen-loaders.ts",
      /!\(await can\(statusGuard\)\)/
    ],
    [
      "src/modules/omnichannel-inbox/application/screen-loaders.ts",
      /\(await can\(input\.conversationsReadGuard\)\)/
    ],
    [
      "src/modules/omnichannel-inbox/application/screen-loaders.ts",
      /policyScopes: \(await can\(input\.slaConfigureGuard\)\)/
    ],
    [
      "src/modules/omes-control/application/mission-control-directory.ts",
      /await params\.can\(guard\)/
    ],
    [
      "src/modules/omes-control/application/mission-control-replay-directory.ts",
      /available: await can\(MISSION_CONTROL_SOURCE_GUARDS/
    ]
  ];

  test("they still call can(), and no module outside admin pages mentions canShow", () => {
    for (const [file, pattern] of GATING) {
      expect(readFileSync(file, "utf8")).toMatch(pattern);
    }

    const users = walk("src").filter(
      (file) =>
        !file.startsWith("src/pages/admin/") &&
        file !== "src/lib/auth/admin-screen.ts" &&
        /\bcanShow\b/.test(
          readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
        )
    );
    expect(users).toEqual([]);
  });

  test("a canShow() flag never gates a query anywhere in the page frontmatter", () => {
    // Scans the WHOLE frontmatter (the load callback AND the code after it,
    // where `data?.X ? await list() : []` would release data). A flag declared
    // by `const X = await canShow(` or `X: await canShow(` may only be returned
    // (shorthand or key) or read into a visibility value. Any `if (X`, `!X`,
    // `X ?`, `X &&` or `X ||` is a gating shape and fails when the statement it sits in
    // contains an `await` or a function call (a visibility derivation such as
    // `a || b` or `x ? 7 : 6` contains neither).
    const offenders: string[] = [];

    for (const file of walk("src/pages/admin").filter((f) =>
      f.endsWith(".astro")
    )) {
      const source = readFileSync(file, "utf8").replace(
        /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
        ""
      );
      const front = source.split(/^---\s*$/m)[1] ?? "";
      const names = new Set(
        [
          ...front.matchAll(/const\s+(\w+)\s*=\s*await canShow\(/g),
          ...front.matchAll(/\b(\w+)\s*:\s*await canShow\(/g)
        ].map((m) => m[1]!)
      );

      for (const name of names) {
        for (const use of front.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
          const start = use.index!;
          const end = start + name.length;
          const before = front.slice(Math.max(0, start - 24), start);
          const after = front.slice(end, end + 12);
          if (/^\s*(?::\s*)?await canShow\(/.test(after)) continue; // declaration / key
          if (/^\s*=\s*await canShow\(/.test(after)) continue;
          const isIf = /if\s*\(\s*!?\s*$/.test(before);
          const gating =
            isIf ||
            /!\s*$/.test(before) ||
            /^\s*(?:\?(?![.?])|&&|\|\|)/.test(after);
          if (!gating) continue;
          // The statement the gate sits in: from the previous `;`/`{`/`}` to
          // the next `;` (an `if` also takes the block that follows it). A
          // pure visibility derivation (`a || b`, `x ? 7 : 6`) has no call and
          // no `await`; one that reaches a query does.
          const from =
            Math.max(
              front.lastIndexOf(";", start),
              front.lastIndexOf("{", start),
              front.lastIndexOf("}", start)
            ) + 1;
          const to = isIf
            ? Math.min(front.length, end + 600)
            : front.indexOf(";", end);
          const statement = front.slice(from, to < 0 ? front.length : to);
          const reachesCode =
            /\bawait\b/.test(statement) ||
            /(?<!\.)\b(?!if\b|return\b|Boolean\b|Number\b|canShow\b)[A-Za-z_$][\w$]*\s*\(/.test(
              statement.replace(/^\s*if\s*\(/, "")
            ) ||
            // A method call other than an in-memory array/map helper.
            /\.(?!(?:find|filter|map|some|every|includes|join|slice|has|get)\()[A-Za-z_$][\w$]*\s*\(/.test(
              statement
            );
          if (reachesCode)
            offenders.push(`${file}: ${statement.trim().slice(0, 80)}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
