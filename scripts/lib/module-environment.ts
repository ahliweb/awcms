/**
 * `ModuleDescriptor.environment` (module contract 4.15.0, Issue #1466, epic
 * #1356): a module states its own environment variables instead of editing four
 * central files (`validate-env.ts` RULES, `.env.example`,
 * `COMPUTED_ENV_READS`, `JOB_SCOPED`).
 *
 * Pure: every fact it needs about the central lists, the code and the
 * filesystem is injected, so a test can plant a bad declaration. The readers
 * (`validate-env.ts`, `env-contract-coverage-check.ts`, `jobs-env-allowlist.ts`)
 * merge the valid parts; `validateModuleEnvironment` is what makes a bad one
 * fail `config:env:coverage:check` and `jobs:env-allowlist:check`.
 *
 * ## The central ceiling (owner decision K10)
 *
 * A descriptor may only ADD an expectation or NARROW a distribution. It can
 * never touch a central entry or the lists that stay central:
 *
 * - `rules`: a NEW variable only (a name a central rule already owns is
 *   refused, so a module cannot relax or re-type a central rule), never
 *   `required` (a module cannot make a deployment fail to boot on its own say
 *   so), and the module's own code must read the name.
 * - `exampleFragment`: documentation only; a name the module's code reads and
 *   `.env.example` does not already carry; a secret-looking name may appear only
 *   as a commented placeholder, never an assignment.
 * - `computedReads`: a file inside the module's own directory that really
 *   contains the name and matches the stated code shape.
 * - `jobScoped`: may only NARROW a secret the module's own code reads to named
 *   scripts that exist. It cannot scope a name central lists already classify
 *   (`JOB_SCOPED`, `WEB_ONLY`, `TOOLING_ONLY`, `GLOBAL_SECRETS`). The global
 *   forbidden list and the dedicated-role job class are not reachable from here.
 */
import type {
  ModuleDescriptor,
  ModuleEnvironmentRule
} from "../../src/modules/_shared/module-contract";
import { stripComments } from "./source-text";

type EnvModule = Pick<ModuleDescriptor, "key" | "environment">;

export type EnvironmentCeiling = {
  centralRuleNames: ReadonlySet<string>;
  centralScopedNames: ReadonlySet<string>;
  webOnlyNames: ReadonlySet<string>;
  toolingOnlyNames: ReadonlySet<string>;
  globalSecretNames: ReadonlySet<string>;
  centralComputed: readonly { name: string; file: string }[];
  envExampleNames: ReadonlySet<string>;
  /** name -> files that read it (computed reads included). */
  reads: ReadonlyMap<string, readonly string[]>;
  packageScripts: Readonly<Record<string, string>>;
  /** Raw file text, or null when the file does not exist. */
  readSource: (file: string) => string | null;
  secretNamePattern: RegExp;
};

const NAME = /^[A-Z][A-Z0-9_]*$/;
const RULE_TYPES = [
  "string",
  "int",
  "bool",
  "url-postgres",
  "url-http",
  "enum"
] as const;

/** `src/modules/<kebab-key>/` — the directory a module owns. */
export function moduleDirectory(key: string): string {
  return `src/modules/${key.replaceAll("_", "-")}/`;
}

/** Declared rules, in registry order, with `required: false` made explicit. */
export function descriptorEnvironmentRules(
  modules: readonly EnvModule[]
): (ModuleEnvironmentRule & { required: false })[] {
  return modules.flatMap((module) =>
    (module.environment?.rules ?? []).map((rule) => ({
      ...rule,
      required: false as const
    }))
  );
}

/** Names an `.env.example`-style fragment documents. */
export function fragmentNames(fragment: string): string[] {
  const names: string[] = [];

  for (const line of fragment.split("\n")) {
    const match = line.match(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/);
    if (match) names.push(match[1]!);
  }

  return names;
}

export function validateModuleEnvironment(
  modules: readonly EnvModule[],
  ceiling: EnvironmentCeiling
): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const claim = (kind: string, name: string, owner: string): boolean => {
    const id = `${kind}:${name}`;
    const first = seen.get(id);

    if (first !== undefined) {
      problems.push(
        `${owner}: ${name} is already declared as ${kind} by ${first}.`
      );
      return false;
    }

    seen.set(id, owner);
    return true;
  };

  for (const module of modules) {
    const environment = module.environment;

    if (environment === undefined) continue;

    const dir = moduleDirectory(module.key);
    const ownReads = (name: string): boolean =>
      (ceiling.reads.get(name) ?? []).some((file) => file.startsWith(dir));

    for (const rule of environment.rules ?? []) {
      const where = `${module.key}.environment.rules ${rule.name}`;

      if (!NAME.test(rule.name)) {
        problems.push(`${where}: not an environment variable name.`);
        continue;
      }
      if ("required" in rule) {
        problems.push(
          `${where}: a module cannot declare a variable required; only the ` +
            "central RULES can make a deployment fail to boot."
        );
      }
      if (!(RULE_TYPES as readonly string[]).includes(rule.type)) {
        problems.push(`${where}: unknown type "${String(rule.type)}".`);
        continue;
      }
      if (rule.type === "enum" && (rule.values ?? []).length === 0) {
        problems.push(`${where}: an enum rule needs values.`);
      }
      if (
        rule.min !== undefined &&
        (rule.type !== "int" || !Number.isInteger(rule.min))
      ) {
        problems.push(
          `${where}: min applies to int rules and must be integer.`
        );
      }
      if (ceiling.centralRuleNames.has(rule.name)) {
        problems.push(
          `${where}: a central rule already owns this name; a descriptor ` +
            "cannot relax or re-type it."
        );
        continue;
      }
      if (!ownReads(rule.name)) {
        problems.push(
          `${where}: no file under ${dir} reads this variable, so the rule ` +
            "names nothing."
        );
      }
      claim("rule", rule.name, module.key);
    }

    const fragment = environment.exampleFragment;

    if (fragment !== undefined) {
      const where = `${module.key}.environment.exampleFragment`;

      for (const line of fragment.split("\n")) {
        const trimmed = line.trim();

        if (
          trimmed !== "" &&
          !trimmed.startsWith("#") &&
          !/^[A-Z][A-Z0-9_]*=/.test(trimmed)
        ) {
          problems.push(`${where}: unreadable line "${trimmed}".`);
        }

        const assigned = line.match(/^\s*([A-Z][A-Z0-9_]*)=/);

        if (assigned && ceiling.secretNamePattern.test(assigned[1]!)) {
          problems.push(
            `${where}: ${assigned[1]} looks like a secret and is assigned; ` +
              "write it as a commented placeholder (`# NAME=`)."
          );
        }
      }

      for (const name of fragmentNames(fragment)) {
        if (ceiling.envExampleNames.has(name)) {
          problems.push(
            `${where}: ${name} is already in .env.example. Keep it in one place.`
          );
          continue;
        }
        if (!ownReads(name)) {
          problems.push(
            `${where}: no file under ${dir} reads ${name}, so the fragment ` +
              "documents a variable that does not exist."
          );
        }
        claim("example", name, module.key);
      }
    }

    for (const read of environment.computedReads ?? []) {
      const where = `${module.key}.environment.computedReads ${read.name}`;

      if (!NAME.test(read.name)) {
        problems.push(`${where}: not an environment variable name.`);
        continue;
      }
      if (!read.file.startsWith(dir)) {
        problems.push(
          `${where}: ${read.file} is outside the module's own directory (${dir}).`
        );
        continue;
      }
      if (
        ceiling.centralComputed.some(
          (entry) => entry.name === read.name && entry.file === read.file
        )
      ) {
        problems.push(`${where}: already a central computed read.`);
        continue;
      }
      if (typeof read.reason !== "string" || read.reason.trim().length < 10) {
        problems.push(`${where}: needs a reason.`);
      }

      const raw = ceiling.readSource(read.file);

      if (raw === null) {
        problems.push(`${where}: ${read.file} does not exist.`);
        continue;
      }

      const code = stripComments(raw);
      let needle: RegExp | null = null;

      try {
        needle = new RegExp(read.needle);
      } catch {
        problems.push(`${where}: needle is not a valid pattern.`);
        continue;
      }

      if (
        !code.includes(`"${read.name}"`) &&
        !code.includes(`'${read.name}'`)
      ) {
        problems.push(
          `${where}: ${read.file} no longer contains the literal "${read.name}".`
        );
      } else if (!needle.test(code)) {
        problems.push(
          `${where}: the code shape no longer matches in ${read.file}.`
        );
      }
      claim("computed", read.name, module.key);
    }

    for (const secret of environment.jobScoped ?? []) {
      const where = `${module.key}.environment.jobScoped ${secret.name}`;

      if (!NAME.test(secret.name)) {
        problems.push(`${where}: not an environment variable name.`);
        continue;
      }

      const classified = ceiling.centralScopedNames.has(secret.name)
        ? "JOB_SCOPED"
        : ceiling.webOnlyNames.has(secret.name)
          ? "WEB_ONLY"
          : ceiling.toolingOnlyNames.has(secret.name)
            ? "TOOLING_ONLY"
            : ceiling.globalSecretNames.has(secret.name)
              ? "GLOBAL_SECRETS"
              : null;

      if (classified !== null) {
        problems.push(
          `${where}: the central ${classified} list already classifies this ` +
            "name; a descriptor can only narrow a name no central list owns."
        );
        continue;
      }
      if (!ownReads(secret.name)) {
        problems.push(
          `${where}: no file under ${dir} reads this variable; a module can ` +
            "only scope a secret its own code reads."
        );
      }
      if (secret.reason.trim().length < 20 || secret.jobs.length === 0) {
        problems.push(`${where}: needs a reason and at least one job.`);
      }

      const targets = new Set<string>();

      for (const job of secret.jobs) {
        if (targets.has(job.target)) {
          problems.push(`${where}: ${job.target} listed twice.`);
        }
        targets.add(job.target);

        if (!(job.target in ceiling.packageScripts)) {
          problems.push(
            `${where}: ${job.target} is not a package.json script.`
          );
        }
        if (job.reason.trim().length < 10) {
          problems.push(`${where}: ${job.target} has no reason.`);
        }
      }
      claim("job-scoped", secret.name, module.key);
    }
  }

  return problems;
}

/** A module descriptor file: `src/modules/<dir>/module.ts`. */
export function isDescriptorFile(file: string): boolean {
  return /^src\/modules\/[^/]+\/module\.ts$/.test(file);
}

/**
 * Remove the `environment: { ... }` declaration block from a descriptor file's
 * source (comments already stripped), so the NAMES it states as data are not
 * mistaken for reads. Every job that imports `src/modules` reaches every
 * descriptor file, so without this a declared secret name would make every such
 * job look like a reader of it (`tests/jobs-env-scoped-reach.test.ts`). The
 * block is cut by balanced braces, skipping string literals; anything the module
 * reads OUTSIDE the block (a real `process.env.X`) still counts.
 */
export function stripEnvironmentDeclaration(source: string): string {
  const start = source.search(/\benvironment\s*:\s*\{/);

  if (start === -1) return source;

  let depth = 0;
  let quote: string | null = null;

  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    const char = source[i]!;

    if (quote !== null) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return (
          source.slice(0, start) +
          stripEnvironmentDeclaration(source.slice(i + 1))
        );
      }
    }
  }

  return source;
}
