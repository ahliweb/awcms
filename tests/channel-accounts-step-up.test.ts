/**
 * Issue #1154 (owner decision 2027-01-02): registering an account,
 * disconnecting it and changing its status require step-up. The behavior is proved against the real
 * handlers in `tests/integration/channel-accounts-api.integration.test.ts`;
 * this holds, without a database, that each route keeps the check before it
 * writes and that each screen form can answer it.
 */
import { describe, expect, test } from "bun:test";

const API = "src/pages/api/v1/channel-accounts";

const read = (path: string) => Bun.file(path).text();

describe("routes", () => {
  test.each([
    [`${API}/accounts/index.ts`, "SCOPE,"],
    [
      `${API}/accounts/[id]/disconnect.ts`,
      '"channel_accounts_account_disconnect"'
    ],
    [`${API}/accounts/[id]/index.ts`, '"channel_accounts_account_delete"'],
    [`${API}/accounts/[id]/index.ts`, '"channel_accounts_account_update"'],
    [
      `${API}/connections/[id]/revoke.ts`,
      '"channel_accounts_connection_revoke"'
    ]
  ])("%s steps up before it writes", async (path, scope) => {
    const source = await read(path);
    const writes = source.lastIndexOf(scope);
    const section = source.slice(0, writes);
    const idempotent = section.lastIndexOf("return runIdempotent(");
    const stepUp = section.lastIndexOf(
      "const stepUp = await requireConditionalStepUp(context);"
    );

    expect(writes).toBeGreaterThan(0);
    expect(stepUp).toBeGreaterThan(-1);
    expect(stepUp).toBeLessThan(idempotent);
    expect(section.slice(stepUp, idempotent)).toContain(
      "if (stepUp) return stepUp;"
    );
  });
});

describe("screens", () => {
  test.each([
    ["src/pages/admin/channel-accounts.astro", "channel-register"],
    [
      "src/pages/admin/channel-accounts/[id].astro",
      "channel-account-disconnect"
    ],
    ["src/pages/admin/channel-accounts/[id].astro", "channel-account-revoke"]
  ])("%s has a labeled code field for %s", async (path, id) => {
    const page = await read(path);

    expect(page).toMatch(new RegExp(`id="${id}-stepup"\\s+hidden`));
    expect(page).toContain(`<label for="${id}-stepup-code">`);
    expect(page).toContain(`aria-describedby="${id}-stepup-hint"`);
    expect(page).toContain('autocomplete="one-time-code"');
  });
});
