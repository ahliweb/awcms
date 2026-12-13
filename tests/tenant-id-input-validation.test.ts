import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AstroCookies } from "astro";

import {
  assertUuid,
  normalizeTenantId
} from "../src/lib/database/tenant-context";
import { resolveAuthInputs } from "../src/modules/identity-access/application/access-guard";
import { GET as meGet } from "../src/pages/api/v1/auth/me";
import { POST as loginPost } from "../src/pages/api/v1/auth/login";
import { POST as forgotPost } from "../src/pages/api/v1/auth/password/forgot";
import { POST as registerPost } from "../src/pages/api/v1/auth/register";
import { POST as logoutPost } from "../src/pages/api/v1/auth/logout";
import { POST as submitReviewPost } from "../src/pages/api/v1/blog/posts/[id]/submit-review";
import { POST as syncObjectsPost } from "../src/pages/api/v1/sync/objects/index";
import { GET as syncObjectsStatusGet } from "../src/pages/api/v1/sync/objects/status";
import { POST as syncPullPost } from "../src/pages/api/v1/sync/pull";
import { POST as syncPushPost } from "../src/pages/api/v1/sync/push";
import { GET as syncStatusGet } from "../src/pages/api/v1/sync/status";

const VALID = "11111111-2222-4333-8444-555555555555";
const GET_ROUTES = new Set(["me", "sync/status", "sync/objects/status"]);
const HOSTILE = "abc\nINJECTED-LOG-LINE";

function cookiesOf(values: Record<string, string> = {}): AstroCookies {
  return {
    get: (name: string) =>
      name in values ? { value: values[name] } : undefined
  } as unknown as AstroCookies;
}

describe("tenant id input validation on public routes", () => {
  const previous = process.env.AUTH_SELF_REGISTRATION_ENABLED;

  beforeAll(() => {
    process.env.AUTH_SELF_REGISTRATION_ENABLED = "true";
  });

  afterAll(() => {
    if (previous === undefined) {
      delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    } else {
      process.env.AUTH_SELF_REGISTRATION_ENABLED = previous;
    }
  });

  test("normalizeTenantId accepts only UUIDs", () => {
    expect(normalizeTenantId(VALID)).toBe(VALID);
    expect(normalizeTenantId("abc")).toBeNull();
    expect(normalizeTenantId("")).toBeNull();
    expect(normalizeTenantId(null)).toBeNull();
    expect(normalizeTenantId(undefined)).toBeNull();
  });

  test("assertUuid never echoes the offending value", () => {
    let message = "";

    try {
      assertUuid(HOSTILE);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toBe("");
    expect(message).not.toContain("INJECTED");
    expect(message).not.toContain("abc");
  });

  test("resolveAuthInputs yields a null tenant for a malformed header or cookie", () => {
    const badHeader = new Request("http://localhost/x", {
      headers: { "x-awcms-tenant-id": "abc" }
    });

    expect(resolveAuthInputs(badHeader, cookiesOf()).tenantId).toBeNull();

    const noHeader = new Request("http://localhost/x");

    expect(
      resolveAuthInputs(noHeader, cookiesOf({ awcms_tenant: "abc" })).tenantId
    ).toBeNull();

    const good = new Request("http://localhost/x", {
      headers: { "x-awcms-tenant-id": VALID }
    });

    expect(resolveAuthInputs(good, cookiesOf()).tenantId).toBe(VALID);
  });

  const routes: Array<[string, (ctx: never) => Promise<Response> | Response]> =
    [
      ["me", meGet as never],
      ["login", loginPost as never],
      ["password/forgot", forgotPost as never],
      ["register", registerPost as never],
      ["logout", logoutPost as never],
      ["blog/posts/submit-review", submitReviewPost as never],
      ["sync/push", syncPushPost as never],
      ["sync/pull", syncPullPost as never],
      ["sync/status", syncStatusGet as never],
      ["sync/objects", syncObjectsPost as never],
      ["sync/objects/status", syncObjectsStatusGet as never]
    ];

  for (const [name, handler] of routes) {
    test(`${name} answers 400 TENANT_REQUIRED for a non-UUID tenant header`, async () => {
      const request = new Request("http://localhost/api/v1/auth/x", {
        method: GET_ROUTES.has(name) ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          "x-awcms-tenant-id": "abc"
        },
        body: GET_ROUTES.has(name) ? undefined : "{}"
      });
      const response = await handler({
        request,
        cookies: cookiesOf(),
        clientAddress: "127.0.0.1",
        url: new URL(request.url),
        params: { id: VALID },
        locals: {}
      } as never);

      expect(response.status).toBe(400);

      const body = (await response.json()) as { error?: { code?: string } };

      expect(body.error?.code).toBe("TENANT_REQUIRED");
    });
  }
});
