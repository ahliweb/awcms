/**
 * The connect flow of `/admin/channel-accounts` (Issue #1154): who is offered a
 * Connect button, which authorization address the browser may follow, how the
 * callback answers a browser, and which notice the screen shows for it.
 *
 * Pure: no database, no network.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  CONNECT_RESULT_CODES,
  connectResultFor,
  isDocumentNavigation,
  redirectToConnectResult
} from "../src/modules/channel-accounts/domain/oauth-return";
import { validateCreateAccount } from "../src/modules/channel-accounts/domain/channel-accounts-validation";
import {
  authorizationTarget,
  connectOffer,
  connectionRowAction,
  showsUnclaimedNotice
} from "../src/lib/ui/channel-accounts-connect";
import { channelConnectResultNotice } from "../src/lib/i18n/labels/channel-accounts";
import { keepsRouteHeader } from "../src/lib/security/security-headers";

const t = (message: string) => message;

describe("connectOffer", () => {
  const base = {
    enabled: true,
    mayConnect: true,
    registrable: true,
    phaseGated: false,
    authModes: ["oauth2"],
    adapter: { requiredScopes: ["a", "b"] }
  };

  test("offers the adapter's required scopes", () => {
    expect(connectOffer(base)).toEqual({ scopes: ["a", "b"] });
    expect(connectOffer({ ...base, adapter: {} })).toEqual({ scopes: [] });
  });

  test("offers nothing when any condition is missing", () => {
    for (const change of [
      { enabled: false },
      { mayConnect: false },
      { registrable: false },
      { phaseGated: true },
      { authModes: ["device_key"] },
      { adapter: null }
    ]) {
      expect(connectOffer({ ...base, ...change })).toBeNull();
    }
  });
});

describe("authorizationTarget", () => {
  test("accepts an https address only", () => {
    expect(authorizationTarget("https://provider.test/authorize?a=1")).toBe(
      "https://provider.test/authorize?a=1"
    );

    for (const value of [
      "http://provider.test/authorize",
      "javascript:alert(1)",
      "data:text/html,x",
      "/admin",
      "//provider.test/x",
      "https://user@provider.test/x",
      "",
      null,
      undefined,
      42
    ]) {
      expect(authorizationTarget(value)).toBeNull();
    }
  });
});

describe("isDocumentNavigation", () => {
  const headers = (mode?: string, dest?: string) => {
    const result = new Headers();

    if (mode) result.set("sec-fetch-mode", mode);
    if (dest) result.set("sec-fetch-dest", dest);

    return result;
  };

  test("needs both Fetch Metadata headers", () => {
    expect(isDocumentNavigation(headers("navigate", "document"))).toBe(true);
    expect(isDocumentNavigation(headers("navigate", "iframe"))).toBe(false);
    expect(isDocumentNavigation(headers("cors", "empty"))).toBe(false);
    expect(isDocumentNavigation(headers("navigate"))).toBe(false);
    expect(isDocumentNavigation(headers(undefined, "document"))).toBe(false);
    expect(isDocumentNavigation(headers())).toBe(false);
  });
});

describe("connectResultFor", () => {
  test("maps every answer of the callback to one closed code", () => {
    expect(connectResultFor(200, null)).toBe("pending");
    expect(connectResultFor(403, "AUTHORIZATION_DENIED")).toBe("denied");
    expect(connectResultFor(400, "STATE_INVALID")).toBe("invalid");

    for (const [status, code] of [
      [403, "ACCESS_DENIED"],
      [400, "TENANT_REQUIRED"],
      [401, "AUTH_REQUIRED"],
      [403, "INTERACTIVE_SESSION_REQUIRED"],
      [429, "RATE_LIMITED"],
      [503, "SECRET_STORE_UNAVAILABLE"],
      [500, null]
    ] as const) {
      expect(connectResultFor(status, code)).toBe("unavailable");
    }
  });

  test("the redirect names a fixed local path and carries only the code", async () => {
    const answer = await redirectToConnectResult(
      new Response(
        JSON.stringify({ success: false, error: { code: "STATE_INVALID" } }),
        { status: 400 }
      )
    );

    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(
      "/admin/channel-accounts?connect=invalid"
    );
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await answer.text()).toBe("");
  });
});

describe("channelConnectResultNotice", () => {
  test("has one notice per closed code and none for anything else", () => {
    for (const code of CONNECT_RESULT_CODES) {
      expect(channelConnectResultNotice(t, code)?.text).toBeTruthy();
    }

    for (const value of [null, "", "active", "PENDING", "constructor"]) {
      expect(channelConnectResultNotice(t, value)).toBeNull();
    }
  });
});

describe("keepsRouteHeader", () => {
  test("only a stricter Referrer-Policy set by a route survives", () => {
    expect(keepsRouteHeader("Referrer-Policy", "no-referrer")).toBe(true);
    expect(keepsRouteHeader("Referrer-Policy", "unsafe-url")).toBe(false);
    expect(keepsRouteHeader("Referrer-Policy", null)).toBe(false);
    expect(keepsRouteHeader("X-Frame-Options", "no-referrer")).toBe(false);
  });
});

const activeRow = {
  grantState: "active",
  purpose: "publishing",
  authMode: "oauth2",
  mayRegister: true,
  boundAccounts: 0,
  subject: { hasSubject: true, account: null }
};
const holder = (
  access: "eligible" | "visible" | "wrong_scope",
  status = "degraded",
  current = false
) => ({
  ...activeRow,
  subject: {
    hasSubject: true,
    account:
      access === "eligible"
        ? { access, id: "acc", name: "Shop", status, current }
        : { access, name: "Shop", status, current }
  }
});
const withAccess = (access: "hidden" | "settled") => ({
  ...activeRow,
  subject: { hasSubject: true, account: { access } }
});

describe("connectionRowAction", () => {
  test("offers registration when no account has the identity", () => {
    expect(connectionRowAction(activeRow)).toEqual({ kind: "register" });
    expect(connectionRowAction({ ...activeRow, subject: undefined })).toEqual({
      kind: "register"
    });
    expect(
      connectionRowAction({ ...activeRow, mayRegister: false })
    ).toBeNull();
    expect(connectionRowAction({ ...activeRow, boundAccounts: 1 })).toBeNull();
  });

  test("says what can be done with a registered account", () => {
    expect(connectionRowAction(holder("eligible"))).toEqual({
      kind: "use_for",
      accountId: "acc",
      name: "Shop"
    });
    expect(connectionRowAction(holder("visible"))?.kind).toBe("not_yours");
    expect(connectionRowAction(holder("wrong_scope"))?.kind).toBe(
      "wrong_scope"
    );
    expect(connectionRowAction(holder("eligible", "disabled"))?.kind).toBe(
      "disabled"
    );
  });

  test("offers nothing otherwise", () => {
    for (const input of [
      withAccess("hidden"),
      withAccess("settled"),
      { ...activeRow, grantState: "pending" },
      { ...activeRow, purpose: "conversation" },
      { ...activeRow, authMode: "api_token" }
    ]) {
      expect(connectionRowAction(input)).toBeNull();
    }
  });
});

describe("showsUnclaimedNotice", () => {
  test("is said on every active row no account uses", () => {
    for (const input of [
      activeRow,
      holder("eligible"),
      holder("visible"),
      holder("wrong_scope"),
      holder("visible", "disabled"),
      // A revoked account on the connection does not use it.
      holder("eligible", "revoked", true)
    ]) {
      expect(showsUnclaimedNotice(input)).toBe(true);
    }
  });

  test("is not said where an account uses it, or would describe a hidden one", () => {
    for (const input of [
      holder("eligible", "pending", true),
      withAccess("settled"),
      withAccess("hidden"),
      { ...activeRow, grantState: "pending" },
      { ...activeRow, subject: { hasSubject: false, account: null } }
    ]) {
      expect(showsUnclaimedNotice(input)).toBe(false);
    }
  });
});

describe("the middleware", () => {
  test("keeps a route's no-referrer and sets the deployment value otherwise", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "support", "referrer-policy-middleware-probe.ts")
      ],
      { stdout: "pipe", stderr: "inherit" }
    );
    const output = await new Response(child.stdout).text();

    expect(await child.exited).toBe(0);
    expect(JSON.parse(output.trim().split("\n").pop() ?? "")).toEqual([
      "no-referrer",
      "strict-origin-when-cross-origin"
    ]);
    expect(readFileSync("src/middleware.ts", "utf8")).toContain(
      "applySecurityHeaders(response.headers, {"
    );
  }, 30_000);
});

describe("validateCreateAccount externalId", () => {
  const body = {
    provider: "instagram",
    accountKind: "professional_account",
    authMode: "oauth2",
    displayName: "Shop",
    connectionId: "11111111-1111-1111-1111-111111111111"
  };

  test("may be left out under a connection, never sent as null", () => {
    expect(validateCreateAccount(body)).toMatchObject({
      valid: true,
      value: { externalId: null }
    });
    expect(validateCreateAccount({ ...body, externalId: null }).valid).toBe(
      false
    );
    expect(
      validateCreateAccount({ ...body, authMode: "api_token" }).valid
    ).toBe(false);
  });
});
