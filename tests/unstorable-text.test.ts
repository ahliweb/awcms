/**
 * PostgreSQL has no text with the character U+0000 and answers it with an
 * error. Half of a surrogate pair is an error in `jsonb`, and becomes another
 * character in a text column. A JSON body that holds one of them is refused
 * where the body is read, with one neutral 400, whichever route reads it and
 * whichever field holds it.
 */
import { describe, expect, test } from "bun:test";

import { generateSessionToken } from "../src/lib/auth/session-token";
import {
  answerUnstorableText,
  BODY_SIZE_TIER_BYTES,
  readJsonBody,
  refuseUnstorableUrl,
  UnstorableTextError
} from "../src/lib/security/request-body-limit";
import { defineTenantRoute } from "../src/modules/_shared/tenant-route";

// The six characters of the escape as a body has them, not the character.
const NUL = String.raw`\u0000`;
// Halves of a pair, which JSON can write but UTF-8 cannot.
const HIGH = String.raw`\ud83d`;
const LOW = String.raw`\uDE00`;

const post = (body: string) =>
  new Request("http://unit.test/", { method: "POST", body });

describe("readJsonBody", () => {
  test.each([
    ["a value", `{"name":"a${NUL}b"}`],
    ["the whole body", `"${NUL}"`],
    ["a key", `{"a${NUL}b":1}`],
    ["a list in a list", `{"tags":["a",["b${NUL}"]]}`],
    ["a key of an object in a list", `[{"ok":true},{"deep":{"${NUL}":null}}]`],
    ["a value after an escaped backslash", `{"name":"\\\\${NUL}"}`],
    ["a value beside the escape as text", `{"a":"\\${NUL}","b":"${NUL}"}`],
    ["a value, as a first half alone", `{"name":"a${HIGH}b"}`],
    ["a value, as a second half alone", `{"name":"a${LOW}b"}`],
    ["a value, as two halves in the wrong order", `{"name":"${LOW}${HIGH}"}`],
    ["a value, as a pair and a half", `{"name":"${HIGH}${LOW}${HIGH}"}`],
    ["a key, as a half", `{"${HIGH}":1}`],
    ["a list in a list, as a half", `{"tags":["a",["b${LOW}"]]}`],
    ["a pair that is split over two texts", `["${HIGH}","${LOW}"]`]
  ])("refuses the character in %s", async (_where, body) => {
    await expect(readJsonBody(post(body))).rejects.toBeInstanceOf(
      UnstorableTextError
    );
  });

  test.each([
    ["the escape written as text", `{"name":"\\${NUL}"}`],
    ["other escapes", `{"name":"\\u0001\\u000a\\u00e9"}`],
    ["the letter and zeros", `{"name":"u0000"}`],
    ["a pair, as escapes", `{"name":"${HIGH}${LOW}","${HIGH}${LOW}":1}`],
    ["a pair, as the character", `{"name":"\u{1f600}"}`],
    ["the escape of a half written as text", `{"name":"\\${HIGH}"}`]
  ])("takes %s", async (_what, body) => {
    expect(await readJsonBody(post(body))).toEqual({
      tooLarge: false,
      malformed: false,
      value: JSON.parse(body)
    });
  });

  test("a body that is not JSON stays malformed", async () => {
    expect(await readJsonBody(post(`{"name":"${NUL}"`))).toMatchObject({
      malformed: true
    });
  });

  test("looks into a body as deep as the size limit allows", async () => {
    const depth = 50_000;
    const body = `${"[".repeat(depth)}"${NUL}"${"]".repeat(depth)}`;

    expect(body.length).toBeLessThan(BODY_SIZE_TIER_BYTES.default);
    await expect(readJsonBody(post(body))).rejects.toBeInstanceOf(
      UnstorableTextError
    );
  });

  test("leaves the character in when the route asks for that", async () => {
    expect(
      await readJsonBody(post(`{"text":"${NUL}"}`), "default", {
        allowUnstorableText: true
      })
    ).toMatchObject({ malformed: false, value: { text: "\0" } });
    expect(
      await readJsonBody(post(`{"text":"${HIGH}"}`), "default", {
        allowUnstorableText: true
      })
    ).toMatchObject({ malformed: false, value: { text: "\ud83d" } });
  });
});

describe("the answer", () => {
  const refusal = {
    success: false,
    error: {
      code: "VALIDATION_ERROR",
      message: "The request holds a character that cannot be stored."
    }
  };

  test("is a 400 that names no field", async () => {
    const response = await answerUnstorableText(async () => {
      await readJsonBody(post(`{"nameOfTheField":"${NUL}"}`));

      return new Response("unreachable");
    });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject(refusal);
    expect(JSON.stringify(body)).not.toContain("nameOfTheField");
  });

  test("is given for this error only", async () => {
    const fine = new Response("ok");

    expect(await answerUnstorableText(async () => fine)).toBe(fine);
    await expect(
      answerUnstorableText(async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
  });

  test("the middleware gives it for every request", async () => {
    const source = await Bun.file("src/middleware.ts").text();

    expect(source.replace(/\s+/g, "")).toContain(
      "answerUnstorableText(()=>{refuseUnstorableUrl(context.request.url);returnanswerPasswordHashBusy(()=>nextHandler("
    );
  });

  test("the address of an API request is looked at too, not that of a page", () => {
    for (const url of ["/api/v1/x?q=a%00b", "/api/v1/offices/%00"]) {
      expect(() => refuseUnstorableUrl(`https://a.example${url}`)).toThrow(
        UnstorableTextError
      );
    }
    // "%2500" is the text "%00".
    refuseUnstorableUrl("https://a.example/api/v1/x?q=%2500&r=%20%01");
    // A page ignores a filter that it does not know, so it still opens.
    refuseUnstorableUrl("https://a.example/admin/procurement?cursor=%00%00");
  });

  test("a tenant route gives it as the refusal of `prepare`", async () => {
    const route = defineTenantRoute<{ body: unknown }>({
      workClass: "interactive",
      prepare: async ({ request }) => {
        const read = await readJsonBody(request);

        return { body: read.tooLarge ? null : read.value };
      },
      authorize: () => {
        throw new Error("There is no body to decide on.");
      },
      handler: async () => new Response("unreachable")
    });
    const request = new Request("http://unit.test/", {
      method: "POST",
      headers: {
        authorization: `Bearer ${generateSessionToken()}`,
        "x-awcms-tenant-id": "11111111-1111-4111-8111-111111111111"
      },
      body: `{"name":"${NUL}"}`
    });
    const response = await route({
      request,
      url: new URL(request.url),
      params: {},
      locals: {},
      cookies: { get: () => undefined }
    } as never);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(refusal);
  });
});
