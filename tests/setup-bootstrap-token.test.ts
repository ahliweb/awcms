/**
 * The first setup of a deployment and `SETUP_BOOTSTRAP_TOKEN`.
 *
 * Production refuses to run setup without the operator's token; elsewhere the
 * token is checked only when it is set. The refusal comes after the rate limit
 * and before the body is read, so a refused caller costs no database work: the
 * route tests below run with no reachable database at all.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { APIContext } from "astro";

import {
  checkSetupBootstrapToken,
  describeSetupBootstrapTokenProblem,
  SETUP_BOOTSTRAP_TOKEN_HEADER
} from "../src/modules/tenant-admin/domain/setup-bootstrap-token";
import { POST } from "../src/pages/api/v1/setup/initialize";
import { collectEnvWarnings } from "../scripts/validate-env";

const TOKEN = randomBytes(24).toString("hex");
const OTHER = randomBytes(24).toString("hex");

describe("checkSetupBootstrapToken", () => {
  const production = { APP_ENV: "production", SETUP_BOOTSTRAP_TOKEN: TOKEN };

  test("production accepts exactly the configured token", () => {
    expect(checkSetupBootstrapToken(TOKEN, production)).toEqual({
      allowed: true
    });
  });

  test("production refuses a missing, empty, wrong or partial token", () => {
    for (const presented of [null, "", OTHER, TOKEN.slice(0, -1), `${TOKEN}0`])
      expect(checkSetupBootstrapToken(presented, production).allowed).toBe(
        false
      );
  });

  test("production refuses everything when no usable token is configured", () => {
    for (const configured of [undefined, "", "   ", "change-me", "short"]) {
      const env = { APP_ENV: "production", SETUP_BOOTSTRAP_TOKEN: configured };

      for (const presented of [null, "", configured ?? "x"])
        expect(checkSetupBootstrapToken(presented, env)).toEqual({
          allowed: false,
          reason: "not_configured"
        });
    }
  });

  test("the production check does not depend on the case or padding of APP_ENV", () => {
    expect(
      checkSetupBootstrapToken(null, { APP_ENV: " Production " }).allowed
    ).toBe(false);
  });

  test("elsewhere setup needs no token when none is set", () => {
    for (const APP_ENV of ["development", "test", undefined])
      for (const presented of [null, OTHER])
        expect(checkSetupBootstrapToken(presented, { APP_ENV }).allowed).toBe(
          true
        );
  });

  test("elsewhere a token that is set is checked", () => {
    const env = { APP_ENV: "development", SETUP_BOOTSTRAP_TOKEN: TOKEN };

    expect(checkSetupBootstrapToken(null, env).allowed).toBe(false);
    expect(checkSetupBootstrapToken(OTHER, env).allowed).toBe(false);
    expect(checkSetupBootstrapToken(TOKEN, env).allowed).toBe(true);
  });

  test("describes why a configured token is unusable", () => {
    expect(describeSetupBootstrapTokenProblem(undefined)).toBe("not set");
    // Every documented placeholder is shorter than the minimum.
    expect(describeSetupBootstrapTokenProblem("change-me")).toContain(
      "shorter than"
    );
    expect(describeSetupBootstrapTokenProblem(TOKEN)).toBeNull();
  });
});

describe("POST /api/v1/setup/initialize", () => {
  const NAMES = [
    "APP_ENV",
    "SETUP_BOOTSTRAP_TOKEN",
    "DATABASE_URL",
    "SETUP_DATABASE_URL"
  ] as const;
  const saved = new Map<string, string | undefined>();
  let source = 0;

  beforeEach(() => {
    for (const name of NAMES) saved.set(name, process.env[name]);
    // Port 1 answers nothing: any query would fail the test.
    process.env.DATABASE_URL = "postgres://nobody:none@127.0.0.1:1/none";
    process.env.SETUP_DATABASE_URL = process.env.DATABASE_URL;
    process.env.APP_ENV = "production";
    source += 1;
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function setup(token?: string) {
    const request = new Request("http://localhost/api/v1/setup/initialize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === undefined
          ? {}
          : { [SETUP_BOOTSTRAP_TOKEN_HEADER]: token })
      },
      body: "{}"
    });
    const response = await POST({
      request,
      clientAddress: `198.51.100.${source}`
    } as unknown as APIContext);

    return {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      bodyWasRead: request.bodyUsed,
      body: (await response.json()) as {
        error?: { code: string; message: string };
      }
    };
  }

  test("refuses without the token, before it reads the body", async () => {
    process.env.SETUP_BOOTSTRAP_TOKEN = TOKEN;
    const refused = await setup();

    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe("SETUP_TOKEN_REQUIRED");
    expect(refused.bodyWasRead).toBe(false);
  });

  test("gives the same answer to a wrong token and to a server without one", async () => {
    process.env.SETUP_BOOTSTRAP_TOKEN = TOKEN;
    const wrong = await setup(OTHER);

    delete process.env.SETUP_BOOTSTRAP_TOKEN;
    const unset = await setup(OTHER);

    expect(wrong.status).toBe(403);
    expect(unset.status).toBe(403);
    expect(unset.body.error).toEqual(wrong.body.error!);
    expect(JSON.stringify(wrong.body)).not.toContain(OTHER);
    expect(JSON.stringify(wrong.body)).not.toContain(TOKEN);
  });

  test("goes on to the input validation with the right token", async () => {
    process.env.SETUP_BOOTSTRAP_TOKEN = TOKEN;
    const passed = await setup(TOKEN);

    expect(passed.status).toBe(400);
    expect(passed.body.error?.code).toBe("VALIDATION_ERROR");
  });

  test("the rate limit comes first: guesses run out", async () => {
    process.env.SETUP_BOOTSTRAP_TOKEN = TOKEN;
    const answers: number[] = [];

    for (let attempt = 0; attempt < 12; attempt += 1)
      answers.push((await setup(OTHER)).status);

    expect(answers.filter((status) => status === 403)).toHaveLength(10);
    expect(answers.at(-1)).toBe(429);
    expect((await setup(TOKEN)).status).toBe(429);
  });
});

describe("config:validate", () => {
  const warning = (env: Record<string, string | undefined>) =>
    collectEnvWarnings(env).find((line) =>
      line.includes("SETUP_BOOTSTRAP_TOKEN")
    );

  test("names a production deployment without a usable token, as a warning", () => {
    expect(warning({ APP_ENV: "production" })).toContain("not set");
    expect(
      warning({ APP_ENV: "production", SETUP_BOOTSTRAP_TOKEN: "abc" })
    ).toContain("shorter than");
  });

  test("is silent with a usable token and outside production", () => {
    expect(
      warning({ APP_ENV: "production", SETUP_BOOTSTRAP_TOKEN: TOKEN })
    ).toBeUndefined();
    expect(warning({ APP_ENV: "development" })).toBeUndefined();
  });
});
