/**
 * The query parameters in the contract are the ones the routes read (Issue
 * #2303).
 *
 * A client that follows the contract sends the names listed there. A name the
 * route does not read is ignored without an error, and a name that stands only in
 * the route cannot be found. Five operations had drifted apart that way.
 *
 * Compared per path, by the names in `searchParams.get("...")`:
 *
 * - every name the route file reads is in the contract;
 * - every name in the contract is read by the route file, unless the file hands
 *   its address to another function. What that function reads is not followed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

import {
  routesDir,
  routeTemplate,
  walkTs
} from "../scripts/lib/route-handler-graph";
import { stripComments } from "../scripts/lib/source-text";

type Parameter = { $ref?: string; name: string; in: string };
type Operation = { parameters?: Parameter[] };
type PathItem = Operation &
  Partial<Record<"get" | "post" | "put" | "patch" | "delete", Operation>>;
type Contract = {
  paths: Record<string, PathItem>;
  components: { parameters: Record<string, Parameter> };
};

// Read here and not in the test: on a busy machine this alone takes seconds.
const contract = parse(
  readFileSync("openapi/awcms-public-api.openapi.yaml", "utf8")
) as Contract;

const READ = /\bsearchParams\s*\.\s*(?:get|getAll|has)\(\s*"([^"]+)"\s*\)/g;

/** The names a route file reads, and whether it hands its address on. */
function readParameters(source: string): {
  names: Set<string>;
  handsOn: boolean;
} {
  const code = stripComments(source);
  const rest = code
    .replace(READ, "")
    // The address as the handler receives it: `({ request, url })`.
    .replace(/\(\{[^{}]*\}\)/g, "");

  return {
    names: new Set([...code.matchAll(READ)].map((match) => match[1]!)),
    handsOn: /\bsearchParams\b|[(,]\s*url\s*[,)]/.test(rest)
  };
}

function differences(documented: Set<string>, source: string): string[] {
  const { names, handsOn } = readParameters(source);

  return [
    ...[...names]
      .filter((name) => !documented.has(name))
      .map((name) => `reads "${name}", which the contract does not list`),
    ...(handsOn ? [] : [...documented])
      .filter((name) => !names.has(name))
      .map((name) => `does not read "${name}", which the contract lists`)
  ];
}

describe("the comparison itself", () => {
  const handler = (body: string) =>
    `export const GET = async ({ request, url }) => { ${body} };`;

  test("finds a name on one side only", () => {
    expect(
      differences(
        new Set(["resourceType"]),
        handler(`const type = url.searchParams.get("type");`)
      )
    ).toEqual([
      'reads "type", which the contract does not list',
      'does not read "resourceType", which the contract lists'
    ]);
  });

  test("does not take a comment for code", () => {
    expect(
      differences(new Set(), handler(`// url.searchParams.get("type")`))
    ).toEqual([]);
  });

  test.each([
    `readFilters(url.searchParams);`,
    `readFilters(url);`,
    `for (const key of KEYS) url.searchParams.get(key);`
  ])("does not guess what is read here: %s", (body) => {
    expect(differences(new Set(["status"]), handler(body))).toEqual([]);
  });
});

describe("the contract", () => {
  test("lists the query parameters that the routes read", () => {
    const files = new Map(
      walkTs(routesDir()).map((file) => [routeTemplate(file), file])
    );
    const found: string[] = [];
    let comparedBothWays = 0;

    for (const [path, item] of Object.entries(contract.paths)) {
      const source = readFileSync(files.get(path)!, "utf8");
      const documented = new Set(
        [item, item.get, item.post, item.put, item.patch, item.delete]
          .flatMap((part) => part?.parameters ?? [])
          .map((parameter) =>
            parameter.$ref
              ? contract.components.parameters[
                  parameter.$ref.split("/").at(-1)!
                ]!
              : parameter
          )
          .filter((parameter) => parameter.in === "query")
          .map((parameter) => parameter.name)
      );

      if (!readParameters(source).handsOn) comparedBothWays += 1;

      found.push(
        ...differences(documented, source).map((text) => `${path} ${text}`)
      );
    }

    expect(found).toEqual([]);
    // 562 of 608 paths when this was written. Far fewer would mean that the
    // comparison no longer looks at most of the contract.
    expect(comparedBothWays).toBeGreaterThan(500);
  });
});
