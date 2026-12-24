import type { APIRoute } from "astro";

import { DatabaseBusyError } from "../lib/database/tenant-context";
import { serverErrorHtmlResponse } from "../lib/html/error-responses";
import { sanitizeErrorForLog } from "../lib/logging/error-sanitizer";
import { log } from "../lib/logging/logger";
import { fail } from "../modules/_shared/api-response";
import { ALL as notFound } from "./[...path]";

/**
 * The answer to a request that failed on the server (Issue #2283).
 *
 * When a route throws, Astro renders this one at the address that was asked
 * for, and hands it the error as a prop. Without this file the catch-all
 * answered in its place, and every failure read as "does not exist".
 *
 * The answer never names the reason. The log line does, redacted, under the
 * correlation id that `src/middleware.ts` puts on the answer. It leaves the
 * address out, because an address can carry a token.
 */
export const ALL: APIRoute = (context) => {
  // Somebody asked for `/500` itself, so nothing failed.
  if (!("error" in context.props)) return notFound(context);

  const { error } = context.props;
  const busy = error instanceof DatabaseBusyError;

  log(busy ? "warning" : "error", "http.request.failed", {
    correlationId: context.locals.correlationId,
    error: sanitizeErrorForLog(error)
  });

  if (!context.url.pathname.startsWith("/api/")) {
    return serverErrorHtmlResponse(error);
  }

  return busy
    ? error.response
    : fail(
        500,
        "INTERNAL_ERROR",
        "An unexpected error occurred. Please try again later."
      );
};
