/**
 * Manual purge endpoints and the legal-hold guard (Issue #2107). No database:
 * a recording tagged-template stub captures the SQL the shared gate issues, and
 * source scans pin how each of the four purge routes wires it.
 *
 * The behavioural proof (a held post, page, institution and media object stays,
 * an unheld one purges, a hold committed concurrently is honored with two real
 * sessions) is `tests/integration/manual-purge-legal-hold.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  LEGAL_HOLD_ACTIVE_CODE,
  refuseManualPurgeUnderLegalHold
} from "../src/lib/retention/manual-purge-legal-hold";
import { collectAllLifecycleDescriptorKeys } from "../src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import {
  BLOG_INSTITUTIONS_LIFECYCLE_KEY,
  BLOG_PAGES_LIFECYCLE_KEY,
  BLOG_POSTS_LIFECYCLE_KEY
} from "../src/modules/blog-content/domain/blog-lifecycle-keys";
import { listModules } from "../src/modules";

const ROOT = join(import.meta.dir, "..");
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTOR = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RESOURCE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

type Recorded = { text: string; values: unknown[] };

function recordingTx(holds: unknown[] = []): {
  tx: Bun.SQL;
  log: Recorded[];
} {
  const log: Recorded[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();

    log.push({ text, values });

    return Promise.resolve(
      text.includes("FROM awcms_data_lifecycle_legal_holds") ? holds : []
    );
  }) as unknown as Bun.SQL;

  return { tx, log };
}

const target = {
  descriptorKey: "blog_content.blog_posts",
  moduleKey: "blog_content",
  resourceType: "blog_post",
  resourceId: RESOURCE,
  auditAction: "blog.post.purge_refused_legal_hold"
};

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

describe("refuseManualPurgeUnderLegalHold", () => {
  test("not held: returns null, takes the shared lock first, and writes no audit row", async () => {
    const { tx, log } = recordingTx([]);

    expect(
      await refuseManualPurgeUnderLegalHold(tx, TENANT, ACTOR, target)
    ).toBeNull();

    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[1]!.text).toContain("awcms_data_lifecycle_legal_holds");
    expect(log.some((entry) => entry.text.includes("awcms_audit_events"))).toBe(
      false
    );
  });

  test("held (tenant-wide hold): refuses with 409 LEGAL_HOLD_ACTIVE after the lock and the read, and audits at warning", async () => {
    const { tx, log } = recordingTx([
      { id: "h1", tenant_id: TENANT, descriptor_key: null, status: "active" }
    ]);

    const response = await refuseManualPurgeUnderLegalHold(
      tx,
      TENANT,
      ACTOR,
      target,
      "corr-1"
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(409);

    const body = (await response!.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };

    expect(body.success).toBe(false);
    expect(body.error.code).toBe(LEGAL_HOLD_ACTIVE_CODE);
    expect(LEGAL_HOLD_ACTIVE_CODE).toBe("LEGAL_HOLD_ACTIVE");

    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[1]!.text).toContain("awcms_data_lifecycle_legal_holds");

    const audit = log.find((entry) =>
      entry.text.includes("awcms_audit_events")
    );

    expect(audit).toBeDefined();

    const payload = JSON.stringify(audit!.values);

    expect(payload).toContain("warning");
    expect(payload).toContain("blog.post.purge_refused_legal_hold");
    expect(payload).toContain(RESOURCE);
    // The refusal states no hold id, title, slug or key.
    expect(payload).not.toContain("h1");
  });

  test("a hold scoped to ANOTHER descriptor does not refuse", async () => {
    const { tx } = recordingTx([
      {
        id: "h2",
        tenant_id: TENANT,
        descriptor_key: "sync_storage.sync_inbox",
        status: "active"
      }
    ]);

    expect(
      await refuseManualPurgeUnderLegalHold(tx, TENANT, ACTOR, target)
    ).toBeNull();
  });

  test("a hold scoped to the descriptor refuses; a released hold does not", async () => {
    const scoped = (status: string) =>
      recordingTx([
        {
          id: "h3",
          tenant_id: TENANT,
          descriptor_key: target.descriptorKey,
          status
        }
      ]).tx;

    expect(
      (await refuseManualPurgeUnderLegalHold(
        scoped("active"),
        TENANT,
        ACTOR,
        target
      ))!.status
    ).toBe(409);
    expect(
      await refuseManualPurgeUnderLegalHold(
        scoped("released"),
        TENANT,
        ACTOR,
        target
      )
    ).toBeNull();
  });
});

describe("the descriptor keys the routes ask about", () => {
  test("the institution key is a registered descriptor, so a hold can be scoped to it", () => {
    const keys = collectAllLifecycleDescriptorKeys(listModules());

    expect(keys).toContain(BLOG_INSTITUTIONS_LIFECYCLE_KEY);
  });

  test("posts and pages have no registered descriptor yet: only a tenant-wide hold protects them today", () => {
    const keys = collectAllLifecycleDescriptorKeys(listModules());

    // If this starts failing, a descriptor was registered: good. Keep the
    // constants equal to the registered keys so a scoped hold matches the routes.
    expect(keys).not.toContain(BLOG_POSTS_LIFECYCLE_KEY);
    expect(keys).not.toContain(BLOG_PAGES_LIFECYCLE_KEY);
  });
});

describe("every manual purge route runs the guard before its delete", () => {
  const ROUTES: {
    path: string;
    key: string;
    deleteCall: string;
  }[] = [
    {
      path: "src/pages/api/v1/blog/posts/[id]/purge.ts",
      key: "BLOG_POSTS_LIFECYCLE_KEY",
      deleteCall: "await purgeBlogPost("
    },
    {
      path: "src/pages/api/v1/blog/pages/[id]/purge.ts",
      key: "BLOG_PAGES_LIFECYCLE_KEY",
      deleteCall: "await purgeBlogPage("
    },
    {
      path: "src/pages/api/v1/blog/institutions/[id]/purge.ts",
      key: "BLOG_INSTITUTIONS_LIFECYCLE_KEY",
      deleteCall: "await purgeInstitution("
    },
    {
      path: "src/pages/api/v1/media/objects/[id]/purge.ts",
      key: "MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY",
      deleteCall: "await purgeNewsMediaObject("
    }
  ];

  for (const route of ROUTES) {
    test(route.path, () => {
      const source = read(route.path);
      const guard = source.indexOf("await refuseManualPurgeUnderLegalHold(");
      const del = source.indexOf(route.deleteCall);
      const idempotencyLookup = source.indexOf("findIdempotencyRecord(");
      const idempotencySave = source.indexOf("await saveIdempotencyRecord(");
      const refusalReturn = source.indexOf("return legalHoldRefusal;");

      expect(guard).toBeGreaterThan(-1);
      expect(del).toBeGreaterThan(-1);
      // After the idempotent replay branch, before the delete.
      expect(guard).toBeGreaterThan(idempotencyLookup);
      expect(guard).toBeLessThan(del);
      // The refusal is returned, never stored for replay.
      expect(refusalReturn).toBeGreaterThan(guard);
      expect(refusalReturn).toBeLessThan(del);
      expect(refusalReturn).toBeLessThan(idempotencySave);
      // Asks the descriptor this route owns.
      expect(source).toContain(`descriptorKey: ${route.key}`);
      // One purge, one guard: the route does not call the adapter itself.
      expect(source).not.toContain("legalHoldGuardPortAdapter");
    });
  }

  test("each route's OpenAPI operation documents LEGAL_HOLD_ACTIVE on its 409", () => {
    const spec = read("openapi/awcms-public-api.openapi.yaml");

    for (const [path, next] of [
      ["/api/v1/blog/posts/{id}/purge:", "/api/v1/blog/posts/{id}/quality"],
      ["/api/v1/blog/pages/{id}/purge:", "/api/v1/blog/terms:"],
      ["/api/v1/blog/institutions/{id}/purge:", "/api/v1/blog/search:"],
      [
        "/api/v1/media/objects/{id}/purge:",
        "/api/v1/media/objects/{id}/download"
      ]
    ] as const) {
      const start = spec.indexOf(`\n  ${path}`);

      expect(start, path).toBeGreaterThan(-1);

      const end = spec.indexOf(`\n  ${next}`, start + 1);
      const block = spec.slice(start, end === -1 ? undefined : end);

      expect(block, path).toContain("LEGAL_HOLD_ACTIVE");
    }
  });
});
