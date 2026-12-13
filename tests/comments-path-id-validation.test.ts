import { describe, expect, test } from "bun:test";

import { POST as replyPost } from "../src/pages/api/v1/comments/[id]/replies";
import { POST as reportPost } from "../src/pages/api/v1/comments/[id]/report";

const BAD_IDS = ["x", "1; DROP TABLE comments", "11111111-2222-4333-8444-5555"];

function ctx(id: string, body: unknown, ip: string) {
  const request = new Request(`http://localhost/api/v1/comments/${id}/x`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });

  return {
    request,
    cookies: { get: () => undefined },
    clientAddress: ip,
    params: { id },
    locals: {}
  } as never;
}

describe("comment path id validation (400 before SQL)", () => {
  BAD_IDS.forEach((id, index) => {
    test(`replies refuses ${id}`, async () => {
      const response = await replyPost(
        ctx(id, { body: "hi" }, `10.2.0.${index + 1}`)
      );
      const json = (await response.json()) as { error: { code: string } };

      expect(response.status).toBe(400);
      expect(json.error.code).toBe("VALIDATION_ERROR");
    });

    test(`report refuses ${id}`, async () => {
      const response = await reportPost(
        ctx(id, { reason: "spam" }, `10.2.1.${index + 1}`)
      );
      const json = (await response.json()) as { error: { code: string } };

      expect(response.status).toBe(400);
      expect(json.error.code).toBe("VALIDATION_ERROR");
    });
  });
});
