/**
 * Issue #2283 — a request that fails on the server is answered as a failure.
 *
 * Astro renders `src/pages/500.ts` for it, through the middleware a second
 * time. `tests/e2e/server-errors.e2e.ts` shows the whole path in the built
 * app; these cases pin the parts a running app does not show.
 */
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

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
    const errorPage = {
      status: 500,
      body: "the error page",
      correlationId: "probe-0123456789",
      policy: true
    };

    expect(api).toEqual({
      ...errorPage,
      counted: ["GET /api/v1/setup/status 500"]
    });
    expect(write).toMatchObject(errorPage);
    expect(screen).toMatchObject(errorPage);
  });
});
