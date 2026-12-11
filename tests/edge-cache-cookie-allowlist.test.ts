import { describe, expect, test } from "bun:test";
import {
  hasIdentityCookie,
  NON_IDENTITY_COOKIE_NAMES
} from "../src/lib/edge-cache/cacheability";

/** Pull the `awcms_` bypass regex out of the VCL and rebuild it as a JS RegExp. */
async function vclBypassRegex(): Promise<RegExp> {
  const vcl = await Bun.file("infra/varnish/default.vcl").text();
  const match = /req\.http\.Cookie ~ "([^"]*awcms_[^"]*)"/.exec(vcl);
  expect(match).not.toBeNull();
  // VCL string escapes: `\\` is a literal backslash for the regex engine.
  return new RegExp(match![1]!.replace(/\\\\/g, "\\"));
}

const CASES: ReadonlyArray<[string, boolean]> = [
  ["awcms_session=abc", true],
  ["awcms_tenant_id=x", true],
  ["_ga=1; awcms_session=abc", true],
  ["awcms_locale=id", false],
  ["awcms_visitor_key=abc", false],
  ["awcms_locale=id; awcms_visitor_key=abc", false],
  ["_ga=1; awcms_locale=id", false],
  ["awcms_locale=id; awcms_session=abc", true],
  ["awcms_visitor_key=abc;awcms_session=abc", true],
  ["awcms_locale_other=1", true],
  ["awcms_localeX=1", true],
  ["awcms_visitor_key2=1", true],
  ["awcms_=1", true],
  ["other=awcms_session", false],
  ["_ga=1; other=2", false]
];

describe("edge cache cookie allow-list", () => {
  test("names the two non-identity cookies and nothing else", () => {
    expect([...NON_IDENTITY_COOKIE_NAMES].sort()).toEqual([
      "awcms_locale",
      "awcms_visitor_key"
    ]);
  });

  test("the names match the cookies the application really writes", async () => {
    const locale = await Bun.file("src/lib/i18n/request-locale.ts").text();
    const collect = await Bun.file(
      "src/pages/api/v1/analytics/collect.ts"
    ).text();
    expect(locale).toContain('LOCALE_COOKIE_NAME = "awcms_locale"');
    expect(collect).toContain('VISITOR_KEY_COOKIE_NAME = "awcms_visitor_key"');
  });

  test.each(CASES)("TypeScript guard: %s -> bypass=%p", (header, bypass) => {
    expect(hasIdentityCookie(header)).toBe(bypass);
  });

  test.each(CASES)(
    "VCL rule agrees: %s -> bypass=%p",
    async (header, bypass) => {
      expect((await vclBypassRegex()).test(header)).toBe(bypass);
    }
  );
});
