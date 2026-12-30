/**
 * An optional field of the SEO routes with a value of another type gets a 400
 * that names it, and nothing is stored (Issue #2430). Such a value counted as a
 * field that was not sent: a site name became empty, and a rule for one locale
 * became a rule for all of them. The delete reason of a rule is checked here too:
 * one that is too long gets its 400 before the rule is deleted.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { PUT as saveConfig } from "../../src/pages/api/v1/seo/config";
import {
  DELETE as removeRedirect,
  PUT as changeRedirect
} from "../../src/pages/api/v1/seo/redirects/[id]";
import { POST as captureChange } from "../../src/pages/api/v1/seo/redirects/capture-url-change";
import { POST as importRedirects } from "../../src/pages/api/v1/seo/redirects/import";
import { POST as createRedirect } from "../../src/pages/api/v1/seo/redirects/index";
import { POST as validateRedirect } from "../../src/pages/api/v1/seo/redirects/validate";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const TEXT_SETTINGS = [
  "siteName",
  "defaultMetaDescription",
  "twitterSiteHandle",
  "organizationName",
  "feedTitle",
  "feedDescription"
];
const MEDIA_SETTINGS = [
  "defaultSocialMediaId",
  "organizationLogoMediaId",
  "feedLogoMediaId"
];
const SCOPE_AND_REASON = ["localeScope", "domainScopeHost", "reason"];

type Reply = {
  data: {
    id: string;
    valid: boolean;
    errors: { field: string; message: string }[];
  };
};

const suite = integrationEnabled ? describe : describe.skip;

suite("the optional fields of the SEO routes", () => {
  let owner: Record<string, string>;

  const send = (
    handler: APIRoute,
    method: string,
    path: string,
    body: unknown,
    id?: string
  ) =>
    invoke<Reply>(handler, {
      method,
      path: id ? `${path}/${id}` : path,
      routePattern: id ? `${path}/[id]` : path,
      ...(id ? { params: { id } } : {}),
      headers: { ...owner, "idempotency-key": crypto.randomUUID() },
      body,
      locals: { correlationId: crypto.randomUUID() }
    });

  const redirects = "/api/v1/seo/redirects";
  const rule = (fields: object = {}) => ({
    sourcePath: `/${crypto.randomUUID()}`,
    target: "/new",
    ...fields
  });
  const change = (fields: object = {}) => ({
    oldPath: `/${crypto.randomUUID()}`,
    newPath: "/new",
    changeType: "slug_change",
    ...fields
  });
  const create = (fields?: object) =>
    send(createRedirect, "POST", redirects, rule(fields));
  const update = (id: string, fields: object) =>
    send(changeRedirect, "PUT", redirects, { target: "/new", ...fields }, id);
  const capture = (fields?: object) =>
    send(
      captureChange,
      "POST",
      `${redirects}/capture-url-change`,
      change(fields)
    );
  const check = (fields?: object) =>
    send(validateRedirect, "POST", `${redirects}/validate`, rule(fields));
  const bulk = (fields?: object) =>
    send(importRedirects, "POST", `${redirects}/import`, {
      redirects: [rule(), rule(fields)]
    });
  const configure = (fields: object) =>
    send(saveConfig, "PUT", "/api/v1/seo/config", fields);

  const stored = async () => [
    ...(await getHandlerAdminSql()`
      SELECT * FROM awcms_seo_redirects ORDER BY id
    `)
  ];
  const settings = async () => [
    ...(await getHandlerAdminSql()`SELECT * FROM awcms_seo_tenant_settings`)
  ];

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    await resetHandlerDatabase();

    const loginIdentifier = "seo-fields-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "SEO Fields Co",
          tenantCode: "seo-fields-co",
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

    owner = { ...tenant, authorization: `Bearer ${login.body.data.token}` };
    expect((await configure({ siteName: "Harbour News" })).status).toBe(200);
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  test("a delete reason over 500 characters is refused and nothing is deleted", async () => {
    const created = await create();
    const id = created.body.data.id;
    const remove = (reason: string) =>
      send(removeRedirect, "DELETE", redirects, { reason }, id);
    const state = async () => {
      const [row] = (await getHandlerAdminSql()`
        SELECT
          (SELECT deleted_at IS NOT NULL FROM awcms_seo_redirects WHERE id = ${id}) AS deleted,
          (SELECT count(*)::int FROM awcms_audit_events
            WHERE resource_id = ${id} AND action = 'seo_distribution.redirect.deleted') AS audits
      `) as { deleted: boolean; audits: number }[];

      return row;
    };

    expect((await remove("x".repeat(501))).status).toBe(400);
    expect(await state()).toEqual({ deleted: false, audits: 0 });

    // The limit itself is accepted.
    expect((await remove("x".repeat(500))).status).toBe(200);
    expect(await state()).toEqual({ deleted: true, audits: 1 });
  });

  test.each([...TEXT_SETTINGS, ...MEDIA_SETTINGS])(
    "the settings are not saved with a wrong %s",
    async (field) => {
      const before = await settings();
      const message = MEDIA_SETTINGS.includes(field)
        ? "Must be a media object UUID or null."
        : "Must be a string or null.";

      for (const value of [7, false, ["a"], { text: "a" }]) {
        const response = await configure({ [field]: value });

        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain(
          JSON.stringify({ field, message })
        );
      }
      expect(await settings()).toEqual(before);
    }
  );

  test("settings that are null, empty or left out are empty, as before", async () => {
    const fields = [...TEXT_SETTINGS, ...MEDIA_SETTINGS];

    for (const value of [null, "", undefined]) {
      const response = await configure(
        Object.fromEntries(fields.map((field) => [field, value]))
      );

      expect(response.status).toBe(200);
      expect(response.body.data).toMatchObject(
        Object.fromEntries(fields.map((field) => [field, null]))
      );
    }
  });

  test.each<[string, unknown[], string]>([
    ...SCOPE_AND_REASON.map((field): [string, unknown[], string] => [
      field,
      [7, false, ["en"], { text: "en" }],
      "Must be a string or null."
    ]),
    ["preserveQuery", ["true", 1, null], "Must be a boolean."]
  ])(
    "a rule is neither created, changed, imported nor called valid with a wrong %s",
    async (field, values, message) => {
      const { id } = (await create()).body.data;
      const before = await stored();
      const problem = JSON.stringify({ field, message });

      for (const value of values) {
        for (const response of [
          await create({ [field]: value }),
          await update(id, { [field]: value })
        ]) {
          expect(response.status).toBe(400);
          expect(JSON.stringify(response.body)).toContain(problem);
        }

        const checked = await check({ [field]: value });
        expect(checked.body.data.valid).toBe(false);
        expect(checked.body.data.errors).toEqual([{ field, message }]);
        expect(JSON.stringify((await bulk({ [field]: value })).body)).toContain(
          problem
        );
      }
      expect(await stored()).toEqual(before);
    }
  );

  test.each<[string, unknown[], string]>([
    ...SCOPE_AND_REASON.map((field): [string, unknown[], string] => [
      field,
      [7, false, ["en"]],
      `${field} must be a string or null.`
    ]),
    [
      "policy",
      [7, null, "", "Create", "delete", ["create"]],
      "policy must be one of skip, propose, create."
    ]
  ])(
    "a changed address is not captured with a wrong %s",
    async (field, values, message) => {
      const before = await stored();

      for (const value of values) {
        const response = await capture({ [field]: value });

        expect(response.status).toBe(400);
        expect(JSON.stringify(response.body)).toContain(message);
      }
      expect(await stored()).toEqual(before);
    }
  );

  test("a rule and a captured change keep the values that are right", async () => {
    const fields = { localeScope: "en", reason: "Moved" };
    const nothing = { localeScope: null, domainScopeHost: null, reason: null };
    const made = await create({ ...fields, preserveQuery: true });

    expect(made.body.data).toMatchObject({ ...fields, preserveQuery: true });
    expect((await create(nothing)).status).toBe(200);
    expect((await check(nothing)).body.data.valid).toBe(true);
    expect((await update(made.body.data.id, nothing)).body.data).toMatchObject({
      ...nothing,
      preserveQuery: false
    });
    for (const policy of ["skip", "propose", "create"]) {
      expect((await capture({ ...nothing, policy })).status).toBe(200);
    }
    expect((await capture(fields)).status).toBe(200);
  });
});
