import { describe, expect, test } from "bun:test";

import {
  isKeysetCursorId,
  isKeysetCursorTimestamp
} from "../src/modules/_shared/keyset-pagination";
import {
  GET as commentsGet,
  POST as commentsPost
} from "../src/pages/api/v1/comments/index";

const UUID = "11111111-2222-4333-8444-555555555555";
const TS = "2026-12-11T09:28:25.123456+00:00";

function getCtx(query: string, ip: string) {
  const request = new Request(`http://localhost/api/v1/comments?${query}`);

  return {
    request,
    url: new URL(request.url),
    clientAddress: ip
  } as never;
}

function postCtx(body: unknown, ip: string) {
  const request = new Request("http://localhost/api/v1/comments", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "k-1"
    },
    body: JSON.stringify(body)
  });

  return {
    request,
    cookies: { get: () => undefined },
    clientAddress: ip,
    locals: {}
  } as never;
}

describe("keyset shape helpers", () => {
  test("accept the shapes a cursor carries", () => {
    expect(isKeysetCursorId(UUID)).toBe(true);
    expect(isKeysetCursorTimestamp(TS)).toBe(true);
    expect(isKeysetCursorTimestamp("2026-12-11T09:28:25Z")).toBe(true);
    expect(isKeysetCursorTimestamp("2028-02-29T23:59:59.999999+07:00")).toBe(
      true
    );
  });

  test("refuse everything else", () => {
    for (const bad of ["", "x", "1; DROP", UUID + "z"]) {
      expect(isKeysetCursorId(bad)).toBe(false);
    }
    for (const bad of [
      "",
      "x",
      "2026-13-40T00:00:00Z",
      "2026-12-11",
      "2026-02-31T00:00:00Z",
      "2026-04-31T10:00:00.123456Z",
      "2025-02-29T00:00:00Z",
      "2026-12-11T24:00:00Z",
      "2026-12-11T09:60:00Z"
    ]) {
      expect(isKeysetCursorTimestamp(bad)).toBe(false);
    }
  });
});

describe("public comments route parameter validation (400 before SQL)", () => {
  const listCases = [
    `resourceType=blog_post&resourceId=x`,
    `resourceType=blog_post&resourceId=`,
    `resourceType=blog_post`,
    `resourceType=blog_post&resourceId=${UUID}&cursorId=x`,
    `resourceType=blog_post&resourceId=${UUID}&cursor=x&cursorId=${UUID}`,
    `resourceType=blog_post&resourceId=${UUID}&cursor=&cursorId=${UUID}`,
    `resourceType=blog_post&resourceId=${UUID}&cursor=2026-13-40T00:00:00Z&cursorId=${UUID}`
  ];

  listCases.forEach((query, index) => {
    test(`GET ${query}`, async () => {
      const response = await commentsGet(getCtx(query, `10.0.0.${index + 1}`));

      expect(response.status).toBe(400);
    });
  });

  const postCases: Array<Record<string, unknown>> = [
    { resourceType: "blog_post", resourceId: "x", body: "hi" },
    { resourceType: "blog_post", body: "hi" },
    { resourceType: "blog_post", resourceId: UUID, parentId: "x", body: "hi" }
  ];

  postCases.forEach((body, index) => {
    test(`POST ${JSON.stringify(body)}`, async () => {
      const response = await commentsPost(postCtx(body, `10.0.1.${index + 1}`));

      expect(response.status).toBe(400);
    });
  });
});
