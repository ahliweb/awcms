/**
 * Registry order declared on the descriptor (`ModuleDescriptor.registerAfter`,
 * module contract 4.14.0, Issue #1465, epic #1356).
 *
 * `src/modules/index.ts` used to place every module by POSITION in one array, so
 * a sync that appended an upstream module and a domain module that appended its
 * own both edited the last line. A module may now name the module it follows
 * instead, and its position in the source array stops mattering.
 *
 * Pure and NON-THROWING, because `index.ts` is pure data and module load never
 * validates (see its header): an unresolvable declaration is appended at the end
 * in input order and `validateRegisterAfter` — run by `modules:dag:check` and a
 * test — reports it. A registry that declares nothing is returned unchanged.
 *
 * Semantics: a module without `registerAfter` keeps its input position relative
 * to the other such modules. A module WITH one is placed immediately after its
 * anchor's block — the anchor followed by every module that (transitively)
 * follows it, in input order. The anchor may itself be anchored.
 */
import type { ModuleDescriptor } from "./module-contract";

type Orderable = Pick<ModuleDescriptor, "key" | "registerAfter">;

function followsAnchor<T extends Orderable>(
  module: T,
  anchorKey: string,
  byKey: ReadonlyMap<string, T>
): boolean {
  const seen = new Set<string>();
  let current: string | undefined = module.registerAfter;

  while (current !== undefined && !seen.has(current)) {
    if (current === anchorKey) return true;
    seen.add(current);
    current = byKey.get(current)?.registerAfter;
  }

  return false;
}

export function orderByRegisterAfter<T extends Orderable>(
  input: readonly T[]
): T[] {
  const byKey = new Map(input.map((module) => [module.key, module]));
  const result = input.filter((module) => module.registerAfter === undefined);
  let pending = input.filter((module) => module.registerAfter !== undefined);

  while (pending.length > 0) {
    const stillPending: T[] = [];

    for (const module of pending) {
      const anchorKey = module.registerAfter as string;
      const anchorIndex = result.findIndex((entry) => entry.key === anchorKey);

      if (anchorIndex === -1) {
        stillPending.push(module);
        continue;
      }

      let at = anchorIndex + 1;

      while (
        at < result.length &&
        followsAnchor(result[at] as T, anchorKey, byKey)
      ) {
        at += 1;
      }

      result.splice(at, 0, module);
    }

    if (stillPending.length === pending.length) {
      // Unresolvable (unknown anchor or a cycle): keep them, last, in input
      // order, so nothing is silently dropped. The validator names them.
      result.push(...stillPending);
      break;
    }

    pending = stillPending;
  }

  return result;
}

/** Problems with the declarations; empty means every `registerAfter` resolves. */
export function validateRegisterAfter(input: readonly Orderable[]): string[] {
  const problems: string[] = [];
  const keys = new Set(input.map((module) => module.key));

  for (const module of input) {
    const anchor = module.registerAfter;

    if (anchor === undefined) continue;

    if (typeof anchor !== "string" || anchor.trim() === "") {
      problems.push(`${module.key}.registerAfter is blank.`);
    } else if (anchor === module.key) {
      problems.push(`${module.key}.registerAfter names the module itself.`);
    } else if (!keys.has(anchor)) {
      problems.push(
        `${module.key}.registerAfter names "${anchor}", which is not a ` +
          "registered module."
      );
    }
  }

  const byKey = new Map(input.map((module) => [module.key, module]));

  for (const module of input) {
    if (module.registerAfter === undefined) continue;

    const seen = new Set<string>([module.key]);
    let current: string | undefined = module.registerAfter;

    while (current !== undefined) {
      if (seen.has(current)) {
        if (current === module.key) {
          problems.push(
            `${module.key}.registerAfter closes a cycle (${[...seen].join(
              " -> "
            )} -> ${module.key}).`
          );
        }
        break;
      }

      seen.add(current);
      current = byKey.get(current)?.registerAfter;
    }
  }

  return problems;
}
