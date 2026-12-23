// @e2e-wave: read
/**
 * A request that fails on the server says so (Issue #2283).
 *
 * Astro looks for a `/500` route when a request throws. The app had none, so
 * the catch-all answered in its place, and every failure reached the client as
 * "the requested resource does not exist".
 *
 * The app under test cannot be made to fail without hurting the other specs.
 * This one starts a second copy of the same build with a database address
 * where nothing listens.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "./support/e2e-read-wave";

const ENTRY = "dist/standalone-entry.mjs";
const NO_DATABASE = "postgres://nobody:nothing@127.0.0.1:1/none";

/** All of them need the database, the last one before its route even runs. */
const REQUESTS = [
  ["GET", "/api/v1/setup/status"],
  ["GET", "/api/v1/offices"],
  ["POST", "/api/v1/auth/login"],
  ["POST", "/api/v1/offices"]
] as const;

let app: Bun.Subprocess | undefined;
let origin = "";
let logFile = "";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));

  return port;
}

async function ask(method: string, path: string) {
  const correlationId = crypto.randomUUID();
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": crypto.randomUUID(),
      authorization: "Bearer nobody",
      "x-correlation-id": correlationId
    },
    ...(method === "POST" && {
      body: JSON.stringify({
        loginIdentifier: "nobody@example.com",
        password: "not-a-password"
      })
    })
  });
  const body = await response.text();
  const code = /"code":"(\w+)"/.exec(body)?.[1] ?? "no code";

  return {
    line: `${method} ${path}: ${response.status} ${code}`,
    status: response.status,
    headers: response.headers,
    body,
    correlationId
  };
}

test.describe("a server that lost its database", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!existsSync(ENTRY), "requires a build (`bun run build`)");

  test.beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    logFile = join(mkdtempSync(join(tmpdir(), "awcms-e2e-")), "server.log");
    app = Bun.spawn([process.execPath, ENTRY], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATABASE_URL: NO_DATABASE,
        SETUP_DATABASE_URL: NO_DATABASE,
        WORKER_DATABASE_URL: NO_DATABASE
      },
      stdout: Bun.file(logFile),
      stderr: "ignore"
    });

    await expect
      .poll(() =>
        fetch(`${origin}/`).then(
          (response) => response.status,
          () => "not up yet"
        )
      )
      .toBe(200);
  });

  test.afterAll(() => app?.kill());

  test("answers 500 for an address that exists", async () => {
    const answers = [];
    for (const [method, path] of REQUESTS) {
      answers.push(await ask(method, path));
    }

    expect(answers.map((answer) => answer.line)).toEqual(
      REQUESTS.map(([method, path]) => `${method} ${path}: 500 INTERNAL_ERROR`)
    );

    for (const { headers, body, correlationId } of answers) {
      expect(headers.get("x-correlation-id")).toBe(correlationId);
      expect(headers.get("content-security-policy")).toContain("default-src");
      expect(body).not.toMatch(/postgres|connect|127\.0\.0\.1|\bat \w+ \(/i);

      // The answer hides the reason, so its id has to lead to the log.
      await expect
        .poll(() => readFileSync(logFile, "utf8"))
        .toMatch(new RegExp(`"http.request.failed".*${correlationId}`));
    }
  });

  test("still answers 404 for an address that does not exist", async () => {
    for (const path of ["/no-such-page-42", "/api/v1/no-such-thing", "/500"]) {
      expect((await ask("GET", path)).status, path).toBe(404);
    }
  });
});
