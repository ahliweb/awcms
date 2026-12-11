/**
 * Subprocess for `tests/webauthn-s3-prerequisites.test.ts` (#1608, F6): loads
 * the REAL `src/middleware.ts` (with the `astro:middleware` virtual module
 * stubbed, as Astro would provide it) and reports how many key pairs the
 * runtime generated while the module was evaluated. With
 * `AUTH_PASSKEY_ENABLED=true` the passkey probe must have run (3 key pairs);
 * otherwise nothing may have been generated.
 */
import { mock, spyOn } from "bun:test";
import * as nodeCrypto from "node:crypto";

mock.module("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler,
  sequence: (...handlers: unknown[]) => handlers
}));

const spy = spyOn(nodeCrypto, "generateKeyPairSync");
const before = spy.mock.calls.length;
const loaded = await import("../../src/middleware");

console.log(
  JSON.stringify({
    generated: spy.mock.calls.length - before,
    hasOnRequest: typeof (loaded as { onRequest?: unknown }).onRequest
  })
);
process.exit(0);
