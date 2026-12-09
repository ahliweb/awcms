/**
 * Issue #1908 — the self-service rename (`PATCH /api/v1/auth/profile`) holds the
 * same line the SSO JIT name holds (#1901): it will not store an address, a name
 * that renders as nothing, or a name carrying bidirectional controls.
 *
 * Until then the route trimmed and measured only, so a person could type their
 * login email (or a fullwidth-`@` lookalike) straight back into the column the
 * directory screens render and search.
 *
 * MUTATION PROOFS (run, not assumed):
 * - Replace `normalizeOwnDisplayName(trimmed)` in `auth/profile.ts` by `trimmed`
 *   -> every "refuses" test and the "stores the normalised form" test go RED.
 * - Make `normalizeIdpNameClaim` skip the `@` check -> the address and
 *   lookalike tests go RED.
 * - Make it skip the visible-character check -> the blank-name tests go RED.
 * - Put a `trimmed.length <= 200` (UTF-16) pre-check back in front of the
 *   normaliser -> "the ceiling counts code points" goes RED.
 * - Make `displayName` required again in `prepare` -> "a save that sends only
 *   the byline works ..." goes RED.
 *
 * WORLD 2 (harness.ts): real route handler against the migrated database.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { PATCH as profilePATCH } from "../../src/pages/api/v1/auth/profile";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";

const TENANT = "a1908a1a-a1a1-4a1a-8a1a-a1908a1a0001";
const PROFILE = "a1908a1a-0000-4a1a-8a1a-a1908a1a0002";
const IDENTITY = "a1908a1a-0000-4a1a-8a1a-a1908a1a0003";
const TENANT_USER = "a1908a1a-0000-4a1a-8a1a-a1908a1a0004";
const LOGIN = "rename-1908@example.test";
const ORIGINAL = "Original Name";

let handlerReady = false;
let sessionToken = "";

async function seed(): Promise<void> {
  const sql = getHandlerAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'rename-1908', 'Rename 1908', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
  await sql`
    INSERT INTO awcms_profiles (id, tenant_id, profile_type, display_name)
    VALUES (${PROFILE}, ${TENANT}, 'person', ${ORIGINAL})
  `;
  await sql`
    INSERT INTO awcms_identities
      (id, tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${IDENTITY}, ${TENANT}, ${PROFILE}, ${LOGIN}, 'not-a-real-hash', 'active')
  `;
  await sql`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id, status)
    VALUES (${TENANT_USER}, ${TENANT}, ${IDENTITY}, 'active')
  `;

  sessionToken = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${TENANT}, ${IDENTITY}, ${hashSessionToken(sessionToken)},
            now() + interval '1 hour')
  `;
}

function headers(): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-awcms-tenant-id": TENANT,
    authorization: `Bearer ${sessionToken}`
  };
}

async function rename(displayName: unknown) {
  return invoke<{
    success?: boolean;
    data?: { displayName: string };
    error?: { code: string; message: string; details?: unknown };
  }>(profilePATCH, {
    method: "PATCH",
    path: "/api/v1/auth/profile",
    headers: headers(),
    body: { displayName }
  });
}

async function stored(): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    SELECT display_name FROM awcms_profiles WHERE id = ${PROFILE}
  `) as { display_name: string }[];

  return rows[0]!.display_name;
}

const describeOrSkip = integrationEnabled ? describe : describe.skip;

describeOrSkip(
  "self-service rename refuses what #1901 refuses (Issue #1908)",
  () => {
    beforeAll(async () => {
      handlerReady = await ensureHandlerDatabaseReady();
    });

    afterAll(async () => {
      if (handlerReady) await teardownHandlerDatabase();
    });

    beforeEach(async () => {
      if (!handlerReady) return;
      await resetHandlerDatabase();
      await seed();
    });

    afterEach(async () => {
      if (handlerReady) await resetHandlerDatabase();
    });

    test("an ordinary name is stored in its normalised form", async () => {
      if (!handlerReady) return;
      // NON-VACUOUS: without an accepted case, every refusal below would also
      // pass against a route that refused everything.
      const res = await rename("  Ada ‮  Lovelace ");

      expect(res.status).toBe(200);
      expect(res.body.data?.displayName).toBe("Ada Lovelace");
      expect(await stored()).toBe("Ada Lovelace");
    });

    test("a name of exactly the ceiling is accepted and one more is refused", async () => {
      if (!handlerReady) return;
      expect((await rename("a".repeat(200))).status).toBe(200);
      expect((await rename("a".repeat(201))).status).toBe(400);
    });

    test("the ceiling counts code points, not UTF-16 units", async () => {
      if (!handlerReady) return;
      // 150 astral characters are 300 UTF-16 units but a valid 150-character
      // name, which is what the OpenAPI `maxLength` says.
      const astral = "\u{20000}";

      expect((await rename(astral.repeat(150))).status).toBe(200);
      expect(await stored()).toBe(astral.repeat(150));
      expect((await rename(astral.repeat(200))).status).toBe(200);
      expect((await rename(astral.repeat(201))).status).toBe(400);
    });

    test("a save that sends only the byline works even when the stored name is an address", async () => {
      if (!handlerReady) return;
      // A name written before #1901 can be the login email, which no rename would
      // accept now; it must not block every other change on the same form.
      await getHandlerAdminSql()`
      UPDATE awcms_profiles SET display_name = ${LOGIN} WHERE id = ${PROFILE}
    `;

      const res = await invoke<{
        data?: { displayName: string; publicBylineName: string | null };
      }>(profilePATCH, {
        method: "PATCH",
        path: "/api/v1/auth/profile",
        headers: headers(),
        body: { publicBylineName: "Reporter" }
      });

      expect(res.status).toBe(200);
      expect(res.body.data?.publicBylineName).toBe("Reporter");
      // The answer still carries the (unchanged) stored name, and nothing wrote it.
      expect(res.body.data?.displayName).toBe(LOGIN);
      expect(await stored()).toBe(LOGIN);
    });

    test("a body with neither field, or a null name, is refused", async () => {
      if (!handlerReady) return;
      for (const body of [{}, { displayName: null }, { displayName: 5 }]) {
        const res = await invoke(profilePATCH, {
          method: "PATCH",
          path: "/api/v1/auth/profile",
          headers: headers(),
          body
        });

        expect(res.status).toBe(400);
      }

      expect(await stored()).toBe(ORIGINAL);
    });

    test("the login email itself is refused, and the name is left as it was", async () => {
      if (!handlerReady) return;
      const res = await rename(LOGIN);

      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_ERROR");
      expect(await stored()).toBe(ORIGINAL);
    });

    test("an address in disguise is refused: a fullwidth or small @, or an address inside a longer name", async () => {
      if (!handlerReady) return;
      for (const value of [
        "ada@example.test",
        "ada＠example.test",
        "ada﹫example.test",
        "Ada (ada@example.test)"
      ]) {
        const res = await rename(value);

        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_ERROR");
      }

      expect(await stored()).toBe(ORIGINAL);
    });

    test("a name that renders as nothing is refused", async () => {
      if (!handlerReady) return;
      for (const value of ["​", "‮", "ㅤ", "ᅟᅠ", "͏", "...", "﻿"]) {
        const res = await rename(value);

        expect(res.status).toBe(400);
      }

      expect(await stored()).toBe(ORIGINAL);
    });

    test("the refusal is one fixed message and never echoes the value", async () => {
      if (!handlerReady) return;
      const res = await rename("secret-token@example.test");

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("secret-token");
      expect(JSON.stringify(res.body)).not.toContain("example.test");
    });

    test("a non-string is still refused", async () => {
      if (!handlerReady) return;
      expect((await rename(42)).status).toBe(400);
      expect((await rename(null)).status).toBe(400);
      expect(await stored()).toBe(ORIGINAL);
    });
  }
);
