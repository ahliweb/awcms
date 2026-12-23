/**
 * Times that a page shows the way the database stores them, such as
 * `2026-12-23T03:41:44.498Z` (Issue #2261). Used by
 * `tests/astro-template-times.test.ts`.
 *
 * It reads what a template shows, and what a script writes into the page: a live
 * list that prints raw times undoes a correct template after a few seconds.
 *
 * A field is taken for a time by its name. It is raw when it is shown as it is,
 * or through a constant or a function of the page that hands it on.
 * `toISOString()` is raw whatever it is called on. Every other function and
 * method is taken for a formatter.
 *
 * It does not see a stored text under another name, such as `event.at`.
 * `tests/e2e/admin-screens-render.e2e.ts` reads what the screens really show.
 */
import {
  childrenOf,
  nameOf,
  parseTemplate,
  TRANSLATORS,
  unwrapped,
  type TemplateNode
} from "./astro-template-text";

const TIME_FIELD = /(?:At|Until|Timestamp|_at|as_of)$/;

/** They fill the values they are given into a sentence. */
const SENTENCES = new Set([...TRANSLATORS, "fill"]);

/** How a script shows a text: it sets one of these, or calls one of these. */
const SHOWN_PROPERTY = /^(?:textContent|innerText|innerHTML)$/;
const SHOWING_FUNCTION = /^(?:show|el|escapeHtml)$/;

export interface RawTime {
  readonly line: number;
  readonly field: string;
}

type Values = readonly (TemplateNode | undefined)[] | undefined;
type Report = (node: TemplateNode, field: string | undefined) => void;

const isFunction = (node: TemplateNode | undefined): boolean =>
  /Function/.test(node?.type ?? "");

/** Every value that a function can return. */
function returnedBy(fn: TemplateNode): TemplateNode[] {
  if (fn.body?.type !== "BlockStatement") return fn.body ? [fn.body] : [];

  const read = (node: TemplateNode): TemplateNode[] =>
    node.type === "ReturnStatement"
      ? childrenOf(node)
      : childrenOf(node)
          .filter((child) => !isFunction(child))
          .flatMap(read);

  return read(fn.body);
}

/**
 * Finds the first raw time among some values, with the functions and constants
 * of `code`: the frontmatter for a template, and the script itself for a script.
 */
function rawTimeFinder(
  code: TemplateNode | undefined
): (values: Values) => string | undefined {
  const functions = new Map<string, TemplateNode>();
  const constants = new Map<string, TemplateNode[]>();
  /** The functions and constants that are being followed. */
  const followed = new Set<unknown>();

  /** `times`: more names of a time, the parameters of a followed function. */
  const rawTimeIn = (
    values: Values,
    times?: ReadonlySet<string>
  ): string | undefined => {
    for (const value of values ?? []) {
      const time = rawTimeOf(unwrapped(value), times);
      if (time) return time;
    }
    return undefined;
  };

  const rawTimeOf = (
    value: TemplateNode | undefined,
    times?: ReadonlySet<string>
  ): string | undefined => {
    switch (value?.type) {
      case "Identifier": {
        const name = nameOf(value);
        if (times?.has(name)) return name;

        const given = constants.get(name);
        if (given) return follow(given, () => rawTimeIn(given));

        return TIME_FIELD.test(name) ? name : undefined;
      }

      case "MemberExpression": {
        const name = nameOf(value.property);
        return TIME_FIELD.test(name) ? name : undefined;
      }

      case "ConditionalExpression":
        return rawTimeIn([value.consequent, value.alternate], times);

      case "LogicalExpression":
        return rawTimeIn(
          value.operator === "&&" ? [value.right] : [value.left, value.right],
          times
        );

      case "BinaryExpression":
        return value.operator === "+"
          ? rawTimeIn([value.left, value.right], times)
          : undefined;

      case "TemplateLiteral":
        return rawTimeIn(value.expressions, times);

      case "CallExpression": {
        const callee = unwrapped(value.callee);

        if (nameOf(callee?.property) === "toISOString") {
          return rawTimeIn([callee?.object], times) ?? "toISOString()";
        }
        if (SENTENCES.has(nameOf(callee))) {
          const given = value.arguments?.flatMap((one) => one.properties ?? []);
          return rawTimeIn(
            given?.map((entry) => entry.value as TemplateNode),
            times
          );
        }

        const called = functions.get(nameOf(callee));
        return called && rawTimeFrom(called, rawTimeIn(value.arguments, times));
      }

      default:
        return undefined;
    }
  };

  /** The raw time that a function of the page shows, given this one or none. */
  const rawTimeFrom = (
    called: TemplateNode,
    time: string | undefined
  ): string | undefined => {
    const parameters = new Set(
      time ? called.params?.map((parameter) => nameOf(parameter)) : []
    );
    const shown = follow(called, () =>
      rawTimeIn(returnedBy(called), parameters)
    );

    return shown && parameters.has(shown) ? time : shown;
  };

  const follow = (
    what: unknown,
    read: () => string | undefined
  ): string | undefined => {
    if (followed.has(what)) return undefined;

    followed.add(what);
    const time = read();
    followed.delete(what);

    return time;
  };

  const collect = (node: TemplateNode): void => {
    const name = node.id ? nameOf(node.id) : "";
    const given = isFunction(node) ? node : node.init;

    if (name && given) {
      if (isFunction(given)) functions.set(name, given);
      else constants.set(name, [...(constants.get(name) ?? []), given]);
    }

    childrenOf(node).forEach(collect);
  };

  if (code) collect(code);

  return (values) => rawTimeIn(values);
}

function readScript(script: TemplateNode, report: Report): void {
  const rawTimeIn = rawTimeFinder(script);

  const read = (node: TemplateNode): void => {
    const callee = unwrapped(node.callee);

    if (SHOWN_PROPERTY.test(nameOf(node.left?.property))) {
      report(node, rawTimeIn([node.right]));
    }
    if (SHOWING_FUNCTION.test(nameOf(callee?.property) || nameOf(callee))) {
      report(node, rawTimeIn(node.arguments));
    }

    childrenOf(node).forEach(read);
  };

  read(script);
}

function readTemplate(page: TemplateNode, report: Report): void {
  const isFrontmatter = (node: TemplateNode): boolean =>
    node.type === "AstroFrontmatter";
  const rawTimeIn = rawTimeFinder(childrenOf(page).find(isFrontmatter));

  const read = (node: TemplateNode): void => {
    if (isFrontmatter(node)) return;
    if (node.type === "AstroScript") {
      readScript(node, report);
      return;
    }
    if (
      node.type === "JSXAttribute" &&
      !/^set:(?:text|html)$/.test(nameOf(node.name))
    ) {
      return;
    }
    if (node.type === "JSXExpressionContainer") {
      report(node, rawTimeIn([node]));
    }

    childrenOf(node).forEach(read);
  };

  read(page);
}

function rawTimesFoundBy(
  source: string,
  read: (page: TemplateNode, report: Report) => void
): RawTime[] {
  const found: RawTime[] = [];

  read(parseTemplate(source), (node, field) => {
    const line = source.slice(0, node.start).split("\n").length;
    if (field) found.push({ line, field });
  });

  return found;
}

/** The raw times of an `.astro` file: its template and its scripts. */
export const findRawTimes = (source: string): RawTime[] =>
  rawTimesFoundBy(source, readTemplate);

/** The raw times that a module of client code writes into the page. */
export const findRawTimesInModule = (source: string): RawTime[] =>
  rawTimesFoundBy(`---\n${source}\n---`, readScript).map(({ line, field }) => ({
    line: line - 1,
    field
  }));
