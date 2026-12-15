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
  // Issue #1965: the `can()` capability probe handed to admin screens decides
  // only whether a button/section is shown (a projection, not resource
  // access). Its ALLOW rows flooded the decision log (one per probe, per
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

  test("admin-screen.ts uses the quiet option only inside the can() probe", () => {
    const source = readFileSync("src/lib/auth/admin-screen.ts", "utf8").replace(
      /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
      ""
    );
    expect(source.match(/recordDecision:\s*false/g)).toHaveLength(1);
    const canStart = source.indexOf("const can = async");
    const canEnd = source.indexOf("const data = await config.load");
    const at = source.indexOf("recordDecision: false");
    expect(at).toBeGreaterThan(canStart);
    expect(at).toBeLessThan(canEnd);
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

describe("the can() probe keeps recording denies and grant-backed allows", () => {
  test("an ownership grant re-enables recording, and no deny path is touched", () => {
    const screen = readFileSync("src/lib/auth/admin-screen.ts", "utf8");
    expect(screen).toContain("recordDecision: true");
    // The skip lives only on the allow branch of the chokepoint.
    const guard = readFileSync(
      "src/modules/identity-access/application/access-guard.ts",
      "utf8"
    );
    expect(guard).toContain("quietAllow && outcome.allowed");
  });
});
