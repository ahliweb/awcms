/**
 * ADR-0193 step 4 / ADR-0092 (issue #2184): the machine-credential WRITE
 * posture gate for `defineTenantRoute` routes.
 *
 * A write-class machine credential (ADR-0092) may `create` and `update` inside
 * its CIDR. The route factory passes the caller's address, so a route that is
 * moved from a hand-rolled opening onto the factory silently starts ADMITTING
 * such a credential unless somebody remembers to refuse it. This gate removes
 * the remembering: every factory route whose guard can be `create` or `update`
 * must state its posture, in the route config:
 *
 * - `machineWrite: "refuse"` - the access guard refuses a write-class
 *   credential for this route (deny row in the decision log, nothing charged);
 * - `machineWrite: { admit: "<reason>" }` - the route is plain business data
 *   and ADR-0092 intends write credentials there; the reason is reviewed text.
 *
 * ## Both directions, and fail closed
 *
 * - a route with a `create`/`update` guard and no declaration FAILS;
 * - a route whose guards are ALL statically known and none of them is a write
 *   action, yet declares a posture, FAILS (a declaration that cannot change
 *   anything reads as a control and is not one);
 * - a guard the lexer cannot resolve (a function, an imported constant, a
 *   spread) counts as "may be a write": it needs a declaration;
 * - an `admit` with a missing, short or placeholder reason FAILS;
 * - a config the gate cannot read (a spread, a non-literal config, a malformed
 *   `machineWrite`) FAILS.
 *
 * The write ceiling is read from the LIVE constant
 * (`MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS`), not copied here, so adding a
 * member to the ceiling (an ADR) widens this gate in the same commit.
 */
import { MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS } from "../../src/modules/identity-access/domain/machine-credential";
import {
  isPunct,
  keyName,
  lex,
  matchBrace,
  objectEntries,
  readReason,
  rateLimitReasonProblem,
  type Positioned
} from "./route-rate-limit-gate";

export type MachineWriteDeclaration =
  { kind: "refuse" } | { kind: "admit"; reason: string | undefined };

export type RoutePosture = {
  /** `<file>:<line> (<exported handler>)`, for messages. */
  where: string;
  file: string;
  /** The `action` literals of every guard the lexer could read. */
  guardActions: string[];
  /** True when at least one guard could not be resolved to a literal action. */
  guardUnresolved: boolean;
  declaration: MachineWriteDeclaration | undefined;
};

export type MachineWritePostureExtraction = {
  routes: RoutePosture[];
  /** Constructs the gate cannot read, which fail closed. */
  unparseable: string[];
};

const ROUTE_FACTORY_NAME = "defineTenantRoute";

/** Index of the token matching the opener at `open` (`(`, `[` or `{`). */
function matchGroup(tokens: Positioned[], open: number): number {
  const opener = (tokens[open] as { value: string }).value;
  const closer = opener === "(" ? ")" : opener === "[" ? "]" : "}";
  let depth = 0;

  for (let i = open; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], opener)) depth += 1;
    if (isPunct(tokens[i], closer)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }

  return -1;
}

function lineOf(content: string, index: number): number {
  let line = 1;

  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content[i] === "\n") line += 1;
  }

  return line;
}

/** The exported name that encloses `index`, or `?` for module-level code. */
function handlerAt(tokens: Positioned[], index: number): string {
  for (let i = index - 1; i >= 1; i -= 1) {
    const token = tokens[i]!;

    if (
      token.type === "ident" &&
      (token.value === "const" || token.value === "function") &&
      tokens[i - 1]?.type === "ident" &&
      (tokens[i - 1] as { value: string }).value === "export"
    ) {
      return keyName(tokens[i + 1]) ?? "?";
    }
  }

  return "?";
}

type GuardResolution = { actions: string[]; unresolved: boolean };

/** A tokenized source file. */
type SourceTokens = { file: string; tokens: Positioned[] };

/**
 * The literal `action` of the guard object whose `{` is at `open`.
 *
 * A spread is tolerated only when an explicit `action` literal follows the last
 * one (`{ ...REGISTRY_GUARD, action: "create" }`): that key wins at runtime.
 * An `action` BEFORE a spread, or one that is not a plain literal, is not
 * trusted.
 */
function guardObjectAction(
  tokens: Positioned[],
  open: number
): string | undefined {
  const close = matchBrace(tokens, open);

  if (close === -1) return undefined;

  let depth = 0;
  let lastSpread = -1;
  let actionAt = -1;

  for (let i = open + 1; i < close; i += 1) {
    const token = tokens[i]!;

    if (isPunct(token, "{") || isPunct(token, "(") || isPunct(token, "[")) {
      depth += 1;
      continue;
    }

    if (isPunct(token, "}") || isPunct(token, ")") || isPunct(token, "]")) {
      depth -= 1;
      continue;
    }

    if (depth !== 0) continue;

    if (isPunct(token, "...")) lastSpread = i;

    if (
      keyName(token) === "action" &&
      (isPunct(tokens[i - 1], "{") || isPunct(tokens[i - 1], ",")) &&
      isPunct(tokens[i + 1], ":")
    ) {
      actionAt = i;
    }
  }

  if (actionAt === -1 || actionAt < lastSpread) return undefined;

  const value = tokens[actionAt + 2];

  if (value?.type !== "string" || value.value === undefined) return undefined;

  // `"create" as const` and `"create"` are both fine; anything else (a
  // ternary, a concatenation, a call) is not a literal.
  const after = tokens[actionAt + 3];

  return isPunct(after, ",") ||
    isPunct(after, "}") ||
    (after?.type === "ident" && after.value === "as")
    ? value.value
    : undefined;
}

/**
 * Guard constants, indexed by name across the files handed to the gate. Guards
 * are written as literal objects (`access:permissions:enforcement:check` relies
 * on it), so a route's `authorize: BOOKING_GUARDS.resources.create` resolves by
 * walking the literal. A name defined in two files is ambiguous and therefore
 * unresolved: the gate never guesses which one a route imports.
 */
export type GuardIndex = ReadonlyMap<
  string,
  readonly { source: SourceTokens; valueAt: number }[]
>;

/** `const NAME ... = <value>`: the index of the first token of the value. */
function constValueAtIn(
  tokens: Positioned[],
  name: string
): number | undefined {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const token = tokens[i]!;

    if (
      token.type !== "ident" ||
      token.value !== "const" ||
      keyName(tokens[i + 1]) !== name
    ) {
      continue;
    }

    // `const NAME = ...` or `const NAME: Type = ...` (a short type annotation).
    for (let j = i + 2; j < Math.min(tokens.length, i + 14); j += 1) {
      if (isPunct(tokens[j], ";")) break;
      if (isPunct(tokens[j], "=") && !isPunct(tokens[j + 1], ">")) {
        return j + 1;
      }
    }
  }

  return undefined;
}

/**
 * Builds the index of `const NAME = {` (or `[`) declarations. Only files that
 * mention both `moduleKey` and `action` can define a guard, which keeps the
 * lexing to the permission files.
 */
export function buildGuardIndex(
  files: readonly { path: string; content: string }[]
): GuardIndex {
  const index = new Map<string, { source: SourceTokens; valueAt: number }[]>();

  for (const file of files) {
    if (
      !file.content.includes("moduleKey") ||
      !file.content.includes("action")
    ) {
      continue;
    }

    const tokens = lex(file.content);

    if (!tokens) continue;

    const source: SourceTokens = { file: file.path, tokens };

    for (let i = 0; i < tokens.length - 3; i += 1) {
      const token = tokens[i]!;

      if (token.type !== "ident" || token.value !== "const") continue;

      const name = keyName(tokens[i + 1]);

      if (!name) continue;

      const valueAt = constValueAtIn(tokens, name);

      if (valueAt === undefined) continue;

      if (!isPunct(tokens[valueAt], "{") && !isPunct(tokens[valueAt], "[")) {
        continue;
      }

      const list = index.get(name) ?? [];

      if (!list.some((entry) => entry.source === source)) {
        list.push({ source, valueAt });
      }

      index.set(name, list);
    }
  }

  return index;
}

/** The `{` of the value reached by walking `path` below the object at `valueAt`. */
function walkPath(
  tokens: Positioned[],
  valueAt: number,
  path: readonly string[]
): number | undefined {
  let at = valueAt;

  for (const segment of path) {
    if (!isPunct(tokens[at], "{")) return undefined;

    const close = matchBrace(tokens, at);
    const entries = close === -1 ? undefined : objectEntries(tokens, at, close);
    const entry = entries?.find((candidate) => candidate.key === segment);

    if (!entry || entry.shorthand) return undefined;

    at = entry.valueAt;
  }

  return isPunct(tokens[at], "{") ? at : undefined;
}

/** One guard expression: an inline object, a constant, or a member path into one. */
function resolveGuardAt(
  source: SourceTokens,
  at: number,
  index: GuardIndex
): string | undefined {
  const { tokens } = source;
  const token = tokens[at];

  if (isPunct(token, "{")) return guardObjectAction(tokens, at);

  if (token?.type !== "ident") return undefined;

  // `NAME` or `NAME.a.b`, ending at `,`, `]` or `}`: never a call, a ternary
  // or an index expression.
  const head = token.value;
  const path: string[] = [];
  let i = at + 1;

  while (isPunct(tokens[i], ".") && tokens[i + 1]?.type === "ident") {
    path.push((tokens[i + 1] as { value: string }).value);
    i += 2;
  }

  if (!(
    isPunct(tokens[i], ",") ||
    isPunct(tokens[i], "]") ||
    isPunct(tokens[i], "}")
  )) {
    return undefined;
  }

  let target: { tokens: Positioned[]; valueAt: number } | undefined;
  const local = constValueAtIn(tokens, head);

  if (local !== undefined) {
    target = { tokens, valueAt: local };
  } else {
    const candidates = index.get(head) ?? [];

    if (candidates.length === 1) {
      target = {
        tokens: candidates[0]!.source.tokens,
        valueAt: candidates[0]!.valueAt
      };
    }
  }

  if (!target) return undefined;

  const objectAt = walkPath(target.tokens, target.valueAt, path);

  return objectAt === undefined
    ? undefined
    : guardObjectAction(target.tokens, objectAt);
}

function resolveGuard(
  source: SourceTokens,
  valueAt: number,
  index: GuardIndex
): GuardResolution {
  const { tokens } = source;

  if (isPunct(tokens[valueAt], "[")) {
    const close = matchGroup(tokens, valueAt);

    if (close === -1) return { actions: [], unresolved: true };

    const actions: string[] = [];
    let unresolved = false;
    let i = valueAt + 1;

    // Top-level, comma-separated elements.
    while (i < close) {
      let end = i;
      let depth = 0;

      for (; end < close; end += 1) {
        const token = tokens[end]!;

        if (isPunct(token, "{") || isPunct(token, "(") || isPunct(token, "[")) {
          depth += 1;
        } else if (
          isPunct(token, "}") ||
          isPunct(token, ")") ||
          isPunct(token, "]")
        ) {
          depth -= 1;
        } else if (depth === 0 && isPunct(token, ",")) {
          break;
        }
      }

      if (end > i) {
        // The element must end at the comma / bracket the walk stopped on.
        const action = resolveGuardAt(source, i, index);

        if (action === undefined) unresolved = true;
        else actions.push(action);
      }

      i = end + 1;
    }

    // An empty array denies everything; nothing to refuse, but it is not a
    // literal guard either, so it keeps the conservative reading.
    return { actions, unresolved: unresolved || actions.length === 0 };
  }

  const action = resolveGuardAt(source, valueAt, index);

  return action === undefined
    ? { actions: [], unresolved: true }
    : { actions: [action], unresolved: false };
}

/** Parse `machineWrite`'s value; `undefined` means the form is not readable. */
function readDeclaration(
  tokens: Positioned[],
  valueAt: number
): MachineWriteDeclaration | undefined {
  const first = tokens[valueAt];

  if (first?.type === "string") {
    const after = tokens[valueAt + 1];

    return first.value === "refuse" &&
      (isPunct(after, ",") || isPunct(after, "}"))
      ? { kind: "refuse" }
      : undefined;
  }

  if (isPunct(first, "{")) {
    const close = matchBrace(tokens, valueAt);

    if (close === -1) return undefined;

    const entries = objectEntries(tokens, valueAt, close);

    if (!entries || entries.length !== 1 || entries[0]!.key !== "admit") {
      return undefined;
    }

    const entry = entries[0]!;

    return {
      kind: "admit",
      reason: entry.shorthand ? undefined : readReason(tokens, entry.valueAt)
    };
  }

  return undefined;
}

const FACTORY_MODULE = /(^|\/)tenant-route(\.ts)?$/;

/**
 * `import { defineTenantRoute } from "..."` (also `, type X`): the one
 * non-call mention that is allowed. An `as` after it, or a surrounding
 * `export { ... }`, is not.
 */
function isPlainImportSpecifier(tokens: Positioned[], at: number): boolean {
  const next = tokens[at + 1];
  const previous = tokens[at - 1];

  if (
    !(isPunct(next, ",") || isPunct(next, "}")) ||
    !(isPunct(previous, "{") || isPunct(previous, ","))
  ) {
    return false;
  }

  let open = at - 1;

  while (open >= 0 && !isPunct(tokens[open], "{")) open -= 1;

  if (open < 1) return false;

  const before = tokens[open - 1];
  const beforeThat = tokens[open - 2];

  return (
    (before?.type === "ident" && before.value === "import") ||
    (before?.type === "ident" &&
      before.value === "type" &&
      beforeThat?.type === "ident" &&
      beforeThat.value === "import")
  );
}

/**
 * The module-level spellings that carry the factory without naming it: a
 * namespace import, `export * from`, a dynamic `import()` or a `require()` of
 * the factory module. Each would hide a route from the gate.
 */
function moduleSurfaceProblems(
  file: string,
  content: string,
  tokens: Positioned[]
): string[] {
  const problems: string[] = [];
  const report = (token: Positioned, what: string) =>
    problems.push(
      `${file}:${lineOf(content, token.index)} - ${what} of the route factory module hides ${ROUTE_FACTORY_NAME} from the machine-write posture gate. Import { ${ROUTE_FACTORY_NAME} } and call it directly.`
    );

  const isIdent = (token: Positioned | undefined, value: string) =>
    token?.type === "ident" && token.value === value;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;

    if (
      token.type !== "string" ||
      !token.value ||
      !FACTORY_MODULE.test(token.value)
    ) {
      continue;
    }

    if (isIdent(tokens[i - 1], "from")) {
      // `import * as ns from "<factory module>"` and `export * as ns from`.
      if (
        tokens[i - 2]?.type === "ident" &&
        isIdent(tokens[i - 3], "as") &&
        isPunct(tokens[i - 4], "*")
      ) {
        report(token, "a namespace import");
      }

      // `export * from "<factory module>"`.
      if (isPunct(tokens[i - 2], "*")) report(token, "`export *`");
    }

    // `import("<factory module>")` and `require("<factory module>")`.
    if (
      isPunct(tokens[i - 1], "(") &&
      (isIdent(tokens[i - 2], "import") || isIdent(tokens[i - 2], "require"))
    ) {
      report(token, "a dynamic import or require");
    }
  }

  return problems;
}

/** Every `defineTenantRoute(...)` call in one source file. */
export function extractMachineWritePostures(
  file: string,
  content: string,
  index: GuardIndex = new Map()
): MachineWritePostureExtraction {
  const routes: RoutePosture[] = [];
  const unparseable: string[] = [];

  if (
    !content.includes(ROUTE_FACTORY_NAME) &&
    !content.includes("tenant-route")
  ) {
    return { routes, unparseable };
  }

  const tokens = lex(content);

  if (!tokens) {
    return {
      routes,
      unparseable: [
        `${file} - the file could not be tokenized (unterminated string or comment, or an unsupported literal)`
      ]
    };
  }

  unparseable.push(...moduleSurfaceProblems(file, content, tokens));

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;

    if (token.type !== "ident" || token.value !== ROUTE_FACTORY_NAME) continue;

    const previous = tokens[i - 1];

    // The definition itself.
    if (previous?.type === "ident" && previous.value === "function") continue;

    // A plain named import, `import { defineTenantRoute } from "..."`.
    if (isPlainImportSpecifier(tokens, i)) continue;

    // Skip an optional type-argument list: `defineTenantRoute<{ id: string }>(`.
    let paren = i + 1;

    if (isPunct(tokens[paren], "<")) {
      let depth = 0;

      for (; paren < tokens.length; paren += 1) {
        if (isPunct(tokens[paren], "<")) depth += 1;
        if (isPunct(tokens[paren], ">") && !isPunct(tokens[paren - 1], "=")) {
          depth -= 1;
          if (depth === 0) {
            paren += 1;
            break;
          }
        }
      }
    }

    // Hard fail on any use that is not a direct call: an alias, a member of a
    // namespace, an assignment, a re-export, a type query. The posture is read
    // from `defineTenantRoute(<object literal>)`; a route built through any
    // other spelling would never be read, and the gate would pass it.
    if (
      !isPunct(tokens[paren], "(") ||
      isPunct(previous, ".") ||
      (previous?.type === "ident" && previous.value === "as")
    ) {
      unparseable.push(
        `${file}:${lineOf(content, token.index)} - ${ROUTE_FACTORY_NAME} is used other than as a direct call (an alias, a member access, an assignment, a re-export or a type query); the machine-write posture of what it builds cannot be read. Call ${ROUTE_FACTORY_NAME}({ ... }) directly.`
      );
      continue;
    }

    const where = `${file}:${lineOf(content, token.index)} (${handlerAt(tokens, i)})`;

    if (!isPunct(tokens[paren + 1], "{")) {
      unparseable.push(
        `${where} - ${ROUTE_FACTORY_NAME}(...) is not called with an object literal; the machine-write posture cannot be read`
      );
      continue;
    }

    const open = paren + 1;
    const close = matchBrace(tokens, open);
    const entries =
      close === -1 ? undefined : objectEntries(tokens, open, close);

    if (!entries) {
      unparseable.push(
        `${where} - ${ROUTE_FACTORY_NAME}(...) config has a spread or an unbalanced body; a spread could carry an unreviewed guard or posture`
      );
      continue;
    }

    const authorize = entries.find((entry) => entry.key === "authorize");

    // A missing `authorize` is a compile error; treat it as unresolved so the
    // route still has to declare.
    const guard: GuardResolution =
      authorize && !authorize.shorthand
        ? resolveGuard({ file, tokens }, authorize.valueAt, index)
        : { actions: [], unresolved: true };

    const declarations = entries.filter(
      (entry) => entry.key === "machineWrite"
    );
    let declaration: MachineWriteDeclaration | undefined;

    if (declarations.length > 1) {
      unparseable.push(`${where} - machineWrite is declared more than once`);
    } else if (declarations.length === 1) {
      const entry = declarations[0]!;

      declaration = entry.shorthand
        ? undefined
        : readDeclaration(tokens, entry.valueAt);

      if (!declaration) {
        unparseable.push(
          `${where} - machineWrite must be written exactly as "refuse" or { admit: "<reason>" } (no identifier, shorthand, ternary or call)`
        );
      }
    }

    routes.push({
      where,
      file,
      guardActions: guard.actions,
      guardUnresolved: guard.unresolved,
      declaration
    });
  }

  return { routes, unparseable };
}

export type MachineWritePostureResult = {
  /** A create/update (or unresolvable) guard with no declaration. */
  missing: string[];
  /** A declaration on a route whose guards are all known and none is a write. */
  needless: string[];
  /** An `admit` whose reason is missing, short or a placeholder. */
  badReason: { where: string; problem: string }[];
  /** Constructs the gate cannot read. */
  unparseable: string[];
  /** Routes the gate looked at. */
  inspected: number;
  refused: number;
  admitted: number;
};

/** Whether a route needs a posture: it may be a write, or the gate cannot tell. */
export function routeNeedsMachineWritePosture(route: RoutePosture): boolean {
  return (
    route.guardUnresolved ||
    route.guardActions.some((action) =>
      (MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS as ReadonlySet<string>).has(
        action
      )
    )
  );
}

/** Pure over already-read contents, so every failure direction is unit-testable. */
export function evaluateMachineWritePosture(
  files: readonly { path: string; content: string }[]
): MachineWritePostureResult {
  const index = buildGuardIndex(files);
  const result: MachineWritePostureResult = {
    missing: [],
    needless: [],
    badReason: [],
    unparseable: [],
    inspected: 0,
    refused: 0,
    admitted: 0
  };

  for (const file of files) {
    const extraction = extractMachineWritePostures(
      file.path,
      file.content,
      index
    );

    result.unparseable.push(...extraction.unparseable);

    for (const route of extraction.routes) {
      result.inspected += 1;

      const needs = routeNeedsMachineWritePosture(route);

      if (route.declaration?.kind === "refuse") result.refused += 1;
      if (route.declaration?.kind === "admit") result.admitted += 1;

      if (needs && !route.declaration) {
        result.missing.push(route.where);
        continue;
      }

      // `"refuse"` is "no machine credential at all" and is meaningful on any
      // route (a read route too); an `admit` on a route that cannot write
      // changes nothing and reads as a control that is not one.
      if (!needs && route.declaration?.kind === "admit") {
        result.needless.push(route.where);
        continue;
      }

      if (route.declaration?.kind === "admit") {
        const problem = rateLimitReasonProblem(route.declaration.reason);

        if (problem) result.badReason.push({ where: route.where, problem });
      }
    }
  }

  return result;
}
