/**
 * Source contract for Issue #1796: the System screens adopt the shared admin UI
 * patterns the earlier PRs introduced.
 *
 * - An intro paragraph under a section heading is `.admin-card-hint`, never
 *   `.page-description` (that class belongs to the shell's page header; on a
 *   screen it has no style of its own).
 * - A destructive row action asks first: its button carries a server-rendered,
 *   translated `data-confirm`, and its handler awaits `confirmButtonAction()`
 *   before it sends anything. Confirmation is a courtesy to the operator; the
 *   endpoint still authorises.
 *
 * Pure source-text assertions plus one behavioural test of the helper: no
 * database, no rendering.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { Glob } from "bun";

import { confirmButtonAction } from "../src/lib/ui/admin-form-client";

/** `class="page-description"` or the DOM-property spellings of it. */
const PAGE_DESCRIPTION_CLASS =
  /(class="|className: "|className = ")page-description"/;

/**
 * Screen -> the destructive buttons that must ask first. `button` is a string
 * unique to the button's opening tag; `handler` the delegated selector whose
 * handler must await the confirmation.
 */
const CONFIRMED: {
  file: string;
  button: string;
  handler: string;
  /** The module that holds the handler, when it is not the page's own script. */
  client?: string;
}[] = [
  {
    file: "src/pages/admin/invitations.astro",
    button: "js-revoke-invitation",
    handler: 'onAction(".js-resend-invitation, .js-revoke-invitation"'
  },
  {
    file: "src/pages/admin/registrations.astro",
    button: "js-reject-registration",
    handler: 'onAction(".js-reject-registration"'
  },
  {
    file: "src/pages/admin/machine-credentials.astro",
    button: "js-revoke-credential",
    handler: 'onAction(".js-revoke-credential"'
  },
  {
    file: "src/pages/admin/partners.astro",
    button: "js-sever-engagement",
    handler: 'onAction(".js-sever-engagement"'
  },
  {
    file: "src/pages/admin/partners.astro",
    button: "js-revoke-grant",
    handler: 'onAction(".js-revoke-grant"'
  },
  {
    file: "src/pages/admin/email-suppression.astro",
    button: "js-remove-suppression",
    handler: 'onAction(".js-remove-suppression"'
  },
  {
    file: "src/pages/admin/whatsapp.astro",
    button: "js-whatsapp-unsuppress",
    handler: 'onAction(".js-whatsapp-unsuppress"'
  },
  {
    file: "src/pages/admin/users.astro",
    button: "js-user-sessions-revoke",
    handler: 'onAction(".js-user-sessions-revoke"'
  },
  {
    file: "src/pages/admin/users.astro",
    button: "js-unassign-role",
    handler: 'onAction(".js-unassign-role"'
  },
  {
    file: "src/pages/admin/users.astro",
    button: "js-user-status",
    handler: 'onAction(".js-user-status"'
  },
  {
    file: "src/pages/admin/user-groups.astro",
    button: 'data-action="remove-member"',
    handler: 'onAction("#user-groups-table button[data-action]"'
  },
  {
    file: "src/pages/admin/sidebar-menu.astro",
    button: 'id="sidebar-reset"',
    handler: 'onAction("#sidebar-reset"'
  },
  {
    file: "src/pages/admin/account.astro",
    button: "account-sso-unlink",
    handler: 'onAction(".account-sso-unlink"',
    client: "src/lib/ui/admin-account-client.ts"
  },
  {
    file: "src/pages/admin/account.astro",
    button: "account-session-revoke",
    handler: 'onAction(".account-session-revoke"',
    client: "src/lib/ui/admin-account-client.ts"
  },
  {
    file: "src/pages/admin/account.astro",
    button: 'id="account-sessions-revoke-all"',
    handler: 'onAction("#account-sessions-revoke-all"',
    client: "src/lib/ui/admin-account-client.ts"
  },
  {
    file: "src/pages/admin/channel-accounts/[id].astro",
    button: "js-assignment-remove",
    handler: 'onAction(".js-assignment-remove"',
    client: "src/lib/ui/channel-accounts-write-client.ts"
  }
];

/** The opening `<button …>` tag that contains `needle`. */
function buttonTag(source: string, needle: string): string {
  const at = source.indexOf(needle);
  if (at < 0) return "";
  const start = source.lastIndexOf("<button", at);
  const end = source.indexOf(">", at);
  return source.slice(start, end + 1);
}

/** The text of the handler that begins at `head` (up to the next `onAction(`). */
function handlerBody(source: string, head: string): string {
  const at = source.indexOf(head);
  if (at < 0) return "";
  // `confirmButtonAction(` contains `onAction(`, so anchor on a non-letter.
  const rest = source.slice(at + head.length);
  const next = rest.search(/(?<![A-Za-z])onAction\(/);
  return source.slice(at, next < 0 ? undefined : at + head.length + next);
}

describe("Issue #1796: intro text on a System screen is .admin-card-hint", () => {
  test("no screen script or client module sets the page-header class", async () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const pattern of [
      "src/pages/admin/**/*.astro",
      "src/lib/ui/**/*.ts"
    ]) {
      for await (const file of new Glob(pattern).scan(".")) {
        scanned++;
        const source = await readFile(file, "utf8");
        source.split("\n").forEach((line, index) => {
          if (PAGE_DESCRIPTION_CLASS.test(line)) {
            offenders.push(`${file}:${index + 1}`);
          }
        });
      }
    }
    expect(scanned).toBeGreaterThan(100);
    expect(offenders).toEqual([]);
  });
});

describe("Issue #1796: destructive row actions ask first", () => {
  for (const { file, button, handler, client } of CONFIRMED) {
    test(`${file} ${button} is confirmed before it sends`, async () => {
      const source = await readFile(file, "utf8");
      const tag = buttonTag(source, button);
      expect(tag).not.toBe("");
      expect(tag).toContain("data-confirm");

      const code = client ? await readFile(client, "utf8") : source;
      const body = handlerBody(code, handler);
      expect(body).not.toBe("");
      expect(body).toContain("confirmButtonAction(button)");
    });
  }

  test("the helper asks the button's own question, and answers no without one", async () => {
    const asked: string[] = [];
    const yes = (message: string) => {
      asked.push(message);
      return Promise.resolve(true);
    };
    const no = () => Promise.resolve(false);

    expect(
      await confirmButtonAction({ dataset: { confirm: "Revoke it?" } }, yes)
    ).toBe(true);
    expect(asked).toEqual(["Revoke it?"]);
    expect(
      await confirmButtonAction({ dataset: { confirm: "Revoke it?" } }, no)
    ).toBe(false);

    // No text means nothing translated to ask: the action is NOT taken.
    asked.length = 0;
    expect(await confirmButtonAction({ dataset: {} }, yes)).toBe(false);
    expect(await confirmButtonAction({ dataset: { confirm: "" } }, yes)).toBe(
      false
    );
    expect(asked).toEqual([]);
  });
});
