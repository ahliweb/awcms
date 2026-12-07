/**
 * Private media objects, ADR-0186 slice S1 (Issue #1745): the parts that need
 * no database. The rule that a private object is never a public reference, the
 * migrations' reviewed shape, and the download permission's classification.
 * The database behaviour is `tests/integration/media-private-visibility.integration.test.ts`.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import {
  isNewsMediaObjectSafeForPublicReference,
  type NewsMediaObjectStatus,
  type NewsMediaVisibility
} from "../src/modules/media-library/application/media-object-directory";
import { MEDIA_PERMISSIONS } from "../src/modules/media-library/domain/media-permissions";
import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";

const STATUSES: NewsMediaObjectStatus[] = [
  "pending_upload",
  "uploaded",
  "verified",
  "attached",
  "orphaned",
  "deleted",
  "failed"
];
const VISIBILITIES: NewsMediaVisibility[] = ["public", "private"];

describe("isNewsMediaObjectSafeForPublicReference", () => {
  test("is true only for a PUBLIC object in a safe status: every other pair is false", () => {
    for (const status of STATUSES) {
      for (const visibility of VISIBILITIES) {
        const expected =
          visibility === "public" &&
          (status === "verified" || status === "attached");

        expect(
          isNewsMediaObjectSafeForPublicReference({ status, visibility }),
          `${visibility}/${status}`
        ).toBe(expected);
      }
    }
  });

  test("a private object is never safe, in any status (the rule the type forces every consumer to ask)", () => {
    for (const status of STATUSES) {
      expect(
        isNewsMediaObjectSafeForPublicReference({
          status,
          visibility: "private"
        })
      ).toBe(false);
    }
  });
});

describe("migrations 890-892", () => {
  const read = (name: string) => readFileSync(`sql/${name}`, "utf8");
  const code = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");

  test("890 adds the class with a closed default, frees public_url and binds it to the class", () => {
    const sql = code(read("890_awcms_media_registry_visibility.sql"));

    expect(sql).toContain("visibility text NOT NULL DEFAULT 'public'");
    expect(sql).toContain("ALTER COLUMN public_url DROP NOT NULL");
    expect(sql).toContain("CHECK (visibility IN ('public', 'private'))");
    expect(sql).toMatch(
      /\(visibility = 'public' AND public_url IS NOT NULL\)\s+OR\s+\(visibility = 'private' AND public_url IS NULL\)/
    );
  });

  test("891 seeds exactly one tenant-scope permission, to no role and to no existing tenant", () => {
    const sql = code(read("891_awcms_media_download_permission.sql"));

    expect(sql).toContain("'media_library', 'media', 'download'");
    expect(sql).not.toContain("platform");
    // No grant of any kind: a new tenant's owner gets it from the blanket grant
    // of every tenant-scope permission; no other role and no backfill (owner
    // decision 4 of ADR-0186).
    expect(sql).not.toContain("awcms_role_permissions");
    expect(sql).not.toContain("'read'");
  });

  test("892 refuses a change of visibility for every role and a private attached row", () => {
    const sql = code(read("892_awcms_media_visibility_set_once.sql"));

    expect(sql).toContain("BEFORE UPDATE OF visibility");
    expect(sql).toContain("NEW.visibility IS DISTINCT FROM OLD.visibility");
    // No role carve-out: the worker guard of sql/870 returns early for
    // everyone but awcms_worker; this one must NOT have such an exit.
    expect(sql).not.toContain("current_user");
    expect(sql).not.toContain("session_user");
    expect(sql).toContain(
      "CHECK (visibility = 'public' OR status <> 'attached')"
    );
  });
});

describe("media_library.media.download", () => {
  test("is a distinct key from read, and classified high-risk", () => {
    expect(MEDIA_PERMISSIONS.download).toBe("media_library.media.download");
    expect(MEDIA_PERMISSIONS.download).not.toBe(MEDIA_PERMISSIONS.read);
    expect(isHighRiskAction("download")).toBe(true);
    // The metadata bar stays what it was.
    expect(isHighRiskAction("read")).toBe(false);
  });
});
