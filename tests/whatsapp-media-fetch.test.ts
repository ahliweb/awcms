/**
 * Fetching a file somebody sent, without a database (Issue #2359): where the
 * token may go, what an answer of Meta means, and what the first bytes say. The
 * network is a fake; ids and tokens are invented.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { detectWhatsappMediaType } from "../src/modules/whatsapp-delivery/domain/whatsapp-media-type";
import {
  fetchMetaMedia,
  isMetaFileAddress
} from "../src/modules/whatsapp-delivery/infrastructure/meta-media-client";
import {
  defaultWhatsappDownloadClient,
  type WhatsappDownloadClient
} from "../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";

const FILE_ADDRESS =
  "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=17&ext=1";
const BYTES = new TextEncoder().encode("%PDF-1.7 a file");

type Answer = Awaited<ReturnType<WhatsappDownloadClient>>;

const answer = (status: number, body: unknown): Answer => ({
  ok: true,
  status,
  bytes:
    body instanceof Uint8Array
      ? body
      : new TextEncoder().encode(JSON.stringify(body))
});
const lookup = (fields: Record<string, unknown> = {}) =>
  answer(200, { url: FILE_ADDRESS, file_size: BYTES.byteLength, ...fields });
const file = answer(200, BYTES);

function meta(...answers: Answer[]) {
  const calls: {
    url: string;
    request: Parameters<WhatsappDownloadClient>[1];
  }[] = [];
  const run = (maxBytes = 1024) =>
    fetchMetaMedia({
      mediaId: "1754951608042154",
      phoneNumberId: "1110000000001",
      accessToken: "TOKEN-unit",
      apiVersion: "v21.0",
      maxBytes,
      metricKey: "whatsapp-delivery:test",
      http: async (url, request) => {
        calls.push({ url, request });

        const next = answers.shift();

        if (!next) throw new Error("one request too many");

        return next;
      }
    });

  return { calls, run };
}

describe("the address of a file (#2359)", () => {
  test("only Meta's file host, as a whole name, over https", () => {
    expect(isMetaFileAddress(FILE_ADDRESS)).toBe(true);

    for (const address of [
      "http://lookaside.fbsbx.com/a",
      "https://lookaside.fbsbx.com.example.test/a",
      "https://a.lookaside.fbsbx.com/a",
      "https://fbsbx.com/a",
      "https://lookaside.fbsbx.com./a",
      "https://lookaside.fbsbx.com:8443/a",
      "https://user@lookaside.fbsbx.com/a",
      "https://:secret@lookaside.fbsbx.com/a",
      "https://lookaside.fbsbx.com@example.test/a",
      "https://example.test/?https://lookaside.fbsbx.com/",
      "https://example.test\\@lookaside.fbsbx.com/a",
      "//lookaside.fbsbx.com/a",
      "lookaside.fbsbx.com",
      "",
      null,
      7
    ]) {
      expect([address, isMetaFileAddress(address)]).toEqual([address, false]);
    }
  });

  test("any other address is refused before the token is sent to it", async () => {
    const { calls, run } = meta(
      lookup({ url: "https://files.example.test/a" })
    );

    expect(await run()).toEqual({ kind: "failed", reason: "refused" });
    expect(calls).toHaveLength(1);
  });
});

describe("the two requests (#2359)", () => {
  test("ask for the file of this number, with the token, and never for more than the limit", async () => {
    const { calls, run } = meta(lookup(), file);

    expect(await run(1024)).toEqual({ kind: "file", bytes: BYTES });
    expect(calls.map(({ url }) => url)).toEqual([
      "https://graph.facebook.com/v21.0/1754951608042154?phone_number_id=1110000000001",
      FILE_ADDRESS
    ]);
    for (const { request } of calls) {
      expect(request.headers).toEqual({ Authorization: "Bearer TOKEN-unit" });
    }
    expect(calls[0]!.request.maxBytes).toBe(64 * 1024);
    expect(calls[1]!.request.maxBytes).toBe(1024);
  });

  test("a file announced as too large is not downloaded", async () => {
    const { calls, run } = meta(lookup({ file_size: 1025 }));

    expect(await run(1024)).toEqual({ kind: "failed", reason: "too_large" });
    expect(calls).toHaveLength(1);
  });

  test("what an answer means", async () => {
    const error = (status: number, code?: number) =>
      answer(status, { error: { code, message: "refused" } });
    const transport = (reason: string): Answer => ({ ok: false, reason });

    for (const [answers, expected] of [
      [[error(404)], { kind: "failed", reason: "expired" }],
      [[error(400, 100)], { kind: "failed", reason: "expired" }],
      [[error(401)], { kind: "token_rejected" }],
      [[error(403, 100)], { kind: "token_rejected" }],
      [[error(400, 190)], { kind: "token_rejected" }],
      [[error(400, 10)], { kind: "token_rejected" }],
      // A rate limit is no verdict about the file, whichever status carries it.
      [[error(400, 130429)], { kind: "unavailable" }],
      [[error(429, 100)], { kind: "unavailable" }],
      [[error(500, 190)], { kind: "unavailable" }],
      [[error(400, 131000)], { kind: "unavailable" }],
      [[transport("request_failed")], { kind: "unavailable" }],
      [[transport("too_many_redirects")], { kind: "unavailable" }],
      [[answer(200, BYTES)], { kind: "unavailable" }],
      [[answer(200, [])], { kind: "unavailable" }],
      [[lookup({ url: undefined })], { kind: "unavailable" }],
      // The download.
      [
        [lookup(), transport("response_too_large")],
        { kind: "failed", reason: "too_large" }
      ],
      [
        [lookup(), transport("too_many_redirects")],
        { kind: "failed", reason: "refused" }
      ],
      [[lookup(), transport("request_failed")], { kind: "unavailable" }],
      [[lookup(), answer(500, BYTES)], { kind: "unavailable" }],
      [[lookup(), answer(204, new Uint8Array())], { kind: "unavailable" }],
      // Meta: "ask for a new address and try once more".
      [[lookup(), error(404), lookup(), file], { kind: "file", bytes: BYTES }],
      [[lookup(), error(404), lookup(), error(404)], { kind: "unavailable" }]
    ] as [Answer[], unknown][]) {
      const { calls, run } = meta(...answers);
      const count = answers.length;

      expect([count, await run()]).toEqual([count, expected] as never);
      expect(calls).toHaveLength(count);
    }
  });
});

describe("the default client (#2359)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const serve = (response: () => Response) => {
    let requests = 0;

    globalThis.fetch = (async () => {
      requests += 1;

      return response();
    }) as unknown as typeof fetch;

    return () => requests;
  };
  const get = (maxBytes = 4) =>
    defaultWhatsappDownloadClient("https://8.8.8.8/a", {
      headers: { Authorization: "Bearer TOKEN-unit" },
      timeoutMs: 5_000,
      maxBytes
    });

  test("follows no redirect", async () => {
    const requests = serve(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://8.8.8.8/b" }
        })
    );

    expect(await get()).toEqual({ ok: false, reason: "too_many_redirects" });
    expect(requests()).toBe(1);
  });

  test("gives the bytes, and stops at the limit", async () => {
    serve(() => new Response(new Uint8Array([0, 255, 128, 1])));
    expect(await get()).toEqual({
      ok: true,
      status: 200,
      bytes: new Uint8Array([0, 255, 128, 1])
    });

    serve(() => new Response(new Uint8Array(5)));
    expect(await get()).toEqual({ ok: false, reason: "response_too_large" });
  });
});

describe("the type of a file, from its first bytes (#2359)", () => {
  const bytes = (...parts: (string | number[])[]) =>
    new Uint8Array(
      parts.flatMap((part) =>
        typeof part === "string" ? [...Buffer.from(part, "latin1")] : part
      )
    );
  const mp4 = (brand: string) =>
    bytes([0, 0, 0, 24], "ftyp", brand, [0, 0, 0, 0], "isom");

  test("every type that is handed over", () => {
    for (const [content, type] of [
      [bytes("%PDF-1.7"), "application/pdf"],
      [bytes([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
      [bytes([0x89], "PNG\r\n", [0x1a, 0x0a]), "image/png"],
      [bytes("RIFF", [1, 2, 3, 4], "WEBPVP8 "), "image/webp"],
      [bytes("OggS", [0, 2]), "audio/ogg"],
      [bytes("#!AMR\n"), "audio/amr"],
      [bytes("ID3", [4, 0]), "audio/mpeg"],
      [bytes([0xff, 0xfb, 0x90, 0x00]), "audio/mpeg"],
      [bytes([0xff, 0xf1, 0x50, 0x80]), "audio/aac"],
      [bytes([0xff, 0xf9, 0x50, 0x80]), "audio/aac"],
      [mp4("M4A "), "audio/mp4"],
      [mp4("isom"), "video/mp4"],
      [mp4("mp42"), "video/mp4"],
      [mp4("3gp5"), "video/3gpp"]
    ] as [Uint8Array, string][]) {
      expect([type, detectWhatsappMediaType(content)] as unknown[]).toEqual([
        type,
        type
      ]);
    }
  });

  test("anything else has none", () => {
    for (const content of [
      bytes(),
      bytes("%PD"),
      bytes("PK", [3, 4]),
      bytes("MZ"),
      bytes("GIF89a"),
      bytes("<svg xmlns="),
      bytes("<!doctype html>"),
      bytes(" %PDF-1.7"),
      bytes("RIFF", [1, 2, 3, 4], "WAVE"),
      bytes("ftypisom"),
      mp4("heic"),
      mp4("avif"),
      mp4("qt  "),
      mp4("xxxx"),
      bytes([0xff, 0xfe], "h\0i\0"),
      bytes([0xff, 0xff, 0xff, 0xff])
    ]) {
      expect(detectWhatsappMediaType(content)).toBeNull();
    }
  });
});
