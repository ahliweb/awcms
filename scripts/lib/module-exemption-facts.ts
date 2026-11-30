/**
 * Real-filesystem facts for `validateModuleExemptions` (Issue #1467): which
 * source files a module owns, and whether a file exists. Kept apart from the
 * pure validator (tests inject their own) and from the three gates (so none of
 * them imports another's constants).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { moduleDirectory } from "./module-environment";

const SOURCE_EXTENSIONS = [".ts", ".astro", ".sql"];
const cache = new Map<string, string>();

function ownText(moduleKey: string): string {
  const cached = cache.get(moduleKey);

  if (cached !== undefined) return cached;

  const root = moduleDirectory(moduleKey);
  const parts: string[] = [];

  const walk = (directory: string): void => {
    if (!existsSync(directory)) return;

    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);

      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))) {
        parts.push(readFileSync(path, "utf8"));
      }
    }
  };

  walk(root);

  const text = parts.join("\n");

  cache.set(moduleKey, text);

  return text;
}

/** Does any source file under the module's own directory mention `table`? */
export function moduleMentionsTable(moduleKey: string, table: string): boolean {
  // Whole identifier only: `awcms_crm_lead` must not match `awcms_crm_leads`.
  return new RegExp(`(?<![a-z0-9_])${table}(?![a-z0-9_])`).test(
    ownText(moduleKey)
  );
}

export function fileExists(file: string): boolean {
  return existsSync(file) && statSync(file).isFile();
}
