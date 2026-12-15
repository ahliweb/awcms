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

  test("a granted tenant origin is used as is, whatever the domain row says", () => {
    expect(
      resolveConfirmationOrigin(
        { kind: "granted", origin: "https://news-a.example" },
        "other.example",
        declared
      )
    ).toBe("https://news-a.example");
  });

  test("same-origin names the tenant's verified domain", () => {
    expect(
      resolveConfirmationOrigin(
        { kind: "same_origin" },
        "news.tenant.example",
        declared
      )
    ).toBe("https://news.tenant.example");
  });

  test("same-origin without a verified domain falls back to the declared origin", () => {
    expect(
      resolveConfirmationOrigin({ kind: "same_origin" }, null, declared)
    ).toBe("https://cms.example.org");
  });

  test("a refused request never uses a domain", () => {
    expect(
      resolveConfirmationOrigin(
        { kind: "refused" },
        "news.tenant.example",
        declared
      )
    ).toBe("https://cms.example.org");
  });

  test("the scheme is the declared one, https when none is declared", () => {
    expect(
      resolveConfirmationOrigin(
        { kind: "same_origin" },
        "lan.tenant.example",
        env("http://10.0.0.5:4321")
      )
    ).toBe("http://lan.tenant.example");
    expect(
      resolveConfirmationOrigin(
        { kind: "same_origin" },
        "lan.tenant.example",
        env(undefined)
      )
    ).toBe("https://lan.tenant.example");
  });

  test("a stored hostname that is not a bare host falls back to the declared origin", () => {
    for (const bad of ["a.example/evil", "a.example@evil.example", "a b"]) {
      expect(
        resolveConfirmationOrigin({ kind: "same_origin" }, bad, declared)
      ).toBe("https://cms.example.org");
    }
  });

  test("the link never carries a request-supplied host", () => {
    const link = buildConfirmationUrl(
      resolveConfirmationOrigin({ kind: "same_origin" }, null, declared),
      "tok_en-1"
    );

    expect(link).toBe(
      "https://cms.example.org/newsletter/confirm?token=tok_en-1"
    );
  });
});

describe("fetchPrimaryVerifiedTenantDomainHostname", () => {
  const source = Bun.file(
    "src/modules/tenant-domain/application/tenant-domain-directory.ts"
  ).text();
  const query = async () => {
    const text = await source;
    const start = text.indexOf("export async function fetchPrimaryVerified");

    return text.slice(start, text.indexOf("\n}\n", start));
  };

  test("reads only verified, live rows of the tenant, primary first", async () => {
    const q = await query();

    expect(q).toContain("tenant_id = ${tenantId}");
    expect(q).toContain("deleted_at IS NULL");
    expect(q).toContain("status = 'active'");
    expect(q).toContain("ORDER BY is_primary DESC, created_at ASC, id ASC");
    expect(q).toContain("LIMIT 1");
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
