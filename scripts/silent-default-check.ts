/**
 * `api:silent-defaults:check` (Issue #2396): a wrong value in a request field is
 * refused, not replaced by the default of that field.
 *
 * The scan in `lib/silent-default-scan.ts` lists the fields for which this is not
 * so. `lib/silent-default-ledger.ts` holds the ones that were there before this
 * gate. The gate fails for a field that is not in the ledger, for a line whose
 * field is refused by now, and for a route whose body the scan cannot follow.
 *
 * `--list` prints every silent default with the line that tests its type.
 *
 * ## How exact it is
 *
 * Measured on 27 December 2026: 1,689 fields with a type test in 355 routes.
 *
 * - **Reported, although nothing is replaced:** the fields in `NOT_REPLACED`.
 *   Every reported field was read by hand for that list.
 * - **Not reported, although it is one:** none in a sample of 40 fields. A silent
 *   default that was put in 196 handlers on purpose was found in 193; the other
 *   three refuse every field that they do not know. The header of the scan names
 *   what it does not look at.
 *
 * The scan reads the code and works out what it would do. It does not run it.
 */
import path from "node:path";

import {
  NOT_FOLLOWED,
  NOT_REPLACED,
  SILENT_DEFAULTS
} from "./lib/silent-default-ledger";
import {
  readSources,
  scanSilentDefaults,
  type ScanResult
} from "./lib/silent-default-scan";

export type Ledger = {
  silentDefaults: Readonly<Record<string, readonly string[]>>;
  notReplaced: readonly {
    routes: readonly string[];
    fields: readonly string[];
  }[];
  notFollowed: Readonly<Record<string, string>>;
};

export const LEDGER: Ledger = {
  silentDefaults: SILENT_DEFAULTS,
  notReplaced: NOT_REPLACED,
  notFollowed: NOT_FOLLOWED
};

/** How many fields or routes each list holds. */
export const sizeOf = (ledger: Ledger): Record<keyof Ledger, number> => ({
  silentDefaults: Object.values(ledger.silentDefaults).flat().length,
  notReplaced: ledger.notReplaced
    .map(({ routes, fields }) => routes.length * fields.length)
    .reduce((sum, one) => sum + one, 0),
  notFollowed: Object.keys(ledger.notFollowed).length
});

const keyOf = (route: string, field: string): string => `${route} ${field}`;

/** What is wrong, one sentence each. Empty when tree and ledger agree. */
export function compareWithLedger(
  scan: Pick<ScanResult, "silent" | "blind">,
  ledger: Ledger
): string[] {
  const listed = [
    ...Object.entries(ledger.silentDefaults).flatMap(([route, fields]) =>
      fields.map((field) => keyOf(route, field))
    ),
    ...ledger.notReplaced.flatMap(({ routes, fields }) =>
      routes.flatMap((route) => fields.map((field) => keyOf(route, field)))
    )
  ];
  const known = new Set(listed);
  const found = new Set(
    scan.silent.map(({ route, field }) => keyOf(route, field))
  );
  const problems: string[] = [];

  for (const { route, field, at } of scan.silent) {
    if (known.has(keyOf(route, field))) continue;
    problems.push(
      `${route}: a wrong value in "${field}" is not refused (${at}). Answer 400 and name the field. A field that is missing keeps its default.`
    );
  }
  for (const one of known) {
    if (found.has(one)) continue;
    problems.push(
      `${one}: this line of the ledger is no longer true. Take it out.`
    );
  }
  if (listed.length !== known.size) {
    problems.push("A field is in the ledger twice.");
  }
  for (const route of scan.blind) {
    if (Object.hasOwn(ledger.notFollowed, route)) continue;
    problems.push(
      `${route}: the scan cannot follow the body of this route. Read it with readJsonBody, or say in NOT_FOLLOWED what checks its fields.`
    );
  }
  for (const route of Object.keys(ledger.notFollowed)) {
    if (scan.blind.includes(route)) continue;
    problems.push(
      `${route}: this line of NOT_FOLLOWED is no longer true. Take it out.`
    );
  }
  return problems;
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const scan = await scanSilentDefaults(readSources(root));

  if (process.argv.includes("--list")) {
    for (const { route, field, at } of scan.silent) {
      console.log(`${route}\t${field}\t${at}`);
    }
  }

  const problems = compareWithLedger(scan, LEDGER);
  if (problems.length > 0) {
    console.error(
      `api:silent-defaults:check: ${problems.length} problem(s)\n` +
        problems.map((one) => `  - ${one}`).join("\n")
    );
    process.exit(1);
  }
  console.log(
    `api:silent-defaults:check: ok (${scan.silent.length} known, ${scan.testedFields} fields with a type test, ${scan.routesWithBody.length} routes followed, ${scan.blind.length} not followed, ${scan.withoutBody.length} that read no body)`
  );
}
