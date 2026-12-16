/**
 * Pure half of the `crm-leads:contacts:rekey` job tests (Issue #1683, sql/954).
 * No database: the per-row plan (what is written, and when nothing is), the
 * statements of one batch (the compare-and-swap, the lock, the duplicate check,
 * the dry run), the dedicated-role login guards, the source rules that keep the
 * job from writing by any route but its two columns, and the pins held to the
 * migration text.
 *
 * The behaviour against a real PostgreSQL is
 * `tests/integration/crm-leads-contact-rekey.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  assertNoSharedLogins,
  getCrmLeadRekeyDatabaseClient,
  SHARED_LOGIN_ENV_NAMES
} from "../src/lib/database/crm-leads-rekey-client";
import { crmLeadsRekeyLoginProblems } from "../scripts/validate-env";
import { stripComments } from "../scripts/lib/source-text";
import {
  CRM_LEAD_CONTACT_POINTS_GUARD,
  CRM_LEAD_REKEY_COLUMN_GRANTS,
  CRM_LEAD_REKEY_FLOOR_POLICIES
} from "../scripts/lib/crm-lead-rekey-readiness";
import { JOB_SCOPED, WEB_ONLY } from "../scripts/jobs-env-allowlist";
import {
  decryptFieldToString,
  encryptField,
  keyedHash,
  keyedHashPrimary,
  parseKeyRing,
  type KeyRing
} from "../src/lib/security/field-encryption";
import {
  hashKeyId,
  planContactPointRekey,
  rekeyContactPointsInTransaction,
  rekeyRunStatus,
  rowsOffActiveKey,
  type ContactPointRekeyRow
} from "../src/modules/crm-leads/application/contact-point-rekey";
import type { CrmLeadsRings } from "../src/modules/crm-leads/domain/crm-leads-config";
import {
  CONTACT_POINT_AAD_PURPOSE,
  contactPointHashPurpose
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TENANT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ROW_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LEAD_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OWN = "postgres://awcms_crm_lead_rekey:secret@db:5432/awcms";

const read = (path: string): string => readFileSync(path, "utf8");

function material(seed: number): string {
  return Buffer.from(
    Array.from({ length: 32 }, (_, index) => (index * seed + 5) % 251)
  ).toString("base64");
}

function ring(entries: [string, number][]): KeyRing {
  const parsed = parseKeyRing(
    entries.map(([id, seed]) => `${id}:${material(seed)}`).join(","),
    "TEST_RING",
    { exactBytes: 32, strictBase64: true }
  );

  if (!parsed.ok) throw new Error(parsed.reason);

  return parsed;
}

const OLD: CrmLeadsRings = {
  encryption: ring([["k1", 7]]),
  hash: ring([["h1", 11]])
};
const NEW: CrmLeadsRings = {
  encryption: ring([
    ["k2", 13],
    ["k1", 7]
  ]),
  hash: ring([
    ["h2", 17],
    ["h1", 11]
  ])
};

const VALUE = "ada@example.test";
const DOMAIN = {
  purpose: contactPointHashPurpose("email", null),
  tenantId: TENANT
};
const CONTEXT = {
  purpose: CONTACT_POINT_AAD_PURPOSE,
  tenantId: TENANT,
  rowId: ROW_ID
};

function row(
  rings: CrmLeadsRings = OLD,
  overrides: Partial<ContactPointRekeyRow> = {}
): ContactPointRekeyRow {
  return {
    id: ROW_ID,
    lead_id: LEAD_ID,
    kind: "email",
    platform: null,
    value_encrypted: encryptField(VALUE, CONTEXT, rings.encryption),
    value_hash: keyedHashPrimary(VALUE, DOMAIN, rings.hash),
    revoked_at: null,
    ...overrides
  };
}

describe("planContactPointRekey", () => {
  test("a row under the old keys is rewritten under the active ones, and reads back to the same value", () => {
    const plan = planContactPointRekey(row(), TENANT, NEW);

    expect(plan.outcome).toBe("rekey");

    if (plan.outcome !== "rekey") return;

    expect(plan.valueEncrypted.startsWith("v2:k2:")).toBe(true);
    expect(plan.valueHash).toBe(keyedHashPrimary(VALUE, DOMAIN, NEW.hash));
    expect(plan.valueHash.startsWith("h2:")).toBe(true);
    expect(
      decryptFieldToString(plan.valueEncrypted, CONTEXT, NEW.encryption)
    ).toBe(VALUE);
    // The plan carries no plaintext and no unkeyed form of it.
    expect(JSON.stringify(plan)).not.toContain(VALUE);
  });

  test("a row already under both active keys needs nothing", () => {
    expect(planContactPointRekey(row(NEW), TENANT, NEW)).toEqual({
      outcome: "current"
    });
  });

  test("only the part that is off the active key moves: the ciphertext of a row whose hash alone is old is kept byte for byte", () => {
    const mixed = row(NEW, {
      value_hash: keyedHashPrimary(VALUE, DOMAIN, OLD.hash)
    });
    const plan = planContactPointRekey(mixed, TENANT, NEW);

    expect(plan).toEqual({
      outcome: "rekey",
      valueEncrypted: mixed.value_encrypted,
      valueHash: keyedHashPrimary(VALUE, DOMAIN, NEW.hash)
    });
  });

  test("a ciphertext under a key that left the ring, or moved from another row, is undecryptable", () => {
    const lost = row({ encryption: ring([["k9", 19]]), hash: OLD.hash });
    const moved = row(OLD, {
      value_encrypted: encryptField(
        VALUE,
        { ...CONTEXT, rowId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" },
        OLD.encryption
      )
    });

    expect(planContactPointRekey(lost, TENANT, NEW).outcome).toBe(
      "undecryptable"
    );
    expect(planContactPointRekey(moved, TENANT, NEW).outcome).toBe(
      "undecryptable"
    );
    // Another tenant's AAD does not open it either.
    expect(planContactPointRekey(row(), OTHER_TENANT, NEW).outcome).toBe(
      "undecryptable"
    );
  });

  test("a stored hash that is not the hash of its own ciphertext is not laundered under a fresh key", () => {
    const tampered = row(OLD, {
      value_hash: keyedHash(
        "someone-else@example.test",
        DOMAIN,
        OLD.hash.keys[0]!
      )
    });

    expect(planContactPointRekey(tampered, TENANT, NEW).outcome).toBe(
      "hash_mismatch"
    );
  });

  test("a hash whose key already left the ring cannot be verified and is re-derived from the authenticated ciphertext", () => {
    const retired = row(OLD, {
      value_hash: keyedHash(VALUE, DOMAIN, {
        id: "h0",
        key: Buffer.alloc(32, 9)
      })
    });
    const plan = planContactPointRekey(retired, TENANT, NEW);

    expect(plan.outcome).toBe("rekey");
  });

  test("hashKeyId reads the prefix and nothing else", () => {
    expect(hashKeyId("h1:abcdef")).toBe("h1");
    expect(hashKeyId("nohash")).toBeNull();
    expect(hashKeyId(":abc")).toBeNull();
  });
});

type Recorded = { text: string; values: unknown[] };

/** A transaction that answers by statement shape and records every statement. */
function fakeTx(answers: {
  selected: ContactPointRekeyRow[];
  duplicates?: unknown[];
  updated?: { id: string }[];
}): { tx: Bun.SQL; log: Recorded[] } {
  const log: Recorded[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();

    log.push({ text, values });

    if (text.startsWith("UPDATE"))
      return Promise.resolve(answers.updated ?? []);
    if (text.includes("AND id <> ?")) {
      return Promise.resolve(answers.duplicates ?? []);
    }

    return Promise.resolve(answers.selected);
  }) as unknown as Bun.SQL;

  return { tx, log };
}

describe("one batch", () => {
  test("the write is a compare-and-swap on the exact old values of a live row, and nothing but the two columns is set", async () => {
    const stored = row();
    const { tx, log } = fakeTx({
      selected: [stored],
      updated: [{ id: ROW_ID }]
    });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW);
    const update = log.find((entry) => entry.text.startsWith("UPDATE"))!;

    expect(result).toMatchObject({ converted: 1, raced: 0, complete: true });
    expect(update.text).toContain(
      "SET value_encrypted = ?, value_hash = ? WHERE tenant_id = ? AND id = ? AND erased_at IS NULL AND value_encrypted = ? AND value_hash = ? RETURNING id"
    );
    expect(update.values.slice(-2)).toEqual([
      stored.value_encrypted,
      stored.value_hash
    ]);
  });

  test("a row that someone else changed since the read (the compare-and-swap matches nothing) is counted as raced", async () => {
    const { tx } = fakeTx({ selected: [row()], updated: [] });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW);

    expect(result).toMatchObject({ converted: 0, raced: 1 });
  });

  test("the selection is bounded and ordered in SQL, locks the rows for a real run, and keys on the tenant and the active key ids", async () => {
    const { tx, log } = fakeTx({ selected: [] });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW, {
      afterId: ROW_ID,
      limit: 7
    });
    const select = log[0]!;

    expect(result).toMatchObject({
      scanned: 0,
      complete: true,
      lastId: ROW_ID
    });
    expect(select.text).toContain("WHERE tenant_id = ? AND erased_at IS NULL");
    expect(select.text).toContain(
      "split_part(value_encrypted, ':', 2) <> ? OR split_part(value_hash, ':', 1) <> ?"
    );
    expect(select.text).toContain("ORDER BY id LIMIT ? FOR UPDATE");
    expect(select.values).toContain(TENANT);
    expect(select.values).toContain("k2");
    expect(select.values).toContain("h2");
    expect(select.values).toContain(7);
  });

  test("a dry run takes no lock and issues no UPDATE", async () => {
    const { tx, log } = fakeTx({ selected: [row()] });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW, {
      dryRun: true
    });

    expect(result).toMatchObject({ converted: 1 });
    expect(log.some((entry) => entry.text.startsWith("UPDATE"))).toBe(false);
    expect(log[0]!.text).not.toContain("FOR UPDATE");
  });

  test("a live copy of the same value on the lead blocks the row and nothing is written for it", async () => {
    const { tx, log } = fakeTx({
      selected: [row()],
      duplicates: [{ present: 1 }]
    });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW);

    expect(result).toMatchObject({ blockedDuplicates: 1, converted: 0 });
    expect(log.some((entry) => entry.text.startsWith("UPDATE"))).toBe(false);
  });

  test("a revoked row has no one-live-copy constraint, so no duplicate check is made for it", async () => {
    const { tx, log } = fakeTx({
      selected: [row(OLD, { revoked_at: new Date() })],
      updated: [{ id: ROW_ID }]
    });
    const result = await rekeyContactPointsInTransaction(tx, TENANT, NEW);

    expect(result.converted).toBe(1);
    expect(log.some((entry) => entry.text.includes("AND id <> ?"))).toBe(false);
  });

  test("a full page is not the end of the tenant; a short page is", async () => {
    const full = await rekeyContactPointsInTransaction(
      fakeTx({ selected: [row()], updated: [{ id: ROW_ID }] }).tx,
      TENANT,
      NEW,
      { limit: 1 }
    );

    expect(full).toMatchObject({ complete: false, lastId: ROW_ID });
  });
});

const CLEAN = {
  dryRun: false,
  failedTenants: 0,
  unfinishedTenants: 0,
  auditFailures: 0,
  aborted: false,
  totals: { undecryptable: 0, hashMismatch: 0, blockedDuplicates: 0, raced: 0 },
  offActiveEncryption: 0,
  offActiveHash: 0
};

describe("the exit status: an operator retires an old key on a green exit", () => {
  test("a real run that left nothing off the active key and nothing for a person is green", () => {
    expect(rekeyRunStatus(CLEAN)).toBe("success");
  });

  test("a real run with live rows still off the active key of EITHER ring is not green", () => {
    expect(rekeyRunStatus({ ...CLEAN, offActiveEncryption: 1 })).toBe(
      "partial"
    );
    expect(rekeyRunStatus({ ...CLEAN, offActiveHash: 3 })).toBe("partial");
  });

  test("a lost race is not green, even when the counts left over happen to be 0", () => {
    expect(
      rekeyRunStatus({ ...CLEAN, totals: { ...CLEAN.totals, raced: 1 } })
    ).toBe("partial");
  });

  test("every other leftover is not green: a person's rows, a failed, unfinished or cancelled tenant, a lost audit row", () => {
    for (const key of [
      "undecryptable",
      "hashMismatch",
      "blockedDuplicates"
    ] as const) {
      expect(
        rekeyRunStatus({ ...CLEAN, totals: { ...CLEAN.totals, [key]: 2 } })
      ).toBe("partial");
    }

    expect(rekeyRunStatus({ ...CLEAN, failedTenants: 1 })).toBe("partial");
    expect(rekeyRunStatus({ ...CLEAN, unfinishedTenants: 1 })).toBe("partial");
    expect(rekeyRunStatus({ ...CLEAN, aborted: true })).toBe("partial");
    expect(rekeyRunStatus({ ...CLEAN, auditFailures: 1 })).toBe("partial");
  });

  test("a dry run leaves rows on the old key by definition: green unless work is unfinished or needs a person", () => {
    expect(
      rekeyRunStatus({
        ...CLEAN,
        dryRun: true,
        offActiveEncryption: 9,
        offActiveHash: 9,
        totals: { ...CLEAN.totals, raced: 1 }
      })
    ).toBe("success");
    expect(
      rekeyRunStatus({
        ...CLEAN,
        dryRun: true,
        totals: { ...CLEAN.totals, undecryptable: 1 }
      })
    ).toBe("partial");
  });

  test("a value with no recognizable key id counts as off the active key", () => {
    expect(rowsOffActiveKey({ k2: 4, k1: 2, "?": 1 }, "k2")).toBe(3);
    expect(rowsOffActiveKey({}, "k2")).toBe(0);
  });

  test("the entrypoint takes its status from rekeyRunStatus, not from a local rule", () => {
    const script = stripComments(read("scripts/crm-leads-contacts-rekey.ts"));

    expect(script).toContain("rekeyRunStatus({");
    expect(script).toMatch(/return \{\s*status,/);
  });
});

describe("the job holds no login but its own", () => {
  // Tests here set the shared logins; restore them so later DB-gated test
  // files in the same process do not see a fake DATABASE_URL.
  const SAVED_ENV = {
    DATABASE_URL: process.env.DATABASE_URL,
    WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
    CRM_LEADS_REKEY_DATABASE_URL: process.env.CRM_LEADS_REKEY_DATABASE_URL
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(SAVED_ENV)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("names exactly the app, worker and setup logins", () => {
    expect([...SHARED_LOGIN_ENV_NAMES].sort()).toEqual(
      ["DATABASE_URL", "SETUP_DATABASE_URL", "WORKER_DATABASE_URL"].sort()
    );
  });

  test("each shared login refuses when set, and is fine when blank or absent", () => {
    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(() =>
        assertNoSharedLogins({ [name]: "postgres://someone:x@db/awcms" })
      ).toThrow(name);
      expect(() => assertNoSharedLogins({ [name]: "   " })).not.toThrow();
      expect(() => assertNoSharedLogins({})).not.toThrow();
    }
  });

  test("there is no fallback: a missing or blank URL refuses", () => {
    process.env.DATABASE_URL = "postgres://awcms_app:a@db/awcms";
    process.env.WORKER_DATABASE_URL = "postgres://awcms_worker:w@db/awcms";
    delete process.env.CRM_LEADS_REKEY_DATABASE_URL;

    expect(() => getCrmLeadRekeyDatabaseClient()).toThrow(
      /CRM_LEADS_REKEY_DATABASE_URL is required/
    );

    process.env.CRM_LEADS_REKEY_DATABASE_URL = "   ";

    expect(() => getCrmLeadRekeyDatabaseClient()).toThrow(
      /CRM_LEADS_REKEY_DATABASE_URL is required/
    );
  });

  test("config:validate refuses a URL sharing the app, worker or setup user, and one without a user", () => {
    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(
        crmLeadsRekeyLoginProblems({
          CRM_LEADS_REKEY_DATABASE_URL: "postgres://shared_user:x@db/awcms",
          [name]: "postgres://shared_user:y@db/awcms"
        })
      ).toHaveLength(1);
    }

    expect(
      crmLeadsRekeyLoginProblems({
        CRM_LEADS_REKEY_DATABASE_URL: OWN,
        DATABASE_URL: "postgres://awcms_app:a@db/awcms",
        WORKER_DATABASE_URL: "postgres://awcms_worker:w@db/awcms",
        SETUP_DATABASE_URL: "postgres://awcms_setup:s@db/awcms"
      })
    ).toEqual([]);
    expect(
      crmLeadsRekeyLoginProblems({
        CRM_LEADS_REKEY_DATABASE_URL: "postgres://db/awcms"
      })
    ).toHaveLength(1);
  });
});

describe("what the job can write, by source", () => {
  const application = stripComments(
    read("src/modules/crm-leads/application/contact-point-rekey.ts")
  );
  const script = stripComments(read("scripts/crm-leads-contacts-rekey.ts"));

  test("the only write is the one UPDATE of the two value columns; no INSERT, no DELETE, no other table", () => {
    const statements = [
      ...application.matchAll(/\b(INSERT INTO|DELETE FROM|UPDATE)\s+(\w+)/g)
    ];

    expect(statements.map((match) => `${match[1]} ${match[2]}`)).toEqual([
      "UPDATE awcms_crm_lead_contact_points"
    ]);
    expect(application).not.toMatch(/\bSET\s+value_masked\b/);
    // The audit row goes through the shared writer, with the one action the
    // policy of sql/954 admits and counters only.
    expect(application).toContain('action: "contact_points_rekey"');
    expect(script).not.toMatch(/\b(INSERT INTO|DELETE FROM|UPDATE)\b/);
  });

  test("the entrypoint opens the dedicated client only, never a shared one", () => {
    expect(script).toContain("getCrmLeadRekeyDatabaseClient");
    expect(script).toContain("assertConnectedAsCrmLeadRekeyRole");
    expect(script).toContain("assertNoSharedLogins");
    expect(script).not.toMatch(
      /\b(getDatabaseClient|getJobAppDatabaseClient|getWorkerDatabaseClient|getSetupDatabaseClient)\b/
    );
  });

  test("no log line, console line or error text can carry a contact value, ciphertext or hash", () => {
    // The only values that leave the job are counts, tenant ids and key ids.
    for (const source of [application, script]) {
      expect(source).not.toMatch(
        /(console\.\w+|log)\([^)]*(plaintext|value_encrypted|value_hash|valueEncrypted|valueHash)/
      );
    }
    expect(script).not.toMatch(/error\.message/);
  });
});

describe("the pins are held to the migration text", () => {
  const migration = read("sql/954_awcms_crm_lead_contact_rekey_role.sql");

  test("the exact column privileges of the role are the GRANTs of sql/954", () => {
    const granted = new Set<string>();

    for (const match of migration.matchAll(
      /^GRANT\s+(SELECT|UPDATE|INSERT)\s*\(([^)]*)\)\s+ON\s+(\w+)\s+TO\s+awcms_crm_lead_rekey;/gms
    )) {
      for (const column of match[2]!.split(",")) {
        granted.add(`${match[1]} ${match[3]}.${column.trim()}`);
      }
    }

    const pinned = new Set<string>();

    for (const [table, grants] of Object.entries(
      CRM_LEAD_REKEY_COLUMN_GRANTS
    )) {
      for (const [privilege, columns] of Object.entries(grants)) {
        for (const column of columns)
          pinned.add(`${privilege} ${table}.${column}`);
      }
    }

    expect([...granted].sort()).toEqual([...pinned].sort());
    // And no table-level grant, no INSERT or DELETE.
    expect(migration).not.toMatch(
      /^GRANT\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\s+ON\b/m
    );
  });

  test("the pinned guard body is the function body of sql/954, whitespace aside", () => {
    const body = migration.match(
      /CREATE OR REPLACE FUNCTION awcms_crm_lead_contact_points_guard\(\)[\s\S]*?AS \$function\$([\s\S]*?)\$function\$;/
    )![1]!;

    expect(body.replace(/\s+/g, " ").trim()).toBe(
      CRM_LEAD_CONTACT_POINTS_GUARD.body
    );
  });

  test("the two floors are RESTRICTIVE, TO the role only, and match their pins", () => {
    expect(migration).toContain(
      "AS RESTRICTIVE FOR SELECT\n  TO awcms_crm_lead_rekey\n  USING (erased_at IS NULL)"
    );
    expect(migration).toMatch(
      /AS RESTRICTIVE FOR UPDATE\s+TO awcms_crm_lead_rekey\s+USING \(erased_at IS NULL\)\s+WITH CHECK \(\s+erased_at IS NULL\s+AND value_encrypted IS NOT NULL\s+AND value_hash IS NOT NULL\s+AND value_masked IS NOT NULL\s+\)/
    );
    expect(CRM_LEAD_REKEY_FLOOR_POLICIES.map((pin) => pin.command)).toEqual([
      "r",
      "w",
      "a"
    ]);
  });

  test("the role ships inactive and carries the dedicated-role session bounds", () => {
    expect(migration).toMatch(
      /CREATE ROLE awcms_crm_lead_rekey\s+NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE/
    );
    expect(migration).toContain(
      "ALTER ROLE awcms_crm_lead_rekey SET idle_in_transaction_session_timeout = '15s';"
    );
    expect(migration).toContain(
      "ALTER ROLE awcms_crm_lead_rekey SET transaction_timeout = '30s';"
    );
    // The role is named by the guard exactly once, and by nothing else.
    expect(
      migration.match(/current_user = 'awcms_crm_lead_rekey'/g)
    ).toHaveLength(1);
  });
});

describe("the descriptor, the env scoping and the crontab", () => {
  const job = crmLeadsModule.jobs?.find(
    (entry) => entry.command === "bun run crm-leads:contacts:rekey"
  );

  test("it is declared manual: a rotation action, never on a timer", () => {
    expect(job).toBeDefined();
    expect(job!.schedule?.mode).toBe("manual");
  });

  test("both rings and the login reach this one job and no other", () => {
    for (const name of [
      "CRM_LEADS_ENCRYPTION_KEYS",
      "CRM_LEADS_HASH_KEYS",
      "CRM_LEADS_REKEY_DATABASE_URL"
    ]) {
      const scoped = JOB_SCOPED.filter((entry) => entry.name === name);

      expect(scoped).toHaveLength(1);
      expect(scoped[0]!.jobs.map((grant) => grant.target)).toEqual([
        "crm-leads:contacts:rekey"
      ]);
      expect(WEB_ONLY.some((entry) => entry.name === name)).toBe(false);
    }
  });

  test("the crontab lists it as operator-run and does not schedule it", () => {
    const crontab = read("ops/awcms-jobs.crontab");

    expect(crontab).toContain("# crm-leads:contacts:rekey\n");
    expect(
      crontab
        .split("\n")
        .filter(
          (line) =>
            line.includes("$AWCMS_RUN_JOB crm-leads:contacts:rekey") &&
            !line.startsWith("#")
        )
    ).toEqual([]);
  });

  test("the runner withholds every shared login from it (a dedicated-role job)", () => {
    const runner = read("ops/run-job.sh");
    const block = runner.slice(
      runner.indexOf("# BEGIN GENERATED: dedicated-role jobs"),
      runner.indexOf("# END GENERATED: dedicated-role jobs")
    );

    expect(block).toContain("crm-leads:contacts:rekey");
    expect(block).toContain("WITHHOLD_ALL_DATABASE_URLS=1");
  });

  test("the package script runs the entrypoint", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<
      string,
      string
    >;

    expect(scripts["crm-leads:contacts:rekey"]).toBe(
      "bun scripts/crm-leads-contacts-rekey.ts"
    );
  });
});
