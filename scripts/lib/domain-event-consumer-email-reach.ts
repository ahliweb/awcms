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
 * file, as local name -> specifier. `import type` is erased at run time and is
 * skipped; so are bare specifiers.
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
    const locals: string[] = [];

    for (const part of named.split(",")) {
      const entry = part.trim();
      if (entry === "" || /^type\s/.test(entry)) continue;
      locals.push((entry.split(/\s+as\s+/).pop() as string).trim());
    }

    for (const part of outside.split(",")) {
      const entry = part.trim();
      if (entry === "") continue;
      locals.push((entry.split(/\s+as\s+/).pop() as string).trim());
    }

    for (const local of locals) {
      if (/^[A-Za-z_$][\w$]*$/.test(local)) bindings.set(local, specifier);
    }
  }

  return bindings;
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
  const handlerSource = declaration.handle.toString();
  const imports = readImports(handlerSource);

  for (const expression of imports.dynamic) {
    result.untraceable.push(
      `handler uses a computed dynamic import (${expression}); use a literal specifier so the reach can be read`
    );
  }

  const specifiers = new Set<string>(imports.relative);
  const handlerCode = stripComments(handlerSource);

  for (const [local, specifier] of staticBindingsOf(
    readFileSync(descriptorAbsolute, "utf8")
  )) {
    if (
      new RegExp(`(?<![\\w$.])${local.replace(/\$/g, "\\$")}(?![\\w$])`).test(
        handlerCode
      )
    ) {
      specifiers.add(specifier);
    }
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

    result.seeds.push(seed);
    for (const file of traceImports(seed, root, {
      stopAt: EMAIL_REACH_STOP_FILES
    }).files) {
      reached.add(file);
    }
  }

  result.reachesRing = reached.has(EMAIL_RING_READER);
  result.seeds.sort();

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
