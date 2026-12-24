/**
 * A time on a day that does not exist gets a 400 that names the field (Issue
 * #2293), from the routes that read the time themselves and from the form
 * drafts, which pass it on to PostgreSQL as text. The other validators:
 * `tests/time-inputs-real-days.test.ts`.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as createGrant } from "../../src/pages/api/v1/access/delegated-grants/index";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as createHold } from "../../src/pages/api/v1/data-lifecycle/legal-holds";
import { POST as createDraft } from "../../src/pages/api/v1/form-drafts/index";
import { POST as createAssignment } from "../../src/pages/api/v1/identity/business-scope/assignments/index";
import { POST as createException } from "../../src/pages/api/v1/identity/business-scope/exceptions/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const ID = "00000000-0000-4000-8000-0000000000dd";
const NO_SUCH_DAY = "2099-02-30T01:00:00Z";

const GRANT = { partnerTenantId: ID, roleId: ID, purpose: "Support" };
const HOLD = {
  scopeDescription: "All records",
  reason: "A dispute",
  authorityReference: "Letter 1"
};
const ASSIGNMENT = { tenantUserId: ID, scopeType: "office", scopeId: ID };
const EXCEPTION = {
  ruleKey: "a.rule",
  subjectTenantUserId: ID,
  justification: "Nobody else is available this week.",
  effectiveTo: "2099-03-10T00:00:00Z"
};
const DRAFT = {
  moduleKey: "admin_examples",
  wizardKey: "wizard_fixture",
  currentStep: "one",
  payload: {}
};

const suite = integrationEnabled ? describe : describe.skip;

suite("a time on a day that does not exist", () => {
  let headers: Record<string, string>;

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "real-days-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Real Days Co",
          tenantCode: "real-days-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: loginIdentifier,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    const tenant = {
      "content-type": "application/json",
      "x-awcms-tenant-id": setup.body.data.tenantId
    };
    const login = await invoke<{ data: { token: string } }>(authLogin, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: tenant,
      body: { loginIdentifier, password: OWNER_PASSWORD },
      cookies: createCookieJar()
    });

    headers = { ...tenant, authorization: `Bearer ${login.body.data.token}` };
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  test.each<[string, APIRoute, string, object, string]>([
    [
      "a delegated grant",
      createGrant,
      "/api/v1/access/delegated-grants",
      { ...GRANT, expiresAt: NO_SUCH_DAY },
      "expiresAt must be an ISO date."
    ],
    [
      "a legal hold",
      createHold,
      "/api/v1/data-lifecycle/legal-holds",
      { ...HOLD, endsAt: NO_SUCH_DAY },
      "endsAt must be a valid date when provided."
    ],
    [
      "the start of a scoped role",
      createAssignment,
      "/api/v1/identity/business-scope/assignments",
      { ...ASSIGNMENT, effectiveFrom: NO_SUCH_DAY },
      "effectiveFrom must be a valid date."
    ],
    [
      "the end of a scoped role",
      createAssignment,
      "/api/v1/identity/business-scope/assignments",
      { ...ASSIGNMENT, effectiveTo: NO_SUCH_DAY },
      "effectiveTo must be a valid date when provided."
    ],
    [
      "the start of an exception",
      createException,
      "/api/v1/identity/business-scope/exceptions",
      { ...EXCEPTION, effectiveFrom: NO_SUCH_DAY },
      "effectiveFrom must be a valid date."
    ],
    [
      "the end of an exception",
      createException,
      "/api/v1/identity/business-scope/exceptions",
      { ...EXCEPTION, effectiveTo: NO_SUCH_DAY },
      "effectiveTo must be a valid date."
    ],
    [
      "a form draft",
      createDraft,
      "/api/v1/form-drafts",
      { ...DRAFT, expiresAt: NO_SUCH_DAY },
      "expiresAt must be a valid ISO 8601 timestamp."
    ]
  ])("%s", async (_name, handler, path, body, message) => {
    const response = await invoke(handler, {
      method: "POST",
      path,
      routePattern: path,
      headers: { ...headers, "idempotency-key": crypto.randomUUID() },
      body,
      locals: { correlationId: crypto.randomUUID() }
    });

    expect(JSON.stringify(response.body)).toContain(message);
    expect(response.status).toBe(400);
  });
});
