/**
 * Words that touch the word beside them on the screen (Issue #2245), and buttons
 * that touch the button beside them (Issue #2268). Used by
 * `tests/astro-template-spacing.test.ts`.
 *
 * Astro 7 compresses a template by the rules of JSX (`compressHTML: "jsx"`, its
 * default): white space that holds a line break is dropped next to an element or
 * an expression. A sentence with its link on the next line is then shown as
 * "They live onthe dashboard". Directly inside a component, `<Fragment>`
 * included, the space after an expression is dropped even on one line. A space
 * that has to stay is written: `{" "}`.
 *
 * A text that is written in the template is held against the text, link or code
 * beside it, wherever it stands. Two values are compared only in a paragraph or a
 * cell: elsewhere the stylesheet may lay them out, as it does with badges and
 * icons, and a template cannot tell.
 *
 * Two buttons need more than a space: a class of the element around them has to lay
 * its children out with a `gap`, so there the stylesheet is asked.
 */
import {
  childrenOf,
  nameOf,
  parseTemplate,
  TRANSLATORS,
  unwrapped,
  type TemplateNode
} from "./astro-template-text";

const WORD_ELEMENTS = new Set([
  "a",
  "abbr",
  "b",
  "cite",
  "code",
  "em",
  "i",
  "kbd",
  "mark",
  "q",
  "small",
  "strong",
  "time"
]);

/** The classes of a `<span>` that only colour or set the words in it. */
const WORD_CLASS = /^(?:cell-[\w-]+|admin-muted)$/;

/** Where nothing but a space keeps two values apart. */
const RUNNING_TEXT = new Set(["a", "dd", "dt", "label", "p", "td", "th"]);

/** A space before these would be wrong, and so would one after the second. */
const JOINS_BEFORE = /^[\s.,;:)!?]/;
const JOINS_AFTER = /[\s(]$/;

export interface Touching {
  /** Where the second of the two stands. */
  readonly line: number;
  readonly text: string;
}

type Side = "first" | "last";

/** What a part shows at one of its sides. */
interface End {
  /** `{}` stands for a value that only the page knows. */
  readonly text: string;
  readonly isValue?: boolean;
  /** The element that the text stands in, when it is one that holds words. */
  readonly tag?: string;
  /** The text is the label of a button. */
  readonly isButton?: boolean;
}

/** Two parts that follow each other. */
interface Pair {
  readonly before: readonly End[];
  readonly after: readonly End[];
  /** What is left of the white space between them. */
  readonly space: "none" | "dropped" | "kept";
  /** The name of the element or component that they stand in. */
  readonly parent: string;
  /** The element or component that lays them out; it skips a plain `<Fragment>`. */
  readonly box: TemplateNode | undefined;
  readonly line: number;
}

const VALUE: End = { text: "{}", isValue: true };

function isComment(node: TemplateNode): boolean {
  return (
    node.type === "AstroComment" ||
    node.expression?.type === "JSXEmptyExpression"
  );
}

/** The children that reach the page: without comments and dropped white space. */
function partsOf(node: TemplateNode): TemplateNode[] {
  return (node.children ?? []).filter(
    (child) =>
      !isComment(child) &&
      !(child.type === "JSXText" && /^\s*\n\s*$/.test(String(child.value)))
  );
}

function attributeOf(
  element: TemplateNode,
  name: string
): TemplateNode | undefined {
  const found = childrenOf(element.openingElement!).find(
    (child) => child.type === "JSXAttribute" && nameOf(child.name) === name
  );

  return found?.value as TemplateNode | undefined;
}

/** A `<Fragment>` without a slot: its children belong to the element around it. */
function isPlainFragment(node: TemplateNode): boolean {
  return (
    nameOf(node.openingElement?.name) === "Fragment" &&
    !attributeOf(node, "slot")
  );
}

/** The classes of an element, as far as they are written as plain text. */
function classesOf(element: TemplateNode): string[] {
  const value = attributeOf(element, "class")?.value;

  return typeof value === "string" ? value.split(/\s+/) : [];
}

function isButton(element: TemplateNode): boolean {
  const tag = nameOf(element.openingElement?.name);

  return (
    tag === "button" ||
    (tag === "a" && classesOf(element).some((name) => name.startsWith("btn")))
  );
}

function holdsWords(element: TemplateNode): boolean {
  const tag = nameOf(element.openingElement?.name);
  const classes = classesOf(element);

  return tag === "span"
    ? classes.length > 0 && classes.every((name) => WORD_CLASS.test(name))
    : WORD_ELEMENTS.has(tag);
}

/** Every text that a part can show at this side; none when it holds no words. */
function endsOf(node: TemplateNode | undefined, side: Side): End[] {
  const part = unwrapped(node);
  const pick = <T>(items: readonly T[] | undefined): T | undefined =>
    side === "first" ? items?.[0] : items?.at(-1);

  switch (part?.type) {
    case undefined:
      return [];
    case "JSXText":
      return [{ text: String(part.value).replace(/^\s*\n\s*|\s*\n\s*$/g, "") }];
    case "Literal":
      return typeof part.value === "string" && part.value !== ""
        ? [{ text: part.value }]
        : [];
    case "TemplateLiteral": {
      const text = part
        .quasis!.map(({ value }) => (value as { cooked: string }).cooked)
        .join(VALUE.text);
      return [{ text, isValue: text === VALUE.text }];
    }
    case "JSXExpressionContainer":
      return endsOf(part.expression, side);
    case "ConditionalExpression":
      return [
        ...endsOf(part.consequent, side),
        ...endsOf(part.alternate, side)
      ];
    case "LogicalExpression":
      return part.operator === "&&"
        ? endsOf(part.right, side)
        : [...endsOf(part.left, side), ...endsOf(part.right, side)];
    case "BinaryExpression":
      return endsOf(side === "first" ? part.left : part.right, side);
    case "CallExpression": {
      const called = nameOf(part.callee);
      if (TRANSLATORS.has(called)) {
        return endsOf(part.arguments?.[called === "tx" ? 1 : 0], side);
      }
      // A list shows what its callback returns.
      return nameOf(part.callee?.property) === "map"
        ? endsOf(part.arguments?.[0]?.body, side)
        : [VALUE];
    }
    case "BlockStatement":
      return endsOf(
        childrenOf(part).findLast(({ type }) => type === "ReturnStatement")
          ?.argument,
        side
      );
    case "JSXFragment":
      return endsOf(pick(partsOf(part)), side);
    case "JSXElement": {
      const inner = attributeOf(part, "set:text") ?? pick(partsOf(part));
      if (isPlainFragment(part)) return endsOf(inner, side);
      if (isButton(part)) {
        // An icon has no text, and its button is still a button.
        const [label = VALUE] = endsOf(inner, "first");
        return [{ text: label.text, isButton: true }];
      }
      if (!holdsWords(part)) return [];
      const tag = nameOf(part.openingElement?.name);
      return (inner ? endsOf(inner, side) : [VALUE]).map((end) => ({
        ...end,
        tag
      }));
    }
    default:
      return [VALUE];
  }
}

function touches(before: End, after: End, parent: string): boolean {
  const ends = [before, after];
  if (ends.some((end) => end.isButton)) return false;

  const isWritten = ({ tag, isValue }: End): boolean => !tag && !isValue;
  // A value may belong to the text before it: `v{number}`.
  const isCompared = ends.some(isWritten)
    ? ends.every((end) => isWritten(end) || end.tag)
    : ends.some((end) => end.tag) && RUNNING_TEXT.has(parent);

  return (
    isCompared &&
    !JOINS_AFTER.test(before.text) &&
    !JOINS_BEFORE.test(after.text)
  );
}

/** Calls `visit` for every two parts of a template that follow each other. */
function forEachPair(source: string, visit: (pair: Pair) => void): void {
  const readRow = (
    row: readonly TemplateNode[],
    parent: string,
    box: TemplateNode | undefined,
    isSlot: boolean
  ): void => {
    let before: End[] = [];
    let space: Pair["space"] = "none";

    const addSpace = (white: string, isDropped: boolean): void => {
      // Two of them, around a comment: one that is kept is enough.
      if (white === "" || space === "kept") return;
      space = isDropped || white.includes("\n") ? "dropped" : "kept";
    };

    row.forEach((node, index) => {
      if (isComment(node)) return;

      const written = unwrapped(node);
      if (written?.type === "Literal" && written.value === " ") {
        space = "kept";
        return;
      }

      const raw = node.type === "JSXText" ? String(node.value) : "";
      const lead = /^\s*/.exec(raw)![0];

      if (raw !== "" && lead === raw) {
        // The children of a component lose the space after any expression.
        addSpace(
          raw,
          isSlot && row[index - 1]?.type === "JSXExpressionContainer"
        );
        return;
      }

      addSpace(lead, false);

      visit({
        before,
        after: endsOf(node, "first"),
        space,
        parent,
        box,
        line: source.slice(0, node.start + lead.length).split("\n").length
      });

      before = endsOf(node, "last");
      space = "none";
      addSpace(/\s*$/.exec(raw)![0], false);
    });
  };

  const walk = (
    node: TemplateNode,
    parent: string,
    outer: TemplateNode | undefined
  ): void => {
    const isElement = node.type === "JSXElement";
    const here = isElement ? nameOf(node.openingElement?.name) : parent;
    // `<Card>`, `<Fragment>`, `<Ui.Card>` (which has no name of its own).
    const isComponent = isElement && !/^[a-z]/.test(here);
    const box = isElement && !isPlainFragment(node) ? node : outer;

    readRow(node.children ?? [], here, box, isComponent);
    for (const child of childrenOf(node)) walk(child, here, box);
  };

  walk(parseTemplate(source), "", undefined);
}

/** Every pair of words that lost the space between them. */
export function findTouchingWords(source: string): Touching[] {
  const found: Touching[] = [];

  forEachPair(source, ({ before, after, space, parent, line }) => {
    if (space !== "dropped") return;

    for (const left of before) {
      const right = after.find((end) => touches(left, end, parent));
      if (!right) continue;

      found.push({
        line,
        text: `${left.tag ? `</${left.tag}>` : left.text}${right.tag ? `<${right.tag}>` : right.text}`
      });
      return;
    }
  });

  return found;
}

/** The classes that keep the children of an element apart, whatever they are. */
export function spacedClasses(css: string): Set<string> {
  const rules = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .matchAll(/([^{}]+)\{([^{}]*)\}/g);
  const found = new Set<string>();

  for (const [, selectors = "", body = ""] of rules) {
    const isLaidOut = /display:\s*(?:inline-)?(?:flex|grid)/.test(body);
    if (!isLaidOut || !/(?:^|[;\s])gap:/.test(body)) continue;

    for (const selector of selectors.split(",")) {
      const name = /\.([\w-]+)\s*$/.exec(selector)?.[1];
      if (name) found.add(name);
    }
  }

  return found;
}

/** A component lays out its own slots, and a class that is worked out is unknown. */
function isSpaced(
  box: TemplateNode | undefined,
  spaced: ReadonlySet<string>
): boolean {
  if (!box) return false;
  if (!/^[a-z]/.test(nameOf(box.openingElement?.name))) return true;

  const written = attributeOf(box, "class") ?? attributeOf(box, "class:list");
  return written !== undefined && typeof written.value !== "string"
    ? true
    : classesOf(box).some((name) => spaced.has(name));
}

/** Every pair of buttons that no class keeps apart. */
export function findTouchingButtons(
  source: string,
  spaced: ReadonlySet<string>
): Touching[] {
  const found: Touching[] = [];

  forEachPair(source, ({ before, after, box, line }) => {
    const left = before.find((end) => end.isButton);
    const right = after.find((end) => end.isButton);
    if (!left || !right || isSpaced(box, spaced)) return;

    found.push({ line, text: `${left.text} | ${right.text}` });
  });

  return found;
}
