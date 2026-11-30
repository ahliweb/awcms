/**
 * `security:readiness` pins the sender-verify job's role (sql/460, sql/461,
 * Issue #1479, ADR-0162 O1). Proven both ways against a migrated database: it
 * PASSES on the real schema and FAILS when a restrictive policy is dropped or
 * widened (each mutation applied to the migration's own text, so the exact pin
 * AND the rolled-back probe as the role are what turn red), when the guard
 * trigger or its body changes, or when a column grant drifts.
 *
 * Gated on `DATABASE_URL` (a database migrated through sql/461).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  EMAIL_SENDERS_VERIFY_COLUMN_GRANTS,
  EMAIL_SENDERS_VERIFY_GUARD_BODY_SHA256,
  EMAIL_SENDERS_VERIFY_GUARD_TRIGGER,
  EMAIL_SENDERS_VERIFY_POLICIES,
  guardBodyHash,
  normalizePolicyExpression
} from "../scripts/lib/email-senders-verify-readiness";
import {
  checkEmailSendersVerifyRole,
  normalizeWorkerPolicyExpression
} from "../scripts/security-readiness";

const DATABASE_URL = process.env.DATABASE_URL;
const describeOrSkip = DATABASE_URL ? describe : describe.skip;
const SQL_460 = "sql/460_awcms_email_senders_verify_role.sql";
const SQL_461 = "sql/461_awcms_email_sender_dns_evidence.sql";

test("the readiness normaliser equals the shared one", () => {
  const sample = "( provider = 'X'::text )\n AND  deleted_at IS NULL";

  expect(normalizePolicyExpression(sample)).toBe(
    normalizeWorkerPolicyExpression(sample)
  );
});

test("every pin names a policy the migrations create, and no more", () => {
  const source = readFileSync(SQL_460, "utf8") + readFileSync(SQL_461, "utf8");
  const created = [...source.matchAll(/CREATE POLICY (\S+)/g)]
    .map((match) => match[1]!)
    .filter((policy) => !policy.endsWith("_tenant_isolation"))
    .sort();

  expect(EMAIL_SENDERS_VERIFY_POLICIES.map((pin) => pin.name).sort()).toEqual(
    created
  );
});

test("the guard hash pins the function text of sql/460", () => {
  const source = readFileSync(SQL_460, "utf8");
  const start = source.indexOf("$function$") + "$function$".length;
  const body = source.slice(start, source.indexOf("$function$", start));

  expect(guardBodyHash(body)).toBe(EMAIL_SENDERS_VERIFY_GUARD_BODY_SHA256);
  expect(guardBodyHash(body.replace("23514", "23515"))).not.toBe(
    guardBodyHash(body)
  );
});

describeOrSkip("security:readiness — sender-verify job role", () => {
  async function withAdmin<T>(work: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(DATABASE_URL!, { max: 1 });

    try {
      return await work(sql);
    } finally {
      await sql.close({ timeout: 1 });
    }
  }

  async function roleExists(): Promise<boolean> {
    return withAdmin(
      async (sql) =>
        (
          (await sql`
            SELECT 1 FROM pg_roles WHERE rolname = 'awcms_email_senders_verify'
          `) as unknown[]
        ).length > 0
    );
  }

  /** The CREATE POLICY statement exactly as the migrations ship it. */
  function statementOf(name: string): string {
    const source =
      readFileSync(SQL_460, "utf8") + readFileSync(SQL_461, "utf8");
    const start = source.indexOf(`CREATE POLICY ${name}`);

    expect(start, name).toBeGreaterThan(0);

    return source.slice(start, source.indexOf(");", start) + 2);
  }

  /** Replaces the live policy by a mutated copy of its own text, then restores. */
  async function withMutatedPolicy(
    name: string,
    table: string,
    mutate: (text: string) => string,
    run: () => Promise<void>
  ): Promise<void> {
    const original = statementOf(name);
    const mutated = mutate(original);

    expect(mutated, `${name}: the mutation changed nothing`).not.toBe(original);

    await withAdmin(async (sql) => {
      await sql.unsafe(`DROP POLICY ${name} ON ${table}`);
      await sql.unsafe(mutated);
    });

    try {
      await run();
    } finally {
      await withAdmin(async (sql) => {
        await sql.unsafe(`DROP POLICY IF EXISTS ${name} ON ${table}`);
        await sql.unsafe(original);
      });
    }
  }

  test("the real schema passes", async () => {
    if (!(await roleExists())) return;

    const result = await checkEmailSendersVerifyRole();

    expect(result.status, result.evidence).toBe("pass");
  });

  test("dropping any policy fails, and restoring it passes again", async () => {
    if (!(await roleExists())) return;

    for (const pin of EMAIL_SENDERS_VERIFY_POLICIES) {
      const statement = statementOf(pin.name);

      await withAdmin((sql) =>
        sql.unsafe(`DROP POLICY ${pin.name} ON ${pin.table}`)
      );

      try {
        const result = await checkEmailSendersVerifyRole();

        expect(result.status, pin.name).toBe("fail");
        expect(result.evidence, pin.name).toContain(
          `${pin.name} (TO awcms_email_senders_verify) is missing`
        );
      } finally {
        await withAdmin((sql) => sql.unsafe(statement));
      }
    }

    expect((await checkEmailSendersVerifyRole()).status).toBe("pass");
  });

  /** Widening mutations of the migration text; the exact pin must turn each red. */
  const MUTATIONS: {
    label: string;
    policy: string;
    table: string;
    mutate: (text: string) => string;
  }[] = [
    {
      label: "secret view: drop the account correlation",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) => t.replace("AND a.secret_id = awcms_channel_secrets.id", "")
    },
    {
      label: "secret view: true OR",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) => t.replace("USING (\n", "USING (true OR\n")
    },
    {
      label: "secret view: admit another purpose",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) =>
        t.replace(
          "purpose = 'api_token'",
          "purpose <> 'webhook_signing_secret'"
        )
    },
    {
      label: "secret view: admit revoked and disabled accounts",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) =>
        t.replace(
          "a.status IN ('pending', 'connected', 'degraded')",
          "a.status IN ('pending', 'connected', 'degraded', 'revoked', 'disabled')"
        )
    },
    {
      label: "secret view: drop the provider",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) => t.replace("AND a.provider = 'mailketing'", "")
    },
    {
      label: "secret view: admit deleted accounts",
      policy: "awcms_channel_secrets_email_senders_verify",
      table: "awcms_channel_secrets",
      mutate: (t) => t.replace("AND a.deleted_at IS NULL", "")
    },
    {
      label: "account update: allow a status the job never writes",
      policy: "awcms_channel_accounts_email_senders_verify_update",
      table: "awcms_channel_accounts",
      mutate: (t) =>
        t.replace(
          "(status = 'connected' AND status_reason IS NULL)",
          "(status IN ('connected', 'revoked') AND status_reason IS NULL)"
        )
    },
    {
      label: "account update: allow a free-text reason",
      policy: "awcms_channel_accounts_email_senders_verify_update",
      table: "awcms_channel_accounts",
      mutate: (t) =>
        t.replace(
          "AND status_reason IN (\n          'CREDENTIAL_REJECTED', 'CREDIT_DEPLETED', 'SENDER_UNVERIFIED'\n        )",
          ""
        )
    },
    {
      label: "account update: let it reach another provider",
      policy: "awcms_channel_accounts_email_senders_verify_update",
      table: "awcms_channel_accounts",
      mutate: (t) => t.replaceAll("provider = 'mailketing'\n    AND", "")
    },
    {
      label: "health: allow a quota limit",
      policy: "awcms_channel_account_health_email_senders_verify",
      table: "awcms_channel_account_health",
      mutate: (t) => t.replace("AND quota_limit IS NULL", "")
    },
    {
      label: "health: allow a token expiry",
      policy: "awcms_channel_account_health_email_senders_verify",
      table: "awcms_channel_account_health",
      mutate: (t) => t.replace("token_expires_at IS NULL", "true")
    },
    {
      label: "health: allow a back- or future-dated checked_at",
      policy: "awcms_channel_account_health_email_senders_verify",
      table: "awcms_channel_account_health",
      mutate: (t) => t.replace("AND checked_at = now()", "")
    },
    {
      label: "health: allow an arbitrary updated_at",
      policy: "awcms_channel_account_health_email_senders_verify",
      table: "awcms_channel_account_health",
      mutate: (t) => t.replace("AND updated_at = now()", "")
    },
    {
      label: "evidence: allow a back- or future-dated checked_at",
      policy: "awcms_email_sender_dns_evidence_verify_role",
      table: "awcms_email_sender_dns_evidence",
      mutate: (t) => t.replace("checked_at = now()\n    AND", "")
    },
    {
      label: "evidence: allow an arbitrary updated_at",
      policy: "awcms_email_sender_dns_evidence_verify_role",
      table: "awcms_email_sender_dns_evidence",
      mutate: (t) => t.replace("updated_at = now()\n    AND", "")
    },
    {
      label: "health: drop the provider in the check",
      policy: "awcms_channel_account_health_email_senders_verify",
      table: "awcms_channel_account_health",
      mutate: (t) =>
        t.replace(
          "AND a.provider = 'mailketing'\n        AND a.deleted_at IS NULL\n        AND a.status IN ('pending', 'connected', 'degraded')\n        AND (",
          "AND a.deleted_at IS NULL\n        AND a.status IN ('pending', 'connected', 'degraded')\n        AND ("
        )
    },
    {
      label: "evidence: allow another domain",
      policy: "awcms_email_sender_dns_evidence_verify_role",
      table: "awcms_email_sender_dns_evidence",
      mutate: (t) =>
        t.replace(
          "AND lower(split_part(a.external_id, '@', 2))\n            = awcms_email_sender_dns_evidence.domain",
          ""
        )
    },
    {
      label: "evidence: allow an ESP account",
      policy: "awcms_email_sender_dns_evidence_verify_role",
      table: "awcms_email_sender_dns_evidence",
      mutate: (t) =>
        t.replaceAll(
          "AND a.account_kind = 'sender_identity'",
          "AND a.account_kind IN ('sender_identity', 'esp_account')"
        )
    }
  ];

  for (const mutation of MUTATIONS) {
    test(`mutation turns it red: ${mutation.label}`, async () => {
      if (!(await roleExists())) return;

      await withMutatedPolicy(
        mutation.policy,
        mutation.table,
        mutation.mutate,
        async () => {
          const result = await checkEmailSendersVerifyRole();

          expect(result.status, result.evidence).toBe("fail");
          expect(result.evidence).toContain(mutation.policy);
        }
      );
    });
  }

  test("the probe, not only the pin, catches a widened secret view", async () => {
    if (!(await roleExists())) return;

    // Make the pin match the mutated policy, so only the behaviour can object.
    await withMutatedPolicy(
      "awcms_channel_secrets_email_senders_verify",
      "awcms_channel_secrets",
      (t) => t.replace("AND a.secret_id = awcms_channel_secrets.id", ""),
      async () => {
        const actual = await withAdmin(
          async (sql) =>
            (
              (await sql`
                SELECT pg_get_expr(polqual, polrelid) AS expr FROM pg_policy
                WHERE polname = 'awcms_channel_secrets_email_senders_verify'
              `) as { expr: string }[]
            )[0]!.expr
        );
        const policies = EMAIL_SENDERS_VERIFY_POLICIES.map((pin) =>
          pin.name === "awcms_channel_secrets_email_senders_verify"
            ? { ...pin, using: normalizePolicyExpression(actual) }
            : pin
        );
        const result = await checkEmailSendersVerifyRole({ policies });

        expect(result.status).toBe("fail");
        expect(result.evidence).not.toContain("differs from its pin");
        expect(result.evidence).toContain("the role can read");
      }
    );
  });

  test("a missing or altered guard trigger fails", async () => {
    if (!(await roleExists())) return;

    await withAdmin((sql) =>
      sql.unsafe(
        `ALTER TABLE awcms_channel_accounts DISABLE TRIGGER ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER}`
      )
    );

    try {
      const result = await checkEmailSendersVerifyRole();

      expect(result.status).toBe("fail");
      expect(result.evidence).toContain("trigger is disabled");
    } finally {
      await withAdmin((sql) =>
        sql.unsafe(
          `ALTER TABLE awcms_channel_accounts ENABLE TRIGGER ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER}`
        )
      );
    }

    const result = await checkEmailSendersVerifyRole({
      guardHash: "0".repeat(64)
    });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("function body differs");
    expect((await checkEmailSendersVerifyRole()).status).toBe("pass");
  });

  test("a column grant that drifts from the pinned list fails", async () => {
    if (!(await roleExists())) return;

    const narrower = structuredClone(EMAIL_SENDERS_VERIFY_COLUMN_GRANTS);

    narrower.awcms_channel_secrets = {
      SELECT: ["id", "tenant_id", "purpose", "version"]
    };

    const result = await checkEmailSendersVerifyRole({ columns: narrower });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain(
      "over-granted: SELECT on awcms_channel_secrets(ciphertext)"
    );
  });

  test("a TABLE-level grant fails", async () => {
    if (!(await roleExists())) return;

    await withAdmin((sql) =>
      sql.unsafe(
        "GRANT SELECT ON awcms_channel_account_capabilities TO awcms_email_senders_verify"
      )
    );

    try {
      const result = await checkEmailSendersVerifyRole();

      expect(result.status).toBe("fail");
      expect(result.evidence).toContain("holds a TABLE-level privilege");
    } finally {
      await withAdmin((sql) =>
        sql.unsafe(
          "REVOKE SELECT ON awcms_channel_account_capabilities FROM awcms_email_senders_verify"
        )
      );
    }

    expect((await checkEmailSendersVerifyRole()).status).toBe("pass");
  });

  test("REPLICATION and membership of another role fail", async () => {
    if (!(await roleExists())) return;

    await withAdmin((sql) =>
      sql.unsafe("ALTER ROLE awcms_email_senders_verify REPLICATION")
    );

    try {
      const result = await checkEmailSendersVerifyRole();

      expect(result.status).toBe("fail");
      expect(result.evidence).toContain("REPLICATION");
    } finally {
      await withAdmin((sql) =>
        sql.unsafe("ALTER ROLE awcms_email_senders_verify NOREPLICATION")
      );
    }

    await withAdmin((sql) =>
      sql.unsafe("GRANT pg_read_all_settings TO awcms_email_senders_verify")
    );

    try {
      const result = await checkEmailSendersVerifyRole();

      expect(result.status).toBe("fail");
      expect(result.evidence).toContain("member of another role");
    } finally {
      await withAdmin((sql) =>
        sql.unsafe(
          "REVOKE pg_read_all_settings FROM awcms_email_senders_verify"
        )
      );
    }

    expect((await checkEmailSendersVerifyRole()).status).toBe("pass");
  });
});
