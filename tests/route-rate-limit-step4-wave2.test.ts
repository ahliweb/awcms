/**
 * ADR-0193 migration step 4, wave 2: the hand-rolled write routes that now reach
 * the limiter, pinned at source (DB-free). The behavior through the real
 * handlers (machine credentials, budgets) is in
 * `tests/integration/route-rate-limit-step4-wave2.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { lex } from "../scripts/lib/route-rate-limit-gate";
import {
  FACTORY_CHARGED,
  FACTORY_COSTLY_WRITE,
  FACTORY_RATE_LIMITED,
  reaches
} from "../scripts/lib/route-handler-graph";

const ROOT = path.resolve(import.meta.dir, "..");
const API = path.join(ROOT, "src/pages/api/v1");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

type RateClass = "write" | "sensitive_write" | "costly_write";

/**
 * [file under src/pages/api/v1, method, class, refuses a machine credential
 * explicitly]. The explicit refusal is required exactly where main refused a
 * write-class credential by accident (no client address passed) AND the guard's
 * action is inside the ADR-0092 write ceiling (`create`, `update`); every other
 * action is outside the ceiling, so the guard refuses it with or without an IP.
 */
const WAVE: ReadonlyArray<readonly [string, string, RateClass, boolean]> = [
  ["email/templates/index.ts", "POST", "write", true],
  ["email/templates/[id].ts", "PATCH", "write", true],
  ["email/templates/[id].ts", "DELETE", "write", false],
  ["email/templates/[id]/restore.ts", "POST", "write", false],
  ["email/templates/[id]/preview.ts", "POST", "write", false],
  ["email/announcements/preview.ts", "POST", "write", true],
  ["email/suppressions/index.ts", "POST", "write", true],
  ["email/suppressions/[id].ts", "DELETE", "write", false],
  ["email/messages/[id]/cancel.ts", "POST", "write", false],
  ["data-lifecycle/dry-run.ts", "POST", "write", false],
  [
    "data-lifecycle/legal-holds/[id]/release.ts",
    "POST",
    "sensitive_write",
    false
  ],
  ["analytics/settings.ts", "PATCH", "write", true],
  ["analytics/retention/purge.ts", "POST", "sensitive_write", false],
  ["settings/index.ts", "PATCH", "write", true],
  ["tenant/modules/[moduleKey]/enable.ts", "POST", "write", false],
  ["tenant/modules/[moduleKey]/disable.ts", "POST", "write", false],
  ["tenant/modules/[moduleKey]/settings.ts", "PATCH", "write", true],
  ["modules/[moduleKey]/health/check.ts", "POST", "write", false]
];

/**
 * Wave 1 routes with a `create`/`update` guard that also gave
 * `authorizeInTransaction` no client address on main: found by this wave's
 * audit and fixed here (a leaked credential must not send mail or rewrite the
 * search settings).
 */
const WAVE1_FIXES: readonly string[] = [
  "email/announcements/index.ts",
  "site-search/settings.ts"
];

/**
 * The first statement of the exported handler `method`'s `handler` function, as
 * lexed tokens (comments and strings are skipped by the lexer, so a comment or
 * a TODO cannot stand in for the call).
 */
function firstHandlerStatement(source: string, method: string): string {
  const tokens = lex(source);

  if (!tokens) throw new Error("cannot lex route file");

  const start = tokens.findIndex(
    (t, i) =>
      t.type === "ident" &&
      t.value === method &&
      tokens[i - 1]?.value === "const" &&
      tokens[i - 2]?.value === "export"
  );

  if (start < 0) throw new Error(`no exported ${method}`);

  const handler = tokens.findIndex(
    (t, i) =>
      i > start &&
      t.type === "ident" &&
      t.value === "handler" &&
      tokens[i + 1]?.value === ":"
  );
  let arrow = handler;

  while (
    arrow < tokens.length &&
    !(tokens[arrow]!.value === "=" && tokens[arrow + 1]?.value === ">")
  ) {
    arrow += 1;
  }

  if (tokens[arrow + 2]?.value !== "{") throw new Error("no block body");

  const out: string[] = [];

  for (let i = arrow + 3; i < tokens.length; i += 1) {
    out.push(String(tokens[i]!.value));
    if (tokens[i]!.value === ";") break;
  }

  return out.join(" ");
}

describe("the wave 2 routes reach a limiter, with the class the ADR assigns", () => {
  for (const [file, method, rateClass] of WAVE) {
    test(`${method} ${file} is limited as ${rateClass}`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(
        rateClass === "costly_write"
      );
    });
  }

  test("no wave 2 file opens its own tenant transaction any more", () => {
    for (const [file] of WAVE) {
      expect(read(`src/pages/api/v1/${file}`)).not.toMatch(
        /\bwithTenant(OrThrow)?\s*[<(]/
      );
    }
  });

  test("the classes declared in source are exactly the assigned ones", () => {
    const sensitive = WAVE.filter(([, , c]) => c === "sensitive_write").map(
      ([f]) => f
    );
    const costly = WAVE.filter(([, , c]) => c === "costly_write").map(
      ([f]) => f
    );

    for (const [file, , rateClass] of WAVE) {
      const source = read(`src/pages/api/v1/${file}`);

      expect(/rateLimit:\s*\{\s*class:\s*"sensitive_write"/.test(source)).toBe(
        sensitive.includes(file)
      );
      expect(/rateLimit:\s*\{\s*class:\s*"costly_write"/.test(source)).toBe(
        costly.includes(file)
      );
      // A containment route (cancel) keeps the method default.
      if (rateClass === "write") {
        expect(source).not.toMatch(/rateLimit:\s*\{\s*optOut/);
      }
    }
  });
});

describe("machine credentials stay refused where main refused them (audit M-1 lesson)", () => {
  for (const [file, method, , refuses] of WAVE) {
    test(`${method} ${file}: explicit refusal ${refuses ? "is the first statement of the handler" : "not needed (action outside the write ceiling)"}`, () => {
      if (refuses) {
        expect(
          firstHandlerStatement(read(`src/pages/api/v1/${file}`), method)
        ).toBe("const refused = refuseMachineWrite ( auth ) ;");
      }
    });
  }

  test("the wave 1 routes with a create or update guard refuse a machine credential explicitly", () => {
    const methods: Record<string, string> = {
      "email/announcements/index.ts": "POST",
      "site-search/settings.ts": "PUT"
    };

    for (const file of WAVE1_FIXES) {
      expect(
        firstHandlerStatement(read(`src/pages/api/v1/${file}`), methods[file]!)
      ).toBe("const refused = refuseMachineWrite ( auth ) ;");
    }
  });

  test("every create or update guard in a wave route refuses a machine credential explicitly", () => {
    for (const [file] of WAVE) {
      const refuses = WAVE.some(([f, , , r]) => f === file && r);
      const source = read(`src/pages/api/v1/${file}`);
      const writesCeilingAction = /action:\s*"(create|update)"/.test(source);

      // Reads in the same file are `read`; the only create/update guards in a
      // wave file belong to the write handler, which must carry the refusal.
      if (writesCeilingAction) {
        expect(refuses).toBe(true);
        for (const [f, method, , r] of WAVE) {
          if (f === file && r) {
            expect(firstHandlerStatement(source, method)).toBe(
              "const refused = refuseMachineWrite ( auth ) ;"
            );
          }
        }
      }
    }
  });
});
