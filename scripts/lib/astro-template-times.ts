/**
 * Times that a template prints the way the database stores them, such as
 * `2026-12-23T03:41:44.498Z` (Issue #2261). Used by
 * `tests/astro-template-times.test.ts`.
 *
 * A field is taken for a time by its name. It is raw when it is shown as it is,
 * or through a function of the page that hands it back. `toISOString()` is raw
 * whatever it is called on. Every other function and method is taken for a
 * formatter.
 *
 * It does not see a stored text under another name, or a time that a page script
 * writes. `tests/e2e/admin-screens-render.e2e.ts` reads what the screens really
 * show.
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

export interface RawTime {
  readonly line: number;
  readonly field: string;
}

type Values = readonly (TemplateNode | undefined)[] | undefined;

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

export function findRawTimes(source: string): RawTime[] {
  const found: RawTime[] = [];

  /** The functions of the page, and those that are being read. */
  const functions = new Map<string, TemplateNode>();
  const beingRead = new Set<TemplateNode>();

  /** The first of these values that is a raw time. `times`: more names of one. */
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
        return times?.has(name) || TIME_FIELD.test(name) ? name : undefined;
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
        if (TRANSLATORS.has(nameOf(callee))) {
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
    if (beingRead.has(called)) return undefined;

    const parameters = new Set(
      time ? called.params?.map((parameter) => nameOf(parameter)) : []
    );

    beingRead.add(called);
    const shown = rawTimeIn(returnedBy(called), parameters);
    beingRead.delete(called);

    return shown && parameters.has(shown) ? time : shown;
  };

  const collectFunctions = (node: TemplateNode): void => {
    const fn = isFunction(node) ? node : node.init;
    if (node.id && fn && isFunction(fn)) functions.set(nameOf(node.id), fn);

    childrenOf(node).forEach(collectFunctions);
  };

  const readTemplate = (node: TemplateNode): void => {
    if (node.type === "AstroFrontmatter") {
      collectFunctions(node);
      return;
    }
    if (
      node.type === "JSXAttribute" &&
      !/^set:(?:text|html)$/.test(nameOf(node.name))
    ) {
      return;
    }

    if (node.type === "JSXExpressionContainer") {
      const field = rawTimeIn([node]);
      const line = source.slice(0, node.start).split("\n").length;
      if (field) found.push({ line, field });
    }

    childrenOf(node).forEach(readTemplate);
  };

  readTemplate(parseTemplate(source));

  return found;
}
