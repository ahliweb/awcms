/**
 * An optional field of the pre-session forms and of the two MFA routes with a
 * value of a wrong type gets a 400 that names it, whether or not a challenge
 * provider is switched on (Issue #2430).
 *
 * No database: every refusal here comes before the first query, so it cannot
 * depend on whether an account exists.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import { generateSessionToken } from "../src/lib/auth/session-token";
import { resetPublicFormChallengeForTests } from "../src/lib/security/public-form-challenge";
import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import { listModules } from "../src/modules";
import { installExtensionPointSource } from "../src/modules/_shared/extension-point-source";
import { POST as acceptInvitation } from "../src/pages/api/v1/auth/invitations/[token]/accept";
import { POST as login } from "../src/pages/api/v1/auth/login";
import { POST as stepUp } from "../src/pages/api/v1/auth/mfa/step-up";
import { POST as verifyMfa } from "../src/pages/api/v1/auth/mfa/totp/verify";
import { POST as forgotPassword } from "../src/pages/api/v1/auth/password/forgot";
import { POST as resetPassword } from "../src/pages/api/v1/auth/password/reset";
import { POST as register } from "../src/pages/api/v1/auth/register";
import { POST as createComment } from "../src/pages/api/v1/comments/index";
import { POST as subscribe } from "../src/pages/api/v1/newsletter/subscribe";
import { POST as setup } from "../src/pages/api/v1/setup/initialize";

// Built at runtime: GitGuardian scans every committed literal.
const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const EMAIL = "someone@example.test";
const TENANT = { "x-awcms-tenant-id": crypto.randomUUID() };

const TURNSTILE = {
  AUTH_ONLINE_SECURITY_ENABLED: "true",
  AUTH_ONLINE_SECURITY_PROFILE: "full_online",
  TURNSTILE_ENABLED: "true",
  TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET_KEY: crypto.randomUUID(),
  TURNSTILE_EXPECTED_HOSTNAME: "app.example.test"
};
const CHANGED = [
  ...Object.keys(TURNSTILE),
  "AUTH_SELF_REGISTRATION_ENABLED",
  "SETUP_BOOTSTRAP_TOKEN"
];

let saved: Record<string, string | undefined>;
let client = 0;

async function send(
  handler: APIRoute,
  body: object,
  headers: Record<string, string> = {}
) {
  client += 1;
  const response = await handler({
    request: new Request("http://localhost/api/v1/route", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body)
    }),
    params: { token: "invitation" },
    cookies: { get: () => undefined },
    clientAddress: `198.51.100.${client % 250}`,
    locals: {}
  } as never);

  return { status: response.status, text: await response.text() };
}

beforeEach(() => {
  saved = Object.fromEntries(CHANGED.map((name) => [name, process.env[name]]));
  for (const name of CHANGED) delete process.env[name];
  process.env.AUTH_SELF_REGISTRATION_ENABLED = "true";
  installExtensionPointSource(listModules);
  resetPublicFormChallengeForTests();
  resetRateLimitForTests();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const FORMS: [
  name: string,
  handler: APIRoute,
  body: object,
  headers?: Record<string, string>
][] = [
  ["login", login, { loginIdentifier: EMAIL, password: PASSWORD }, TENANT],
  [
    "login without a tenant",
    login,
    { loginIdentifier: EMAIL, password: PASSWORD }
  ],
  [
    "register",
    register,
    { loginIdentifier: EMAIL, password: PASSWORD, displayName: "Someone" },
    TENANT
  ],
  ["password/forgot", forgotPassword, { loginIdentifier: EMAIL }, TENANT],
  [
    "password/reset",
    resetPassword,
    { token: "reset", newPassword: PASSWORD },
    TENANT
  ],
  ["invitations/accept", acceptInvitation, { password: PASSWORD }, TENANT],
  [
    "setup/initialize",
    setup,
    {
      tenantName: "Optional Fields Co",
      tenantCode: "optional-fields-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: EMAIL,
      ownerPassword: PASSWORD,
      ownerDisplayName: "Owner"
    }
  ],
  [
    "comments",
    createComment,
    { resourceId: crypto.randomUUID(), body: "Thank you." },
    { "idempotency-key": crypto.randomUUID() }
  ],
  ["newsletter/subscribe", subscribe, { email: EMAIL }]
];

describe.each([false, true])("with a challenge provider: %p", (provider) => {
  test.each(FORMS)(
    "%s refuses a challenge field that is no text",
    async (_name, handler, body, headers) => {
      if (provider) Object.assign(process.env, TURNSTILE);

      for (const field of [
        "challengeId",
        "challengeAnswer",
        "challengeToken",
        "turnstileToken"
      ]) {
        for (const wrong of [7, true, ["a"], { a: "b" }]) {
          const { status, text } = await send(
            handler,
            { ...body, [field]: wrong },
            headers
          );

          expect(text).toContain(`${field} must be a string or null.`);
          expect(text).toContain("VALIDATION_ERROR");
          expect(status).toBe(400);
        }
        resetRateLimitForTests();
      }
    }
  );
});

const NOT_SENT = {
  challengeId: null,
  challengeAnswer: null,
  challengeToken: null,
  turnstileToken: null
};

test.each(FORMS)(
  "%s with a challenge provider still asks for the challenge when its fields are null",
  async (_name, handler, body, headers) => {
    Object.assign(process.env, TURNSTILE);

    const { status, text } = await send(
      handler,
      { ...body, ...NOT_SENT },
      headers
    );

    expect(text).toContain("TURNSTILE_REQUIRED");
    expect(status).toBe(400);
  }
);

test("every challenge field that is wrong is named", async () => {
  const { text } = await send(
    login,
    {
      loginIdentifier: EMAIL,
      password: PASSWORD,
      challengeId: 7,
      challengeToken: 7
    },
    TENANT
  );

  expect(text).toContain(
    "challengeId must be a string or null. challengeToken must be a string or null."
  );
});

describe.each<[string, APIRoute, object]>([
  ["mfa/totp/verify", verifyMfa, { mfaChallengeToken: "challenge" }],
  ["mfa/step-up", stepUp, {}]
])("%s", (_name, handler, body) => {
  const headers = {
    ...TENANT,
    authorization: `Bearer ${generateSessionToken()}`
  };

  test.each<[object, string]>([
    [{ code: 123456 }, "code must be a string."],
    [{ code: null, recoveryCode: "abcd" }, "code must be a string."],
    [{ code: 123456, recoveryCode: "abcd" }, "code must be a string."],
    [{ code: "123456", recoveryCode: 7 }, "recoveryCode must be a string."],
    [{ code: "123456", recoveryCode: null }, "recoveryCode must be a string."],
    [{ code: "123456", recoveryCode: ["a"] }, "recoveryCode must be a string."]
  ])("refuses %j", async (fields, message) => {
    const { status, text } = await send(
      handler,
      { ...body, ...fields },
      headers
    );

    expect(text).toContain(message);
    expect(status).toBe(400);
  });

  test("asks for one of the two when none is sent", async () => {
    const { status, text } = await send(handler, body, headers);

    expect(text).toContain("code or recoveryCode");
    expect(status).toBe(400);
  });
});
