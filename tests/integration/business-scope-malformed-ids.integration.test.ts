/**
 * A business-scope id that is not a UUID is a validation error (Issue #2395),
 * through the REAL route handlers against a real PostgreSQL.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  GET as listAssignments,
  POST as createAssignment
} from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as revokeAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/[id]/revoke";
import { POST as createException } from "../../src/pages/api/v1/identity/business-scope/exceptions/index";
import { POST as approveException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/approve";
import { POST as rejectException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/reject";
import { POST as revokeException } from "../../src/pages/api/v1/identity/business-scope/exceptions/[id]/revoke";

const BASE = "/api/v1/identity/business-scope";
const SOME_ID = "0b0c6f3e-6f0a-4c7e-9a55-2f7f2f9d1a11";

let tenantId = "";
let token = "";
let ready = false;

const suite = integrationEnabled ? describe : describe.skip;

type Handler = Parameters<typeof invoke>[0];
type Answer = { error?: { code: string; message?: string } };

function call(
  handler: Handler,
  path: string,
  options: { body?: Record<string, unknown>; id?: string } = {}
) {
  return invoke<Answer>(handler, {
    method: options.body ? "POST" : "GET",
    path,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      "idempotency-key": crypto.randomUUID()
    },
    body: options.body,
    params: options.id === undefined ? {} : { id: options.id },
    locals: { correlationId: crypto.randomUUID() }
  });
}

suite("business-scope routes and an id that is not a UUID", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
    if (!ready) return;

    await resetHandlerDatabase();

    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Scope Id Co",
          tenantCode: "scope-id-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: "scope-id-owner@example.com",
          ownerPassword: randomBytes(12).toString("hex") + "-Aa1!",
          ownerDisplayName: "Owner"
        },
        cookies: createCookieJar()
      }
    );

    tenantId = setup.body.data.tenantId;

    const sql = getHandlerAdminSql();
    const owner = (await sql`
      SELECT identity_id FROM awcms_tenant_users WHERE tenant_id = ${tenantId}
    `) as { identity_id: string }[];

    token = generateSessionToken();
    await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${owner[0]!.identity_id}, ${hashSessionToken(token)},
              now() + interval '8 hours')
    `;
  });

  afterAll(async () => {
    if (ready) await teardownHandlerDatabase();
  });

  const expectRefused = (answer: { status: number; body: Answer }) => {
    expect([answer.status, answer.body.error?.code]).toEqual([
      400,
      "VALIDATION_ERROR"
    ]);
  };

  test.each([
    ["assignment revoke", revokeAssignment, "assignments", "revoke"],
    ["exception approve", approveException, "exceptions", "approve"],
    ["exception reject", rejectException, "exceptions", "reject"],
    ["exception revoke", revokeException, "exceptions", "revoke"]
  ])("%s: the id in the path", async (_label, handler, kind, action) => {
    if (!ready) return;

    expectRefused(
      await call(handler as Handler, `${BASE}/${kind}/nope/${action}`, {
        id: "nope",
        body: { revokeReason: "r", decisionReason: "r" }
      })
    );
  });

  test("the assignment list: tenantUserId in the query", async () => {
    if (!ready) return;

    expectRefused(
      await call(listAssignments, `${BASE}/assignments?tenantUserId=nope`)
    );
  });

  test.each(["tenantUserId", "roleId", "scopeId"])(
    "a new assignment: %s",
    async (field) => {
      if (!ready) return;

      expectRefused(
        await call(createAssignment, `${BASE}/assignments`, {
          body: {
            tenantUserId: SOME_ID,
            roleId: SOME_ID,
            scopeType: "office",
            scopeId: SOME_ID,
            reason: "r",
            [field]: "nope"
          }
        })
      );
    }
  );

  test.each(["roleId", "scopeId"])(
    "a new assignment: an empty %s",
    async (field) => {
      if (!ready) return;

      expectRefused(
        await call(createAssignment, `${BASE}/assignments`, {
          body: {
            tenantUserId: SOME_ID,
            scopeType: "office",
            scopeId: SOME_ID,
            reason: "r",
            [field]: ""
          }
        })
      );
    }
  );

  test("a new exception: an empty scopeId", async () => {
    if (!ready) return;

    expectRefused(
      await call(createException, `${BASE}/exceptions`, {
        body: {
          ruleKey: "identity_access.scope_grant_vs_revoke",
          subjectTenantUserId: SOME_ID,
          scopeType: "office",
          scopeId: "",
          justification: "r",
          effectiveTo: new Date(Date.now() + 86_400_000).toISOString()
        }
      })
    );
  });

  test.each(["subjectTenantUserId", "scopeId"])(
    "a new exception: %s",
    async (field) => {
      if (!ready) return;

      expectRefused(
        await call(createException, `${BASE}/exceptions`, {
          body: {
            ruleKey: "identity_access.scope_grant_vs_revoke",
            subjectTenantUserId: SOME_ID,
            scopeType: "office",
            scopeId: SOME_ID,
            justification: "r",
            effectiveTo: new Date(Date.now() + 86_400_000).toISOString(),
            [field]: "nope"
          }
        })
      );
    }
  );
});
