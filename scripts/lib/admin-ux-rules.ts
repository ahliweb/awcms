/**
 * Pure static checks for the fourteen mandatory admin screen rules
 * (docs/awcms/14_ui_ux_design_system.md, "Fourteen mandatory screen rules",
 * epic #1786). No filesystem, no database: every function takes source text
 * and returns findings, so the rules are unit-testable with fixtures.
 *
 * The audit reads SOURCE. It cannot see what a script renders at runtime, so
 * each rule documents what it can and cannot see, and findings are candidates
 * to confirm on screen before fixing.
 */

export interface Finding {
  rule: number;
  file: string;
  line: number;
  message: string;
}

export type RuleMode = "static" | "heuristic" | "manual";

export interface RuleDefinition {
  rule: number;
  title: string;
  mode: RuleMode;
  /** Existing gates that cover (part of) the rule. */
  gates: string[];
  /** For manual rules or manual halves: what a human must check. */
  manual?: string;
}

/**
 * Rules that are at zero findings and are enforced by `bun run check`
 * (`admin:ux-rules:check`, issue #2121). Rules 2, 3, 6 and 7 are the large
 * families (#1723, #1726, #1727) and stay report-only until they reach zero;
 * add a rule number here in the PR that clears it. Shrink-only: never remove
 * a number to make a PR pass.
 */
export const GATED_RULES: readonly number[] = [1, 4, 5, 8, 12];

export const RULES: readonly RuleDefinition[] = [
  {
    rule: 1,
    title: "One primary per card or dialog",
    mode: "static",
    gates: []
  },
  {
    rule: 2,
    title: "No browser-default buttons",
    mode: "static",
    gates: [],
    manual: "The label is a verb plus an object."
  },
  {
    rule: 3,
    title: "Forms live in a form card",
    mode: "static",
    gates: [],
    manual: "Action bar at the foot of the card; buttons not stretched."
  },
  {
    rule: 4,
    title: "Choice lists, never select multiple",
    mode: "static",
    gates: [],
    manual:
      "A consequential yes/no is a check row stating the consequence and is not ticked by default."
  },
  {
    rule: 5,
    title: "Hints tied to fields",
    mode: "heuristic",
    gates: [],
    manual:
      "Every field that has a hint or error is wired with aria-describedby (dynamic ids are not resolved)."
  },
  {
    rule: 6,
    title: "Search and keyset paging on every list",
    mode: "heuristic",
    gates: [],
    manual: "Page sizes 10 / 25 / 50 are offered and honored."
  },
  {
    rule: 7,
    title: "Four states: loading, empty, no results, error",
    mode: "heuristic",
    gates: [],
    manual: "Each state is reachable and reads correctly on screen."
  },
  {
    rule: 8,
    title: "Row actions: no solid red button in a row",
    mode: "static",
    gates: [],
    manual:
      "Icons with a tooltip on an annotated content list (ADR-0211), else one secondary verb and the rest under More; destructive last, with a mandatory reason."
  },
  {
    rule: 9,
    title: "Risky zone last; permission changes ask for step-up",
    mode: "manual",
    gates: ["tests/admin-security-page-contract.test.ts"],
    manual:
      "The risky zone is the last block, and every roles/permissions/credentials mutation demands a fresh step-up on the server. Source text cannot prove either."
  },
  {
    rule: 10,
    title: "Read-only is visible",
    mode: "heuristic",
    gates: [],
    manual:
      "A principal without edit permission sees a disabled fieldset plus one sentence naming the missing permission; the server still refuses."
  },
  {
    rule: 11,
    title: "Personal values masked and labelled",
    mode: "manual",
    gates: ["sensitive-reads:check"],
    manual:
      "Every personal value (e-mail, phone, NIK, NPWP, account number) shows masked with a sensitivity label, and revealing it is audit-logged. Which strings are personal values is a judgment."
  },
  {
    rule: 12,
    title: "360 px without horizontal scroll",
    mode: "heuristic",
    gates: ["responsive-360 e2e"],
    manual: "Render at 360 px; the end-of-flow action sits in a bottom bar."
  },
  {
    rule: 13,
    title: "Menu labels are unique",
    mode: "static",
    gates: ["tests/admin-navigation-registry.test.ts"],
    manual: "Words do not drift between screens for the same concept."
  },
  {
    rule: 14,
    title: "Tokens only",
    mode: "heuristic",
    gates: ["design:token-contrast:check"],
    manual:
      "Sizes, radii and shadows come from tokens (only literal colours are scanned)."
  }
];

// ---------------------------------------------------------------- tokenizing

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr"
]);

export interface Tag {
  name: string;
  attrs: string;
  closing: boolean;
  selfClosing: boolean;
  offset: number;
  line: number;
}

/** Blank out `s` between [from, to) keeping newlines so line numbers hold. */
function blank(s: string, from: number, to: number): string {
  return (
    s.slice(0, from) + s.slice(from, to).replace(/[^\n]/g, " ") + s.slice(to)
  );
}

/** Frontmatter, `<script>`, `<style>` and HTML comments replaced by spaces. */
export function templateOnly(source: string): string {
  let out = source;
  const fm = /^---\r?\n[\s\S]*?\r?\n---/.exec(out);
  if (fm) out = blank(out, 0, fm[0].length);
  for (const re of [
    /<!--[\s\S]*?-->/g,
    /<script\b[\s\S]*?<\/script>/g,
    /<style\b[\s\S]*?<\/style>/g
  ]) {
    for (const m of [...out.matchAll(re)]) {
      out = blank(out, m.index ?? 0, (m.index ?? 0) + m[0].length);
    }
  }
  return out;
}

/**
 * HTML, block and whole-line `//` comments blanked (line numbers kept).
 *
 * Deliberately NOT the shared `stripComments` of `scripts/lib/source-text.ts`:
 * that one is a TypeScript scanner that tracks quote state, and this input is
 * `.astro` markup, where an apostrophe in prose ("don't") would open a string
 * that swallows the template, and where `<!-- -->` comments must be blanked
 * too. Named differently so `tests/source-text-stripping.test.ts` (one
 * implementation of the TypeScript stripper) stays accurate.
 */
export function blankMarkupComments(source: string): string {
  let out = source;
  for (const re of [
    /<!--[\s\S]*?-->/g,
    /\/\*[\s\S]*?\*\//g,
    /^[ \t]*\/\/.*$/gm
  ]) {
    for (const m of [...out.matchAll(re)]) {
      out = blank(out, m.index ?? 0, (m.index ?? 0) + m[0].length);
    }
  }
  return out;
}

export function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** Tolerant tag scanner: honors quotes and `{}` depth inside attributes. */
export function scanTags(text: string): Tag[] {
  const tags: Tag[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] ?? 0) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "<") {
      i++;
      continue;
    }
    const m = /^<(\/?)([A-Za-z][\w.:-]*)/.exec(text.slice(i, i + 80));
    if (!m) {
      i++;
      continue;
    }
    const closing = m[1] === "/";
    let j = i + m[0].length;
    let depth = 0;
    let quote = "";
    while (j < text.length) {
      const c = text[j] as string;
      if (quote) {
        if (c === quote) quote = "";
      } else if (depth > 0) {
        if (c === "{") depth++;
        else if (c === "}") depth--;
        else if (c === '"' || c === "'" || c === "`") {
          // a string inside an expression may hold braces or ">"
          const end = text.indexOf(c, j + 1);
          if (end > -1) j = end;
        }
      } else if (c === "{") depth = 1;
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      j++;
    }
    const raw = text.slice(i + m[0].length, j);
    tags.push({
      name: m[2] as string,
      attrs: raw.replace(/\/$/, ""),
      closing,
      selfClosing: raw.trimEnd().endsWith("/") || VOID_TAGS.has(m[2] as string),
      offset: i,
      line: lineAt(i)
    });
    i = j + 1;
  }
  return tags;
}

export interface TagWithAncestors extends Tag {
  ancestors: Tag[];
}

/** Walks the tags with a stack; closing tags pop to the nearest same name. */
export function withAncestors(tags: Tag[]): TagWithAncestors[] {
  const stack: Tag[] = [];
  const out: TagWithAncestors[] = [];
  for (const tag of tags) {
    if (tag.closing) {
      for (let k = stack.length - 1; k >= 0; k--) {
        if ((stack[k] as Tag).name === tag.name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    out.push({ ...tag, ancestors: [...stack] });
    if (!tag.selfClosing) stack.push(tag);
  }
  return out;
}

function classText(attrs: string): string {
  const m = /\bclass(?::list)?\s*=\s*("[^"]*"|'[^']*'|\{[\s\S]*\})/.exec(attrs);
  return m ? (m[1] as string) : "";
}

const isCard = (t: Tag): boolean =>
  t.name === "AdminFormCard" || /card/i.test(classText(t.attrs));
const isContainer = (t: Tag): boolean =>
  t.name === "form" ||
  t.name === "dialog" ||
  t.name === "AdminFormCard" ||
  /card|modal/i.test(classText(t.attrs));

// -------------------------------------------------------------------- rules

const isButton = (t: Tag): boolean =>
  t.name === "button" || (t.name === "a" && /\bbtn\b/.test(classText(t.attrs)));

/**
 * Rule 1. One `.btn-primary` per nearest form / dialog / card, and in a form no
 * other button stands before it in its row.
 */
export function checkOnePrimary(file: string, source: string): Finding[] {
  const tpl = templateOnly(source);
  const findings: Finding[] = [];
  const counts = new Map<number, number>();
  const lastChildOf = new Map<Tag | undefined, Tag>();

  for (const t of withAncestors(scanTags(tpl))) {
    const parent = t.ancestors.at(-1);
    const before = lastChildOf.get(parent);
    lastChildOf.set(parent, t);

    if (
      (t.name !== "button" && t.name !== "a") ||
      !/btn-primary/.test(t.attrs)
    ) {
      continue;
    }

    const owner = [...t.ancestors].reverse().find(isContainer);
    const key = owner ? owner.offset : -1;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n === 2) {
      findings.push({
        rule: 1,
        file,
        line: t.line,
        message: "second .btn-primary in the same card, form or dialog"
      });
    } else if (
      before &&
      isButton(before) &&
      t.ancestors.some(({ name }) => /^(?:form|AdminFormCard)$/.test(name)) &&
      !t.ancestors.some(({ name }) => name === "dialog")
    ) {
      findings.push({
        rule: 1,
        file,
        line: t.line,
        message: ".btn-primary after another button of the form"
      });
    }
  }
  return findings;
}

/** Rule 2. Every `<button>` carries a button class. */
export function checkButtonClasses(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  for (const t of scanTags(templateOnly(source))) {
    if (t.closing || t.name !== "button") continue;
    if (/\{\s*\.\.\./.test(t.attrs)) continue; // spread: unknowable
    const cls = classText(t.attrs);
    if (!/btn|button/i.test(cls)) {
      out.push({
        rule: 2,
        file,
        line: t.line,
        message: "<button> without a button class"
      });
    }
  }
  return out;
}

/** Rule 3. A `<form>` sits inside a card, dialog or AdminFormCard. */
export function checkFormsInCards(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  for (const t of withAncestors(scanTags(templateOnly(source)))) {
    if (t.name !== "form") continue;
    if (/method\s*=\s*["']get["']|role\s*=\s*["']search["']/i.test(t.attrs)) {
      continue; // search and filter forms are not data-entry forms
    }
    if (!t.ancestors.some((a) => isCard(a) || a.name === "dialog")) {
      out.push({
        rule: 3,
        file,
        line: t.line,
        message: "<form> outside a form card"
      });
    }
  }
  return out;
}

/** Rule 4 (static half). No `<select multiple>`. */
export function checkNoSelectMultiple(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  for (const t of scanTags(blankMarkupComments(source))) {
    if (!t.closing && t.name === "select" && /\bmultiple\b/.test(t.attrs)) {
      out.push({
        rule: 4,
        file,
        line: t.line,
        message: "<select multiple>; use CheckboxChoiceList"
      });
    }
  }
  return out;
}

/**
 * Rule 5. A hint element (`admin-field-hint`) needs an `id` so a field can
 * point at it, and `page-description` must not sit inside a form or card.
 */
export function checkHints(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  const tpl = templateOnly(source);
  const ids = new Set(
    [...tpl.matchAll(/(?:aria-)?describedby\s*=\s*["'`]([^"'`]+)/g)].flatMap(
      (m) => (m[1] as string).split(/\s+/)
    )
  );
  // `aria-describedby={cond ? "hint-id" : undefined}`: a conditional wiring is
  // still a wiring, so every string literal in the expression counts.
  for (const m of tpl.matchAll(/(?:aria-)?describedby\s*=\s*\{/g)) {
    const start = (m.index ?? 0) + m[0].length;
    let depth = 1;
    let end = start;
    while (end < tpl.length && depth > 0) {
      const c = tpl[end];
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      end += 1;
    }
    for (const lit of tpl
      .slice(start, end - 1)
      .matchAll(/["'`]([A-Za-z0-9_-]+(?: [A-Za-z0-9_-]+)*)["'`]/g)) {
      for (const id of (lit[1] as string).split(/\s+/)) ids.add(id);
    }
  }
  for (const t of withAncestors(scanTags(tpl))) {
    if (t.closing) continue;
    if (/admin-field-hint/.test(classText(t.attrs))) {
      const id = /\bid\s*=\s*"([^"{}]+)"/.exec(t.attrs);
      if (!/\bid\s*=/.test(t.attrs)) {
        out.push({
          rule: 5,
          file,
          line: t.line,
          message:
            "admin-field-hint without an id, so no field can reference it"
        });
      } else if (id && !ids.has(id[1] as string)) {
        out.push({
          rule: 5,
          file,
          line: t.line,
          message: `hint #${id[1]} is never referenced by aria-describedby`
        });
      }
    }
    if (
      /\bpage-description\b/.test(classText(t.attrs)) &&
      t.ancestors.some((a) => a.name === "form" || isCard(a))
    ) {
      out.push({
        rule: 5,
        file,
        line: t.line,
        message: "page-description used inside a form or card (head only)"
      });
    }
  }
  return out;
}

function hasList(source: string): { line: number } | null {
  const m = /<table\b/.exec(source);
  return m ? { line: lineOf(source, m.index) } : null;
}

/** Rule 6. A screen with a table uses the data-page search and pager. */
export function checkSearchAndPaging(file: string, source: string): Finding[] {
  const list = hasList(source);
  if (!list) return [];
  const out: Finding[] = [];
  if (
    !/DataListToolbar|type\s*=\s*["']search["']|role\s*=\s*["']search["']/.test(
      source
    )
  ) {
    out.push({
      rule: 6,
      file,
      line: list.line,
      message: "list without a search control (DataListToolbar)"
    });
  }
  if (!/KeysetPager|data-pager|[?&]cursor=|\bnextCursor\b/.test(source)) {
    out.push({
      rule: 6,
      file,
      line: list.line,
      message: "list without keyset paging (KeysetPager)"
    });
  }
  return out;
}

/** Rule 7. A screen with a table names all four states in its source. */
export function checkFourStates(file: string, source: string): Finding[] {
  const list = hasList(source);
  if (!list) return [];
  const states: [string, RegExp][] = [
    ["loading", /skeleton|aria-busy|isLoading|\bloading\b/i],
    ["empty", /DataEmptyState|empty-state|\bempty\b|no .{1,40} yet/i],
    [
      "no-result",
      /DataEmptyState|no results|no-results|clear search|clear filters/i
    ],
    ["error", /role\s*=\s*["']alert["']|admin-banner|error-banner|\bretry\b/i]
  ];
  return states
    .filter(([, re]) => !re.test(source))
    .map(([name]) => ({
      rule: 7,
      file,
      line: list.line,
      message: `list has no ${name} state`
    }));
}

/** Rule 8 (static half). `.btn-danger` inside a table row, template or script. */
export function checkRowDanger(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<number>();
  for (const m of source.matchAll(/btn-danger/g)) {
    const at = m.index ?? 0;
    const before = source.slice(0, at);
    if (before.lastIndexOf("<tr") > before.lastIndexOf("</tr>")) {
      const line = lineOf(source, at);
      if (!seen.has(line)) {
        seen.add(line);
        out.push({
          rule: 8,
          file,
          line,
          message: "solid .btn-danger inside a table row"
        });
      }
    }
  }
  return out;
}

/** Rule 10. A screen with a form and a write call handles read-only. */
export function checkReadOnlyVisible(file: string, source: string): Finding[] {
  const form = /<form\b/.exec(source);
  if (!form) return [];
  if (
    /\bdisabled\b|<fieldset|readonly|canEdit|canWrite|can[A-Z]\w*\b/.test(
      source
    )
  ) {
    return [];
  }
  return [
    {
      rule: 10,
      file,
      line: lineOf(source, form.index),
      message: "form with no disabled or permission-aware state at all"
    }
  ];
}

/** Rule 12 (static half). Tables stack with `data-label` on cells. */
export function checkTableDataLabels(file: string, source: string): Finding[] {
  const list = hasList(source);
  if (!list || !/<td\b/.test(source)) return [];
  if (/data-label/.test(source)) return [];
  return [
    {
      rule: 12,
      file,
      line: list.line,
      message: "table cells carry no data-label, so the table cannot stack"
    }
  ];
}

/** Rule 14 (colour half). Literal colours in `<style>` blocks or `style=`. */
export function checkLiteralColours(file: string, source: string): Finding[] {
  const out: Finding[] = [];
  const chunks: { text: string; base: number }[] = [];
  for (const m of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
    chunks.push({
      text: m[1] as string,
      base: (m.index ?? 0) + m[0].indexOf(m[1] as string)
    });
  }
  for (const m of source.matchAll(/\bstyle\s*=\s*"([^"]*)"/g)) {
    chunks.push({
      text: m[1] as string,
      base: (m.index ?? 0) + m[0].indexOf(m[1] as string)
    });
  }
  const seen = new Set<number>();
  for (const { text, base } of chunks) {
    const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, (c) =>
      c.replace(/[^\n]/g, " ")
    );
    // A colour used only as the fallback inside var(--token, #fff) is allowed.
    const noFallbacks = cleaned.replace(/var\([^()]*\)/g, (c) =>
      c.replace(/[^\n]/g, " ")
    );
    for (const m of noFallbacks.matchAll(
      /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch)\(/g
    )) {
      const line = lineOf(source, base + (m.index ?? 0));
      if (!seen.has(line)) {
        seen.add(line);
        out.push({
          rule: 14,
          file,
          line,
          message: `literal colour ${m[0]} outside the tokens`
        });
      }
    }
  }
  return out;
}

export interface NavLabel {
  module: string;
  path: string;
  label: string;
}

/** Rule 13. No two menu entries (different paths) share a label. */
export function checkUniqueMenuLabels(entries: NavLabel[]): Finding[] {
  const byLabel = new Map<string, NavLabel[]>();
  for (const e of entries) {
    const key = e.label.trim().toLowerCase();
    byLabel.set(key, [...(byLabel.get(key) ?? []), e]);
  }
  const out: Finding[] = [];
  for (const group of byLabel.values()) {
    const paths = new Set(group.map((g) => g.path));
    if (paths.size > 1) {
      out.push({
        rule: 13,
        file: "menu",
        line: 0,
        message: `label "${group[0]?.label}" is shared by ${[...paths].join(", ")}`
      });
    }
  }
  return out;
}

/** All per-file rule checks, in rule order. */
export function checkScreen(file: string, source: string): Finding[] {
  return [
    ...checkOnePrimary(file, source),
    ...checkButtonClasses(file, source),
    ...checkFormsInCards(file, source),
    ...checkNoSelectMultiple(file, source),
    ...checkHints(file, source),
    ...checkSearchAndPaging(file, source),
    ...checkFourStates(file, source),
    ...checkRowDanger(file, source),
    ...checkReadOnlyVisible(file, source),
    ...checkTableDataLabels(file, source),
    ...checkLiteralColours(file, source)
  ];
}
