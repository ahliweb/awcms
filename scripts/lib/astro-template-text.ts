/**
 * The text an `.astro` template shows by itself: every literal a reader sees
 * that no translation call produced. Used by `bun run i18n:screens:check`.
 *
 * It reads the syntax tree instead of the source text (Issue #2233). The scanner
 * before it walked the characters and could not tell prose from the code around
 * it, so it left out whatever stood inside an expression, whatever followed one,
 * any sentence containing a word like "return", and any word of two letters. 143
 * texts on 28 screens were English for every reader while the gate said that all
 * screens were translated.
 *
 * ## The parser comes from Astro
 *
 * It is the one `astro build` uses, resolved through Astro and not declared as a
 * dependency of its own. The gate then reads a template exactly as the build
 * does, and there is no second version to hold back next to the pin in
 * `package.json` `overrides` (Issue #1367).
 *
 * ## What it does not see
 *
 * - Attributes, except the `set:text` and `set:html` directives and
 *   `aria-label`, which is always read out (Issue #2247). `placeholder` and
 *   `title` need translating just as much, but often hold a technical example.
 * - An `<option>` that shows a stored value under a name: nothing in the tree
 *   tells a status from a tenant's own name.
 * - A text that reaches the template under a name: a label map or a constant in
 *   the frontmatter, or the argument of a helper function.
 * - A literal that a translation takes as it is, `{ role: "owner" }`: that is how
 *   a name is kept out of the sentence.
 */
import { createRequire } from "node:module";

/** The fields that are read here, of the ESTree nodes the parser returns. */
export interface TemplateNode {
  readonly type: string;
  readonly start: number;
  readonly name?: TemplateNode | string;
  readonly value?: unknown;
  readonly operator?: string;
  readonly test?: TemplateNode;
  readonly consequent?: TemplateNode;
  readonly alternate?: TemplateNode;
  readonly left?: TemplateNode;
  readonly right?: TemplateNode;
  readonly object?: TemplateNode;
  readonly property?: TemplateNode;
  readonly properties?: readonly TemplateNode[];
  readonly callee?: TemplateNode;
  readonly arguments?: readonly TemplateNode[];
  readonly argument?: TemplateNode;
  readonly body?: TemplateNode;
  readonly expression?: TemplateNode;
  readonly quasis?: readonly TemplateNode[];
  readonly expressions?: readonly TemplateNode[];
  readonly id?: TemplateNode;
  readonly init?: TemplateNode;
  readonly params?: readonly TemplateNode[];
  readonly openingElement?: TemplateNode;
  readonly children?: readonly TemplateNode[];
}

interface ParseResult {
  readonly ast: TemplateNode;
  readonly diagnostics: readonly {
    readonly severity: string;
    readonly text: string;
    readonly labels: readonly { readonly line: number }[];
  }[];
}

const fromHere = createRequire(import.meta.url);
const { parse } = createRequire(fromHere.resolve("astro/package.json"))(
  "@astrojs/compiler-rs"
) as { parse: (source: string) => ParseResult };

/** What a translated text is made with (`src/lib/i18n`). */
export const TRANSLATORS = new Set(["t", "tn", "tx"]);

/** Not template text (`script`, `style`), or not prose (`code`, `kbd`). */
const SKIPPED_ELEMENTS = new Set(["script", "style", "code", "kbd"]);

/** Wrappers that show whatever they contain. */
const TRANSPARENT = new Set([
  "ArrayExpression",
  "ChainExpression",
  "JSXExpressionContainer",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression"
]);

function isNode(value: unknown): value is TemplateNode {
  return typeof (value as TemplateNode | null)?.type === "string";
}

export function childrenOf(node: TemplateNode): TemplateNode[] {
  return Object.values(node).flat().filter(isNode);
}

/** `div`, `set:text`, `t`: the name of an element, an attribute or a function. */
export function nameOf(node: TemplateNode | string | undefined): string {
  return typeof node === "object" ? nameOf(node.name) : (node ?? "");
}

export function unwrapped(
  node: TemplateNode | undefined
): TemplateNode | undefined {
  return node && TRANSPARENT.has(node.type) && node.expression
    ? unwrapped(node.expression)
    : node;
}

/**
 * The syntax tree of a template.
 *
 * Throws when the source does not parse. An unreadable screen has nothing to
 * report, and "nothing" is exactly what a finished screen looks like.
 */
export function parseTemplate(source: string): TemplateNode {
  const { ast, diagnostics } = parse(source);
  const error = diagnostics.find((item) => item.severity === "error");

  if (error) {
    throw new Error(
      `The template does not parse (line ${error.labels[0]?.line ?? "?"}): ${error.text}`
    );
  }

  return ast;
}

/** Every untranslated text of a template, values replaced by `{}`. */
export function extractTemplateText(source: string): string[] {
  const texts: string[] = [];

  const add = (text: string): void => {
    const plain = text.replace(/\s+/g, " ").trim();

    if (plain !== "") texts.push(plain);
  };

  /**
   * `shown`: the value of this node ends up on the page. `returned`: so does the
   * value of a `return` in the function around it.
   */
  const walk = (
    node: TemplateNode | undefined,
    shown: boolean,
    returned = false
  ): void => {
    if (!node) return;

    switch (node.type) {
      case "AstroFrontmatter":
        return;

      case "JSXText":
        add(String(node.value));
        return;

      case "JSXElement":
        if (SKIPPED_ELEMENTS.has(nameOf(node.openingElement?.name))) return;

        walk(node.openingElement, false);
        for (const child of node.children ?? []) walk(child, true);
        return;

      case "JSXFragment":
      case "AstroRoot":
        for (const child of childrenOf(node)) walk(child, true);
        return;

      case "JSXAttribute":
        walk(
          isNode(node.value) ? node.value : undefined,
          /^(?:set:(?:text|html)|aria-label)$/.test(nameOf(node.name))
        );
        return;

      case "Literal":
        if (shown && typeof node.value === "string") add(node.value);
        return;

      case "TemplateLiteral":
        if (shown) {
          add(
            (node.quasis ?? [])
              .map((part) => (part.value as { cooked: string }).cooked)
              .join("{}")
          );
        }
        for (const child of childrenOf(node)) walk(child, shown);
        return;

      case "ConditionalExpression":
        walk(node.test, false);
        walk(node.consequent, shown);
        walk(node.alternate, shown);
        return;

      case "LogicalExpression":
        walk(node.left, shown && node.operator !== "&&");
        walk(node.right, shown);
        return;

      case "BinaryExpression":
        walk(node.left, shown && node.operator === "+");
        walk(node.right, shown && node.operator === "+");
        return;

      case "MemberExpression": {
        // `{ open: "Still open" }[state]` shows one of the values.
        const holder = unwrapped(node.object);

        if (shown && holder?.type === "ObjectExpression") {
          for (const entry of holder.properties ?? []) {
            walk(isNode(entry.value) ? entry.value : undefined, true);
          }
        } else {
          walk(node.object, shown && holder?.type === "ArrayExpression");
        }
        return;
      }

      case "CallExpression": {
        const callee = unwrapped(node.callee);
        const method =
          callee?.type === "MemberExpression" ? nameOf(callee.property) : "";
        const maps = method === "map" || method === "flatMap";

        if (TRANSLATORS.has(nameOf(callee))) {
          // `{ role: "owner" }` hands over a name as it is. A value that is
          // worked out, `{ parent: name ?? "none" }`, is text of its own.
          for (const { value } of node.arguments?.flatMap(
            (argument) => argument.properties ?? []
          ) ?? []) {
            if (isNode(value) && value.type !== "Literal") walk(value, shown);
          }
          return;
        }

        // `["a", "b"].join(", ")` shows its list; `list.map(render)` shows what
        // `render` returns; a function called on the spot shows its own result.
        if (method !== "") walk(callee?.object, shown && !maps);
        else walk(callee, shown);

        for (const argument of node.arguments ?? []) {
          walk(argument, shown && maps);
        }
        return;
      }

      case "ArrowFunctionExpression":
      case "FunctionDeclaration":
      case "FunctionExpression":
        walk(node.body, shown, shown);
        return;

      case "ReturnStatement":
        walk(node.argument, returned);
        return;

      default:
        for (const child of childrenOf(node)) {
          walk(child, shown && TRANSPARENT.has(node.type), returned);
        }
    }
  };

  walk(parseTemplate(source), true);

  return texts;
}

/** A word a reader would see: two letters in a row, entity names not counted. */
export function isTranslatableText(text: string): boolean {
  return /[A-Za-z]{2}/.test(text.replace(/&[#\w]+;/g, " "));
}
