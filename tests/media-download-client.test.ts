/**
 * `downloadPrivateObject` (ADR-0186 slice S4) — the browser half of downloading a
 * private media object. The network and the DOM are injected, so these drive the
 * SEQUENCE and the error mapping without a browser.
 *
 * What matters is what the function does NOT do with a bearer link: it is handed
 * to `start` once and is never returned, stored or put in a message; only an
 * `https:` URL is followed; a failure is a fixed category, never the response.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import {
  classifyDownloadFailure,
  type DownloadFailureKind,
  downloadPrivateObject,
  isFollowableDownloadUrl,
  readDownloadMessages,
  type DownloadDeps,
  type MintResult
} from "../src/lib/ui/media-download-client";

const LINK =
  "https://acct.r2.cloudflarestorage.com/private/key.png?X-Amz-Signature=abc";

function deps(
  mint: (id: string) => Promise<MintResult>,
  started: string[]
): DownloadDeps {
  return { mint, start: (url) => started.push(url) };
}

const okMint = async (): Promise<MintResult> => ({
  ok: true,
  data: { url: LINK },
  errorCode: null
});

describe("downloadPrivateObject", () => {
  test("mints for the id, starts the download with the link, and reports only ok", async () => {
    const started: string[] = [];
    const minted: string[] = [];
    const outcome = await downloadPrivateObject(
      "obj-1",
      deps(async (id) => {
        minted.push(id);

        return okMint();
      }, started)
    );

    expect(outcome).toEqual({ ok: true });
    expect(minted).toEqual(["obj-1"]);
    expect(started).toEqual([LINK]);
    // The outcome carries nothing the caller could print.
    expect(JSON.stringify(outcome)).not.toContain("X-Amz");
  });

  test.each<[string | null, DownloadFailureKind]>([
    ["ACCESS_DENIED", "denied"],
    ["STEP_UP_REQUIRED", "denied"],
    ["MFA_ENROLMENT_REQUIRED", "denied"],
    ["RESOURCE_NOT_FOUND", "not_found"],
    ["MEDIA_NOT_PRIVATE", "not_private"],
    ["RATE_LIMITED", "rate_limited"],
    ["MEDIA_PRIVATE_UNAVAILABLE", "unavailable"],
    ["PROVIDER_ERROR", "failed"],
    ["NETWORK_ERROR", "failed"],
    [null, "failed"],
    ["SOMETHING_NEW", "failed"]
  ])(
    "error code %p is the fixed category %p and starts nothing",
    async (code, kind) => {
      const started: string[] = [];
      const outcome = await downloadPrivateObject(
        "obj-1",
        deps(async () => ({ ok: false, data: null, errorCode: code }), started)
      );

      expect(outcome).toEqual({ ok: false, kind });
      expect(classifyDownloadFailure(code)).toBe(kind);
      expect(started).toEqual([]);
    }
  );

  test("a throwing mint is a failure, never an exception", async () => {
    const started: string[] = [];
    const outcome = await downloadPrivateObject(
      "obj-1",
      deps(async () => {
        throw new Error(`boom ${LINK}`);
      }, started)
    );

    expect(outcome).toEqual({ ok: false, kind: "failed" });
    expect(JSON.stringify(outcome)).not.toContain("boom");
    expect(started).toEqual([]);
  });

  test("a throwing start is a failure, never an exception", async () => {
    const outcome = await downloadPrivateObject("obj-1", {
      mint: okMint,
      start: () => {
        throw new Error("blocked");
      }
    });

    expect(outcome).toEqual({ ok: false, kind: "failed" });
  });

  test.each([
    ["javascript:alert(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    [
      "http://acct.r2.cloudflarestorage.com/private/key.png?X-Amz-Signature=abc"
    ],
    ["blob:https://x/y"],
    ["file:///etc/passwd"],
    ["/relative/path"],
    ["//host/path"],
    ["not a url"],
    [""],
    [undefined],
    [null],
    [42],
    [{ href: LINK }]
  ])("a link of %p is refused and never followed", async (url) => {
    const started: string[] = [];
    const outcome = await downloadPrivateObject(
      "obj-1",
      deps(async () => ({ ok: true, data: { url }, errorCode: null }), started)
    );

    expect(outcome).toEqual({ ok: false, kind: "failed" });
    expect(started).toEqual([]);
  });

  test("an ok answer with no data is a failure, not a crash", async () => {
    const outcome = await downloadPrivateObject("obj-1", {
      mint: async () => ({ ok: true, data: null, errorCode: null }),
      start: () => {}
    });

    expect(outcome).toEqual({ ok: false, kind: "failed" });
  });
});

describe("isFollowableDownloadUrl", () => {
  test("only absolute https", () => {
    expect(isFollowableDownloadUrl("https://a.example/x?y=1")).toBe(true);
    // Audit L5: a plain-http link would send its bearer signature in the clear.
    expect(isFollowableDownloadUrl("http://lan.example/x")).toBe(false);
    expect(isFollowableDownloadUrl("ftp://a.example/x")).toBe(false);
    expect(isFollowableDownloadUrl("HTTPS://a.example/x")).toBe(false);
    expect(isFollowableDownloadUrl("https:/a.example/x")).toBe(false);
  });
});

describe("readDownloadMessages", () => {
  test("a missing attribute degrades to one short fallback, never an empty message", () => {
    const messages = readDownloadMessages(undefined);

    for (const value of Object.values(messages)) {
      expect(value.trim().length).toBeGreaterThan(0);
    }
  });

  test("takes the server-translated sentence when the attribute is present, blank means fallback", () => {
    const messages = readDownloadMessages({
      msgDownloadDenied: "Tidak berhak",
      msgDownloadBusy: "   ",
      msgDownloadNotFound: "Tidak ada",
      msgDownloadStarted: "Dimulai",
      msgDownloadNotPrivate: "Publik",
      msgDownloadRateLimited: "Terlalu banyak",
      msgDownloadUnavailable: "Tidak tersedia",
      msgDownloadFailed: "Gagal"
    } as DOMStringMap);

    expect(messages.denied).toBe("Tidak berhak");
    expect(messages.not_found).toBe("Tidak ada");
    expect(messages.started).toBe("Dimulai");
    expect(messages.not_private).toBe("Publik");
    expect(messages.rate_limited).toBe("Terlalu banyak");
    expect(messages.unavailable).toBe("Tidak tersedia");
    expect(messages.failed).toBe("Gagal");
    expect(messages.busy).toBe(readDownloadMessages(undefined).busy);
  });

  test("the client ships no English copy of the page's sentences (they arrive as data attributes)", () => {
    const code = stripComments(
      readFileSync("src/lib/ui/media-download-client.ts", "utf8")
    );

    expect(code).not.toContain("short-lived");
    expect(code).not.toContain("permission");
  });
});

describe("the file keeps the link out of every sink", () => {
  const code = stripComments(
    readFileSync("src/lib/ui/media-download-client.ts", "utf8")
  );

  test("no console, storage, history or location write", () => {
    expect(code).not.toMatch(
      /console\.|localStorage|sessionStorage|history\.|location\.|innerHTML|textContent|setAttribute/
    );
  });

  test("the throwaway anchor is removed in the same function that clicks it", () => {
    const start = code.slice(code.indexOf("export function browserStart"));
    const body = start.slice(
      0,
      start.indexOf("export function browserDownloadDeps")
    );

    expect(body.indexOf("anchor.click()")).toBeGreaterThan(0);
    expect(body.indexOf("anchor.remove()")).toBeGreaterThan(
      body.indexOf("anchor.click()")
    );
    expect(body).toContain('anchor.rel = "noopener noreferrer"');
  });

  test("the mint call has no body and no idempotency header (a replay mints a new link by design)", () => {
    const mint = code.slice(code.indexOf("export function browserMint"));
    const body = mint.slice(
      0,
      mint.indexOf("/**") > 0 ? mint.indexOf("/**") : undefined
    );

    expect(body).toContain("/download-url");
    expect(body).toContain("encodeURIComponent(objectId)");
    expect(body).not.toMatch(/Idempotency-Key|randomUUID|JSON\.stringify/);
  });
});
