/**
 * Issue #2283 — a request that fails on the server is answered as a failure.
 *
 * Astro renders `src/pages/500.ts` for it, through the middleware a second
 * time. `tests/e2e/server-errors.e2e.ts` shows the whole path in the built
 * app; these cases pin the parts a running app does not show.
 */
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { APIContext } from "astro";

import { DatabaseBusyError } from "../src/lib/database/tenant-context";
import { setLogSink, type LogEntry } from "../src/lib/logging/logger";
import { fail } from "../src/modules/_shared/api-response";
import { ALL as errorPage } from "../src/pages/500";

async function render(pathname: string, props: object): Promise<Response> {
  return errorPage({
    url: new URL(pathname, "http://localhost"),
    props,
    locals: { correlationId: "test-0123456789" }
  } as unknown as APIContext);
}

const databaseBusy = () =>
  new DatabaseBusyError(
    "the queue is full",
    "interactive",
    7,
    fail(503, "DATABASE_BUSY", "Try again.", {}, undefined, {
      "Retry-After": "7"
    })
  );

describe("the error page", () => {
  const logged: LogEntry[] = [];

  beforeEach(() => {
    logged.length = 0;
    setLogSink((entry) => logged.push(entry));
  });
  afterEach(() => setLogSink(null));

  test("keeps the reason for the log, redacted, under the id of the answer", async () => {
    const answer = await render("/api/v1/offices", {
      error: new Error("no login with password=hunter2")
    });

    expect(answer.status).toBe(500);
    expect(await answer.json()).toEqual({
      success: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred. Please try again later."
      },
      meta: {}
    });
    expect(logged).toMatchObject([
      {
        level: "error",
        message: "http.request.failed",
        correlationId: "test-0123456789",
        error: { message: expect.stringContaining("no login with") }
      }
    ]);
    expect(JSON.stringify(logged)).not.toContain("hunter2");
  });

  test("answers a page address with a page", async () => {
    const answer = await render("/admin/offices", { error: new Error("x") });

    expect(answer.status).toBe(500);
    expect(await answer.text()).toContain("<h1>Something Went Wrong</h1>");
  });

  test("passes on when to retry while the database refuses new work", async () => {
    for (const pathname of ["/api/v1/offices", "/admin/offices"]) {
      const answer = await render(pathname, { error: databaseBusy() });

      expect([answer.status, answer.headers.get("retry-after")]).toEqual([
        503,
        "7"
      ]);
    }

    expect(logged.map((entry) => entry.level)).toEqual(["warning", "warning"]);
  });

  test("is not found when somebody asks for its own address", async () => {
    expect((await render("/500", {})).status).toBe(404);
    expect(logged).toEqual([]);
  });
});

describe("the middleware around the error page", () => {
  test("adds its headers, repeats nothing, and counts the request once", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "support", "error-page-middleware-probe.ts")
      ],
      { stdout: "pipe", stderr: "inherit" }
    );
    const output = await new Response(child.stdout).text();

    expect(await child.exited).toBe(0);

    const [api, write, screen] = JSON.parse(
      output.trim().split("\n").pop() ?? ""
    );
    const answer = {
      status: 500,
      body: "the error page",
      correlationId: "probe-0123456789",
      policy: true
    };

    expect(api).toEqual({
      ...answer,
      counted: ["GET /api/v1/setup/status 500"]
    });
    expect(write).toMatchObject(answer);
    expect(screen).toMatchObject(answer);
  });
});
