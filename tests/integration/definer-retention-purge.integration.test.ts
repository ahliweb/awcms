/**
 * Issue #1397. The purge runs as `awcms_worker`, which holds no right on these
 * tables, so the functions of sql/1610, sql/1620 and sql/1630, their guards and
 * their floors are what is tested. Ages use the database clock. Rows are seeded with
 * the foreign keys suspended: no parent is under test here, except the identity
 * of a link, which the purge reads. Gated on `DATABASE_URL` (harness section
 * Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { findDefinerRetentionPurgeFindings } from "../../scripts/security-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runDataLifecycleArchivePurge } from "../../src/modules/data-lifecycle/application/archive-purge-job";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";

const TENANT = "a1397400-0000-4000-8000-00000000000b";
const OTHER_TENANT = "a1397400-0000-4000-8000-00000000000c";

const noArchive = {
  kind: "local_offline",
  write: async () => {
    throw new Error("nothing is archivable here");
  }
} as unknown as ArchivePort;

const ago = (days: number): string => `now() - interval '${days} days'`;
const text = (value: string): string => `'${value}'`;
const uuid = "gen_random_uuid()";
let sequence = 0;
const unique = (prefix: string): string => `${prefix}-${++sequence}`;

async function insert(
  table: string,
  values: Record<string, string>,
  returning = "id"
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const columns = Object.keys(values);
    const rows = (await tx.unsafe(
      `INSERT INTO ${table} (${columns.join(", ")})
       VALUES (${columns.map((c) => values[c]).join(", ")})
       RETURNING ${returning} AS key`
    )) as { key: string }[];

    return rows[0]!.key;
  });
}

/** `removed` is the age of `deleted_at`; null is a live row. */
function provider(removed: number | null, tenant = TENANT) {
  return insert("awcms_auth_providers", {
    tenant_id: text(tenant),
    provider_key: text(unique("sso")),
    display_name: text("SSO"),
    issuer_url: text("https://issuer.example.test"),
    client_id: text("client"),
    // A removed provider holds no secret (sql/1450).
    client_secret_ciphertext: removed === null ? text("ciphertext") : "NULL",
    deleted_at: removed === null ? "NULL" : ago(removed)
  });
}

/**
 * A link of a person of their own. `restriction` records an open request or a
 * restriction in force. `identityTenant` puts the identity in another tenant,
 * which the foreign key of the link (`identity_id` alone) allows.
 */
async function linkedIdentity(
  providerId: string,
  {
    restriction,
    tenant = TENANT,
    identityTenant = tenant
  }: {
    restriction?: "requested" | "applied";
    tenant?: string;
    identityTenant?: string;
  } = {}
) {
  const profileId = crypto.randomUUID();
  const identityId = await insert("awcms_identities", {
    tenant_id: text(identityTenant),
    profile_id: text(profileId),
    login_identifier: text(`${unique("person")}@example.test`),
    password_hash: text("unusable")
  });

  if (restriction) {
    // A request that has been decided names who, when and why.
    const decided: Record<string, string> =
      restriction === "applied"
        ? {
            decided_by: uuid,
            decided_at: "now()",
            decision_reason: text("Identity checked.")
          }
        : {};

    await insert("awcms_processing_restrictions", {
      tenant_id: text(tenant),
      profile_id: text(profileId),
      status: text(restriction),
      received_at: "now()",
      request_note: text("Asked by letter."),
      recorded_by: uuid,
      ...decided
    });
  }

  return insert("awcms_external_identities", {
    tenant_id: text(tenant),
    provider_id: text(providerId),
    identity_id: text(identityId),
    issuer: text("https://issuer.example.test"),
    subject: text(unique("subject"))
  });
}

function signInRequest(providerId: string) {
  return insert("awcms_oidc_auth_requests", {
    tenant_id: text(TENANT),
    provider_id: text(providerId),
    state_hash: text(unique("state")),
    nonce: text("nonce"),
    code_verifier: text("verifier"),
    purpose: text("login"),
    // Not expired, so the purge of the requests themselves leaves it alone.
    expires_at: "now() + interval '1 hour'"
  });
}

function domain(removed: number | null) {
  const hostname = `${unique("host")}.example.test`;

  return insert("awcms_tenant_domains", {
    tenant_id: text(TENANT),
    hostname: text(hostname),
    normalized_hostname: text(hostname),
    deleted_at: removed === null ? "NULL" : ago(removed)
  });
}

function listedBySource(domainId: string) {
  return insert(
    "awcms_engagement_source_domains",
    {
      tenant_id: text(TENANT),
      source_id: uuid,
      tenant_domain_id: text(domainId)
    },
    "tenant_domain_id"
  );
}

function healthCheck(age: number) {
  return insert("awcms_module_health_checks", {
    module_key: text("module_management"),
    status: text("healthy"),
    checked_at: ago(age)
  });
}

/** `null` is a hold on the whole tenant. */
function legalHold(descriptorKey: string | null) {
  return insert("awcms_data_lifecycle_legal_holds", {
    tenant_id: text(TENANT),
    descriptor_key: descriptorKey === null ? "NULL" : text(descriptorKey),
    scope_description: text("test"),
    reason: text("test"),
    authority_reference: text("test"),
    requested_by: uuid
  });
}

async function present(table: string, ids: string[]): Promise<string[]> {
  const rows = (await getAdminSql().unsafe(`SELECT id FROM ${table}`)) as {
    id: string;
  }[];
  const found = new Set(rows.map((row) => row.id));

  return ids.filter((id) => found.has(id));
}

const run = (dryRun = false) =>
  runDataLifecycleArchivePurge(
    getWorkerRoleSql(),
    { dryRun, correlationId: "definer-retention" },
    { archivePort: noArchive, tenants: [{ id: TENANT }] as never }
  );

const asWorker = (statement: string, tenantId = TENANT) =>
  withTenantOrThrow(getWorkerRoleSql(), tenantId, async (tx) => {
    return (await tx.unsafe(statement)) as { result: number }[];
  });

const suite = integrationEnabled ? describe : describe.skip;

suite("definer retention purges (#1397)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'tenant-1397d', 'Tenant 1397 D', 'active'),
             (${OTHER_TENANT}, 'tenant-1397e', 'Tenant 1397 E', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
  });

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      // Not a skip: a green result without the role would prove nothing.
      if (!workerRoleActivated) {
        throw new Error("awcms_worker is not activated; apply sql/ first.");
      }

      await body();
    });
  }

  workerTest(
    "a removed provider goes after 180 days, with its links; live, young and pending ones stay",
    async () => {
      const old = await provider(181);
      const young = await provider(179);
      const live = await provider(null);
      const linked = await provider(181);
      const pending = await provider(181);
      await signInRequest(pending);
      const gone = await linkedIdentity(linked);
      const ofYoung = await linkedIdentity(young);
      const ofLive = await linkedIdentity(live);
      const ofPending = await linkedIdentity(pending);

      expect((await run()).descriptorFailures).toEqual([]);

      expect(
        await present("awcms_auth_providers", [
          old,
          young,
          live,
          linked,
          pending
        ])
      ).toEqual([young, live, pending]);
      expect(
        await present("awcms_external_identities", [
          gone,
          ofYoung,
          ofLive,
          ofPending
        ])
      ).toEqual([ofYoung, ofLive, ofPending]);
    }
  );

  for (const restriction of ["requested", "applied"] as const) {
    workerTest(
      `a person with a restriction ${restriction} keeps their link and its provider; the others go`,
      async () => {
        const removed = await provider(181);
        const held = await linkedIdentity(removed, { restriction });
        const free = await linkedIdentity(removed);

        expect((await run()).descriptorFailures).toEqual([]);

        expect(await present("awcms_auth_providers", [removed])).toEqual([
          removed
        ]);
        expect(
          await present("awcms_external_identities", [held, free])
        ).toEqual([held]);
      }
    );
  }

  workerTest(
    "a link whose identity is not in the tenant stays, with its provider",
    async () => {
      const removed = await provider(181);
      const stray = await linkedIdentity(removed, {
        identityTenant: OTHER_TENANT
      });

      expect((await run()).descriptorFailures).toEqual([]);

      expect(await present("awcms_auth_providers", [removed])).toEqual([
        removed
      ]);
      expect(await present("awcms_external_identities", [stray])).toEqual([
        stray
      ]);
    }
  );

  workerTest("the counts name the links and the held rows", async () => {
    const removed = await provider(181);
    await linkedIdentity(removed, { restriction: "requested" });
    await linkedIdentity(removed);
    await provider(181);

    const count = async (suffix: string) =>
      (
        await asWorker(
          `SELECT awcms_auth_providers_retention_${suffix}('${TENANT}', now()) AS result`
        )
      )[0]!.result;

    // Two links and two providers; the restriction keeps one of each.
    expect(await count("count")).toBe(4);
    expect(await count("held_count")).toBe(2);
    expect(await count("linked_count")).toBe(2);
  });

  workerTest("one batch deletes at most its limit, links first", async () => {
    const removed = await provider(181);
    await linkedIdentity(removed);
    await linkedIdentity(removed);

    const purge = async () =>
      (
        await asWorker(
          `SELECT awcms_auth_providers_retention_purge('${TENANT}', now(), 2) AS result`
        )
      )[0]!.result;

    expect(await purge()).toBe(2);
    expect(await present("awcms_auth_providers", [removed])).toEqual([removed]);
    expect(await purge()).toBe(1);
    expect(await present("awcms_auth_providers", [removed])).toEqual([]);
  });

  workerTest("a purge leaves the links of another tenant alone", async () => {
    const theirs = await provider(181, OTHER_TENANT);
    const theirLink = await linkedIdentity(theirs, { tenant: OTHER_TENANT });

    await asWorker(
      `SELECT awcms_auth_providers_retention_purge('${TENANT}', now(), 1000) AS result`
    );

    expect(await present("awcms_auth_providers", [theirs])).toEqual([theirs]);
    expect(await present("awcms_external_identities", [theirLink])).toEqual([
      theirLink
    ]);
  });

  workerTest(
    "a removed domain goes after 180 days; live, young and listed ones stay",
    async () => {
      const old = await domain(181);
      const young = await domain(179);
      const live = await domain(null);
      const listed = await domain(181);
      await listedBySource(listed);

      expect((await run()).descriptorFailures).toEqual([]);

      expect(
        await present("awcms_tenant_domains", [old, young, live, listed])
      ).toEqual([young, live, listed]);
    }
  );

  workerTest("a health check goes after 90 days", async () => {
    const old = await healthCheck(91);
    const young = await healthCheck(89);

    expect((await run()).descriptorFailures).toEqual([]);

    expect(await present("awcms_module_health_checks", [old, young])).toEqual([
      young
    ]);
  });

  workerTest("a dry run deletes nothing", async () => {
    const removed = await provider(181);
    const link = await linkedIdentity(removed);
    const check = await healthCheck(91);

    expect((await run(true)).descriptorFailures).toEqual([]);

    expect(await present("awcms_auth_providers", [removed])).toEqual([removed]);
    expect(await present("awcms_external_identities", [link])).toEqual([link]);
    expect(await present("awcms_module_health_checks", [check])).toEqual([
      check
    ]);
  });

  workerTest("a legal hold wins over the age", async () => {
    const heldProvider = await provider(400);
    const heldLink = await linkedIdentity(heldProvider);
    const heldDomain = await domain(400);
    await legalHold("identity_access.auth_providers");
    await legalHold("tenant_domain.tenant_domains");

    expect((await run()).descriptorFailures).toEqual([]);

    expect(await present("awcms_auth_providers", [heldProvider])).toEqual([
      heldProvider
    ]);
    expect(await present("awcms_external_identities", [heldLink])).toEqual([
      heldLink
    ]);
    expect(await present("awcms_tenant_domains", [heldDomain])).toEqual([
      heldDomain
    ]);
  });

  const purgeDirectly = async () => {
    for (const name of [
      "awcms_auth_providers_retention_purge",
      "awcms_tenant_domains_retention_purge"
    ]) {
      await asWorker(`SELECT ${name}('${TENANT}', now(), 1000) AS result`);
    }
  };

  for (const [kind, keys] of [
    [
      "on the descriptors",
      ["identity_access.auth_providers", "tenant_domain.tenant_domains"]
    ],
    ["on the whole tenant", [null]]
  ] as const) {
    workerTest(`a direct call keeps held rows: a hold ${kind}`, async () => {
      const heldProvider = await provider(400);
      const heldDomain = await domain(400);
      const heldLink = await linkedIdentity(heldProvider);
      for (const key of keys) await legalHold(key);

      await purgeDirectly();

      expect(await present("awcms_external_identities", [heldLink])).toEqual([
        heldLink
      ]);

      expect(await present("awcms_auth_providers", [heldProvider])).toEqual([
        heldProvider
      ]);
      expect(await present("awcms_tenant_domains", [heldDomain])).toEqual([
        heldDomain
      ]);
    });
  }

  for (const key of [
    "identity_access.sessions",
    "profile_identity.profiles",
    "identity_access.auth_providers",
    null
  ]) {
    workerTest(
      `a hold on ${key ?? "the whole tenant"} keeps links`,
      async () => {
        const linked = await provider(400);
        const link = await linkedIdentity(linked);
        const empty = await provider(400);
        await legalHold(key);

        const count = async (suffix: string) =>
          (
            await asWorker(
              `SELECT awcms_auth_providers_retention_${suffix}('${TENANT}', now()) AS result`
            )
          )[0]!.result;

        // The link and its provider. The dry run of the engine adds the rest
        // under a hold that covers providers.
        expect(await count("held_count")).toBe(2);
        expect((await run()).descriptorFailures).toEqual([]);

        expect(await present("awcms_external_identities", [link])).toEqual([
          link
        ]);
        // A provider without a link waits only for its own hold rule.
        const coversProviders =
          key === null || key === "identity_access.auth_providers";

        expect(await present("awcms_auth_providers", [linked, empty])).toEqual(
          coversProviders ? [linked, empty] : [linked]
        );
      }
    );
  }

  workerTest("the audit row states the deleted links", async () => {
    const removed = await provider(181);
    await linkedIdentity(removed);
    await linkedIdentity(removed);

    expect((await run()).descriptorFailures).toEqual([]);

    const rows = (await getAdminSql()`
      SELECT (attributes->>'purgedCount')::int AS purged,
             (attributes->>'purgedLinkedCount')::int AS linked
      FROM awcms_audit_events
      WHERE tenant_id = ${TENANT}
        AND resource_type = 'identity_access.auth_providers'
    `) as { purged: number; linked: number }[];

    expect(rows.map(({ purged, linked }) => ({ purged, linked }))).toEqual([
      { purged: 3, linked: 2 }
    ]);
  });

  workerTest("a hold on another descriptor keeps nothing here", async () => {
    const removedProvider = await provider(400);
    const link = await linkedIdentity(removedProvider);
    const removedDomain = await domain(400);
    await legalHold("blog_content.blog_redirects");

    await purgeDirectly();

    expect(await present("awcms_external_identities", [link])).toEqual([]);
    expect(await present("awcms_auth_providers", [removedProvider])).toEqual(
      []
    );
    expect(await present("awcms_tenant_domains", [removedDomain])).toEqual([]);
  });

  workerTest("a NULL cutoff is refused", async () => {
    const removed = await provider(400);
    const check = await healthCheck(400);

    for (const call of [
      `awcms_auth_providers_retention_count('${TENANT}', NULL)`,
      `awcms_auth_providers_retention_purge('${TENANT}', NULL, 1000)`,
      `awcms_auth_providers_retention_held_count('${TENANT}', NULL)`,
      `awcms_auth_providers_retention_linked_count('${TENANT}', NULL)`,
      `awcms_tenant_domains_retention_count('${TENANT}', NULL)`,
      `awcms_tenant_domains_retention_purge('${TENANT}', NULL, 1000)`,
      "awcms_module_health_checks_retention_count(NULL)",
      "awcms_module_health_checks_retention_purge(NULL, 1000)"
    ]) {
      await expect(asWorker(`SELECT ${call} AS result`)).rejects.toThrow(
        /cutoff/
      );
    }

    expect(await present("awcms_auth_providers", [removed])).toEqual([removed]);
    expect(await present("awcms_module_health_checks", [check])).toEqual([
      check
    ]);
  });

  workerTest("the worker holds no DELETE on these tables", async () => {
    for (const table of [
      "awcms_auth_providers",
      "awcms_external_identities",
      "awcms_tenant_domains",
      "awcms_module_health_checks"
    ]) {
      await expect(asWorker(`DELETE FROM ${table}`)).rejects.toThrow(
        /permission denied/
      );
    }
  });

  workerTest("the functions keep the age floor", async () => {
    const young = await provider(179);
    const youngDomain = await domain(179);
    const youngCheck = await healthCheck(89);

    // A cutoff of now is lowered to the floor by the function itself.
    await asWorker(
      `SELECT awcms_auth_providers_retention_purge('${TENANT}', now(), 1000) AS result`
    );
    await asWorker(
      `SELECT awcms_tenant_domains_retention_purge('${TENANT}', now(), 1000) AS result`
    );
    await asWorker(
      "SELECT awcms_module_health_checks_retention_purge(now(), 1000) AS result"
    );

    expect(await present("awcms_auth_providers", [young])).toEqual([young]);
    expect(await present("awcms_tenant_domains", [youngDomain])).toEqual([
      youngDomain
    ]);
    expect(await present("awcms_module_health_checks", [youngCheck])).toEqual([
      youngCheck
    ]);
  });

  workerTest("a tenant function refuses another tenant", async () => {
    const old = await provider(181);

    for (const call of [
      `awcms_auth_providers_retention_purge('${TENANT}', now(), 1000)`,
      `awcms_tenant_domains_retention_purge('${TENANT}', now(), 1000)`,
      `awcms_auth_providers_retention_held_count('${TENANT}', now())`,
      `awcms_auth_providers_retention_linked_count('${TENANT}', now())`
    ]) {
      await expect(
        asWorker(`SELECT ${call} AS result`, OTHER_TENANT)
      ).rejects.toThrow(/tenant/);
    }

    expect(await present("awcms_auth_providers", [old])).toEqual([old]);
  });

  test("the live catalog matches the pins", async () => {
    expect(await findDefinerRetentionPurgeFindings(getAdminSql())).toEqual([]);
  });
});
