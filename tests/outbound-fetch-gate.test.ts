/**
 * Issue #1987 — a module under `src/modules/**` or a script under `scripts/**`
 * does not call bare `fetch(`; outbound requests go through `ssrfSafeFetch`
 * (`src/lib/auth/ssrf-guard.ts`), which validates the address, refuses
 * redirects when asked, caps the response and aborts on timeout.
 *
 * Existing bare calls are registered below with the date they were registered
 * and the reason, and the COUNT is pinned: a second call in an exempt file
 * fails as well. An entry whose file no longer calls `fetch(` is stale and
 * fails too, so the register can only shrink. Adding an entry for new code is
 * a reviewed decision, not a way to make this test pass.
 */
import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

type Exemption = { file: string; count: number; since: string; reason: string };

const EXEMPTIONS: readonly Exemption[] = [
  {
    file: "src/modules/sync-storage/infrastructure/object-storage-uploader.ts",
    count: 1,
    since: "2026-12-11",
    reason: "S3-compatible upload to the operator's configured endpoint."
  },
  {
    file: "src/modules/tenant-domain/infrastructure/cloudflare-dns-adapter.ts",
    count: 1,
    since: "2026-12-11",
    reason: "Cloudflare API call to the operator's configured base URL."
  },
  {
    file: "scripts/dependency-freshness.ts",
    count: 1,
    since: "2026-12-11",
    reason: "Operator tool: package registry lookup."
  },
  {
    file: "scripts/ci-local.ts",
    count: 5,
    since: "2026-12-11",
    reason: "Operator tool: probes of the app started for the local e2e run."
  },
  {
    file: "scripts/db-pool-health.ts",
    count: 1,
    since: "2026-12-11",
    reason: "Operator tool: probe of this deployment's own health endpoint."
  },
  {
    file: "scripts/lib/app-url.ts",
    count: 1,
    since: "2026-12-11",
    reason: "Operator tool: probe of this deployment's own health endpoint."
  },
  {
    file: "scripts/lib/single-flight-scan.ts",
    count: 2,
    since: "2026-12-11",
    reason: "The scanner's own pattern text, not a request."
  }
];

/** A `fetch(` that is not a method (`x.fetch(`), a longer name (`ssrfSafeFetch(`) or a comment. */
const BARE_FETCH = /(?<![\w.$])fetch\s*\(/g;

async function bareFetchCounts(): Promise<Map<string, number>> {
  const counts = new Map<string, number>();

  for (const pattern of ["src/modules/**/*.ts", "scripts/**/*.ts"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: "." })) {
      const source = stripComments(await Bun.file(file).text());
      const matches = source.match(BARE_FETCH);

      if (matches) counts.set(file, matches.length);
    }
  }

  return counts;
}

describe("no bare fetch( outside ssrfSafeFetch", () => {
  test("every bare call is registered, and the register holds no stale entry", async () => {
    const found = await bareFetchCounts();
    const registered = new Map(EXEMPTIONS.map((e) => [e.file, e.count]));

    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(registered));
  });

  test("the Mailketing v1 adapter is not registered", () => {
    expect(EXEMPTIONS.some((e) => e.file.includes("mailketing"))).toBe(false);
  });

  test("each exemption carries a date and a reason", () => {
    for (const e of EXEMPTIONS) {
      expect(e.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(e.reason.length).toBeGreaterThan(10);
    }
  });
});
