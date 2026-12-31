/**
 * Subprocess for `tests/channel-accounts-connect.test.ts`: runs the REAL
 * `src/middleware.ts` (with the `astro:middleware` virtual module stubbed) on
 * an API answer, once with `Referrer-Policy: no-referrer` set by the route and
 * once without, and prints what leaves.
 */
import { mock } from "bun:test";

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

async function policyOf(headers: Record<string, string>) {
  const url = new URL(
    "/api/v1/channel-accounts/connections/oauth/callback",
    "http://localhost"
  );
  const answer = await onRequest(
    {
      request: new Request(url),
      url,
      routePattern: url.pathname,
      locals: {},
      cookies: { get: () => undefined },
      clientAddress: "127.0.0.1"
    },
    async () => new Response(null, { status: 303, headers })
  );

  return answer.headers.get("referrer-policy");
}

console.log(
  JSON.stringify([
    await policyOf({ "Referrer-Policy": "no-referrer" }),
    await policyOf({})
  ])
);
process.exit(0);
