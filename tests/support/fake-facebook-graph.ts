/**
 * A fake Graph API for the Facebook token exchange (ADR-0174 slice S2). It
 * answers the four calls `createFacebookTokenExchanger` makes and records
 * every request, so a test can say what was sent where. No network.
 *
 * The tokens it hands out are distinct, recognisable strings, so a test can
 * prove the USER tokens never reach a row (they must exist only inside the
 * exchanger) while the PAGE tokens do.
 */
import type { SocialPublishHttp } from "../../src/modules/social-publishing/domain/social-publish-adapter";

export const FAKE_SHORT_USER_TOKEN = "EAAshortUSERtoken0000000000000001";
export const FAKE_LONG_USER_TOKEN = "EAAlongUSERtoken00000000000000002";

export type FakeGraphPage = {
  id: string;
  accessToken: string;
  tasks?: string[];
};

export type FakeGraphRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

export type FakeGraphOptions = {
  pages: FakeGraphPage[];
  permissions?: string[];
  /** Answer of the code exchange: a status, or a transport refusal. */
  codeExchange?:
    { status: number } | { reason: "request_failed" | "blocked_address" };
  /** `/me/accounts` page size (paging with `after` cursors). */
  pageSize?: number;
};

export function fakeFacebookGraph(options: FakeGraphOptions): {
  http: SocialPublishHttp;
  requests: FakeGraphRequest[];
} {
  const requests: FakeGraphRequest[] = [];
  const json = (status: number, body: unknown) => ({
    ok: true as const,
    response: new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" }
    })
  });

  const http: SocialPublishHttp = async (url, init) => {
    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body
          ? new TextDecoder().decode(init.body)
          : "";

    requests.push({
      url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers ?? {}) },
      body
    });

    const parsed = new URL(url);
    const form = new URLSearchParams(body);

    if (parsed.pathname.endsWith("/oauth/access_token")) {
      if (form.get("grant_type") === "fb_exchange_token") {
        return json(200, {
          access_token: FAKE_LONG_USER_TOKEN,
          token_type: "bearer",
          expires_in: 5_184_000
        });
      }

      const answer = options.codeExchange;

      if (answer && "reason" in answer) {
        return { ok: false, reason: answer.reason };
      }
      if (answer && answer.status !== 200) {
        return json(answer.status, {
          error: { message: `invalid code ${form.get("code")}`, code: 100 }
        });
      }

      return json(200, {
        access_token: FAKE_SHORT_USER_TOKEN,
        token_type: "bearer",
        expires_in: 3600
      });
    }

    if (parsed.pathname.endsWith("/me/permissions")) {
      return json(200, {
        data: (options.permissions ?? []).map((permission) => ({
          permission,
          status: "granted"
        }))
      });
    }

    if (parsed.pathname.endsWith("/me/accounts")) {
      const size = options.pageSize ?? 50;
      const offset = Number(parsed.searchParams.get("after") ?? "0");
      const slice = options.pages.slice(offset, offset + size);
      const next = offset + size < options.pages.length;

      return json(200, {
        data: slice.map((page) => ({
          id: page.id,
          name: `Page ${page.id}`,
          access_token: page.accessToken,
          tasks: page.tasks ?? ["CREATE_CONTENT", "MODERATE"]
        })),
        paging: next
          ? {
              cursors: { after: String(offset + size) },
              next: `https://graph.facebook.com/v27.0/me/accounts?access_token=${FAKE_LONG_USER_TOKEN}&after=${offset + size}`
            }
          : { cursors: { after: String(offset + slice.length) } }
      });
    }

    return json(404, { error: { code: 803 } });
  };

  return { http, requests };
}
