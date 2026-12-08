/**
 * ADR-0186 slice S2 — structural pins for `POST /api/v1/media/objects/{id}/
 * download-url`, the properties a behavioural test cannot see because they are
 * about WHERE code sits, not what it returns.
 *
 * The behaviour itself (authorization, the uniform 404, the clamp, both rate
 * limits, the audit-before-sign order) is held against a real database in
 * `tests/integration/media-private-download.integration.test.ts`.
 *
 * Pure — reads source text and the live constants; no database, no network.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { readImports } from "../scripts/lib/job-import-graph";
import { stripComments } from "../scripts/lib/source-text";
import { mediaLibraryModule } from "../src/modules/media-library/module";
import {
  isHighRiskAction,
  type AccessAction
} from "../src/modules/identity-access/domain/access-control";
import {
  MACHINE_CREDENTIAL_ALLOWED_ACTIONS,
  MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS
} from "../src/modules/identity-access/domain/machine-credential";
import { MEDIA_PERMISSIONS } from "../src/modules/media-library/domain/media-permissions";

const ROUTE = "src/pages/api/v1/media/objects/[id]/download-url.ts";

/** Code only: a comment that EXPLAINS the rule must not trip a pin on the rule. */
async function source(file: string): Promise<string> {
  return stripComments(await readFile(file, "utf8"));
}

/** The text of the `handler:` property, up to the closing of `defineTenantRoute`. */
function handlerBody(route: string): string {
  const start = route.indexOf("handler: async");
  const end = route.indexOf("function withNoStore");

  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);

  return route.slice(start, end);
}

describe("ADR-0186 section 5 — the endpoint is gated on media.download, and only that", () => {
  test("the guard names `download` on the media activity, and `read` appears in no guard", async () => {
    const route = await source(ROUTE);

    expect(route).toMatch(
      /authorize:\s*{\s*moduleKey:\s*"media_library",\s*activityCode:\s*MEDIA_PERMISSION_ACTIVITY_CODE,\s*action:\s*"download"\s*}/
    );
    expect(route).not.toMatch(/action:\s*"read"/);
    expect(route.match(/action:\s*"/g)).toHaveLength(1);
  });

  test("the key the guard names is declared by the module and in the permission map", () => {
    const declared = (mediaLibraryModule.permissions ?? []).map(
      (permission) => `${permission.activityCode}.${permission.action}`
    );

    expect(declared).toContain("media.download");
    expect(MEDIA_PERMISSIONS.download).toBe("media_library.media.download");
  });

  test("download is HIGH-RISK and no machine credential can hold it", () => {
    const download = "download" as AccessAction;

    expect(isHighRiskAction(download)).toBe(true);
    // The two sets a machine credential may act within (ADR-0049, ADR-0092): a
    // link that serves private bytes is in neither, so even an `owner` linked
    // service account is refused before any permission is looked up.
    expect(MACHINE_CREDENTIAL_ALLOWED_ACTIONS.has(download)).toBe(false);
    expect(MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS.has(download)).toBe(false);
  });

  test("the route goes through the single tenant-route chokepoint", async () => {
    const route = await source(ROUTE);

    expect(route).toContain("defineTenantRoute<Prepared>({");
    expect(route).toContain('workClass: "interactive"');
    expect(route).not.toMatch(/\bwithTenant(OrThrow)?\s*[(<]/);
  });
});

describe("ADR-0186 section 6 — sign AFTER the commit, store nothing", () => {
  test("the handler never signs: the presign call lives only in the wrapper after `await route(context)`", async () => {
    const route = await source(ROUTE);
    const handler = handlerBody(route);

    expect(handler).not.toContain("presignDownloadUrl");
    expect(handler).not.toContain("createNewsMediaR2Client");
    expect(handler).not.toContain("presign");

    const wrapperStart = route.indexOf("export const POST");
    const awaited = route.indexOf("await route(context)");
    const signed = route.indexOf("presignDownloadUrl(");

    expect(wrapperStart).toBeGreaterThan(0);
    expect(awaited).toBeGreaterThan(wrapperStart);
    expect(signed).toBeGreaterThan(awaited);
    expect(route.match(/presignDownloadUrl\(/g)).toHaveLength(1);
  });

  test("the audit row is written by the handler BEFORE the plan is handed to the wrapper", async () => {
    const handler = handlerBody(await source(ROUTE));
    const audited = handler.indexOf("recordDownloadUrlMint(");
    const planned = handler.indexOf("[MINT_PLAN] =");

    expect(audited).toBeGreaterThan(0);
    expect(planned).toBeGreaterThan(audited);
    // Request-scoped, never process-wide.
    expect(handler).toContain("[MINT_PLAN] =");
    expect(await source(ROUTE)).not.toMatch(/new (Weak)?Map\b/);
  });

  test("the rate limits run after authorization (inside the handler) and BEFORE the lookup", async () => {
    const handler = handlerBody(await source(ROUTE));
    const principal = handler.indexOf("media-download-url:principal:");
    const perObject = handler.indexOf("media-download-url:object:");
    const readiness = handler.indexOf("resolveReadyPrivateMediaConfig(");
    const lookup = handler.indexOf("resolvePrivateDownloadTarget(");

    expect(principal).toBeGreaterThan(0);
    expect(perObject).toBeGreaterThan(principal);
    expect(readiness).toBeGreaterThan(perObject);
    expect(lookup).toBeGreaterThan(readiness);
  });

  test("the limits are the owner's: 30 a minute per principal and tenant, 10 per object", async () => {
    const route = await source(ROUTE);

    expect(route).toMatch(
      /PRINCIPAL_LIMIT:\s*RateLimitConfig\s*=\s*{\s*maxAttempts:\s*30,\s*windowMs:\s*60_000\s*}/
    );
    expect(route).toMatch(
      /OBJECT_LIMIT:\s*RateLimitConfig\s*=\s*{\s*maxAttempts:\s*10,\s*windowMs:\s*60_000\s*}/
    );
  });

  test("the principal key is the authenticated principal and the tenant, never a request value", async () => {
    const handler = handlerBody(await source(ROUTE));

    expect(handler).toContain("const principalId = auth.context.tenantUserId;");
    expect(handler).toContain(
      "const authenticatedTenantId = auth.context.tenantId;"
    );
    expect(handler).toContain(
      "`media-download-url:principal:${authenticatedTenantId}:${principalId}`"
    );
    expect(handler).toContain(
      "`media-download-url:object:${authenticatedTenantId}:${objectId}`"
    );
    expect(handler).not.toMatch(
      /request\.headers|clientAddress|resolveClientIp/
    );
  });

  test("MEDIUM-2: both limiters fall back to the in-process counter when Redis fails", async () => {
    const route = await source(ROUTE);

    expect(route).toContain('LIMITER_DEPS = { onBackendError: "local"');
    expect(route.match(/checkSharedRateLimit\(/g)).toHaveLength(2);
    expect(route.match(/LIMITER_DEPS\s*\)/g)).toHaveLength(2);
  });

  test("LOW-3: the plan carries no credential and the key pair is resolved after the commit", async () => {
    const route = await source(ROUTE);
    const handler = handlerBody(route);
    const plan = route.slice(
      route.indexOf("type MintPlan"),
      route.indexOf("const MINT_PLAN")
    );

    expect(plan).not.toMatch(/config|secret|accessKey|credential/i);
    expect(handler).not.toMatch(/config:\s*ready\.config/);
    expect(route.indexOf("resolveReadyPrivateMediaConfig()")).toBeGreaterThan(
      0
    );
    expect(route.match(/resolveReadyPrivateMediaConfig\(\)/g)).toHaveLength(2);
    expect(
      route.lastIndexOf("resolveReadyPrivateMediaConfig()")
    ).toBeGreaterThan(route.indexOf("await route(context)"));
  });

  test("no idempotency record is read, written or required", async () => {
    const route = await source(ROUTE);

    expect(route).not.toMatch(
      /saveIdempotencyRecord|findIdempotencyRecord|computeRequestHash|idempotency-key/i
    );
  });

  test("the URL is returned and nowhere else: not logged, not audited", async () => {
    const route = await source(ROUTE);
    const application = await source(
      "src/modules/media-library/application/media-private-download.ts"
    );

    // The only binding of the signed URL is `const url`, used in the response.
    expect(route.match(/\burl\b/g)?.length).toBeGreaterThan(0);

    for (const logCall of route.match(/log\("[a-z]+",[\s\S]*?\);/g) ?? []) {
      expect(logCall).not.toMatch(/\burl\b|signature|objectKey|presign/);
    }

    // The audit writer takes ids and numbers; it is not even handed a key.
    const recorder = application.slice(
      application.indexOf("export async function recordDownloadUrlMint")
    );
    const attributes = recorder.match(/attributes:\s*{([^}]*)}/)?.[1] ?? "";
    const keys = [...attributes.matchAll(/(\w+):/g)].map((match) => match[1]);

    expect(keys).toEqual(["ttlSeconds", "clamped", "actorKind"]);
    expect(recorder).not.toMatch(/objectKey|object_key|public_url/);
    expect(recorder).not.toMatch(/message:\s*`/);
  });

  test("the response is no-store on every path out of the wrapper", async () => {
    const route = await source(ROUTE);

    expect(route.match(/"cache-control":\s*"no-store"/g)).toHaveLength(1);
    expect(route.match(/withNoStore\(/g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe("ADR-0186 section 3 — the private credentials have exactly three readers", () => {
  const NAMES = [
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
  ];

  async function walk(directory: string, into: string[]): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);

      if (entry.isDirectory()) await walk(full, into);
      else if (/\.(ts|astro)$/.test(entry.name)) into.push(full);
    }
  }

  test("only media-r2-config.ts (the web reader), private-media-readiness.ts (the equality check) and private-media-job-storage.ts (the one job's reader, slice S3) name them", async () => {
    const files: string[] = [];

    await walk("src", files);

    const mentioning: string[] = [];

    for (const file of files) {
      const text = await readFile(file, "utf8");

      if (NAMES.some((name) => text.includes(name))) mentioning.push(file);
    }

    expect(mentioning.sort()).toEqual([
      "src/modules/media-library/domain/media-r2-config.ts",
      "src/modules/media-library/domain/private-media-job-storage.ts",
      "src/modules/media-library/domain/private-media-readiness.ts"
    ]);
  });

  /**
   * Every file under `src` and `scripts` that LOADS `target` (a repo-relative path
   * without extension), by the job tracer's own import reader: it resolves each
   * relative specifier against the importing file, so a `.ts` suffix, a path
   * through another directory and a literal `import("...")` all count, and a type
   * -only import (erased before Bun runs) does not. A regex over the specifier
   * text saw none of the first three (audit L1 of PR #1898).
   */
  async function importersOf(target: string): Promise<string[]> {
    const files: string[] = [];

    await walk("src", files);
    await walk("scripts", files);

    const found: string[] = [];

    for (const file of files) {
      const { relative } = readImports(await readFile(file, "utf8"));

      for (const specifier of relative) {
        const resolved = path
          .relative(process.cwd(), path.resolve(path.dirname(file), specifier))
          .replace(/\.(ts|tsx|mts|js|mjs|astro)$/, "");

        if (resolved === target) {
          found.push(file);
          break;
        }
      }
    }

    return found.sort();
  }

  test("the reader file is imported by exactly one file, and that file by exactly one script (news-media:reconcile)", async () => {
    expect(
      await importersOf(
        "src/modules/media-library/domain/private-media-job-storage"
      )
    ).toEqual([
      "src/modules/media-library/application/private-reconcile-storage.ts"
    ]);
    expect(
      await importersOf(
        "src/modules/media-library/application/private-reconcile-storage"
      )
    ).toEqual(["scripts/news-media-r2-reconcile.ts"]);
  });

  test("the importer finder sees the shapes the old regex missed", () => {
    const shapes = [
      'import { x } from "./private-media-job-storage.ts";',
      'export { x } from "../domain/private-media-job-storage";',
      'const m = await import("./private-media-job-storage");',
      'import "./private-media-job-storage.ts";'
    ];

    for (const shape of shapes) {
      expect(readImports(shape).relative.length, shape).toBe(1);
    }
    // And a type-only import, which runs nothing, is not an importer.
    expect(
      readImports('import type { X } from "./private-media-job-storage";')
        .relative
    ).toEqual([]);
  });

  test("the file the public-media jobs import is not handed a private-credential READ outside the one resolver", async () => {
    const config = await source(
      "src/modules/media-library/domain/media-r2-config.ts"
    );
    const resolver = config.slice(
      config.indexOf("export function resolveNewsMediaR2PrivateConfig"),
      config.indexOf("export function findMissingNewsMediaR2PrivateVars")
    );

    for (const name of NAMES) {
      const reads = config.match(new RegExp(`env\\.${name}`, "g")) ?? [];

      expect(reads).toHaveLength(1);
      expect(resolver).toContain(`env.${name}`);
    }
  });

  test("the public-config file (reached by jobs) reads the private bucket NAME and no credential", async () => {
    const publicConfig = await source(
      "src/modules/media-library/domain/media-r2-public-config.ts"
    );

    expect(publicConfig).toContain("NEWS_MEDIA_R2_PRIVATE_BUCKET");

    for (const name of NAMES) {
      expect(publicConfig).not.toContain(name);
    }
  });
});
