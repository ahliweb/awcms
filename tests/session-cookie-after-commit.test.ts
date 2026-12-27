/**
 * A cookie set inside a tenant transaction leaves with the answer even when the
 * COMMIT fails. The routes that start or end a session hold the write back
 * until the transaction has returned a successful answer.
 *
 * Logout is the named exception: the person who pressed "sign out" must not stay
 * signed in on that browser, so it deletes both cookies whatever the database
 * answers.
 */
import { describe, expect, test } from "bun:test";

const ROUTES = [
  "login",
  "mfa/step-up",
  "mfa/totp/verify",
  "mfa/totp/enroll/verify",
  "session/switch",
  "session/tenant"
];

describe("session cookies are written after the transaction", () => {
  for (const route of ROUTES) {
    test(route, async () => {
      const source = await Bun.file(`src/pages/api/v1/auth/${route}.ts`).text();
      const writes = source.match(
        /(cookies\.(set|delete)|setSessionCookies)\(/g
      )!;
      const held = source.match(
        /afterCommit\.push\(\(\) =>\s*\{?\s*((cookies\.(set|delete)|setSessionCookies)\([^;]*?\);?\s*)+\}?\s*\)/g
      );

      expect(
        held?.join("").match(/(cookies\.(set|delete)|setSessionCookies)\(/g)
          ?.length
      ).toBe(writes.length);
      expect(source).toContain("applyAfterCommit(");
    });
  }

  test("logout deletes both cookies outside the transaction", async () => {
    const source = await Bun.file("src/pages/api/v1/auth/logout.ts").text();

    expect(source).not.toContain("afterCommit");
    expect(source.slice(source.lastIndexOf("  });"))).toContain(
      "cookies.delete(SESSION_COOKIE_NAME"
    );
  });
});
