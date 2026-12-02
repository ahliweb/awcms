/**
 * `ModuleDescriptor.harnessHooks` (module contract 4.17.0, Issue #1469, epic
 * #1356): a module registers the pre-request requirement of its own routes with
 * the integration harness instead of someone adding an awaited line to
 * `invoke` in `tests/integration/harness.ts`.
 *
 * Pure: the facts (does the file exist, what does it export, which paths does
 * the module's OpenAPI fragment have) are injected so a test can plant a bad
 * declaration. `harness:hooks:check` runs it against the real registry.
 *
 * ## The central ceiling (owner decision K10)
 *
 * A hook only ADDS a request, under bounds the harness itself enforces:
 *
 * - the file lives in the module's own `src/modules/<key>/testing/` directory,
 *   exists, and exports `harnessRequestHook` as a function;
 * - it applies only to paths its own OpenAPI fragment declares (literal or
 *   `{param}` segments, no wildcard), so it cannot reach another module's route;
 * - the key is unique, kebab-case and never one of the reserved central keys
 *   (`challenge`), so a module cannot shadow, replace or opt out of a central
 *   hook; every hook has an opt-out by key;
 * - the runner (`tests/integration/harness-request-hooks.ts`) hands it a
 *   read-only request description and merges its result UNDER the caller's own
 *   body fields: no headers, no `locals`, no handler, no database.
 */
import type { ModuleDescriptor } from "../../src/modules/_shared/module-contract";
import { moduleDirectory } from "./module-environment";

type HookModule = Pick<ModuleDescriptor, "key" | "harnessHooks">;

/** Hook keys that belong to the harness itself. */
export const RESERVED_HARNESS_HOOK_KEYS: readonly string[] = ["challenge"];

export const MIN_HARNESS_HOOK_REASON = 30;
export const MAX_HOOK_PATHS = 10;

const KEY = /^[a-z][a-z0-9-]*$/;
const SEGMENT = /^(?:[a-z0-9][a-z0-9-]*|\{[A-Za-z][A-Za-z0-9]*\})$/;

export type HarnessHookFacts = {
  fileExists: (file: string) => boolean;
  /** What `import(file)` exports as `harnessRequestHook`; `undefined` when absent. */
  hookExport: (file: string) => unknown;
  /** Paths of the module's own OpenAPI fragment. */
  fragmentPaths: (moduleKey: string) => ReadonlySet<string>;
};

export type HarnessHookProblem = { module: string; message: string };

export function validateModuleHarnessHooks(
  modules: readonly HookModule[],
  facts: HarnessHookFacts
): {
  hooks: { module: string; key: string; file: string; paths: string[] }[];
  problems: HarnessHookProblem[];
} {
  const hooks: {
    module: string;
    key: string;
    file: string;
    paths: string[];
  }[] = [];
  const problems: HarnessHookProblem[] = [];
  const seen = new Set<string>();

  for (const module of modules) {
    const directory = moduleDirectory(module.key);
    const testing = `${directory}testing/`;

    for (const hook of module.harnessHooks ?? []) {
      const where = `${module.key}.harnessHooks "${hook.key}"`;
      const fail = (message: string): void => {
        problems.push({ module: module.key, message: `${where} ${message}` });
      };

      if (typeof hook.key !== "string" || !KEY.test(hook.key)) {
        fail("has a key that is not kebab-case.");
        continue;
      }

      if (RESERVED_HARNESS_HOOK_KEYS.includes(hook.key)) {
        fail("uses a key reserved by the harness; central hooks stay central.");
        continue;
      }

      if (seen.has(hook.key)) {
        fail("is declared more than once (keys are unique across modules).");
        continue;
      }

      if (
        typeof hook.reason !== "string" ||
        hook.reason.trim().length < MIN_HARNESS_HOOK_REASON
      ) {
        fail(
          `needs a reason of at least ${MIN_HARNESS_HOOK_REASON} characters.`
        );
        continue;
      }

      if (
        hook.file.includes("..") ||
        hook.file.includes("\\") ||
        !hook.file.startsWith(testing) ||
        !hook.file.endsWith(".ts")
      ) {
        fail(`names a file that is not a .ts file inside ${testing}.`);
        continue;
      }

      if (!facts.fileExists(hook.file)) {
        fail("names a file that does not exist.");
        continue;
      }

      if (typeof facts.hookExport(hook.file) !== "function") {
        fail(
          "names a file that does not export `harnessRequestHook` as a function."
        );
        continue;
      }

      if (
        !Array.isArray(hook.paths) ||
        hook.paths.length === 0 ||
        hook.paths.length > MAX_HOOK_PATHS
      ) {
        fail(`must list between 1 and ${MAX_HOOK_PATHS} paths.`);
        continue;
      }

      const own = facts.fragmentPaths(module.key);
      const badPath = hook.paths.find(
        (path) =>
          !path.startsWith("/api/v1/") ||
          !path
            .slice(1)
            .split("/")
            .every((segment) => SEGMENT.test(segment)) ||
          !own.has(path)
      );

      if (badPath !== undefined) {
        fail(
          `lists path "${badPath}", which is not a literal path of ${module.key}'s own OpenAPI fragment.`
        );
        continue;
      }

      seen.add(hook.key);
      hooks.push({
        module: module.key,
        key: hook.key,
        file: hook.file,
        paths: [...hook.paths]
      });
    }
  }

  return { hooks, problems };
}
