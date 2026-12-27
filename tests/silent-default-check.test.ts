/**
 * `api:silent-defaults:check` (Issue #2396): the scan and the ledger behind it.
 * The routes here are invented; the shapes are those of `src/pages/api`.
 */
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import path from "node:path";

import {
  compareWithLedger,
  LEDGER,
  sizeOf,
  type Ledger
} from "../scripts/silent-default-check";
import {
  PROVIDER_WEBHOOKS,
  readSources,
  scanSilentDefaults,
  type ScanResult
} from "../scripts/lib/silent-default-scan";

// Every scan starts the compiler.
setDefaultTimeout(60_000);

const ANSWERS: [string, string] = [
  "src/modules/_shared/api-response.ts",
  `export function ok(data) { return new Response("{}", { status: 200 }); }
   export function fail(status) { return new Response("{}", { status }); }`
];

const ROUTE = "src/pages/api/v1/things/[id].ts";

/** Scans one route whose handler holds `body`, and returns its silent fields. */
async function silentFields(
  body: string,
  more: Record<string, string> = {}
): Promise<string[]> {
  const route = `
    import { readJsonBody } from "../../../../lib/security/request-body-limit";
    import { fail, ok } from "../../../../modules/_shared/api-response";
    import { check } from "../../../../modules/things/check";

    export const POST = async ({ request }) => {
      const read = await readJsonBody(request);
      const body = read.value ?? {};
      ${body}
    };
  `;
  const { silent } = await scanSilentDefaults(
    new Map([[ROUTE, route], ANSWERS, ...Object.entries(more)])
  );
  return silent.map(({ field }) => field).sort();
}

const CHECK = "src/modules/things/check.ts";

describe("a silent default is found", () => {
  test.each([
    [`const x = typeof body.x === "string" ? body.x : null; return ok({ x });`],
    [`const x = body.x === true; return ok({ x });`],
    [`const x = body.x !== false; return ok({ x });`],
    [`const x = Array.isArray(body.x) ? body.x : []; return ok({ x });`],
    [`const x = Number(body.x) || 50; return ok({ x });`],
    [`const { x } = body; return ok({ x: typeof x === "number" ? x : 1 });`],
    [
      `if (typeof body.x === "string" && body.x.length > 9) return fail(400, "A", "x is too long.");
       return ok({});`
    ]
  ])("%s", async (code) => {
    expect(await silentFields(code)).toEqual(["x"]);
  });

  test("in a validator of another file", async () => {
    expect(
      await silentFields(
        `const result = check(body);
         if (!result.valid) return fail(400, "A", "Wrong.", {}, result.errors);
         return ok(result.value);`,
        {
          [CHECK]: `
            const text = (value: unknown) => typeof value === "string" ? value : null;
            export function check(raw: unknown) {
              const errors: string[] = [];
              const name = text(raw.name);
              if (!name) errors.push("name is required.");
              const items = Array.isArray(raw.items) ? raw.items : null;
              if (!items) errors.push("items is required.");
              return errors.length > 0
                ? { valid: false, errors }
                : { valid: true, value: { name, note: text(raw.note),
                    items: items.map((one) => ({ hidden: one.hidden === true })) } };
            }`
        }
      )
    ).toEqual(["items[].hidden", "note"]);
  });

  test("in a field with the name of an array method", async () => {
    expect(
      await silentFields(
        `return ok({ filter: typeof body.filter === "object" ? body.filter : {} });`
      )
    ).toEqual(["filter"]);
  });
});

describe("a refusal is recognized", () => {
  test.each([
    [
      `if (typeof body.x !== "string") return fail(400, "A", "x must be a string.");
       return ok({ x: body.x });`
    ],
    [
      `if (body.x !== undefined && typeof body.x !== "string") return new Response("{}", { status: 400 });
       return ok({ x: typeof body.x === "string" ? body.x : null });`
    ],
    [
      `const x = typeof body.x === "string" ? body.x : "";
       if (x === "") return fail(400, "A", "x is required.");
       return ok({ x });`
    ],
    [
      `const x = typeof body.x === "number" ? body.x : NaN;
       if (!Number.isInteger(x)) return fail(400, "A", "x must be an integer.");
       return ok({ x });`
    ],
    [
      `const errors = typeof body.x === "string" ? [] : ["x"];
       return errors.length > 0 ? ok({ valid: false, errors }) : ok({ valid: true, errors: [] });`
    ],
    [
      `try { if (typeof body.x !== "string") throw new WrongInput("x"); }
       catch (error) { if (error instanceof WrongInput) return fail(400, "A", "x"); throw error; }
       return ok({});`
    ]
  ])("%s", async (code) => {
    expect(await silentFields(code)).toEqual([]);
  });

  test("a refusal for another reason does not count", async () => {
    expect(
      await silentFields(
        `if (!request.headers.get("idempotency-key")) return fail(400, "A", "A key is required.");
         if (typeof body.name !== "string") return fail(400, "A", "name is required.");
         return ok({ note: typeof body.note === "string" ? body.note : null });`
      )
    ).toEqual(["note"]);
  });
});

/** Scans whole files, named by their path below `src/pages/api/v1/things/`. */
const scanRoutes = (files: Record<string, string>) =>
  scanSilentDefaults(
    new Map([
      ANSWERS,
      ...Object.entries(files).map(([name, text]): [string, string] => [
        `src/pages/api/v1/things/${name}`,
        text
      ])
    ])
  );

const HANDLER = `async ({ request }) => {
  const { value } = await readJsonBody(request);
  return ok({ x: value.x === true });
}`;

describe("a route that the scan cannot follow is reported, not passed over", () => {
  test("a reader it does not know", async () => {
    const { blind, routesWithBody } = await scanRoutes({
      "[id].ts": `export const PUT = async ({ request }) => {
        const { x } = await readStrangeBody(request);
        return ok({ x: typeof x === "string" ? x : null });
      };`
    });

    expect(blind).toEqual(["PUT /api/v1/things/{id}"]);
    expect(routesWithBody).toEqual([]);
  });

  test.each([
    `export const { POST } = routes(${HANDLER});`,
    `export let POST = ${HANDLER};`,
    `export * from "./elsewhere";`,
    `const handlers = { POST: ${HANDLER} };
     export const { POST, PUT: other } = handlers;`,
    `export const POST = wrapped(${HANDLER});`,
    `import { made } from "a-package";
     export { made as POST };`
  ])("a handler it cannot find: %s", async (text) => {
    const { blind, silent } = await scanRoutes({ "a.ts": text });

    expect(silent).toEqual([]);
    expect(blind).toContain("POST /api/v1/things/a");
  });

  test.each([
    `export const POST = ${HANDLER};`,
    `export async function POST({ request }) {
       const { value } = await readJsonBody(request);
       return ok({ x: value.x === true });
     }`,
    `const POST = ${HANDLER};
     export { POST };`
  ])("a handler it finds: %s", async (text) => {
    const { blind, silent } = await scanRoutes({ "a.ts": text });

    expect(silent.map(({ field }) => field)).toEqual(["x"]);
    expect(blind).toEqual([]);
  });

  test("a handler that reads no body is counted, so that the number is printed", async () => {
    const { blind, withoutBody } = await scanRoutes({
      "a.ts": `export const DELETE = async ({ params }) => ok({ id: params.id });`
    });

    expect(blind).toEqual([]);
    expect(withoutBody).toEqual(["DELETE /api/v1/things/a"]);
  });
});

test("only the named webhooks of a provider are left out", async () => {
  const { silent } = await scanRoutes({
    "webhook.ts": `export const POST = ${HANDLER};`,
    "webhooks/[token].ts": `export const POST = ${HANDLER};`
  });

  expect(silent.map(({ route }) => route)).toEqual([
    "POST /api/v1/things/webhook",
    "POST /api/v1/things/webhooks/{token}"
  ]);
});

test("another function with the name of an answer is not one", async () => {
  const { silent } = await scanRoutes({
    "a.ts": `import { fail } from "../../../../modules/things/log";
      import { ok } from "../../../../modules/_shared/api-response";
      export const POST = async ({ request }) => {
        const { value } = await readJsonBody(request);
        if (typeof value.x !== "string") fail("x");
        return ok({});
      };`
  });
  expect(silent.map(({ field }) => field)).toEqual(["x"]);
});

test("what one route puts in a list of a module is gone for the next", async () => {
  const { silent } = await scanSilentDefaults(
    new Map([
      ANSWERS,
      ["src/modules/things/seen.ts", `export const seen = [];`],
      [
        "src/pages/api/v1/a.ts",
        `import { seen } from "../../../modules/things/seen";
         export const POST = async ({ request }) => {
           await readJsonBody(request);
           seen.push("a");
           return new Response("{}");
         };`
      ],
      [
        "src/pages/api/v1/b.ts",
        `import { seen } from "../../../modules/things/seen";
         import { fail, ok } from "../../../modules/_shared/api-response";
         export const POST = async ({ request }) => {
           const { value } = await readJsonBody(request);
           if (seen.length > 0) return fail(409, "A", "Seen.");
           return ok({ x: value.x === true });
         };`
      ]
    ])
  );

  expect(silent.map(({ route }) => route)).toEqual(["POST /api/v1/b"]);
});

describe("the ledger", () => {
  const one = { route: "POST /a", field: "x", at: "src/a.ts:1" };
  const EMPTY: Ledger = {
    silentDefaults: {},
    notReplaced: [],
    notFollowed: {}
  };
  const LISTED: Ledger = { ...EMPTY, silentDefaults: { "POST /a": ["x"] } };
  const compare = (
    ledger: Ledger,
    silent: ScanResult["silent"] = [],
    blind: string[] = []
  ) => compareWithLedger({ silent, blind }, ledger);

  test("agrees with a tree that holds the same", () => {
    expect(compare(EMPTY)).toEqual([]);
    expect(compare(LISTED, [one])).toEqual([]);
  });

  test("a new silent default fails, and the message names it", () => {
    const [problem, ...others] = compare(EMPTY, [one]);

    expect(others).toEqual([]);
    expect(problem).toContain('POST /a: a wrong value in "x"');
    expect(problem).toContain("src/a.ts:1");
  });

  test("the same field of another route is new", () => {
    expect(compare(LISTED, [one, { ...one, route: "PUT /a" }])).toHaveLength(1);
  });

  test("a line that is no longer true fails", () => {
    expect(compare(LISTED)).toHaveLength(1);
    expect(
      compare({
        ...EMPTY,
        notReplaced: [{ routes: ["POST /a"], fields: ["x"] }]
      })
    ).toHaveLength(1);
  });

  test("a field that is listed twice fails", () => {
    expect(
      compare(
        { ...LISTED, notReplaced: [{ routes: ["POST /a"], fields: ["x"] }] },
        [one]
      )
    ).toHaveLength(1);
  });

  test("a body that cannot be followed needs a line, and the line a body", () => {
    const listed: Ledger = {
      ...EMPTY,
      notFollowed: { "POST /b": "A schema." }
    };

    expect(compare(EMPTY, [], ["POST /b"])).toHaveLength(1);
    expect(compare(listed, [], ["POST /b"])).toEqual([]);
    expect(compare(listed)).toHaveLength(1);
  });
});

describe("the repository", () => {
  let scan: ScanResult;

  beforeAll(async () => {
    scan = await scanSilentDefaults(
      readSources(path.resolve(import.meta.dir, ".."))
    );
  }, 120_000);

  test("agrees with its ledger", () => {
    expect(compareWithLedger(scan, LEDGER)).toEqual([]);
  });

  test("is really read", () => {
    expect(scan.routesWithBody.length).toBeGreaterThan(300);
    expect(scan.testedFields).toBeGreaterThan(1500);
  });

  test("the ledger does not grow", () => {
    // Lower a number together with its list. None of them goes up. A line that
    // is swapped for another leaves the number as it is: only a review sees it.
    expect(sizeOf(LEDGER)).toEqual({
      silentDefaults: 146,
      notReplaced: 26,
      notFollowed: 7
    });
    // A route lands here when the scan finds no reader of its body. Before the
    // number goes up, look whether the new route really reads none.
    expect(scan.withoutBody).toHaveLength(108);
  });

  test("every provider webhook that is left out exists", () => {
    const sources = readSources(path.resolve(import.meta.dir, ".."));

    expect(PROVIDER_WEBHOOKS.filter((file) => !sources.has(file))).toEqual([]);
    expect(PROVIDER_WEBHOOKS).toHaveLength(4);
  });

  test("the access policy routes have no silent default left", () => {
    expect(
      Object.keys(LEDGER.silentDefaults).filter((route) =>
        route.includes("/access/policies")
      )
    ).toEqual([]);
  });
});
