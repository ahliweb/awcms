/**
 * Nothing may DEPEND on a native form POST, and nothing else says so.
 *
 * Astro's `checkOrigin` (`astro/dist/core/app/origin-check.js`) lets a form-like
 * request through when the browser says `Sec-Fetch-Site: same-origin`. A client
 * without that header is judged by `Origin === url.origin`, and this deployment
 * terminates TLS at Traefik while the app listens on plain HTTP, so the two
 * never match and the answer is
 * `403 Cross-site POST form submissions are forbidden`.
 *
 * It shipped to production in v9.1.0, when the header was not consulted, because
 * the failure needs a TLS-terminating proxy to appear: dev, `bun run build`, and
 * the Playwright smoke test all speak plain HTTP to the app.
 *
 * Every form declares `method="post"` so that a submit before its script has run
 * never puts a field in the address (`form-post-method.test.ts`). That is a
 * fallback, not a way to use the screen: a form must be intercepted by script
 * and re-sent as JSON, which `checkOrigin` exempts because a cross-site
 * `application/json` POST is already stopped by CORS preflight.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { stripComments } from "../scripts/lib/source-text";

const REPO_ROOT = join(import.meta.dir, "..");
const SRC_ROOT = join(REPO_ROOT, "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(astro|ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

const POSTING_FORM =
  /(?<!`)<form\b(?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^>"'{])*>/gi;

describe("no native form POST survives Astro's origin check", () => {
  const posting = new Map<string, { source: string; tags: string[] }>();

  for (const file of walk(SRC_ROOT)) {
    const source = stripComments(readFileSync(file, "utf8"));
    const tags = (source.match(POSTING_FORM) ?? []).filter((tag) =>
      /\smethod\s*=\s*["']?post\b/i.test(tag)
    );
    if (tags.length > 0) {
      posting.set(relative(REPO_ROOT, file), { source, tags });
    }
  }

  /**
   * An `action` is how a form asks to be submitted natively. The switcher is the
   * one that has one, and its interception is checked below by name.
   */
  test("only the switcher form names an action", () => {
    const withAction = [...posting]
      .filter(([, { tags }]) =>
        tags.some((tag) => /\s(?:form)?action\s*=/i.test(tag))
      )
      .map(([file]) => file);

    expect(withAction).toEqual(["src/components/LanguageSwitcher.astro"]);
  });

  test("a screen with a form carries a script", () => {
    const scriptless = [...posting]
      .filter(([file]) => file.endsWith(".astro"))
      .filter(
        ([, { source }]) => !/<(?:script|AdminFormScript)\b/i.test(source)
      )
      .map(([file]) => file)
      .sort();

    expect(scriptless).toEqual([
      // A card whose pages bind the form they pass an id to.
      "src/components/AdminFormCard.astro",
      // Loaded by AdminLayout; checked below.
      "src/components/LanguageSwitcher.astro",
      // A sample form in a theme preview; it does nothing.
      "src/pages/theming/preview/[token].astro"
    ]);
  });

  test("its native submit is cancelled, in the module that carries it", () => {
    const client = stripComments(
      readFileSync(
        join(SRC_ROOT, "lib", "ui", "language-switcher-client.ts"),
        "utf8"
      )
    );

    // Since #1224 the cancellation lives in the shared binder, which also owns
    // the single-flight guard: the switcher must bind THROUGH it, and the
    // binder must cancel before it does anything else.
    expect(client).toContain('onSubmitAll(".locale-switcher"');

    const helper = stripComments(
      readFileSync(join(SRC_ROOT, "lib", "ui", "admin-form-client.ts"), "utf8")
    );

    expect(helper).toMatch(
      /event\.preventDefault\(\);\s*void singleFlight\.run\(form,/
    );
  });

  /**
   * The component must own NO `<script>` of its own.
   *
   * A private one-caller module is folded into the script that imports it, which
   * leaves that script with no cross-chunk import — and Astro inlines exactly
   * those, into a page whose CSP is `script-src 'self' 'sha256-…'` with a single
   * hash for the theme-init script. So the switcher's behaviour is loaded from
   * `AdminLayout`'s script, which is external because it also imports the shared
   * `admin-form-client` chunk. Giving this component a `<script>` again would
   * quietly reproduce the inlining.
   */
  test("the component ships no script of its own", () => {
    const component = readFileSync(
      join(SRC_ROOT, "components", "LanguageSwitcher.astro"),
      "utf8"
    );

    // Case-insensitive, and tolerant of attributes: `<SCRIPT>` and
    // `<script type="module">` are both scripts, and a guard that only knows
    // one spelling is a guard the next edit walks straight past. CodeQL
    // `js/bad-tag-filter` flagged the narrower version of this line.
    expect(component).not.toMatch(/^<script[\s/>]/im);
  });

  test("AdminLayout loads the switcher's behaviour", () => {
    const layout = stripComments(
      readFileSync(join(SRC_ROOT, "layouts", "AdminLayout.astro"), "utf8")
    );

    expect(layout).toContain('import "../lib/ui/language-switcher-client"');
    // Its externality depends on this shared chunk staying in the same script.
    expect(layout).toContain('from "../lib/ui/admin-form-client"');
  });
});

describe("the language switcher sends JSON", () => {
  const client = stripComments(
    readFileSync(
      join(SRC_ROOT, "lib", "ui", "language-switcher-client.ts"),
      "utf8"
    )
  );
  const component = stripComments(
    readFileSync(join(SRC_ROOT, "components", "LanguageSwitcher.astro"), "utf8")
  );

  test("it posts application/json, which checkOrigin exempts", () => {
    expect(client).toContain('"Content-Type": "application/json"');
  });

  test("it sends credentials, or the persisting endpoint answers 401", () => {
    expect(client).toContain('credentials: "same-origin"');
  });

  /**
   * The fallback button is `hidden` in the MARKUP. Hiding it from script instead
   * would show a broken control to precisely the readers who cannot use it.
   */
  test("the no-script submit button ships hidden", () => {
    expect(component).toMatch(
      /<button[^>]*class="locale-switcher-submit"[^>]*hidden/
    );
  });
});
