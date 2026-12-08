/**
 * Security audit L2 of PR #1638: the start-up refusals of the two social jobs
 * are proven on the REAL entry points, in a child process, not only on the
 * exported helpers. Each run gets a clean environment whose database URLs
 * point at a closed port: a job that refuses BEFORE connecting exits 1 with
 * its REFUSED line; a job that skipped the refusal would instead reach the
 * connection and fail with a different message.
 *
 *   - `social-publishing:token-exchange` must refuse a broader login next to
 *     its own (`assertNoBroaderLogins`);
 *   - `social-publishing:dispatch` must refuse the Meta app secret or the
 *     token job's login (`assertNoMintingAuthority`, ADR-0174 Q5/Q6).
 *
 * No secret value appears in the output.
 */
import { describe, expect, test } from "bun:test";

const CLOSED = "127.0.0.1:1";
const SECRET_VALUE = "fixture-secret-value-l2-1638";

function run(script: string, env: Record<string, string>) {
  const result = Bun.spawnSync(["bun", script], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      APP_ENV: "test",
      ...env
    },
    stdout: "pipe",
    stderr: "pipe"
  });

  return {
    code: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`
  };
}

describe("social-publishing:token-exchange refuses a broader login before connecting", () => {
  for (const name of [
    "DATABASE_URL",
    "WORKER_DATABASE_URL",
    "SETUP_DATABASE_URL",
    "SOCIAL_PUBLISHING_DATABASE_URL"
  ]) {
    test(
      name,
      () => {
        const { code, output } = run(
          "scripts/social-publishing-token-exchange.ts",
          {
            SOCIAL_PUBLISHING_ENABLED: "true",
            SOCIAL_TOKEN_DATABASE_URL: `postgres://awcms_social_token:${SECRET_VALUE}@${CLOSED}/awcms`,
            [name]: `postgres://someone:${SECRET_VALUE}@${CLOSED}/awcms`
          }
        );

        expect(code, output).toBe(1);
        expect(output).toContain("social-publishing:token-exchange REFUSED");
        expect(output).toContain("refuses to run with another database login");
        expect(output).toContain(name);
        expect(output).not.toContain(SECRET_VALUE);
      },
      30_000
    );
  }
});

describe("social-publishing:dispatch refuses token-minting authority before connecting", () => {
  for (const name of [
    "SOCIAL_META_APP_SECRET",
    "SOCIAL_META_APP_SECRET_NEXT",
    "SOCIAL_TOKEN_DATABASE_URL"
  ]) {
    test(
      name,
      () => {
        const { code, output } = run("scripts/social-publishing-dispatch.ts", {
          SOCIAL_PUBLISHING_ENABLED: "true",
          SOCIAL_PUBLISHING_DATABASE_URL: `postgres://awcms_social_dispatch:x@${CLOSED}/awcms`,
          [name]: SECRET_VALUE
        });

        expect(code, output).toBe(1);
        expect(output).toContain("social-publishing:dispatch REFUSED");
        expect(output).toContain("token-minting authority");
        expect(output).toContain(name);
        expect(output).not.toContain(SECRET_VALUE);
      },
      30_000
    );
  }
});
