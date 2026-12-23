/**
 * Times that a template prints the way the database stores them, such as
 * `2026-12-23T03:41:44.498Z` (Issue #2261). Used by
 * `tests/astro-template-times.test.ts`.
 *
 * A field is taken for a time by its name. It is raw when it is shown as it is,
 * through `toISOString()`, or through a function of the page that hands it back.
 * Every other function and method is taken for a formatter.
 *
 * It does not see a time under another name, or one that a page script writes.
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

const TIME_FIELD = /(?:At|Until|Timestamp|_at)$/;

export interface RawTime {
  readonly line: number;
  readonly field: string;
}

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
  const page = parseTemplate(source);
  const found: RawTime[] = [];

  /** The functions of the page, and whether each hands a time back unchanged. */
  const functions = new Map<string, TemplateNode>();
  const handsBack = new Map<TemplateNode, boolean>();

  /** The time that a value shows unchanged. `times`: names that also hold one. */
  const rawTimeIn = (
    value: TemplateNode | undefined,
    times: ReadonlySet<string>
  ): string | undefined => {
    const firstOf = (
      values: readonly (TemplateNode | undefined)[] = []
    ): string | undefined => {
      for (const one of values) {
        const time = rawTimeIn(one, times);
        if (time) return time;
      }
      return undefined;
    };

    const shown = unwrapped(value);

    switch (shown?.type) {
      case "Identifier":
      case "MemberExpression": {
        const name = nameOf(shown.property ?? shown);
        const isTime =
          TIME_FIELD.test(name) || (!shown.property && times.has(name));
        return isTime ? name : undefined;
      }

      case "ConditionalExpression":
        return firstOf([shown.consequent, shown.alternate]);

      case "LogicalExpression":
        return firstOf(
          shown.operator === "&&" ? [shown.right] : [shown.left, shown.right]
        );

      case "BinaryExpression":
        return shown.operator === "+"
          ? firstOf([shown.left, shown.right])
          : undefined;

      case "TemplateLiteral":
        return firstOf(shown.expressions);

      case "CallExpression": {
        const callee = unwrapped(shown.callee);

        if (nameOf(callee?.property) === "toISOString") {
          return rawTimeIn(callee?.object, times) ?? "toISOString()";
        }
        if (TRANSLATORS.has(nameOf(callee))) {
          return firstOf(
            shown.arguments
              ?.flatMap((argument) => argument.properties ?? [])
              .map((entry) => entry.value as TemplateNode)
          );
        }

        const helper = functions.get(nameOf(callee));
        return helper && isHandedBackBy(helper)
          ? firstOf(shown.arguments)
          : undefined;
      }

      default:
        return undefined;
    }
  };

  const isHandedBackBy = (helper: TemplateNode): boolean => {
    const known = handsBack.get(helper);
    if (known !== undefined) return known;

    // For a function that calls itself.
    handsBack.set(helper, false);

    const parameters = new Set(helper.params?.map((name) => nameOf(name)));
    const result = returnedBy(helper).some((value) =>
      rawTimeIn(value, parameters)
    );
    handsBack.set(helper, result);

    return result;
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
      const field = rawTimeIn(node, new Set());
      const line = source.slice(0, node.start).split("\n").length;
      if (field) found.push({ line, field });
    }

    childrenOf(node).forEach(readTemplate);
  };

  readTemplate(page);

  return found;
}
