/**
 * The sender-verify job holds the channel key ring, so it must hold NO login but
 * its own (Issue #1479, ADR-0162 O1; the pattern of the Telegram and social
 * dispatchers): it refuses a shared login in its environment, has no fallback
 * for its own URL, and `config:validate` refuses a URL that reuses the app,
 * worker or setup user. Pure: no database.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  assertNoSharedLogins,
  getEmailSendersVerifyDatabaseClient,
  SHARED_LOGIN_ENV_NAMES
} from "../src/lib/database/email-senders-verify-client";
import {
  collectEnvWarnings,
  emailSendersVerifyLoginProblems
} from "../scripts/validate-env";

const OWN = "postgres://awcms_email_senders_verify:secret@db:5432/awcms";

describe("the job refuses a shared login in its environment", () => {
  test("names exactly the app, worker and setup logins", () => {
    expect([...SHARED_LOGIN_ENV_NAMES].sort()).toEqual(
      ["DATABASE_URL", "SETUP_DATABASE_URL", "WORKER_DATABASE_URL"].sort()
    );
  });

  test("DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL each refuse when set", () => {
    for (const name of [
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "SETUP_DATABASE_URL"
    ]) {
      expect(() =>
        assertNoSharedLogins({
          EMAIL_SENDERS_VERIFY_DATABASE_URL: OWN,
          [name]: "postgres://someone:x@db/awcms"
        })
      ).toThrow(name);
    }
  });

  test("each is fine when empty, blank or absent", () => {
    for (const name of [
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "SETUP_DATABASE_URL"
    ]) {
      expect(() =>
        assertNoSharedLogins({
          EMAIL_SENDERS_VERIFY_DATABASE_URL: OWN,
          [name]: ""
        })
      ).not.toThrow();
      expect(() =>
        assertNoSharedLogins({
          EMAIL_SENDERS_VERIFY_DATABASE_URL: OWN,
          [name]: "   "
        })
      ).not.toThrow();
    }

    expect(() => assertNoSharedLogins({})).not.toThrow();
  });

  test("the job script calls assertNoSharedLogins before it opens its client", () => {
    const source = readFileSync("scripts/email-senders-verify.ts", "utf8");
    const guard = source.indexOf("assertNoSharedLogins()");
    const open = source.indexOf("getEmailSendersVerifyDatabaseClient()");

    expect(guard).toBeGreaterThan(0);
    expect(open).toBeGreaterThan(guard);
  });
});

describe("the job's own URL has no fallback", () => {
  const saved = {
    own: process.env.EMAIL_SENDERS_VERIFY_DATABASE_URL,
    app: process.env.DATABASE_URL,
    worker: process.env.WORKER_DATABASE_URL
  };

  afterEach(() => {
    for (const [key, value] of [
      ["EMAIL_SENDERS_VERIFY_DATABASE_URL", saved.own],
      ["DATABASE_URL", saved.app],
      ["WORKER_DATABASE_URL", saved.worker]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("missing, empty or blank refuses even when the app and worker URLs exist", () => {
    process.env.DATABASE_URL = "postgres://awcms_app:a@db/awcms";
    process.env.WORKER_DATABASE_URL = "postgres://awcms_worker:w@db/awcms";

    delete process.env.EMAIL_SENDERS_VERIFY_DATABASE_URL;
    expect(() => getEmailSendersVerifyDatabaseClient()).toThrow(
      /EMAIL_SENDERS_VERIFY_DATABASE_URL is required/
    );

    process.env.EMAIL_SENDERS_VERIFY_DATABASE_URL = "";
    expect(() => getEmailSendersVerifyDatabaseClient()).toThrow(/no fallback/);

    process.env.EMAIL_SENDERS_VERIFY_DATABASE_URL = "   ";
    expect(() => getEmailSendersVerifyDatabaseClient()).toThrow(
      /EMAIL_SENDERS_VERIFY_DATABASE_URL is required/
    );
  });
});

describe("config:validate", () => {
  test("a URL sharing the app, worker or setup user is refused", () => {
    for (const name of [
      "DATABASE_URL",
      "WORKER_DATABASE_URL",
      "SETUP_DATABASE_URL"
    ]) {
      expect(
        emailSendersVerifyLoginProblems({
          EMAIL_SENDERS_VERIFY_DATABASE_URL:
            "postgres://shared_user:x@db/awcms",
          [name]: "postgres://shared_user:y@db/awcms"
        })
      ).toHaveLength(1);
    }
  });

  test("its own user passes; a URL without a user is refused", () => {
    expect(
      emailSendersVerifyLoginProblems({
        EMAIL_SENDERS_VERIFY_DATABASE_URL: OWN,
        DATABASE_URL: "postgres://awcms_app:a@db/awcms",
        WORKER_DATABASE_URL: "postgres://awcms_worker:w@db/awcms",
        SETUP_DATABASE_URL: "postgres://awcms_setup:s@db/awcms"
      })
    ).toEqual([]);
    expect(
      emailSendersVerifyLoginProblems({
        EMAIL_SENDERS_VERIFY_DATABASE_URL: "postgres://db/awcms"
      })
    ).toHaveLength(1);
  });

  test("routing on without the job's URL warns; with it, or with routing off, it does not", () => {
    const warns = (env: Record<string, string>) =>
      collectEnvWarnings(env).some((warning) =>
        warning.includes("EMAIL_SENDERS_VERIFY_DATABASE_URL")
      );

    expect(warns({ EMAIL_SENDER_ROUTING_ENABLED: "true" })).toBe(true);
    expect(
      warns({
        EMAIL_SENDER_ROUTING_ENABLED: "true",
        EMAIL_SENDERS_VERIFY_DATABASE_URL: "   "
      })
    ).toBe(true);
    expect(
      warns({
        EMAIL_SENDER_ROUTING_ENABLED: "true",
        EMAIL_SENDERS_VERIFY_DATABASE_URL: OWN
      })
    ).toBe(false);
    expect(warns({ EMAIL_SENDER_ROUTING_ENABLED: "false" })).toBe(false);
    expect(warns({})).toBe(false);
  });
});
