/**
 * Finds the request fields whose wrong value is replaced by a default instead
 * of being refused (Issue #2396). Used by `silent-default-check.ts`.
 *
 * ## The question it answers
 *
 * `typeof body.x === "string" ? body.x : null` is right in one route and wrong
 * in the next: what decides it is whether something ELSE refuses the wrong
 * value, in a validator three files away or in a helper that reads a table of
 * field names. A text rule sees only the first line. So this follows the body.
 *
 * It is a small interpreter over the TypeScript syntax tree. A route runs once
 * with a body of which nothing is known, to learn which fields have their type
 * tested. It then runs once per such field, with a value of the wrong type in
 * that field and nothing known about the rest. A field for which no run reaches
 * a refusal has a silent default.
 *
 * ## What it cannot see
 *
 * - A field that is stored without any test. That is another defect.
 * - A default without a test (`body.limit || 50`).
 * - A wrong value of the right type (`"mode": "nonsense"`).
 * - A field that the route does not know (`"isActiv": false`).
 * - Query parameters, headers, form bodies, and the webhooks of a provider.
 * - A refusal that applies on one path only counts as a refusal.
 * - Anything behind SQL, a class or a library. A value from there is unknown.
 *   A field that only a class such as `Reader` tests is not in the count.
 *
 * ## What it takes for a refusal without looking further
 *
 * - `.error()` on an instance of any class.
 * - `.push()` onto a list whose name holds `error`, `issue`, `problem` or
 *   `violation`.
 *
 * A list or object of a module is shared by the runs of one route, as it is in
 * the server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { API } from "typescript/async";
import {
  NodeFlags,
  SyntaxKind,
  type Block,
  type Expression,
  type FunctionLikeDeclaration,
  type Node,
  type SourceFile
} from "typescript/ast";
import * as is from "typescript/ast/is";

/** One field of one route whose wrong value is not refused. */
export type SilentDefault = {
  /** `POST /api/v1/x/{id}` */
  route: string;
  /** `request.items[].name`; `*` is any key. */
  field: string;
  /** Where the type is tested, `file:line`. */
  at: string;
};

export type ScanResult = {
  silent: SilentDefault[];
  /** Fields whose type is tested somewhere, refused or not. */
  testedFields: number;
  /** Routes in which a request body was followed. */
  routesWithBody: string[];
  /** Routes that name a body reader, whose body the scan did not find. */
  blind: string[];
  /** Routes that read no body, as far as the scan can tell. */
  withoutBody: string[];
};

const METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const BODY_READER =
  /\bread\w*Body\s*(?:<[^()]*>)?\(|\breadCappedText\(|\brequest\s*\.json\(/;

/**
 * Code that receives a request value without deciding about it: the database
 * connection, the permission check, the request hash, the log. A call into it runs the callbacks it is
 * given, and answers something unknown.
 */
const NOT_FOLLOWED =
  /^src\/(?:lib\/(?:database|logging|observability)\/|lib\/security\/rate-limit\.ts|modules\/(?:logging\/|identity-access\/application\/access-guard\.ts|_shared\/(?:idempotency|redaction)\.ts))/;

/**
 * Webhooks that a provider calls. The body is the provider's, not a contract of
 * ours, and a refusal makes the provider send the same thing again.
 */
export const PROVIDER_WEBHOOKS: readonly string[] = [
  "src/pages/api/v1/email/webhooks/mailketing/[token].ts",
  "src/pages/api/v1/telegram-engagement/webhooks/[callbackToken].ts",
  "src/pages/api/v1/telegram/webhook.ts",
  "src/pages/api/v1/whatsapp/webhooks/meta/[token].ts"
];

/** Enough for the deepest route, small enough to end on a cycle. */
const MAX_CALL_DEPTH = 24;
const MAX_STEPS = 400_000;
const MAX_UNION = 16;

// ---------------------------------------------------------------- values

/** A value nothing is known about. */
class Unknown {}
const UNKNOWN = new Unknown();

/** A part of the request body. `path` is "" for the body itself. */
class Body {
  constructor(readonly path: string) {}
}

/** The bytes of the body, before `JSON.parse`. */
class BodyText {}

class Req {}

/** Where `ok` and `fail` come from. Another function of that name is no answer. */
const ANSWERS = "src/modules/_shared/api-response.ts";

/** The answer of `fail(...)`, or a `Response` with an error status. */
class Refusal {}

/** A string that is not empty. The rest of it is not known. */
class Text {}

/** An instance of a class this does not follow. Only its name is known. */
class Instance {
  constructor(readonly of: string) {}
}

class Union {
  constructor(readonly of: readonly Value[]) {}
}

class Fn {
  constructor(
    readonly node: FunctionLikeDeclaration,
    readonly scope: Scope
  ) {}
}

/** A global such as `Object`, or one of its members, such as `Object.keys`. */
class Global {
  constructor(readonly name: string) {}
}

class Bound {
  constructor(
    readonly target: Value,
    readonly name: string
  ) {}
}

type Value = unknown;
type Obj = Record<string, Value>;

/** The body an object was spread from: `{ ...body, kind: "opening" }`. */
const restOf = new WeakMap<Obj, Body>();

const isPlain = (value: Value): value is Obj =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

const members = (value: Value): readonly Value[] =>
  value instanceof Union ? value.of : [value];

function union(...values: Value[]): Value {
  const flat = [...new Set(values.flatMap(members))];
  // Too many to follow: the rest is one value nothing is known about.
  if (flat.length > MAX_UNION) flat.splice(MAX_UNION - 1, Infinity, UNKNOWN);
  return flat.length === 1 ? flat[0] : new Union(flat);
}

const isAbstract = (value: Value): boolean =>
  value instanceof Unknown ||
  value instanceof Body ||
  value instanceof BodyText ||
  value instanceof Req ||
  value instanceof Union ||
  value instanceof Instance ||
  value instanceof Text ||
  value instanceof Bound ||
  value instanceof Global;

/** Whether every part of the value is known. */
function isConcrete(value: Value, depth = 0): boolean {
  if (isAbstract(value) || value instanceof Fn || depth > 6) return false;
  if (Array.isArray(value)) {
    return !open.has(value) && value.every((v) => isConcrete(v, depth + 1));
  }
  if (isPlain(value)) {
    return Object.values(value).every((v) => isConcrete(v, depth + 1));
  }
  return true;
}

/**
 * Arrays that may have fewer or more elements than they show, with the number
 * of elements that are certain.
 */
const open = new WeakMap<Value[], number>();

/** How many unknown conditions were open where an array was made. */
const madeAt = new WeakMap<Value[], number>();

/** `undefined` when it is not known. */
function truth(value: Value): boolean | undefined {
  if (value instanceof Union) {
    const all = new Set(value.of.map(truth));
    return all.size === 1 ? [...all][0] : undefined;
  }
  if (value instanceof Unknown || value instanceof BodyText) return undefined;
  if (value instanceof Body) return run.holds(value) ? true : undefined;
  return Boolean(value);
}

// ---------------------------------------------------------------- scopes

type Slot = { value: Value; depth: number };

class Scope {
  readonly slots = new Map<string, Slot>();
  constructor(
    readonly parent: Scope | null,
    readonly module: Module
  ) {}

  find(name: string): Slot | undefined {
    return this.slots.get(name) ?? this.parent?.find(name);
  }

  declare(name: string, value: Value): void {
    this.slots.set(name, { value, depth: run.unknownDepth });
  }

  assign(name: string, value: Value): void {
    const slot = this.find(name);
    if (!slot) return;
    // On a path that may not be taken, the earlier value is possible too.
    slot.value =
      run.unknownDepth > slot.depth ? union(slot.value, value) : value;
  }
}

class Module {
  readonly scope: Scope;
  readonly exports = new Map<string, () => Value>();
  readonly stars: string[] = [];
  private readonly lazy = new Map<string, () => Value>();
  private readonly busy = new Set<string>();

  constructor(
    readonly file: string,
    readonly source: SourceFile,
    readonly program: Program
  ) {
    this.scope = new Scope(null, this);
    for (const statement of source.statements) this.read(statement);
  }

  private read(statement: Node): void {
    const exported =
      "modifiers" in statement &&
      ((statement.modifiers as readonly Node[] | undefined) ?? []).some(
        (m) => m.kind === SyntaxKind.ExportKeyword
      );
    const add = (name: string, read: () => Value) => {
      this.lazy.set(name, read);
      if (exported) this.exports.set(name, () => this.get(name));
    };

    if (is.isImportDeclaration(statement)) {
      const from = (statement.moduleSpecifier as { text?: string }).text ?? "";
      const bindings = statement.importClause?.namedBindings;
      if (bindings && is.isNamedImports(bindings)) {
        for (const one of bindings.elements) {
          const name = (one.propertyName ?? one.name).text;
          this.lazy.set(one.name.text, () =>
            this.program.exported(this.file, from, name)
          );
        }
      }
    } else if (is.isExportDeclaration(statement)) {
      const from = (statement.moduleSpecifier as { text?: string } | undefined)
        ?.text;
      const clause = statement.exportClause;
      if (!clause && from) this.stars.push(from);
      if (clause && is.isNamedExports(clause)) {
        for (const one of clause.elements) {
          const name = (one.propertyName ?? one.name).text;
          this.exports.set(one.name.text, () =>
            from ? this.program.exported(this.file, from, name) : this.get(name)
          );
        }
      }
    } else if (is.isFunctionDeclaration(statement)) {
      if (statement.name) {
        add(statement.name.text, () => new Fn(statement, this.scope));
      }
    } else if (is.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & NodeFlags.Const) !== 0;
      for (const one of statement.declarationList.declarations) {
        if (is.isIdentifier(one.name)) {
          const { initializer } = one;
          // A `let` holds the state of the running server.
          add(one.name.text, () =>
            initializer && isConst ? evaluate(initializer, this.scope) : UNKNOWN
          );
        }
      }
    }
  }

  get(name: string): Value {
    const slot = this.scope.slots.get(name);
    if (slot) return slot.value;
    const read = this.lazy.get(name);
    if (!read) return GLOBALS.has(name) ? new Global(name) : UNKNOWN;
    if (this.busy.has(name)) return UNKNOWN;

    this.busy.add(name);
    try {
      const value = read();
      this.scope.slots.set(name, { value, depth: 0 });
      return value;
    } finally {
      this.busy.delete(name);
    }
  }
}

const GLOBALS = new Set(
  "Object Array Number String Boolean Symbol JSON Math Promise parseInt parseFloat undefined Response Date isNaN".split(
    " "
  )
);

/** The parsed files, and how one file finds another. */
class Program {
  private readonly modules = new Map<string, Module | null>();

  constructor(
    private readonly root: string,
    private readonly sources: ReadonlyMap<string, SourceFile>
  ) {}

  module(file: string): Module | null {
    let found = this.modules.get(file);
    if (found === undefined) {
      const source = this.sources.get(file);
      found = source ? new Module(file, source, this) : null;
      this.modules.set(file, found);
    }
    return found;
  }

  exported(from: string, specifier: string, name: string): Value {
    if (!specifier.startsWith(".")) return UNKNOWN;
    const base = path.posix.join(path.posix.dirname(from), specifier);
    const file = [base, `${base}.ts`, `${base}/index.ts`].find((candidate) =>
      this.sources.has(candidate)
    );
    const target = file && this.module(file);
    if (!target) return UNKNOWN;

    const direct = target.exports.get(name);
    if (direct) return direct();
    for (const star of target.stars) {
      const value = this.exported(target.file, star, name);
      if (value !== UNKNOWN) return value;
    }
    return UNKNOWN;
  }

  where(node: Node, scope: Scope): string {
    const { file, source } = scope.module;
    const line = source.text.slice(0, node.getStart(source)).split("\n").length;
    return `${path.posix.relative(this.root, file) || file}:${line}`;
  }
}

// ---------------------------------------------------------------- one run

type Tested = { at: string; expects: Set<string> };

/**
 * What one run knows: the field under test and its value, and what it saw.
 */
class Run {
  unknownDepth = 0;
  readonly calls: Node[] = [];
  steps = 0;
  /** The conditions around this point whose outcome is not known. */
  readonly guards: object[] = [];
  frame: Frame = { returned: [], exits: 0 };
  /** What was thrown on a path that may not be taken, until a `catch`. */
  thrown: Thrown[] = [];
  sawBody = false;
  readonly tested = new Map<string, Tested>();

  constructor(
    readonly program: Program,
    readonly probePath: string | null,
    readonly probe: Value,
    /** What the run without a probe saw. */
    readonly baseline: Run | null
  ) {}

  /** For each refusal, the innermost condition that was not known. */
  readonly refusals = new Map<Node, Set<object | null>>();

  /** Whether the field under test is this value or inside it. */
  holds(body: Body): boolean {
    const probed = this.probePath;
    if (probed === null) return false;
    return (
      probed !== body.path &&
      (body.path === "" ||
        probed.startsWith(`${body.path}.`) ||
        probed.startsWith(`${body.path}[]`))
    );
  }

  at(pathName: string): Value {
    if (this.probePath === pathName) return this.probe;
    if (this.probePath?.startsWith(`${pathName}[]`)) {
      return [this.at(`${pathName}[]`)];
    }
    return new Body(pathName);
  }

  test(value: Value, expects: string, node: Node, scope: Scope): void {
    for (const one of members(value)) {
      if (!(one instanceof Body) || one.path === "") continue;
      const seen = this.tested.get(one.path);
      if (seen) seen.expects.add(expects);
      else {
        this.tested.set(one.path, {
          at: this.program.where(node, scope),
          expects: new Set([expects])
        });
      }
    }
  }

  /**
   * A refusal counts when the condition that guards it was not known without
   * the field under test, and is known with it.
   */
  refuse(node: Node, guard = this.guards.at(-1) ?? null): void {
    if (this.baseline) {
      if (!this.baseline.refusals.get(node)?.has(guard)) throw new Refused();
      return;
    }
    const seen = this.refusals.get(node);
    if (seen) seen.add(guard);
    else this.refusals.set(node, new Set([guard]));
  }
}

/** One call: what it may have returned so far, and how often it may have ended. */
type Frame = { returned: Value[]; exits: number };

let run: Run;

class Return {
  constructor(readonly value: Value) {}
}
class Jump {}
class Thrown {
  readonly guard = run.guards.at(-1);
  constructor(readonly value: Value) {}

  /** The same `throw`, seen in another round of a loop. */
  isLike(other: Thrown): boolean {
    return (
      this.guard === other.guard &&
      this.value instanceof Instance &&
      other.value instanceof Instance &&
      this.value.of === other.value.of
    );
  }
}

/** The probe was refused, so the rest of the route does not matter. */
class Refused {}

/** What a statement ended with; `undefined` when the next one follows. */
type Completion = Return | Jump | undefined;

/** Runs something that may not happen, because `guard` is not known. */
function maybe<T>(guard: object, action: () => T): T | undefined {
  run.unknownDepth += 1;
  run.guards.push(guard);
  try {
    return action();
  } catch (error) {
    if (!(error instanceof Thrown)) throw error;
    if (!run.thrown.some((one) => one.isLike(error))) run.thrown.push(error);
    run.frame.exits += 1;
    return undefined;
  } finally {
    run.unknownDepth -= 1;
    run.guards.pop();
  }
}

/** Runs statements that may not happen, and keeps what they return. */
function maybeEnds(guard: object, action: () => Completion): Completion {
  const end = maybe(guard, action);
  if (end) run.frame.exits += 1;
  if (end instanceof Return) run.frame.returned.push(end.value);
  return end;
}

/** Stands for "the statements after this one", which it may have ended. */
const afterwards = new WeakMap<Node, object>();
function after(node: Node): object {
  let guard = afterwards.get(node);
  if (!guard) afterwards.set(node, (guard = {}));
  return guard;
}

// ---------------------------------------------------------------- statements

function runBlock(statements: readonly Node[], scope: Scope): Completion {
  for (const one of statements) {
    if (is.isFunctionDeclaration(one) && one.name) {
      scope.declare(one.name.text, new Fn(one, scope));
    }
  }
  return runStatements(statements, scope);
}

function runStatements(statements: readonly Node[], scope: Scope): Completion {
  const { frame } = run;
  const start = { exits: frame.exits, returned: frame.returned.length };
  let end: Completion;

  for (const [index, one] of statements.entries()) {
    const { exits } = frame;
    end = execute(one, scope);
    if (end) break;
    if (frame.exits > exits && index + 1 < statements.length) {
      end = maybe(after(one), () =>
        runStatements(statements.slice(index + 1), scope)
      );
      break;
    }
  }

  // Which refusal it is may be unknown, while it is certain that it is one.
  const earlier = frame.returned.slice(start.returned);
  if (
    earlier.length > 0 &&
    earlier.length === frame.exits - start.exits &&
    isRefusal(end) &&
    earlier.every((one) => one instanceof Refusal)
  ) {
    run.refuse(statements[0]!);
  }
  return end;
}

const isRefusal = (end: Completion): boolean =>
  end instanceof Return && end.value instanceof Refusal;

function branch(
  guard: Node,
  condition: Value,
  yes: () => Completion,
  no: () => Completion
): Completion {
  const known = truth(condition);
  if (known !== undefined) return known ? yes() : no();

  const first = maybeEnds(guard, yes);
  const second = maybeEnds(guard, no);
  if (isRefusal(first) && isRefusal(second)) run.refuse(guard);
  return first && second ? second : undefined;
}

/** `if (x instanceof Response) return x;` returns a response, whatever `x` was. */
function narrowed(condition: Expression, scope: Scope): Scope {
  if (
    !is.isBinaryExpression(condition) ||
    condition.operatorToken.kind !== SyntaxKind.InstanceOfKeyword ||
    !is.isIdentifier(condition.left) ||
    condition.right.getText(scope.module.source) !== "Response"
  ) {
    return scope;
  }
  const inner = new Scope(scope, scope.module);
  const name = condition.left.text;
  const responses = members(lookup(name, scope)).map((one) =>
    one instanceof Refusal ? one : new Instance("Response")
  );
  inner.declare(name, union(...responses));
  return inner;
}

const isResponse = (value: Value): boolean =>
  value instanceof Refusal ||
  (value instanceof Instance && value.of === "Response");

function execute(node: Node, scope: Scope): Completion {
  if (is.isVariableStatement(node)) {
    declareAll(node.declarationList.declarations, scope);
  } else if (is.isExpressionStatement(node)) {
    evaluate(node.expression, scope);
  } else if (is.isReturnStatement(node)) {
    return new Return(
      node.expression ? evaluate(node.expression, scope) : undefined
    );
  } else if (is.isIfStatement(node)) {
    return branch(
      node,
      evaluate(node.expression, scope),
      () => execute(node.thenStatement, narrowed(node.expression, scope)),
      () =>
        node.elseStatement ? execute(node.elseStatement, scope) : undefined
    );
  } else if (is.isBlock(node)) {
    return runBlock(node.statements, new Scope(scope, scope.module));
  } else if (is.isThrowStatement(node)) {
    const value = evaluate(node.expression, scope);
    throw new Thrown(value);
  } else if (is.isForOfStatement(node)) {
    return forEachOf(node, evaluate(node.expression, scope), (item) => {
      const inner = new Scope(scope, scope.module);
      if (is.isVariableDeclarationList(node.initializer)) {
        const target = node.initializer.declarations[0]?.name;
        if (target) bind(target, item, inner);
      }
      return execute(node.statement, inner);
    });
  } else if (is.isForStatement(node)) {
    const inner = new Scope(scope, scope.module);
    if (node.initializer && is.isVariableDeclarationList(node.initializer)) {
      for (const one of node.initializer.declarations) {
        bind(one.name, UNKNOWN, inner);
      }
    }
    if (node.condition) evaluate(node.condition, inner);
    maybeEnds(node, () => execute(node.statement, inner));
  } else if (is.isWhileStatement(node) || is.isDoStatement(node)) {
    evaluate(node.expression, scope);
    maybeEnds(node, () => execute(node.statement, scope));
  } else if (is.isTryStatement(node)) {
    return runTry(node, scope);
  } else if (is.isSwitchStatement(node)) {
    return runSwitch(node, scope);
  } else if (is.isBreakStatement(node) || is.isContinueStatement(node)) {
    return new Jump();
  }
  return undefined;
}

function runTry(
  node: import("typescript/ast").TryStatement,
  scope: Scope
): Completion {
  const handler = node.catchClause;
  const recover = (error: Value): Completion => {
    if (!handler) return undefined;
    const inner = new Scope(scope, scope.module);
    const name = handler.variableDeclaration?.name;
    if (name) bind(name, error, inner);
    return execute(handler.block, inner);
  };

  const outer = run.thrown;
  run.thrown = [];
  let end: Completion;
  let certain: Thrown | null = null;
  try {
    end = execute(node.tryBlock, scope);
  } catch (error) {
    if (!(error instanceof Thrown)) throw error;
    certain = error;
  }
  const { thrown } = run;
  run.thrown = outer;

  if (handler) {
    for (const { value, guard } of thrown) {
      maybeEnds(guard ?? handler, () => recover(value));
    }
    if (certain) end = recover(certain.value);
    // Something this does not follow may throw as well.
    else maybeEnds(handler, () => recover(UNKNOWN));
  } else {
    run.thrown.push(...thrown);
    if (certain) throw certain;
  }
  if (node.finallyBlock) execute(node.finallyBlock, scope);
  return end;
}

function runSwitch(
  node: import("typescript/ast").SwitchStatement,
  scope: Scope
): Completion {
  const subject = evaluate(node.expression, scope);
  const { clauses } = node.caseBlock;
  const inner = new Scope(scope, scope.module);
  const from = (start: number): Completion => {
    const end = runBlock(
      clauses.slice(start).flatMap((clause) => [...clause.statements]),
      inner
    );
    return end instanceof Return ? end : undefined;
  };

  let certain = true;
  for (const [index, clause] of clauses.entries()) {
    if (!is.isCaseClause(clause)) continue;
    const same = equal(subject, evaluate(clause.expression, scope));
    if (same === true && certain) return from(index);
    if (same === undefined) {
      certain = false;
      maybeEnds(clause, () => from(index));
    }
  }
  const fallback = clauses.findIndex((clause) => is.isDefaultClause(clause));
  if (fallback === -1) return undefined;
  if (certain) return from(fallback);
  maybeEnds(clauses[fallback]!, () => from(fallback));
  return undefined;
}

function forEachOf(
  guard: Node,
  iterable: Value,
  each: (item: Value) => Completion
): Completion {
  const lists = members(iterable);
  for (const one of lists) {
    const known =
      lists.length === 1 &&
      (one instanceof Set || (Array.isArray(one) && !open.has(one)));
    if (!known && (one === null || typeof one !== "object")) continue;
    const items: Iterable<Value> =
      one instanceof Set || Array.isArray(one)
        ? one
        : [one instanceof Body ? run.at(`${one.path}[]`) : UNKNOWN];
    for (const item of items) {
      if (!known) maybeEnds(guard, () => each(item));
      else {
        const end = each(item);
        if (end instanceof Return) return end;
      }
    }
  }
  return undefined;
}

function declareAll(
  declarations: readonly import("typescript/ast").VariableDeclaration[],
  scope: Scope
): void {
  for (const one of declarations) {
    bind(
      one.name,
      one.initializer ? evaluate(one.initializer, scope) : undefined,
      scope
    );
  }
}

function bind(name: Node, value: Value, scope: Scope): void {
  if (is.isIdentifier(name)) {
    scope.declare(name.text, value);
  } else if (is.isObjectBindingPattern(name)) {
    const taken: string[] = [];
    for (const one of name.elements) {
      if (!one.name) continue;
      if (one.dotDotDotToken) {
        bind(one.name, value, scope);
        continue;
      }
      const key = keyOf(one.propertyName ?? one.name, scope);
      if (typeof key === "string") taken.push(key);
      const part = property(value, key);
      bind(
        one.name,
        part === undefined && one.initializer
          ? evaluate(one.initializer, scope)
          : part,
        scope
      );
    }
  } else if (is.isArrayBindingPattern(name)) {
    name.elements.forEach((one, index) => {
      if (is.isBindingElement(one) && one.name) {
        bind(one.name, property(value, String(index)), scope);
      }
    });
  }
}

// ---------------------------------------------------------------- calls

function call(fn: Fn, args: Value[]): Value {
  if (run.calls.length >= MAX_CALL_DEPTH || !fn.node.body) return UNKNOWN;
  // One level of a function that calls itself shows the fields it reads.
  if (run.calls.filter((one) => one === fn.node).length > 1) return UNKNOWN;
  const scope = new Scope(fn.scope, fn.scope.module);
  fn.node.parameters.forEach((parameter, index) => {
    const given = parameter.dotDotDotToken ? args.slice(index) : args[index];
    bind(
      parameter.name,
      given === undefined && parameter.initializer
        ? evaluate(parameter.initializer, scope)
        : given,
      scope
    );
  });

  const outer = run.frame;
  run.frame = { returned: [], exits: 0 };
  run.calls.push(fn.node);
  try {
    if (!is.isBlock(fn.node.body)) {
      return evaluate(fn.node.body as Expression, scope);
    }
    const end = runBlock((fn.node.body as Block).statements, scope);
    return union(
      ...run.frame.returned,
      end instanceof Return ? end.value : undefined
    );
  } finally {
    run.calls.pop();
    run.frame = outer;
  }
}

const CONTEXT = (extra: Obj): Obj => ({
  request: new Req(),
  params: UNKNOWN,
  url: UNKNOWN,
  cookies: UNKNOWN,
  locals: UNKNOWN,
  tx: UNKNOWN,
  auth: UNKNOWN,
  ...extra
});

function evaluateCall(
  node: import("typescript/ast").CallExpression,
  scope: Scope
): Value {
  const name = is.isIdentifier(node.expression) ? node.expression.text : "";
  const args = evaluateList(node.arguments, scope);

  if (name === "fail" && isAnswer(node.expression, scope)) {
    run.refuse(node);
    return new Refusal();
  }
  if (name === "readCappedText" || name === "readCappedBytes") {
    return { tooLarge: false, text: new BodyText(), bytes: new BodyText() };
  }
  if (name === "readByteBody") {
    const value = { bytes: new BodyText(), text: new BodyText() };
    return { tooLarge: false, value };
  }
  if (name === "readTextBody") {
    return { tooLarge: false, value: new BodyText() };
  }
  if (name === "readFormBody") return UNKNOWN;
  if (name === "readJsonBody") {
    run.sawBody = true;
    return { tooLarge: false, malformed: false, value: run.at("") };
  }
  if (/^define\w*Route$/.test(name) && isPlain(args[0])) {
    return new Bound(args[0], "route");
  }

  // `ok({ valid: false, errors })`: a route that only checks answers 200 and
  // names the wrong field, so nothing was replaced.
  const [answer] = args;
  if (name === "ok" && isAnswer(node.expression, scope)) {
    const reports = members(answer).map(reportsErrors);
    if (!reports.includes(false)) run.refuse(node);
    else if (reports.includes(true)) run.refuse(node, node);
  }

  const callee = evaluateCallee(node.expression, scope);
  return apply(callee, args, node, scope);
}

function isAnswer(callee: Node, scope: Scope): boolean {
  const fn = evaluate(callee, scope);
  return fn instanceof Fn && fn.scope.module.file === ANSWERS;
}

/** `body.filter` is a field, and `body.filter(...)` is a method. */
function evaluateCallee(node: Expression, scope: Scope): Value {
  if (is.isPropertyAccessExpression(node) && METHOD_NAMES.has(node.name.text)) {
    const name = node.name.text;
    const of = (one: Value): Value =>
      one instanceof Body ? new Bound(one, name) : property(one, name);
    const targets = members(evaluate(node.expression, scope));
    return targets.length === 1 ? of(targets[0]) : union(...targets.map(of));
  }
  return evaluate(node, scope);
}

const reportsErrors = (answer: Value): boolean =>
  isPlain(answer) && answer.valid === false && "errors" in answer;

function apply(callee: Value, args: Value[], node: Node, scope: Scope): Value {
  if (callee instanceof Union) {
    return union(...callee.of.map((one) => apply(one, args, node, scope)));
  }
  if (callee instanceof Fn && !NOT_FOLLOWED.test(callee.scope.module.file)) {
    return call(callee, args);
  }
  if (callee instanceof Global)
    return callGlobal(callee.name, args, node, scope);
  if (callee instanceof Bound) {
    if (callee.name === "route") {
      runHandler(callee);
      return UNKNOWN;
    }
    return callMethod(callee.target, callee.name, args, node, scope);
  }
  // Something this cannot follow, such as `withTenant(sql, id, callback)`.
  const results = args
    .filter((one) => one instanceof Fn)
    .map((one) =>
      call(
        one,
        one.node.parameters.map(() => UNKNOWN)
      )
    );
  return results.length > 0 ? union(...results) : UNKNOWN;
}

function callGlobal(
  name: string,
  args: Value[],
  node: Node,
  scope: Scope
): Value {
  const [first] = args;
  const known = isConcrete(first);

  switch (name) {
    case "JSON.parse":
      if (members(first).some((one) => one instanceof BodyText)) {
        run.sawBody = true;
        return run.at("");
      }
      return UNKNOWN;
    case "Array.isArray":
      run.test(first, "array", node, scope);
      return known || Array.isArray(first)
        ? Array.isArray(first)
        : first instanceof Body && run.holds(first)
          ? false
          : isPlain(first)
            ? false
            : UNKNOWN;
    case "Number.isInteger":
    case "Number.isSafeInteger":
    case "Number.isFinite":
      run.test(first, "number", node, scope);
      return known
        ? (Number[name.slice(7) as "isInteger"] as (v: unknown) => boolean)(
            first
          )
        : UNKNOWN;
    case "Object.keys":
      if (isPlain(first) && !restOf.has(first)) return Object.keys(first);
      return entriesOf(first, () => UNKNOWN);
    case "Object.values":
      if (isPlain(first) && !restOf.has(first)) return Object.values(first);
      return entriesOf(first, (value) => value);
    case "Object.entries":
      if (isPlain(first) && !restOf.has(first)) return Object.entries(first);
      return entriesOf(first, (value) => [UNKNOWN, value]);
    case "Object.freeze":
      return first;
    case "Object.hasOwn":
    case "Object.prototype.hasOwnProperty.call": {
      const key = args[1];
      if (typeof key !== "string") return UNKNOWN;
      if (isPlain(first) && !restOf.has(first))
        return Object.hasOwn(first, key);
      return hasKey(first, key);
    }
    case "Symbol":
      return Symbol(String(first));
    case "Promise.all":
      return first;
    case "String":
    case "Number":
    case "Boolean":
    case "parseInt":
    case "parseFloat":
    case "isNaN":
    case "Date.parse":
      // `Number(body.limit)` accepts a value of any type.
      if (name === "String" || name === "Boolean") {
        run.test(first, name.toLowerCase(), node, scope);
      } else run.test(first, "number", node, scope);
      if (!known) return UNKNOWN;
      return {
        String,
        Number,
        Boolean,
        parseInt,
        parseFloat,
        isNaN,
        "Date.parse": Date.parse
      }[name](first as never);
    default:
      return UNKNOWN;
  }
}

/** What is listed for an object with keys nobody knows. */
function entriesOf(from: Value, of: (value: Value) => Value): Value[] {
  if (!(from instanceof Body)) return openArray(of(UNKNOWN));
  const any = from.path ? `${from.path}.*` : "*";
  const item = of(run.at(any));
  return run.probePath?.startsWith(any) ? [item] : openArray(item);
}

/** How many elements are certain. */
function countOf(target: Value): number {
  return Array.isArray(target) ? (open.get(target) ?? target.length) : 0;
}

function openArray(...items: Value[]): Value[] {
  open.set(items, 0);
  return items;
}

function hasKey(target: Value, key: string): Value {
  if (!(target instanceof Body)) return UNKNOWN;
  const at = target.path ? `${target.path}.${key}` : key;
  const probed = run.probePath;
  return probed === at ||
    probed?.startsWith(`${at}.`) ||
    probed?.startsWith(`${at}[]`)
    ? true
    : UNKNOWN;
}

/** The array methods that take a callback, as far as the scan needs them. */
const CALLBACK_METHODS = new Set(
  "map every some filter find findIndex forEach flatMap".split(" ")
);

function callMethod(
  target: Value,
  name: string,
  args: Value[],
  node: Node,
  scope: Scope
): Value {
  if (name === "then" || name === "catch" || name === "finally") return target;

  if (target instanceof Union) {
    return union(
      ...target.of
        .filter((one) => one !== null && one !== undefined)
        .map((one) => callMethod(one, name, args, node, scope))
    );
  }

  const [first] = args;
  if (CALLBACK_METHODS.has(name) && first instanceof Fn) {
    if (Array.isArray(target) || target instanceof Body) {
      return callEach(node, target, name, first);
    }
    maybe(node, () => call(first, [UNKNOWN]));
    return UNKNOWN;
  }

  if (Array.isArray(target)) {
    if (name === "push") {
      const certain = open.get(target) ?? target.length;
      // Whether the list is empty may be unknown later on, so an element that is
      // put in a list of errors is taken as a refusal here.
      if (countOf(args) > 0 && isErrorList(node)) run.refuse(node);
      if (run.unknownDepth > (madeAt.get(target) ?? 0)) {
        open.set(target, certain);
      } else if (open.has(target) || open.has(args)) {
        open.set(target, certain + countOf(args));
      }
      target.push(...args);
      return UNKNOWN;
    }
    if (name === "includes") {
      for (const one of target) {
        run.test(first, typeof one, node, scope);
        break;
      }
    }
    if (name === "entries") {
      const pairs = target.map((one) => [UNKNOWN, one]);
      if (open.has(target)) open.set(pairs, countOf(target));
      return pairs;
    }
    // A message made of a certain error is not empty.
    if (name === "join" && countOf(target) > 0) return new Text();
    if (open.has(target)) return UNKNOWN;
    if (name === "includes" && isConcrete(target) && isPlain(first)) {
      return false;
    }
    if (name === "slice" || name === "concat") {
      return isConcrete(args) ? target.slice() : UNKNOWN;
    }
  }
  if (target instanceof Set) {
    if (name === "has") {
      const [sample] = target;
      run.test(first, typeof sample, node, scope);
      return isConcrete(first) ? target.has(first) : UNKNOWN;
    }
    return UNKNOWN;
  }
  if (target instanceof RegExp && name === "test") {
    run.test(first, "string", node, scope);
    if (!isConcrete(first)) return UNKNOWN;
    target.lastIndex = 0;
    return target.test(String(first));
  }

  // `value.trim()` is still the same field.
  if (target instanceof Body) {
    return /^(trim|toLowerCase|toUpperCase|normalize)$/.test(name) &&
      !run.holds(target)
      ? target
      : UNKNOWN;
  }
  if (target instanceof BodyText) return target;
  if (target instanceof Req && name === "json") {
    run.sawBody = true;
    return run.at("");
  }
  // `reader.error("field", "message")`, for a reader that is a class.
  if (target instanceof Instance && name === "error") run.refuse(node);

  if (
    (typeof target === "string" || Array.isArray(target)) &&
    isConcrete(target) &&
    isConcrete([...args])
  ) {
    const method = (target as unknown as Obj)[name];
    if (typeof method !== "function") {
      if (typeof target === "string") throw new Thrown(UNKNOWN);
      return UNKNOWN;
    }
    try {
      return method.apply(target, args);
    } catch {
      return UNKNOWN;
    }
  }
  return UNKNOWN;
}

/** Whether the element is put in a list of errors. */
function isErrorList(node: Node): boolean {
  const callee = (node as { expression?: Node }).expression;
  const list =
    callee && is.isPropertyAccessExpression(callee)
      ? callee.expression
      : undefined;
  const name = !list
    ? ""
    : is.isIdentifier(list)
      ? list.text
      : is.isPropertyAccessExpression(list)
        ? list.name.text
        : "";
  return /error|issue|problem|violation/i.test(name);
}

function callEach(
  guard: Node,
  target: Value[] | Body,
  name: string,
  fn: Fn
): Value {
  const known = Array.isArray(target) && !open.has(target);
  const items = Array.isArray(target) ? target : [run.at(`${target.path}[]`)];
  const results = items.map((item) =>
    known
      ? call(fn, [item, UNKNOWN])
      : maybe(guard, () => call(fn, [item, UNKNOWN]))
  );

  if (name === "map" || name === "flatMap") {
    const mapped = [...results];
    if (!known) open.set(mapped, countOf(target));
    return mapped;
  }
  const outcomes = results.map(truth);
  switch (name) {
    case "every":
      if (outcomes.includes(false)) return false;
      return known && outcomes.every((one) => one === true) ? true : UNKNOWN;
    case "some":
      if (outcomes.includes(true)) return true;
      return known && outcomes.every((one) => one === false) ? false : UNKNOWN;
    case "find": {
      const index = outcomes.indexOf(true);
      if (index !== -1 && !outcomes.slice(0, index).includes(undefined)) {
        return items[index];
      }
      return known && outcomes.every((one) => one === false)
        ? undefined
        : UNKNOWN;
    }
    case "filter": {
      const kept = items.filter((_, index) => outcomes[index] !== false);
      if (!known || outcomes.includes(undefined)) {
        open.set(kept, outcomes.filter((one) => known && one === true).length);
      }
      return kept;
    }
    default:
      return UNKNOWN;
  }
}

// ---------------------------------------------------------------- expressions

function keyOf(node: Node, scope: Scope): Value {
  if (is.isIdentifier(node) || is.isPrivateIdentifier(node)) return node.text;
  if (is.isStringLiteral(node) || is.isNumericLiteral(node)) return node.text;
  if (is.isComputedPropertyName(node)) return evaluate(node.expression, scope);
  return UNKNOWN;
}

function property(target: Value, key: Value): Value {
  if (target instanceof Union) {
    const parts = target.of
      .filter((one) => one !== null && one !== undefined)
      .map((one) => property(one, key));
    const present = parts.filter((one) => one !== undefined);
    return present.length > 0 ? union(...present) : undefined;
  }
  if (target instanceof Body) {
    if (typeof key === "string" && /^\d+$/.test(key)) {
      return run.at(`${target.path}[]`);
    }
    const name = typeof key === "string" ? key : "*";
    if (name === "length" || name === "size") return UNKNOWN;
    return run.at(target.path ? `${target.path}.${name}` : name);
  }
  if (target instanceof Global) {
    return new Global(`${target.name}.${String(key)}`);
  }
  if (target instanceof BodyText) {
    return key === "length" ? UNKNOWN : new Bound(target, String(key));
  }
  if (target === null || target === undefined) return undefined;
  if (typeof key !== "string") return UNKNOWN;
  if (isPlain(target)) {
    if (target === run.probe) return undefined;
    const rest = restOf.get(target);
    return Object.hasOwn(target, key)
      ? target[key]
      : rest
        ? property(rest, key)
        : METHOD_NAMES.has(key)
          ? new Bound(target, key)
          : undefined;
  }
  if (Array.isArray(target)) {
    if (key === "length") {
      return open.get(target) === 0 ? UNKNOWN : target.length;
    }
    if (/^\d+$/.test(key)) return target[Number(key)];
    return new Bound(target, key);
  }
  if (typeof target === "string") {
    return key === "length" ? target.length : new Bound(target, key);
  }
  if (target instanceof Set && key === "size") return target.size;
  if (target instanceof Set || target instanceof RegExp) {
    return new Bound(target, key);
  }
  if (target instanceof Instance || target instanceof Req) {
    return new Bound(target, key);
  }
  if (isAbstract(target)) return UNKNOWN;
  return undefined;
}

const METHOD_NAMES = new Set(
  "map every some filter find findIndex forEach flatMap trim toLowerCase toUpperCase normalize includes startsWith endsWith slice split join replace replaceAll match has push concat then catch finally test hasOwnProperty toString indexOf at entries keys values sort".split(
    " "
  )
);

/** `undefined` when it is not known. */
function equal(left: Value, right: Value): boolean | undefined {
  if (left instanceof Union || right instanceof Union) {
    const all = new Set(
      members(left).flatMap((a) => members(right).map((b) => equal(a, b)))
    );
    return all.size === 1 ? [...all][0] : undefined;
  }
  for (const [a, b] of [
    [left, right],
    [right, left]
  ]) {
    const present =
      a instanceof Text ||
      a instanceof Instance ||
      (a instanceof Body && run.holds(a));
    if (present && (b === null || b === undefined)) {
      return false;
    }
    if (
      (isPlain(a) || Array.isArray(a) || a instanceof Refusal) &&
      !isAbstract(b)
    ) {
      return a === b;
    }
  }
  if (isAbstract(left) || isAbstract(right)) return undefined;
  return left === right;
}

function typeName(value: Value): string | undefined {
  if (value instanceof Text) return "string";
  if (value instanceof Union) {
    const all = new Set(value.of.map(typeName));
    return all.size === 1 ? [...all][0] : undefined;
  }
  if (value instanceof Body) return run.holds(value) ? "object" : undefined;
  if (value instanceof Fn || value instanceof Bound) return "function";
  if (isAbstract(value)) return undefined;
  return typeof value;
}

function compare(
  node: import("typescript/ast").BinaryExpression,
  scope: Scope,
  same: boolean
): Value {
  const sides = [node.left, node.right] as const;
  const asTypeof = sides.find((one) => is.isTypeOfExpression(one));
  const other = sides.find((one) => one !== asTypeof);

  if (asTypeof && other && is.isTypeOfExpression(asTypeof)) {
    const subject = evaluate(asTypeof.expression, scope);
    const wanted = evaluate(other, scope);
    if (typeof wanted === "string") {
      if (wanted !== "undefined") run.test(subject, wanted, node, scope);
      const actual = typeName(subject);
      return actual === undefined ? UNKNOWN : (actual === wanted) === same;
    }
    for (const one of ["string", "boolean"]) {
      if (wanted instanceof Union || wanted instanceof Unknown) {
        run.test(subject, one, node, scope);
        break;
      }
    }
    return UNKNOWN;
  }

  const left = evaluate(node.left, scope);
  const right = evaluate(node.right, scope);
  for (const [value, literal] of [
    [left, right],
    [right, left]
  ]) {
    if (["string", "number", "boolean"].includes(typeof literal)) {
      run.test(value, typeof literal, node, scope);
    }
  }
  const outcome = equal(left, right);
  return outcome === undefined ? UNKNOWN : outcome === same;
}

/** The value of `left` that lets `left && right` or `left || right` go on. */
function shortCircuit(
  node: import("typescript/ast").BinaryExpression,
  scope: Scope,
  stops: (value: Value) => boolean | undefined
): Value {
  const left = evaluate(node.left, scope);
  const known = stops(left);
  if (known === true) return left;
  if (known === false) return evaluate(node.right, scope);

  const right = maybe(node, () => evaluate(node.right, scope));
  const and = node.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken;
  const or = node.operatorToken.kind === SyntaxKind.BarBarToken;
  // `unknown && false` is false, and `unknown || true` is true.
  if (and && truth(right) === false) return right;
  if (or && truth(right) === true && typeof right === "boolean") return right;
  return and ? union(UNKNOWN, right) : union(left, right);
}

function nullish(value: Value): boolean | undefined {
  if (value === null || value === undefined) return true;
  if (value instanceof Union) {
    const all = new Set(value.of.map(nullish));
    return all.size === 1 ? [...all][0] : undefined;
  }
  if (value instanceof Body) return run.holds(value) ? false : undefined;
  return value instanceof Unknown ? undefined : false;
}

function evaluateBinary(
  node: import("typescript/ast").BinaryExpression,
  scope: Scope
): Value {
  switch (node.operatorToken.kind) {
    case SyntaxKind.EqualsEqualsEqualsToken:
    case SyntaxKind.EqualsEqualsToken:
      return compare(node, scope, true);
    case SyntaxKind.ExclamationEqualsEqualsToken:
    case SyntaxKind.ExclamationEqualsToken:
      return compare(node, scope, false);
    case SyntaxKind.AmpersandAmpersandToken:
      return shortCircuit(node, scope, (left) => {
        const known = truth(left);
        return known === undefined ? undefined : !known;
      });
    case SyntaxKind.BarBarToken:
      return shortCircuit(node, scope, truth);
    case SyntaxKind.QuestionQuestionToken:
      return shortCircuit(node, scope, (left) => {
        const known = nullish(left);
        return known === undefined ? undefined : !known;
      });
    case SyntaxKind.EqualsToken: {
      const value = evaluate(node.right, scope);
      if (is.isIdentifier(node.left)) scope.assign(node.left.text, value);
      else if (is.isPropertyAccessExpression(node.left)) {
        const target = evaluate(node.left.expression, scope);
        const key = node.left.name.text;
        if (isPlain(target) && target !== run.probe) {
          target[key] =
            run.unknownDepth > 0 ? union(target[key], value) : value;
        }
      }
      return value;
    }
    case SyntaxKind.InstanceOfKeyword: {
      const left = evaluate(node.left, scope);
      if (!is.isIdentifier(node.right)) return UNKNOWN;
      const wanted = node.right.text;
      if (left instanceof Instance && left.of === wanted) return true;
      if (wanted !== "Response") return UNKNOWN;
      const all = new Set(
        members(left).map((one) =>
          one instanceof Refusal ? true : isAbstract(one) ? UNKNOWN : false
        )
      );
      return all.size === 1 ? [...all][0] : UNKNOWN;
    }
    case SyntaxKind.InKeyword: {
      const key = evaluate(node.left, scope);
      const target = evaluate(node.right, scope);
      if (typeof key !== "string") return UNKNOWN;
      return isPlain(target) ? Object.hasOwn(target, key) : hasKey(target, key);
    }
    default: {
      const left = evaluate(node.left, scope);
      const right = evaluate(node.right, scope);
      if (!isConcrete(left) || !isConcrete(right)) return UNKNOWN;
      const [a, b] = [left as number, right as number];
      switch (node.operatorToken.kind) {
        case SyntaxKind.GreaterThanToken:
          return a > b;
        case SyntaxKind.LessThanToken:
          return a < b;
        case SyntaxKind.GreaterThanEqualsToken:
          return a >= b;
        case SyntaxKind.LessThanEqualsToken:
          return a <= b;
        case SyntaxKind.PlusToken:
          return typeof a === "object" || typeof b === "object"
            ? UNKNOWN
            : a + b;
        case SyntaxKind.AsteriskToken:
          return a * b;
        case SyntaxKind.MinusToken:
          return a - b;
        default:
          return UNKNOWN;
      }
    }
  }
}

/** The elements of an array or the arguments of a call. */
function evaluateList(nodes: readonly Node[], scope: Scope): Value[] {
  const items: Value[] = [];
  let certain = 0;
  let isOpen = false;
  for (const one of nodes) {
    if (!is.isSpreadElement(one)) {
      items.push(evaluate(one, scope));
      certain += 1;
      continue;
    }
    const spread = evaluate(one.expression, scope);
    if (Array.isArray(spread)) items.push(...spread);
    certain += countOf(spread);
    isOpen ||= !Array.isArray(spread) || open.has(spread);
  }
  if (isOpen) open.set(items, certain);
  madeAt.set(items, run.unknownDepth);
  return items;
}

function evaluateObject(
  node: import("typescript/ast").ObjectLiteralExpression,
  scope: Scope
): Value {
  const result: Obj = {};
  for (const one of node.properties) {
    if (is.isPropertyAssignment(one)) {
      const key = keyOf(one.name, scope);
      const value = evaluate(one.initializer, scope);
      if (typeof key === "string") result[key] = value;
    } else if (is.isShorthandPropertyAssignment(one)) {
      const name = one.name.getText(scope.module.source);
      result[name] = lookup(name, scope);
    } else if (is.isMethodDeclaration(one)) {
      const key = keyOf(one.name, scope);
      if (typeof key === "string") result[key] = new Fn(one, scope);
    } else if (is.isSpreadAssignment(one)) {
      for (const part of members(evaluate(one.expression, scope))) {
        if (isPlain(part)) Object.assign(result, part);
        else if (part instanceof Body) restOf.set(result, part);
      }
    }
  }
  return result;
}

function lookup(name: string, scope: Scope): Value {
  const slot = scope.find(name);
  return slot ? slot.value : scope.module.get(name);
}

function evaluate(node: Node, scope: Scope): Value {
  run.steps += 1;
  if (run.steps > MAX_STEPS) {
    throw new Error(`Gave up at ${run.program.where(node, scope)}.`);
  }

  if (
    is.isParenthesizedExpression(node) ||
    is.isAsExpression(node) ||
    is.isNonNullExpression(node) ||
    is.isSatisfiesExpression(node) ||
    is.isAwaitExpression(node)
  ) {
    return evaluate(node.expression, scope);
  }
  if (is.isIdentifier(node)) {
    if (node.text === "undefined") return undefined;
    if (node.text === "NaN") return NaN;
    return lookup(node.text, scope);
  }
  if (is.isPropertyAccessExpression(node)) {
    return property(evaluate(node.expression, scope), node.name.text);
  }
  if (is.isElementAccessExpression(node)) {
    return property(
      evaluate(node.expression, scope),
      evaluate(node.argumentExpression, scope)
    );
  }
  if (is.isCallExpression(node)) return evaluateCall(node, scope);
  if (is.isBinaryExpression(node)) return evaluateBinary(node, scope);
  if (is.isConditionalExpression(node)) {
    const known = truth(evaluate(node.condition, scope));
    if (known !== undefined) {
      return evaluate(known ? node.whenTrue : node.whenFalse, scope);
    }
    const either = [node.whenTrue, node.whenFalse].map((side) =>
      maybe(node, () => evaluate(side, scope))
    );
    if (either.every((one) => one instanceof Refusal)) run.refuse(node);
    return union(...either);
  }
  if (is.isArrowFunction(node) || is.isFunctionExpression(node)) {
    return new Fn(node, scope);
  }
  if (is.isObjectLiteralExpression(node)) return evaluateObject(node, scope);
  if (is.isArrayLiteralExpression(node)) {
    return evaluateList(node.elements, scope);
  }
  if (is.isStringLiteral(node) || is.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (is.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
  if (is.isTemplateExpression(node)) {
    let text = node.head.text;
    let known = true;
    for (const span of node.templateSpans) {
      const value = evaluate(span.expression, scope);
      known &&= isConcrete(value);
      text += (known ? String(value) : "") + span.literal.text;
    }
    return known ? text : text === "" ? UNKNOWN : new Text();
  }
  if (is.isPrefixUnaryExpression(node)) {
    const value = evaluate(node.operand, scope);
    if (node.operator === SyntaxKind.ExclamationToken) {
      const known = truth(value);
      return known === undefined ? UNKNOWN : !known;
    }
    return node.operator === SyntaxKind.MinusToken && typeof value === "number"
      ? -value
      : UNKNOWN;
  }
  if (is.isNewExpression(node)) return evaluateNew(node, scope);
  switch (node.kind) {
    case SyntaxKind.TrueKeyword:
      return true;
    case SyntaxKind.FalseKeyword:
      return false;
    case SyntaxKind.NullKeyword:
      return null;
    case SyntaxKind.RegularExpressionLiteral: {
      const { text } = node as unknown as { text: string };
      const end = text.lastIndexOf("/");
      return new RegExp(text.slice(1, end), text.slice(end + 1));
    }
    default:
      return UNKNOWN;
  }
}

function evaluateNew(
  node: import("typescript/ast").NewExpression,
  scope: Scope
): Value {
  const name = is.isIdentifier(node.expression) ? node.expression.text : "";
  const args = (node.arguments ?? []).map((one) => evaluate(one, scope));
  if (name === "Set" && Array.isArray(args[0]) && isConcrete(args[0])) {
    return new Set(args[0]);
  }
  if (name === "Set" && args.length === 0) return UNKNOWN;
  if (name === "URL" && args.length === 1 && isConcrete(args[0])) {
    if (!URL.canParse(String(args[0]))) throw new Thrown(new Instance(name));
  }
  if (name === "Response" && isPlain(args[1])) {
    const { status } = args[1];
    if (typeof status === "number" && status >= 400) {
      run.refuse(node);
      return new Refusal();
    }
  }
  return name === "" ? UNKNOWN : new Instance(name);
}

// ---------------------------------------------------------------- routes

/** Runs an exported handler, whichever way it was written. */
function runHandler(handler: Value): void {
  const start = (fn: Value, extra: Obj): Value =>
    fn instanceof Fn ? call(fn, [CONTEXT(extra)]) : UNKNOWN;
  try {
    if (handler instanceof Bound && isPlain(handler.target)) {
      const { prepare, authorize, handler: main } = handler.target;
      const answered = prepare instanceof Fn ? start(prepare, {}) : undefined;
      const rest = members(answered).filter((one) => !isResponse(one));
      if (prepare instanceof Fn && rest.length === 0) return;
      const prepared = union(...rest);
      start(authorize, { prepared });
      start(main, { prepared });
    } else {
      start(handler, {});
    }
  } catch (error) {
    if (!(error instanceof Thrown)) throw error;
  }
}

function refuses(attempt: () => unknown): boolean {
  try {
    attempt();
    return false;
  } catch (error) {
    if (error instanceof Refused) return true;
    throw error;
  }
}

/**
 * A value whose type is none of the tested ones; `undefined` when a value of any
 * type passes one of the tests.
 */
function wrongValue(expects: ReadonlySet<string>): Value {
  if (!expects.has("object")) return {};
  if (!expects.has("string")) return "a string";
  if (!expects.has("number")) return 7;
  return expects.has("boolean") ? undefined : true;
}

export function routeOf(file: string): string {
  const route = file
    .replace(/^.*src\/pages/, "")
    .replace(/\.ts$/, "")
    .replace(/\/index$/, "");
  return route.replaceAll(/\[(?:\.\.\.)?([^\]]+)\]/g, "{$1}");
}

/** Parses every file once. The compiler runs as a process of its own. */
export async function parseSources(
  files: ReadonlyMap<string, string>
): Promise<Map<string, SourceFile>> {
  const api = new API({ cwd: process.cwd() });
  try {
    const parsed = await Promise.all(
      [...files].map(async ([file, text]) => {
        const { sourceFile } = await api.createSourceFile(`/${file}`, text);
        return [file, sourceFile] as const;
      })
    );
    return new Map(parsed);
  } finally {
    await api.close();
  }
}

/** Whether the text exports the method, in a form that is read or not. */
const exportsMethod = (text: string, method: string): boolean =>
  new RegExp(
    String.raw`^\s*export\s+(?:(?:async\s+)?function\s+${method}\b|(?:const|let|var)\s+${method}\b|(?:const\s*|let\s*)?\{[^}]*\b${method}\b|\*)`,
    "m"
  ).test(text);

/** Whether a handler was found that can be run. */
const isHandler = (value: Value): boolean =>
  value instanceof Fn || (value instanceof Bound && value.name === "route");

/** The text of one exported method: up to the next one. */
function partOf(text: string, method: string): string {
  const parts = text.split(/^(?=export const [A-Z]+\b)/m);
  return parts.find((one) => one.startsWith(`export const ${method}`)) ?? text;
}

/** Scans the routes among `files`: path from the repository root, and text. */
export async function scanSilentDefaults(
  files: ReadonlyMap<string, string>
): Promise<ScanResult> {
  const sources = await parseSources(files);
  const result: ScanResult = {
    silent: [],
    testedFields: 0,
    routesWithBody: [],
    blind: [],
    withoutBody: []
  };

  for (const file of [...files.keys()].sort()) {
    if (!/^src\/pages\/api\/.*\.ts$/.test(file)) continue;
    if (PROVIDER_WEBHOOKS.includes(file)) continue;
    const text = files.get(file) ?? "";
    for (const method of METHODS) {
      if (!exportsMethod(text, method)) continue;
      const route = `${method} ${routeOf(file)}`;
      // A new one per route: a list of a module keeps what a run put into it.
      const program = new Program("", sources);
      const first = new Run(program, null, null, null);
      run = first;
      const handler = program.module(file)?.exports.get(method)?.();
      if (!isHandler(handler)) {
        result.blind.push(route);
        continue;
      }
      runHandler(handler);
      if (!first.sawBody) {
        const reads = BODY_READER.test(partOf(text, method));
        (reads ? result.blind : result.withoutBody).push(route);
        continue;
      }
      result.routesWithBody.push(route);
      for (const [field, { at, expects }] of first.tested) {
        result.testedFields += 1;
        const wrong = wrongValue(expects);
        if (wrong === undefined) continue;
        const next = new Run(program, field, wrong, first);
        run = next;
        if (!refuses(() => runHandler(handler))) {
          result.silent.push({ route, field, at });
        }
      }
    }
  }
  return result;
}

/** Every TypeScript file under `src/`, by its path from `root`. */
export function readSources(root: string): Map<string, string> {
  const glob = new Bun.Glob("src/**/*.ts");
  return new Map(
    [...glob.scanSync({ cwd: root })]
      .sort()
      .map((file) => [file, readFileSync(path.join(root, file), "utf8")])
  );
}
