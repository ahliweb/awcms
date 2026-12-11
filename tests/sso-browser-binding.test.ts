import { describe, expect, test } from "bun:test";

import {
  generateOAuthBrowserBinding,
  generateOAuthState,
  hashOAuthState,
  hashOAuthStateBound
} from "../src/lib/auth/oauth-state-token";
import {
  SSO_BROWSER_BINDING_COOKIE_NAME,
  clearSsoBrowserBindingCookie,
  readSsoBrowserBindingCookie,
  setSsoBrowserBindingCookie
} from "../src/lib/auth/sso-browser-binding";
import { resolveSsoRedirectUri } from "../src/lib/auth/sso-config";
import { consumeSsoOAuthRequest } from "../src/modules/identity-access/application/tenant-sso";

type SetCall = {
  name: string;
  value: string;
  options: Record<string, unknown>;
};

function fakeCookies(initial: Record<string, string> = {}) {
  const sets: SetCall[] = [];
  const deletes: { name: string; options: Record<string, unknown> }[] = [];
  const cookies = {
    set: (name: string, value: string, options: Record<string, unknown>) => {
      sets.push({ name, value, options });
    },
    get: (name: string) =>
      name in initial ? { value: initial[name] } : undefined,
    delete: (name: string, options: Record<string, unknown>) => {
      deletes.push({ name, options });
    }
  };

  return { cookies: cookies as never, sets, deletes };
}

describe("SSO browser binding (state keyed to the starting browser)", () => {
  test("the stored key depends on both the state and the binding", () => {
    const state = generateOAuthState();
    const bindingA = generateOAuthBrowserBinding();
    const bindingB = generateOAuthBrowserBinding();

    expect(bindingA).not.toBe(bindingB);
    expect(hashOAuthStateBound(state, bindingA)).toBe(
      hashOAuthStateBound(state, bindingA)
    );
    expect(hashOAuthStateBound(state, bindingA)).not.toBe(
      hashOAuthStateBound(state, bindingB)
    );
    expect(hashOAuthStateBound(state, bindingA)).not.toBe(
      hashOAuthStateBound(generateOAuthState(), bindingA)
    );
    // Disjoint from the plain state hash, so an old-style key never matches.
    expect(hashOAuthStateBound(state, bindingA)).not.toBe(
      hashOAuthState(state)
    );
    expect(
      hashOAuthStateBound(state, bindingA).startsWith("hmac-sha256:")
    ).toBe(true);
  });

  test("a callback with no binding is refused before any query runs", async () => {
    let queries = 0;
    const tx = ((): Promise<unknown[]> => {
      queries += 1;
      return Promise.resolve([]);
    }) as unknown as Bun.SQL;

    for (const binding of [null, ""]) {
      const result = await consumeSsoOAuthRequest(
        tx,
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
        generateOAuthState(),
        binding,
        new Date()
      );

      expect(result).toEqual({ ok: false, reason: "not_found" });
    }

    expect(queries).toBe(0);
  });

  test("the lookup key sent to the database is the bound hash, not the plain one", async () => {
    const state = generateOAuthState();
    const binding = generateOAuthBrowserBinding();
    const seen: unknown[] = [];
    const tx = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      seen.push(...values);
      return Promise.resolve([]);
    }) as unknown as Bun.SQL;

    const result = await consumeSsoOAuthRequest(
      tx,
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      state,
      binding,
      new Date()
    );

    expect(result).toEqual({ ok: false, reason: "not_found" });
    expect(seen).toContain(hashOAuthStateBound(state, binding));
    expect(seen).not.toContain(hashOAuthState(state));
  });

  test("the binding cookie is HttpOnly, Lax, and scoped to the provider's callback", () => {
    const { cookies, sets } = fakeCookies();

    setSsoBrowserBindingCookie(cookies, "okta", "binding-value", 600);

    expect(sets).toHaveLength(1);
    expect(sets[0]!.name).toBe(SSO_BROWSER_BINDING_COOKIE_NAME);
    expect(sets[0]!.value).toBe("binding-value");
    expect(sets[0]!.options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/api/v1/auth/sso/okta/callback",
      maxAge: 600
    });
  });

  test("the cookie is read back and cleared on the same path", () => {
    const { cookies, deletes } = fakeCookies({
      [SSO_BROWSER_BINDING_COOKIE_NAME]: "binding-value"
    });

    expect(readSsoBrowserBindingCookie(cookies)).toBe("binding-value");
    expect(readSsoBrowserBindingCookie(fakeCookies().cookies)).toBeNull();

    clearSsoBrowserBindingCookie(cookies, "okta");

    expect(deletes).toEqual([
      {
        name: SSO_BROWSER_BINDING_COOKIE_NAME,
        options: { path: "/api/v1/auth/sso/okta/callback" }
      }
    ]);
  });
});

describe("SSO browser binding cookie path", () => {
  test("is the path of the redirect URI, also when APP_URL carries a path prefix", () => {
    for (const appUrl of [
      "https://idp.example",
      "https://idp.example/portal/"
    ]) {
      const redirectPath = new URL(
        resolveSsoRedirectUri("corp", { APP_URL: appUrl } as NodeJS.ProcessEnv)
      ).pathname;
      const { cookies, sets } = fakeCookies();

      setSsoBrowserBindingCookie(cookies, "corp", "binding", 600);

      expect(sets[0]?.options.path).toBe(redirectPath);
    }
  });
});
