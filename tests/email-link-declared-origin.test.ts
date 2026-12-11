/**
 * Links placed in email name the origin the deployment declared (`APP_URL`) or
 * a tenant origin verified through `awcms_tenant_domains`, never the `Host` or
 * `X-Forwarded-Host` of the request that triggered the message.
 */
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_APP_BASE_URL,
  resolveDeclaredOrigin
} from "../src/lib/http/site-origin";
import {
  buildConfirmationUrl,
  resolveConfirmationOrigin
} from "../src/modules/newsletter/domain/newsletter-mail";

const env = (APP_URL?: string) => ({ APP_URL }) as NodeJS.ProcessEnv;

describe("resolveDeclaredOrigin", () => {
  test("reduces APP_URL to its origin", () => {
    expect(resolveDeclaredOrigin(env("https://cms.example.org"))).toBe(
      "https://cms.example.org"
    );
    expect(resolveDeclaredOrigin(env("https://cms.example.org:8443/x/"))).toBe(
      "https://cms.example.org:8443"
    );
  });

  test("falls back to the built-in default when unset or unparseable", () => {
    const fallback = new URL(DEFAULT_APP_BASE_URL).origin;

    expect(resolveDeclaredOrigin(env(undefined))).toBe(fallback);
    expect(resolveDeclaredOrigin(env("   "))).toBe(fallback);
    expect(resolveDeclaredOrigin(env("not a url"))).toBe(fallback);
    expect(resolveDeclaredOrigin(env("data:text/plain,x"))).toBe(fallback);
  });
});

describe("resolveConfirmationOrigin", () => {
  const declared = env("https://cms.example.org");

  test("a granted tenant origin is used as is", () => {
    expect(
      resolveConfirmationOrigin(
        { kind: "granted", origin: "https://news-a.example" },
        declared
      )
    ).toBe("https://news-a.example");
  });

  test.each([{ kind: "same_origin" as const }, { kind: "refused" as const }])(
    "$kind uses the declared origin",
    (decision) => {
      expect(resolveConfirmationOrigin(decision, declared)).toBe(
        "https://cms.example.org"
      );
    }
  );

  test("the link never carries a request-supplied host", () => {
    const link = buildConfirmationUrl(
      resolveConfirmationOrigin({ kind: "same_origin" }, declared),
      "tok_en-1"
    );

    expect(link).toBe(
      "https://cms.example.org/newsletter/confirm?token=tok_en-1"
    );
  });
});

describe("email link call sites", () => {
  const read = async (path: string) =>
    (await Bun.file(path).text())
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");

  test("the lockout notice and the newsletter confirmation read no request origin", async () => {
    for (const path of [
      "src/pages/api/v1/auth/login.ts",
      "src/pages/api/v1/newsletter/subscribe.ts"
    ]) {
      const source = await read(path);

      expect(source).not.toContain("resolveRequestOrigin");
      expect(source).not.toContain("resolveRequestHost");
    }

    expect(await read("src/pages/api/v1/auth/login.ts")).toContain(
      "resolveDeclaredOrigin()"
    );
  });
});
