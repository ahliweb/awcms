import { describe, expect, test } from "bun:test";
import { themeCssCacheControl } from "../src/modules/theming/presentation/theme-public-css";
import { defaultThemeCss } from "../src/modules/theming/application/theme-render-resolver";

describe("theme tokens.css cache policy", () => {
  test("default-theme fallback gets a short TTL without stale-while-revalidate", () => {
    const value = themeCssCacheControl(defaultThemeCss());
    expect(value).toBe("public, max-age=60, s-maxage=60");
    expect(value).not.toContain("stale-while-revalidate");
  });

  test("a tenant's published theme keeps the long TTL", () => {
    const value = themeCssCacheControl({
      css: ":root {\n}\n",
      fingerprint: "version-id:config-hash",
      themeKey: "base"
    });
    expect(value).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=600"
    );
  });
});
