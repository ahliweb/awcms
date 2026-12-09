/**
 * Which domain-event consumers can ENQUEUE E-MAIL, read from the code (Issue
 * #1869, ADR-0179 section 2 as amended 2026-12-09).
 *
 * The descriptor says `requiresEmailRing: true` and `domain-events:dispatch-email`
 * is the only dispatcher whose environment holds the recipient-hash ring. A
 * marker a person writes is wrong in exactly one direction that matters: a
 * consumer that enqueues mail without being marked runs in a job that holds no
 * ring, queues nothing, and its caller reads that as "handled" and consumes the
 * pending work. So the marker is held to the code from both sides
 * (`findEmailRingMarkerProblems`): a consumer whose handler statically reaches
 * the keyed recipient hash must be marked, and a marked consumer whose handler
 * cannot reach it is a stale claim that would put a secret in a job for nothing.
 *
 * ## What "reaches" means
 *
 * The handler is a closure inside the module descriptor, so its source text is the
 * closure's own (`handle.toString()`). The seeds of the trace are the literal
 * `import("./x")` specifiers inside it, resolved against the descriptor file, plus
 * every static import of the descriptor whose bound name the handler mentions
 * (over-approximating: a spurious seed is a visible marker to explain, a missing
 * one is a silent loss). From the seeds the static/literal-dynamic import graph is
 * followed (`job-import-graph.ts`), STOPPING at `src/modules/index.ts`: every file
 * that merely appends a domain event reaches the module registry, which imports
 * every descriptor and so every other consumer's handler, and without the stop
 * the answer is "everything" for any consumer that touches an event.
 *
 * The target is `email/domain/email-recipient-hash.ts`, the keyed wrapper every
 * enqueue path hashes through (`announcement-directory`, `direct-address-
 * notification`, both notification adapters). Reaching it is the definition of
 * needing the ring.
 *
 * ## What it cannot see
 *
 * Reachability is static and file-level. A consumer that obtains the mail
 * capability at RUNTIME through a port a composition root wired elsewhere (no
 * import of the email module anywhere in its own reach) is invisible here; the
 * convention of ADR-0011 is that the adapter is imported at the composition point
 * (the descriptor's `handle`), which is exactly what this trace sees. A computed
 * `import(expr)` in a handler cannot be traced at all and is reported, not
 * skipped: the gate fails on it rather than guess.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { DeclaredDomainEventConsumer } from "../../src/modules/domain-event-runtime/domain/consumer-declarations";
import { readImports, resolveRelative, traceImports } from "./job-import-graph";
import { stripComments } from "./source-text";

/** The keyed recipient-hash wrapper: reaching it is needing the ring. */
export const EMAIL_RING_READER =
  "src/modules/email/domain/email-recipient-hash.ts";

/** Files the trace reaches but does not expand (see the header). */
export const EMAIL_REACH_STOP_FILES: readonly string[] = [
  "src/modules/index.ts"
];

export type ConsumerEmailReach = {
  consumerName: string;
  ownerModuleKey: string;
  /** What the descriptor declares. */
  marked: boolean;
  /** What the handler's static reach says. */
  reachesRing: boolean;
  /** A shortest-evidence file list is not worth the weight; the seeds say where it started. */
  seeds: string[];
  /** Why the trace could not be trusted for this consumer; empty when it could. */
  untraceable: string[];
};

/** Repo-relative path of the descriptor file of a module, or null. */
export function descriptorFileOf(
  moduleKey: string,
  root: string
): string | null {
  for (const directory of [moduleKey.replace(/_/g, "-"), moduleKey]) {
    const candidate = path.join("src", "modules", directory, "module.ts");

    if (existsSync(path.join(root, candidate))) {
      return candidate.split(path.sep).join("/");
    }
  }

  return null;
}

/**
 * `import { a, b as c } from "./x"` and `import d from "./x"` of the descriptor
 * file, as name -> specifier. BOTH the imported name and the local alias are
 * keys (`b` and `c` above): a function value carries the name it was DECLARED
 * with, not the alias the descriptor gave it. `import type` is erased at run
 * time and is skipped; so are bare specifiers.
 */
export function staticBindingsOf(source: string): Map<string, string> {
  const bindings = new Map<string, string>();
  const text = stripComments(source);

  for (const match of text.matchAll(
    /\bimport\b\s*([^;'"`]*?)\s*\bfrom\s*(["'])(\.[^"'\n]*)\2/g
  )) {
    const clause = (match[1] ?? "").trim();
    const specifier = match[3] as string;

    if (/^type\b/.test(clause)) continue;

    const named = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
    const outside = clause.replace(/\{[^}]*\}/, "");
    const names: string[] = [];

    for (const part of [...named.split(","), ...outside.split(",")]) {
      const entry = part.trim();
      if (entry === "" || /^type\s/.test(entry)) continue;
      names.push(...entry.split(/\s+as\s+/).map((name) => name.trim()));
    }

    for (const name of names) {
      if (/^[A-Za-z_$][\w$]*$/.test(name)) bindings.set(name, specifier);
    }
  }

  return bindings;
}

/** The index just past the string or template literal that opens at `start`. */
function skipLiteral(text: string, start: number): number {
  const quote = text[start] as string;
  let index = start + 1;

  while (index < text.length && text[index] !== quote) {
    if (text[index] === "\\") {
      index += 2;
    } else if (
      quote === "`" &&
      text[index] === "$" &&
      text[index + 1] === "{"
    ) {
      let depth = 1;

      index += 2;
      while (index < text.length && depth > 0) {
        if (text[index] === '"' || text[index] === "'" || text[index] === "`") {
          index = skipLiteral(text, index);
          continue;
        }
        if (text[index] === "{") depth += 1;
        if (text[index] === "}") depth -= 1;
        index += 1;
      }
    } else {
      index += 1;
    }
  }

  return index + 1;
}

/**
 * Where the module-level declaration that starts at `start` ends: at a `;` at
 * bracket depth 0, or at the first line that begins a new top-level statement
 * (column 0, not a closing bracket). Over-long is safe here (more text, more
 * seeds); over-short is not, so a doubt extends the text.
 */
function declarationEnd(text: string, start: number): number {
  let depth = 0;
  let index = start;

  while (index < text.length) {
    const char = text[index] as string;

    if (char === '"' || char === "'" || char === "`") {
      index = skipLiteral(text, index);
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if (char === ")" || char === "]" || char === "}") depth -= 1;
    if (depth <= 0 && char === ";") return index + 1;
    if (
      depth <= 0 &&
      char === "\n" &&
      index > start &&
      /^[A-Za-z_$@]/.test(text[index + 1] ?? "")
    ) {
      return index;
    }
    index += 1;
  }

  return text.length;
}

/**
 * The module-level `function`, `class`, `const` and `let` declarations of a
 * source file, name -> the declaration's own text. Comments are stripped first.
 * Only declarations that begin at column 0 count (a formatted module), which is
 * where a descriptor keeps its helpers.
 */
export function topLevelDeclarationsOf(source: string): Map<string, string> {
  const text = stripComments(source);
  const declarations = new Map<string, string>();

  for (const match of text.matchAll(
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let)\s+([A-Za-z_$][\w$]*)/gm
  )) {
    const start = match.index as number;

    declarations.set(
      match[1] as string,
      text.slice(start, declarationEnd(text, start))
    );
  }

  return declarations;
}

function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(
    text
  );
}

export function analyseConsumerEmailReach(
  entry: DeclaredDomainEventConsumer,
  root = process.cwd()
): ConsumerEmailReach {
  const { declaration, ownerModuleKey } = entry;
  const result: ConsumerEmailReach = {
    consumerName: declaration.name,
    ownerModuleKey,
    marked: declaration.requiresEmailRing === true,
    reachesRing: false,
    seeds: [],
    untraceable: []
  };
  const descriptorFile = descriptorFileOf(ownerModuleKey, root);

  if (descriptorFile === null) {
    result.untraceable.push(
      `no src/modules/<dir>/module.ts found for module ${ownerModuleKey}`
    );

    return result;
  }

  const descriptorAbsolute = path.join(root, descriptorFile);
  const descriptorSource = readFileSync(descriptorAbsolute, "utf8");
  const bindings = staticBindingsOf(descriptorSource);
  const locals = topLevelDeclarationsOf(descriptorSource);
  const specifiers = new Set<string>();
  const visitedLocals = new Set<string>();

  // Everything a piece of descriptor-level code can reach: its own literal
  // dynamic imports, the descriptor's static imports it mentions, and the
  // descriptor's own helpers it mentions (followed in turn). A computed import
  // is reported, never skipped.
  const follow = (text: string): void => {
    const imports = readImports(text);

    for (const expression of imports.dynamic) {
      result.untraceable.push(
        `handler uses a computed dynamic import (${expression}); use a literal specifier so the reach can be read`
      );
    }
    for (const specifier of imports.relative) specifiers.add(specifier);

    const code = stripComments(text);

    for (const [name, specifier] of bindings) {
      if (mentions(code, name)) specifiers.add(specifier);
    }
    for (const [name, declarationText] of locals) {
      if (!visitedLocals.has(name) && mentions(code, name)) {
        visitedLocals.add(name);
        follow(declarationText);
      }
    }
  };

  // `handle: someFunction` is a REFERENCE, not an inline handler: the function
  // keeps the name it was declared with, an inline arrow takes `handle`. A
  // reference's own source text belongs to another file (its relative imports
  // would resolve against the wrong directory), so the descriptor's import of
  // it, or its local declaration, is the seed. A reference the descriptor does
  // not explain is not guessed at.
  const handlerName = declaration.handle.name;
  const isReference =
    handlerName !== "" &&
    (handlerName !== "handle" ||
      bindings.has("handle") ||
      locals.has("handle"));

  if (isReference) {
    const local = locals.get(handlerName);

    if (bindings.has(handlerName)) {
      specifiers.add(bindings.get(handlerName) as string);
    } else if (local !== undefined) {
      visitedLocals.add(handlerName);
      follow(local);
    } else {
      result.untraceable.push(
        `handle is the function ${handlerName}, which the descriptor neither imports by that name nor declares at module level`
      );
    }
  } else {
    follow(declaration.handle.toString());
  }

  const reached = new Set<string>();

  for (const specifier of specifiers) {
    const resolved = resolveRelative(descriptorAbsolute, specifier);

    if (resolved === null) {
      result.untraceable.push(
        `handler imports ${specifier}, which resolves to no file`
      );
      continue;
    }

    const seed = path.relative(root, resolved).split(path.sep).join("/");
    const trace = traceImports(seed, root, { stopAt: EMAIL_REACH_STOP_FILES });

    result.seeds.push(seed);
    for (const file of trace.files) reached.add(file);

    // What the walk could not follow could hide the keyed hash: reported.
    for (const site of trace.dynamic) {
      result.untraceable.push(
        `${site.from} has a computed dynamic import in the handler's reach (${site.specifier.slice(0, 60)})`
      );
    }
    for (const site of trace.unresolved) {
      result.untraceable.push(
        `${site.from} imports ${site.specifier}, which the trace cannot resolve`
      );
    }
    for (const site of trace.escapes) {
      result.untraceable.push(
        `${site.from} runs code the import graph cannot see (${site.specifier}) in the handler's reach`
      );
    }
  }

  // A handler that yields no seed has been traced to NOTHING, which is not the
  // same as reaching nothing: it fails instead of reading as "no mail".
  if (result.seeds.length === 0 && result.untraceable.length === 0) {
    result.untraceable.push(
      "no file could be traced from the handler (no literal import, no imported or local function it uses)"
    );
  }

  result.reachesRing = reached.has(EMAIL_RING_READER);
  result.seeds.sort();
  result.untraceable = [...new Set(result.untraceable)];

  return result;
}

export function analyseAllConsumers(
  consumers: readonly DeclaredDomainEventConsumer[],
  root = process.cwd()
): ConsumerEmailReach[] {
  return consumers.map((entry) => analyseConsumerEmailReach(entry, root));
}

/** The failures of the marker against the code; empty means the marker is true to the handlers. */
export function findEmailRingMarkerProblems(
  analyses: readonly ConsumerEmailReach[]
): string[] {
  const problems: string[] = [];

  for (const analysis of analyses) {
    const label = `[${analysis.consumerName}] (module ${analysis.ownerModuleKey})`;

    for (const reason of analysis.untraceable) {
      problems.push(
        `${label} cannot be traced for requiresEmailRing: ${reason}.`
      );
    }

    if (analysis.untraceable.length > 0) continue;

    if (analysis.reachesRing && !analysis.marked) {
      problems.push(
        `${label} statically reaches the keyed e-mail recipient hash (${EMAIL_RING_READER}) but is not declared requiresEmailRing: true. It would run in domain-events:dispatch, which holds no ring: the enqueue queues nothing and the consumer reads that as handled. Mark it, and it runs in domain-events:dispatch-email.`
      );
    }

    if (analysis.marked && !analysis.reachesRing) {
      problems.push(
        `${label} is declared requiresEmailRing: true but its handler reaches no keyed e-mail recipient hash. A stale marker moves the consumer into the one job that holds the ring for no reason. Remove it, or import the mail enqueue path at the descriptor's handle (ADR-0011).`
      );
    }
  }

  return problems;
}
