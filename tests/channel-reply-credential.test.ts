/**
 * Issue #2333: the structural rules around `resolveReplyCredential`. The
 * behaviour is proven on a real login in
 * `tests/integration/channel-reply-role.integration.test.ts`.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

import { WORKER_JOB_ROLES } from "../scripts/security-readiness";
import { NEVER_DEDICATED_ROLE_MEMBERS } from "../scripts/lib/dedicated-role-membership";
import { isReplySenderShape } from "../src/modules/channel-accounts/application/channel-reply-credential-adapter";
import {
  PROVIDER_MATRIX,
  getProviderRow
} from "../src/modules/channel-accounts/domain/provider-matrix";

const ADAPTER = "channel-reply-credential-adapter";

describe("the reply credential path (#2333)", () => {
  test("only a Facebook Page and an Instagram professional account are reply senders", () => {
    const shapes = Object.keys(PROVIDER_MATRIX).flatMap((provider) =>
      Object.keys(getProviderRow(provider)?.kinds ?? {})
        .filter((kind) => isReplySenderShape(provider, kind))
        .map((kind) => `${provider}/${kind}`)
    );

    expect(shapes.sort()).toEqual([
      "facebook/page",
      "instagram/professional_account"
    ]);
    expect(isReplySenderShape("facebook", "constructor")).toBe(false);
    expect(isReplySenderShape("constructor", "page")).toBe(false);
  });

  test("closed by default: no job, route or module composes it", () => {
    const users: string[] = [];
    let scanned = 0;

    for (const root of ["src", "scripts"]) {
      for (const file of new Glob("**/*.{ts,tsx,mts,astro}").scanSync(root)) {
        scanned += 1;

        if (file.endsWith(`${ADAPTER}.ts`)) continue;
        if (readFileSync(`${root}/${file}`, "utf8").includes(ADAPTER)) {
          users.push(`${root}/${file}`);
        }
      }
    }

    expect(scanned).toBeGreaterThan(500);
    expect(users).toEqual([]);
  });

  test("the role is held to the rules of every other job role", () => {
    expect(WORKER_JOB_ROLES).toContain("awcms_channel_reply");
    expect(NEVER_DEDICATED_ROLE_MEMBERS).toContain("awcms_channel_reply");
  });
});
