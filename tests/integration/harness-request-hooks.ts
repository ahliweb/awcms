/**
 * The request-hook runner of the integration harness (Issue #1469): central
 * hooks first, then the hooks modules register on their descriptor
 * (`ModuleDescriptor.harnessHooks`). Pure and database-free so it can be tested
 * on its own; `harness.ts` supplies the central hooks and the module hooks.
 *
 * Bounds the runner enforces on every hook (module or central):
 * - only a non-GET request with a plain JSON object body is touched;
 * - a hook sees a read-only request description, never headers/locals/handler;
 * - what a hook returns is merged UNDER the caller's own body fields, so a test's
 *   deliberate field is never overwritten;
 * - a hook is skipped when the test opted out for its key (`hooks: { key: false }`),
 *   and module hooks run only for paths they declared.
 */
import type {
  ModuleHarnessRequest,
  ModuleHarnessRequestHook
} from "../../src/modules/_shared/module-contract";

export type RegisteredHarnessHook = {
  key: string;
  /** `null` = every path (central hooks decide for themselves). */
  paths: readonly string[] | null;
  run: ModuleHarnessRequestHook;
};

export function matchesHookPath(pattern: string, pathname: string): boolean {
  const patternParts = pattern.split("/");
  const pathParts = pathname.split("/");

  return (
    patternParts.length === pathParts.length &&
    patternParts.every((part, index) => {
      const actual = pathParts[index];

      if (actual === undefined) return false;

      return part.startsWith("{") ? actual.length > 0 : part === actual;
    })
  );
}

export async function applyRequestHooks(
  hooks: readonly RegisteredHarnessHook[],
  request: ModuleHarnessRequest,
  body: unknown,
  optOut: Readonly<Record<string, false | undefined>>
): Promise<unknown> {
  if (
    request.method === "GET" ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body)
  ) {
    return body;
  }

  let merged: Record<string, unknown> = body as Record<string, unknown>;

  for (const hook of hooks) {
    if (optOut[hook.key] === false) continue;

    if (
      hook.paths !== null &&
      !hook.paths.some((pattern) => matchesHookPath(pattern, request.pathname))
    ) {
      continue;
    }

    const added = await hook.run(Object.freeze({ ...request }));

    if (added === null) continue;

    if (typeof added !== "object" || Array.isArray(added)) {
      throw new Error(
        `harness hook "${hook.key}" must return an object or null.`
      );
    }

    merged = { ...added, ...merged };
  }

  return merged;
}
