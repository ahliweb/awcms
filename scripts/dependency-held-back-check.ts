/**
 * dependency-held-back-check.ts — `bun run deps:held-back:check` (Issues #1367,
 * #2276).
 *
 * OFFLINE gate (part of `bun run check`; no network, unlike the weekly
 * `deps:freshness` report) that keeps `package.json` `overrides` and the
 * held-back register (`dependency-held-back.ts`) saying the same thing about
 * transitive packages:
 *
 * 1. Every `overrides` entry that pins an EXACT version (`0.5.2`) must have a
 *    register entry with `transitive: true` and the same `heldVersion`. An exact
 *    pin is a deliberate hold; without an entry it has no reason, owner or
 *    release condition and nobody notices when it stops being needed.
 * 2. Every `transitive` register entry must have a matching exact `overrides`
 *    pin AND `bun.lock` must resolve that package to the held version —
 *    otherwise the register claims a hold the install does not honour.
 * 3. A transitive entry must record a `releaseCondition`.
 * 4. No other package may be installed BELOW what one of its users asks for.
 *    Only an override does that: Bun replaces every request with it. The floor
 *    `"devalue": "^5.9.4"` kept devalue 5 after Astro had moved on to `^6.0.4`,
 *    and nothing reported it. With a version condition on the key,
 *    `"devalue@<5.9.4": "^5.9.4"`, only the requests that are too old change.
 *    Not judged: peer dependencies, and requests that are no version range
 *    (alias, tag, git, URL).
 *
 * Whether a NEWER release exists is the online report's job
 * (`deps:freshness`), not this gate's.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { HELD_BACK, type HeldBackEntry } from "./dependency-held-back";

const EXACT_VERSION =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isExactVersion(spec: string): boolean {
  return EXACT_VERSION.test(spec);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The version `bun.lock` resolves a package to at the top level of its
 * `packages` map (4-space-indented key), or `null` when it is absent.
 */
export function resolvedVersionFromLock(
  lockText: string,
  packageName: string
): string | null {
  const name = escapeRegExp(packageName);
  const pattern = new RegExp(`^ {4}"${name}": \\["${name}@([^"]+)"`, "m");

  return pattern.exec(lockText)?.[1] ?? null;
}

type Requests = Partial<
  Record<
    "dependencies" | "devDependencies" | "optionalDependencies",
    Record<string, string>
  >
>;

/** `installed` is lower than everything `range` accepts: 5.9.4 for `^6.0.4`. */
function isBelow(installed: string, range: string): boolean {
  return (
    !Bun.semver.satisfies(installed, range) &&
    range
      .split("||")
      .every(
        (part) => Bun.semver.order(installed, part.replace(/^\D+/, "")) < 0
      )
  );
}

/** Every request in `bun.lock` that got a version lower than it accepts. */
function requestsHeldBack(lockText: string) {
  const { workspaces = {}, packages } = Bun.JSONC.parse(lockText) as {
    workspaces?: Record<string, Requests>;
    packages: Record<string, unknown[]>;
  };
  // The nearest copy wins, as in node_modules: "a/b/name", "a/name", then "name".
  const versionFor = (parents: string[], name: string): string => {
    const copy = packages[[...parents, name].join("/")];

    return copy || parents.length === 0
      ? String(copy?.[0]).replace(/^.+@/, "")
      : versionFor(parents.slice(0, -1), name);
  };
  const users = [
    ...Object.values(workspaces).map((own) => ({
      user: "package.json",
      parents: [],
      own
    })),
    ...Object.entries(packages).map(([key, entry]) => ({
      user: String(entry[0]),
      parents: key.match(/(?:@[^/]+\/)?[^/]+/g) ?? [],
      own: entry.find((part) => typeof part === "object") as
        Requests | undefined
    }))
  ];

  return users.flatMap(({ user, parents, own }) =>
    Object.entries({
      ...own?.devDependencies,
      ...own?.optionalDependencies,
      ...own?.dependencies
    })
      .map(([name, range]) => ({
        name,
        installed: versionFor(parents, name),
        user,
        range
      }))
      .filter(
        ({ installed, range }) =>
          isExactVersion(installed) && isBelow(installed, range)
      )
  );
}

function floorAdvice(name: string): string {
  return `a security floor belongs on the unsafe versions only: "${name}@<1.2.3": "^1.2.3", where 1.2.3 is the first safe one`;
}

export function checkTransitiveHolds(input: {
  entries: readonly HeldBackEntry[];
  overrides: Record<string, string>;
  lockText: string;
}): string[] {
  const problems: string[] = [];
  const transitive = input.entries.filter((entry) => entry.transitive);

  for (const [name, spec] of Object.entries(input.overrides)) {
    if (!isExactVersion(spec)) {
      continue;
    }

    const entry = transitive.find(
      (candidate) => candidate.packageName === name
    );

    if (!entry) {
      problems.push(
        `overrides pins ${name} to exactly ${spec} but scripts/dependency-held-back.ts has no \`transitive: true\` entry for it — register the hold (reason, release condition, owner, review date). If it is not a hold: ${floorAdvice(name)}`
      );
    } else if (entry.heldVersion !== spec) {
      problems.push(
        `${name}: overrides pins ${spec} but the register holds ${entry.heldVersion} — they must be the same version`
      );
    }
  }

  for (const { name, installed, user, range } of requestsHeldBack(
    input.lockText
  )) {
    const registered = transitive.some(
      (entry) => entry.packageName === name && entry.heldVersion === installed
    );

    if (!registered) {
      problems.push(
        `${name}: bun.lock installs ${installed} but ${user} asks for ${range} — an override holds it back. Register the hold if it is on purpose. If it is not: ${floorAdvice(name)}`
      );
    }
  }

  for (const entry of transitive) {
    const name = entry.packageName;
    const spec = input.overrides[name];

    if (spec === undefined) {
      problems.push(
        `${name}: the register has a transitive hold but package.json \`overrides\` has no entry for it — the hold is not enforced; add the pin or remove the entry`
      );
    } else if (spec !== entry.heldVersion) {
      problems.push(
        `${name}: the register holds ${entry.heldVersion} but overrides says ${spec}`
      );
    }

    const resolved = resolvedVersionFromLock(input.lockText, name);

    if (resolved === null) {
      problems.push(
        `${name}: not found in bun.lock — run \`bun install\`, or remove the stale register entry`
      );
    } else if (resolved !== entry.heldVersion) {
      problems.push(
        `${name}: bun.lock resolves ${resolved} but the register holds ${entry.heldVersion} — run \`bun install\` so the lockfile honours the pin`
      );
    }

    if (!entry.releaseCondition || entry.releaseCondition.trim().length < 20) {
      problems.push(
        `${name}: a transitive hold must record a \`releaseCondition\` (what must be true to lift the pin)`
      );
    }
  }

  return problems;
}

function main(): void {
  const root = path.resolve(import.meta.dirname, "..");
  const pkg = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8")
  ) as { overrides?: Record<string, string> };
  const lockText = readFileSync(path.join(root, "bun.lock"), "utf8");
  const problems = checkTransitiveHolds({
    entries: HELD_BACK,
    overrides: pkg.overrides ?? {},
    lockText
  });

  if (problems.length > 0) {
    console.error("deps:held-back:check FAILED");

    for (const problem of problems) {
      console.error(`- ${problem}`);
    }

    process.exit(1);
  }

  console.log(
    `deps:held-back:check OK (${HELD_BACK.filter((e) => e.transitive).length} transitive hold(s) match overrides and bun.lock)`
  );
}

if (import.meta.main) {
  main();
}
