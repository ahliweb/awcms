/**
 * How the OAuth callback answers a person's browser (Issue #1154).
 *
 * The provider sends the browser to the callback as a page load. That load is
 * answered with a redirect to the channel accounts screen carrying one of a
 * closed set of result codes, and nothing else: no connection id, state, code
 * or provider text ever reaches the address bar. Every other caller keeps the
 * JSON answer.
 */
import type { APIRoute } from "astro";

export const CONNECT_RESULT_CODES = [
  "pending",
  "denied",
  "invalid",
  "unavailable"
] as const;

export type ConnectResultCode = (typeof CONNECT_RESULT_CODES)[number];

const SCREEN_PATH = "/admin/channel-accounts";

export function isConnectResultCode(
  value: unknown
): value is ConnectResultCode {
  return (CONNECT_RESULT_CODES as readonly unknown[]).includes(value);
}

/** A top-level page load, by Fetch Metadata. A browser without it gets JSON. */
export function isDocumentNavigation(headers: Headers): boolean {
  return (
    headers.get("sec-fetch-mode") === "navigate" &&
    headers.get("sec-fetch-dest") === "document"
  );
}

export function connectResultFor(
  status: number,
  errorCode: string | null
): ConnectResultCode {
  if (status === 200) return "pending";
  if (errorCode === "AUTHORIZATION_DENIED") return "denied";
  if (errorCode === "STATE_INVALID") return "invalid";

  return "unavailable";
}

/** Turns the route's finished JSON answer into the redirect to the screen. */
export async function redirectToConnectResult(
  answer: Response
): Promise<Response> {
  const body = (await answer.json().catch(() => null)) as {
    error?: { code?: string };
  } | null;
  const result = connectResultFor(answer.status, body?.error?.code ?? null);

  return new Response(null, {
    status: 303,
    headers: {
      Location: `${SCREEN_PATH}?connect=${result}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer"
    }
  });
}

/**
 * Wraps the finished route, so the redirect is made after its transaction
 * ended and a refusal keeps its audit row.
 */
export function answerPageLoadWithRedirect(route: APIRoute): APIRoute {
  return async (context) => {
    const answer = await route(context);

    return isDocumentNavigation(context.request.headers)
      ? redirectToConnectResult(answer)
      : answer;
  };
}
