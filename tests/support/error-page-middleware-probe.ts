/**
 * Subprocess for `tests/server-error-page.test.ts` (Issue #2283): runs the REAL
 * `src/middleware.ts` (with the `astro:middleware` virtual module stubbed, as
 * Astro would provide it) the way Astro does for a request that fails: once for
 * the route, and once more for the `/500` page with the same request.
 */
import { mock } from "bun:test";

import { setMetricsPort } from "../../src/lib/observability/metrics-port";

mock.module("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler
}));

type Handler = (
  context: object,
  next: () => Promise<Response>
) => Promise<Response>;

const { onRequest } = (await import("../../src/middleware")) as unknown as {
  onRequest: Handler;
};
const counted: string[] = [];

setMetricsPort({
  incrementCounter: (name, { method, routePattern, statusCode }) => {
    if (name === "http_requests_total") {
      counted.push(`${method} ${routePattern} ${statusCode}`);
    }
  },
  observeHistogram: () => {},
  setGauge: () => {}
});

async function fail(method: string, pathname: string) {
  const url = new URL(pathname, "http://localhost");
  const request = new Request(url, {
    method,
    headers: { "x-correlation-id": "probe-0123456789" }
  });
  const context = (routePattern: string) => ({
    request,
    url,
    routePattern,
    locals: {},
    cookies: { get: () => undefined },
    clientAddress: "127.0.0.1",
    redirect: (location: string) =>
      new Response(null, { status: 302, headers: { location } })
  });

  counted.length = 0;
  await onRequest(context(pathname), async () => {
    throw new Error("the route failed");
  }).catch(() => {});
  const answer = await onRequest(
    context("/500"),
    async () => new Response("the error page", { status: 500 })
  );

  return {
    status: answer.status,
    body: await answer.text(),
    correlationId: answer.headers.get("x-correlation-id"),
    policy: answer.headers.has("content-security-policy"),
    counted: [...counted]
  };
}

console.log(
  JSON.stringify([
    await fail("GET", "/api/v1/setup/status"),
    // Without a session the middleware answers these two itself.
    await fail("POST", "/api/v1/offices"),
    await fail("GET", "/admin/offices")
  ])
);
process.exit(0);
