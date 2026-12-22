/**
 * `extractTemplateText` — the scanner behind `i18n:screens:check`.
 *
 * This scanner answers a COVERAGE question ("which screens still render
 * English literals?"), and a coverage scanner fails in the one direction that
 * is hardest to notice: when it goes blind it reports FEWER findings, which
 * reads as progress. Three separate defects in it were shipped and corrected
 * during ADR-0095's rollout, each of that same shape. These tests pin the
 * behaviours whose absence would be silent.
 */
import { describe, expect, test } from "bun:test";

import {
  extractScriptText,
  extractTemplateText,
  scriptLedgerProblems
} from "../scripts/i18n-screen-coverage-check";

const frontmatter = `---\nconst t = (value: string) => value;\n---\n`;

describe("extractTemplateText — regions that must be stripped", () => {
  test("a script block is not prose", () => {
    const texts = extractTemplateText(
      `${frontmatter}<p>Visible label</p><script>const hidden = "Not a label";</script>`
    );

    expect(texts).toContain("Visible label");
    expect(texts.join(" ")).not.toContain("Not a label");
  });

  /**
   * CodeQL `js/bad-tag-filter`, high severity, twice on PR #564 — once for the
   * whitespace form, then again for the attribute form.
   *
   * What closes a `<script>` is wider than `</script>`: the HTML tokeniser ends
   * the element at `</script` followed by whitespace or `/`, discarding
   * whatever precedes the `>`. Attributes on an end tag are ignored, not
   * rejected. So every form below really does close the script.
   *
   * Missing one is not a near-miss. The quantifier is lazy, so an unrecognised
   * close does not fail locally — it runs on to the NEXT close in the file and
   * swallows every line between. The literals in that span are then not
   * reported at all, and the gate's number goes DOWN.
   */
  test.each([
    ["plain", "</script>"],
    ["trailing space", "</script >"],
    ["tab and newline", "</script\t\n >"],
    ["ignored attribute", '</script\t\n bar="baz">'],
    ["stray solidus", "</script/>"]
  ])("a script closed by a %s end tag is stripped", (_name, close) => {
    const texts = extractTemplateText(
      `${frontmatter}<script>const a = "Swallowed";${close}\n` +
        `<p>Label after the close</p>\n` +
        `<script>const b = "Also swallowed";</script>`
    );

    expect(texts).toContain("Label after the close");
    expect(texts.join(" ")).not.toContain("Swallowed");
    expect(texts.join(" ")).not.toContain("Also swallowed");
  });

  test.each([
    ["plain", "</style>"],
    ["trailing space", "</style >"],
    ["ignored attribute", '</style media="all">']
  ])("a style closed by a %s end tag is stripped", (_name, close) => {
    const texts = extractTemplateText(
      `${frontmatter}<style>.a { content: "Styled"; }${close}\n<p>Label after style</p>`
    );

    expect(texts).toContain("Label after style");
    expect(texts.join(" ")).not.toContain("Styled");
  });

  test("JSX comments are prose ABOUT the template, not template text", () => {
    const texts = extractTemplateText(
      `${frontmatter}{/* Explains the escaping, in a full sentence. */}<p>Real label</p>`
    );

    expect(texts).toContain("Real label");
    expect(texts.join(" ")).not.toContain("Explains the escaping");
  });

  test("HTML comments are stripped", () => {
    const texts = extractTemplateText(
      `${frontmatter}<!-- A note to the next reader -->\n<p>Real label</p>`
    );

    expect(texts).toContain("Real label");
    expect(texts.join(" ")).not.toContain("A note to the next reader");
  });
});

describe("extractTemplateText — text the scanner must still see", () => {
  /**
   * The first version of this scanner skipped every `{...}` by counting brace
   * depth. It reported SEVEN literals on a dashboard holding more than thirty,
   * because the majority of admin-screen text lives inside a JSX conditional.
   */
  test("text inside a JSX conditional is not skipped", () => {
    const texts = extractTemplateText(
      `${frontmatter}{items.length === 0 ? <p>Nothing here yet</p> : <p>Some rows</p>}`
    );

    expect(texts).toContain("Nothing here yet");
    expect(texts).toContain("Some rows");
  });

  test("frontmatter is not template text", () => {
    const texts = extractTemplateText(
      `---\nconst heading = "A frontmatter string";\n---\n<h1>A rendered heading</h1>`
    );

    expect(texts).toContain("A rendered heading");
    expect(texts.join(" ")).not.toContain("A frontmatter string");
  });
});

/**
 * The script half (Issue #2223). A client script cannot translate, so a
 * sentence written there is English for every reader, and the template scan
 * above strips `<script>` by design and never saw it.
 */
describe("extractScriptText — reader text written in a browser script", () => {
  const screen = (script: string): string =>
    `${frontmatter}<p>Template text</p>\n<script>\n${script}\n</script>`;

  test.each([
    ["textContent", `empty.textContent = "None defined yet.";`],
    ["one word", `remove.textContent = "Remove";`],
    ["an attribute", `input.setAttribute("aria-label", "Close panel");`],
    ["a message box", `errorBox.show("Could not save. Please try again.");`],
    ["a confirmation", `await confirmAction("Delete this row?");`],
    ["a busy label", `lockElement(button, "Saving…");`],
    ["a returned sentence", `return "That code is already in use.";`],
    ["a label map", `const LEGENDS = { category: "Categories" };`],
    ["a fallback", `box.textContent = box.dataset.msgEmpty ?? "Nothing here";`],
    ["lower case prose", `parts.push("ip not recorded");`],
    ["an escaped ellipsis", `lockElement(button, "Saving\\u2026");`],
    ["a value in place of a word", "box.textContent = ` (expires ${at} UTC)`;"]
  ])("%s is found", (_name, script) => {
    expect(extractScriptText(screen(script))).toHaveLength(1);
  });

  test("a template literal is one text, with its values left out", () => {
    expect(
      extractScriptText(
        screen("box.textContent = `Token (shown once): ${result.data.token}`;")
      )
    ).toEqual(["Token (shown once): {}"]);
  });

  test("a text nested inside a template value is found as well", () => {
    expect(
      extractScriptText(
        screen('box.textContent = `Row ${busy ? "Still loading" : id} done`;')
      )
    ).toEqual(["Still loading", "Row {} done"]);
  });

  test("a quote inside a regular expression does not open a string", () => {
    expect(
      extractScriptText(
        screen(
          `const parts = value.split(/["',]/).map((v) => v.trim());\n` +
            `box.textContent = "Visible sentence.";`
        )
      )
    ).toEqual(["Visible sentence."]);
  });

  test.each([
    ["a selector", `document.querySelector("button[type=submit]");`],
    [
      "a selector passed to a typed call",
      `group.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select");`
    ],
    ["an element id", `document.getElementById("Main content");`],
    ["a class list", `row.className = "btn btn-secondary";`],
    [
      "a class list picked by a condition",
      `dot.className = ok ? "admin-pill admin-pill--ok" : "admin-pill admin-pill--bad";`
    ],
    ["a header", `const headers = { "Idempotency-Key": key };`],
    ["a compared value", `if (event.key === "Escape") close();`],
    ["a switch value", `switch (event.key) { case "Enter": submit(); }`],
    ["an error code", `if (code === "RATE_LIMITED") retry();`],
    ["a media query", `window.matchMedia("(prefers-color-scheme: dark)");`],
    ["a developer error", `throw new Error("The form is missing its id");`],
    [
      "an audit reason, which is stored data",
      `sendJson("DELETE", url, { reason: "Deleted from the admin console." });`
    ],
    ["a comment", `// This sentence explains the code.`],
    [
      "text the server handed over",
      `box.textContent = box.dataset.msgEmpty ?? "";`
    ]
  ])("%s is not reader text", (_name, script) => {
    expect(extractScriptText(screen(script))).toEqual([]);
  });

  test("the frontmatter runs on the server and is not a browser script", () => {
    expect(
      extractScriptText(
        `---\n// A <script> cannot translate, so the text goes down.\nconst label = t("Server sentence.");\n---\n<p>Text</p>`
      )
    ).toEqual([]);
  });
});

describe("scriptLedgerProblems — the list may only shrink", () => {
  const found = new Map<string, readonly string[]>([
    ["a.astro", ["First sentence.", "Second sentence."]]
  ]);

  test("an exact count passes", () => {
    expect(scriptLedgerProblems(found, { "a.astro": 2 })).toEqual([]);
  });

  test("a new text on a screen that has none is refused", () => {
    const problems = scriptLedgerProblems(found, {});
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("a.astro");
    expect(problems[0]).toContain("First sentence.");
  });

  test("one more text than recorded is refused", () => {
    expect(scriptLedgerProblems(found, { "a.astro": 1 })).toHaveLength(1);
  });

  test("a count that fell has to be lowered, so it cannot grow back", () => {
    const problems = scriptLedgerProblems(found, { "a.astro": 3 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2");
  });

  test("an entry whose texts are all gone has to be removed", () => {
    expect(scriptLedgerProblems(new Map(), { "a.astro": 1 })).toHaveLength(1);
  });
});
