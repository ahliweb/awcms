/**
 * Pure half of Issue #2352 (ADR-0148 section 5): the resolver that opens webhook
 * secrets only, the login guards of the rekey job, the pins held to the text of
 * sql/1085 and sql/1086, and the source rules that keep the web process on the
 * narrow read. The behaviour against a real PostgreSQL is in
 * `tests/integration/channel-webhook-secret-reader.integration.test.ts` and
 * `tests/integration/channel-secrets-rekey.integration.test.ts`.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  JOB_SCOPED,
  JOB_SECRET_FILE,
  WEB_ONLY
} from "../scripts/jobs-env-allowlist";
import {
  CHANNEL_SECRET_GUARD_TRIGGERS,
  CHANNEL_SECRET_REKEY_COLUMN_GRANTS,
  CHANNEL_WEBHOOK_SECRET_FUNCTION,
  CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS
} from "../scripts/lib/channel-secret-access-readiness";
import { stripComments } from "../scripts/lib/source-text";
import { channelSecretsRekeyLoginProblems } from "../scripts/validate-env";
import {
  assertNoSharedLogins,
  getChannelSecretRekeyDatabaseClient,
  SHARED_LOGIN_ENV_NAMES
} from "../src/lib/database/channel-secrets-rekey-client";
import {
  createWebhookSecretStore,
  resetMissingFunctionWarningForTests,
  resetSecretDecryptCounts,
  snapshotSecretDecryptCounts
} from "../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../src/modules/channel-accounts/domain/channel-accounts-config";
import { CHANNEL_SECRET_PURPOSES } from "../src/modules/channel-accounts/domain/channel-accounts-constants";
import { encryptChannelSecret } from "../src/modules/channel-accounts/domain/channel-secret-crypto";
import { channelAccountsModule } from "../src/modules/channel-accounts/module";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const JOB = "channel-accounts:secrets:rekey";
const LOGIN = "CHANNEL_SECRETS_REKEY_DATABASE_URL";
const OWN = "postgres://awcms_channel_secret_rekey:x@db:5432/awcms";

const read = (path: string): string => readFileSync(path, "utf8");
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
  ).toString("base64")}`
} as unknown as NodeJS.ProcessEnv);

/**
 * A `tx` that answers every query with `ciphertext` and records the queries.
 * With `refusal`, a call of the function fails with that SQLSTATE.
 */
function fakeTx(ciphertext: string | null, refusal?: string) {
  const queries: string[] = [];
  const run = (strings: TemplateStringsArray) => {
    const query = squash(strings.join("?"));

    queries.push(query);

    return refusal && query.includes("awcms_channel_webhook_secret_ciphertext(")
      ? Promise.reject(Object.assign(new Error("refused"), { errno: refusal }))
      : Promise.resolve([{ ciphertext }]);
  };
  const tx = Object.assign(run, {
    savepoint: (work: (sp: unknown) => Promise<unknown>) => work(tx)
  }) as unknown as Bun.SQL;

  return { tx, queries };
}

const sealed = encryptChannelSecret(
  "fixture-seed",
  {
    tenantId: TENANT,
    secretId: SECRET,
    purpose: "webhook_signing_secret"
  },
  ring as Extract<typeof ring, { ok: true }>
).ciphertext;

const ask = (
  store: ReturnType<typeof createWebhookSecretStore>,
  tx: Bun.SQL,
  purpose: (typeof CHANNEL_SECRET_PURPOSES)[number] = "webhook_signing_secret"
) => store.resolve(tx, { tenantId: TENANT, secretId: SECRET, purpose });

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: { code?: string }) => error.code
  );

describe("the resolver of webhook secrets", () => {
  const store = createWebhookSecretStore(() => ring);

  test("reads through the function, decrypts, and counts the read", async () => {
    resetSecretDecryptCounts();

    const { tx, queries } = fakeTx(sealed);

    expect(await ask(store, tx)).toBe("fixture-seed");
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("awcms_channel_webhook_secret_ciphertext(");
    expect(queries[0]).not.toMatch(/awcms_channel_secrets/);
    expect(snapshotSecretDecryptCounts()).toEqual([
      { tenantId: TENANT, purpose: "webhook_signing_secret", count: 1 }
    ]);
  });

  test("answers any other purpose as an unknown secret, without a query", async () => {
    for (const purpose of CHANNEL_SECRET_PURPOSES) {
      if (purpose === "webhook_signing_secret") continue;

      const { tx, queries } = fakeTx(sealed);

      expect(await codeOf(ask(store, tx, purpose))).toBe("SECRET_NOT_FOUND");
      expect(queries).toEqual([]);
    }
  });

  test("NULL is an unknown secret, a foreign envelope does not decrypt, and no ring means no query", async () => {
    expect(await codeOf(ask(store, fakeTx(null).tx))).toBe("SECRET_NOT_FOUND");
    expect(await codeOf(ask(store, fakeTx("v2:k1:AA:AA:AA").tx))).toBe(
      "DECRYPT_FAILED"
    );

    const { tx, queries } = fakeTx(sealed);

    expect(
      await codeOf(
        ask(
          createWebhookSecretStore(() => ({ ok: false, reason: "fixture" })),
          tx
        )
      )
    ).toBe("KEY_RING_UNAVAILABLE");
    expect(queries).toEqual([]);
  });

  test("without sql/1085 it reads the webhook secret from the table, and says so once per process", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.join(" "));
      })
    );

    resetMissingFunctionWarningForTests();

    try {
      for (let i = 0; i < 2; i += 1) {
        const { tx, queries } = fakeTx(sealed, "42883");

        expect(await ask(store, tx)).toBe("fixture-seed");
        expect(queries).toHaveLength(2);
        expect(queries[1]).toMatch(
          /FROM awcms_channel_secrets WHERE tenant_id = \? AND id = \? AND purpose = \?/
        );
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("webhook_secret_function_missing");
    expect(lines[0]).not.toMatch(new RegExp(`fixture-seed|v2:|${SECRET}`));
  });

  test("any other database error is passed on, without a read of the table", async () => {
    for (const code of ["42501", "42P01", "57014"]) {
      const { tx, queries } = fakeTx(sealed, code);

      await expect(ask(store, tx)).rejects.toMatchObject({ errno: code });
      expect(queries).toHaveLength(1);
    }
  });

  test("it can only read: no method stores or removes", () => {
    expect(Object.keys(store)).toEqual(["resolve"]);
  });
});

describe("the web process stays on the narrow read", () => {
  test("the webhook verifiers default to it, and the Telegram endpoint uses it", () => {
    const directory = stripComments(
      read(
        "src/modules/channel-accounts/application/webhook-subscription-directory.ts"
      )
    );
    const app = stripComments(
      read("src/modules/channel-accounts/application/app-webhook-verifier.ts")
    );
    const ingest = stripComments(
      read("src/modules/telegram-engagement/application/webhook-ingest.ts")
    );

    expect(app).toContain("options.store ?? webhookSecretStore");
    expect(app).not.toContain("defaultSecretStore");
    expect(directory).toContain("options.store ?? webhookSecretStore");
    expect(ingest).toContain("resolveWebhookSeedForRequest(");
    expect(ingest).not.toMatch(/\b(resolveWebhookSeed|resolveBotToken)\b/);
  });
});

describe("the rekey job holds no login but its own", () => {
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
    [LOGIN]: process.env[LOGIN]
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("each shared login refuses when set, and is fine when blank or absent", () => {
    expect([...SHARED_LOGIN_ENV_NAMES].sort()).toEqual([
      "DATABASE_URL",
      "SETUP_DATABASE_URL",
      "WORKER_DATABASE_URL"
    ]);

    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(() =>
        assertNoSharedLogins({ [name]: "postgres://someone:x@db/awcms" })
      ).toThrow(name);
      expect(() => assertNoSharedLogins({ [name]: "   " })).not.toThrow();
    }

    expect(() => assertNoSharedLogins({})).not.toThrow();
  });

  test("there is no fallback: a missing or blank URL refuses", () => {
    process.env.DATABASE_URL = "postgres://awcms_app:a@db/awcms";
    process.env.WORKER_DATABASE_URL = "postgres://awcms_worker:w@db/awcms";

    for (const value of [undefined, "   "]) {
      if (value === undefined) delete process.env[LOGIN];
      else process.env[LOGIN] = value;

      expect(() => getChannelSecretRekeyDatabaseClient()).toThrow(
        `${LOGIN} is required`
      );
    }
  });

  test("config:validate refuses a URL that shares a user with another login, and one without a user", () => {
    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(
        channelSecretsRekeyLoginProblems({
          [LOGIN]: "postgres://shared_user:x@db/awcms",
          [name]: "postgres://shared_user:y@db/awcms"
        })
      ).toHaveLength(1);
    }

    expect(
      channelSecretsRekeyLoginProblems({
        [LOGIN]: OWN,
        DATABASE_URL: "postgres://awcms_app:a@db/awcms",
        WORKER_DATABASE_URL: "postgres://awcms_worker:w@db/awcms",
        SETUP_DATABASE_URL: "postgres://awcms_setup:s@db/awcms"
      })
    ).toEqual([]);
    expect(
      channelSecretsRekeyLoginProblems({ [LOGIN]: "postgres://db/awcms" })
    ).toHaveLength(1);
  });

  test("the entrypoint opens the dedicated client only", () => {
    const script = stripComments(
      read("scripts/channel-accounts-secrets-rekey.ts")
    );

    expect(script).toContain("getChannelSecretRekeyDatabaseClient");
    expect(script).toContain("assertConnectedAsChannelSecretRekeyRole");
    expect(script).toContain("assertNoSharedLogins");
    expect(script).not.toMatch(
      /\b(getDatabaseClient|getJobAppDatabaseClient|getWorkerDatabaseClient|getSetupDatabaseClient)\b/
    );
  });

  test("the login reaches this one job, from a host file, and never the web container", () => {
    const scoped = JOB_SCOPED.filter((entry) => entry.name === LOGIN);

    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.jobs.map((grant) => grant.target)).toEqual([JOB]);
    expect(WEB_ONLY.some((entry) => entry.name === LOGIN)).toBe(false);
    expect(
      JOB_SECRET_FILE.find((entry) => entry.target === JOB)?.required
    ).toEqual([LOGIN]);

    const runner = read("ops/run-job.sh");
    const block = runner.slice(
      runner.indexOf("# BEGIN GENERATED: dedicated-role jobs"),
      runner.indexOf("# END GENERATED: dedicated-role jobs")
    );

    expect(block).toContain(JOB);
  });

  test("the job stays operator-run", () => {
    expect(
      channelAccountsModule.jobs?.find(
        (entry) => entry.command === `bun run ${JOB}`
      )?.schedule?.mode
    ).toBe("manual");
  });
});

describe("the pins are held to the migration text", () => {
  const reader = read("sql/1085_awcms_channel_webhook_secret_reader.sql");
  const rekey = read("sql/1086_awcms_channel_secret_rekey_role.sql");

  const granted = (migration: string, role: string): string[] =>
    [
      ...migration.matchAll(
        new RegExp(
          `^GRANT\\s+(SELECT|UPDATE|INSERT)\\s*\\(([^)]*)\\)\\s+ON\\s+(\\w+)\\s+TO\\s+${role};`,
          "gms"
        )
      )
    ]
      .flatMap((match) =>
        match[2]!
          .split(",")
          .map((column) => `${match[1]} ${match[3]}.${column.trim()}`)
      )
      .sort();
  const pinned = (
    grants: Readonly<
      Record<string, Readonly<Record<string, readonly string[]>>>
    >
  ): string[] =>
    Object.entries(grants)
      .flatMap(([table, privileges]) =>
        Object.entries(privileges).flatMap(([privilege, columns]) =>
          columns.map((column) => `${privilege} ${table}.${column}`)
        )
      )
      .sort();

  test("the column privileges of both roles are the grants, and there is no table-level one", () => {
    expect(granted(reader, "awcms_channel_webhook_secret_reader")).toEqual(
      pinned(CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS)
    );
    expect(granted(rekey, "awcms_channel_secret_rekey")).toEqual(
      pinned(CHANNEL_SECRET_REKEY_COLUMN_GRANTS)
    );

    for (const migration of [reader, rekey]) {
      expect(migration).not.toMatch(
        /^GRANT\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\s+ON\b/m
      );
    }
  });

  test("the pinned bodies are the function bodies", () => {
    const bodyOf = (migration: string, name: string): string =>
      squash(
        migration
          .slice(migration.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`))
          .match(/AS \$function\$([\s\S]*?)\$function\$;/)![1]!
      );

    expect(bodyOf(reader, "awcms_channel_webhook_secret_ciphertext")).toBe(
      CHANNEL_WEBHOOK_SECRET_FUNCTION.body
    );

    for (const pin of CHANNEL_SECRET_GUARD_TRIGGERS) {
      expect(
        bodyOf(
          pin.fn === "awcms_channel_secrets_rekey_guard"
            ? rekey
            : read("sql/320_awcms_channel_accounts_integrity_guards.sql"),
          pin.fn
        )
      ).toBe(pin.body);
    }
  });

  test("both roles ship without a login, and this release takes no right away from the web role", () => {
    for (const migration of [reader, rekey]) {
      expect(migration).toMatch(
        /NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE/
      );
      expect(migration).not.toMatch(/^REVOKE[^;]*FROM awcms_app/m);
    }
  });

  test("sql/1086 sets the attributes of an existing role again, and keeps a login an operator gave it", () => {
    const again = rekey.match(
      /^ALTER ROLE awcms_channel_secret_rekey\s+([A-Z ]+);/m
    );

    expect(squash(again?.[1] ?? "")).toBe(
      "NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"
    );
  });

  test("sql/1086 locks the audit table in its last statements", () => {
    const code = rekey.replace(/^\s*--.*$/gm, "");
    const policy = code.search(/DROP POLICY IF EXISTS awcms_audit_events/);

    expect(policy).toBeGreaterThan(0);
    expect(code.slice(policy)).not.toMatch(/\b(TRIGGER|GRANT|ROLE)\b/);
  });
});
