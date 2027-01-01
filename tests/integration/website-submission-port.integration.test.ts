/**
 * `website_submission` against a real PostgreSQL (Issue #2340, ADR-0155 addendum
 * of 26 December 2026): one submission withdrawn without a person, and the
 * submissions of a contact found without opening them. Every call runs as the
 * least-privilege role that would make it: `awcms_worker` for a scheduled job,
 * `awcms_app` for a request. Submissions are made by the REAL public intake, so
 * the stored hashes are the ones a visitor's form produces.
 *
 * Mutations these tests catch (each was applied and failed here):
 *   - accept a person's reason, or any module             -> "refused" tests;
 *   - drop the hold question                              -> "legal hold";
 *   - publish or audit after a lost race                  -> "already gone";
 *   - drop the worker policy or one of its conditions     -> "the worker role";
 *   - widen or narrow a worker grant                      -> "exactly these rights";
 *   - drop the legacy keys, the cap or the unknown-key row -> "finding" tests.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
  assertRejected,
  getAdminSql,
  getOwnerSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { readFileSync } from "node:fs";

import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import { rebuildProjection } from "../../src/modules/omnichannel-inbox/application/conversation-projector";
import { WEBSITE_SUBMISSION_AGGREGATE_TYPE } from "../../src/modules/_shared/ports/website-submission-port";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { setLogSink } from "../../src/lib/logging/logger";
import { keyedHashPrimary } from "../../src/lib/security/field-encryption";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { websiteSubmissionLookupPort } from "../../src/lib/retention/website-submission-lookup";
import { websiteSubmissionWithdrawalPort } from "../../src/lib/retention/website-submission-withdrawal";
import { listModules } from "../../src/modules";
import type { ModuleDescriptor } from "../../src/modules/_shared/module-contract";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  SUBMISSION_LOOKUP_MAX_RESULTS,
  type FindSubmissionsByContactInput,
  type WithdrawSubmissionBySystemInput
} from "../../src/modules/_shared/ports/website-submission-port";
import { validateDomainEventPayload } from "../../src/modules/domain-event-runtime/domain/envelope";
import { readEnvelope } from "../../src/modules/omnichannel-inbox/domain/envelope-reader";
import { handlePublicSubmission } from "../../src/modules/website-engagement/application/public-intake-handler";
import { createSource } from "../../src/modules/website-engagement/application/source-directory";
import { withdrawSubmission } from "../../src/modules/website-engagement/application/submission-directory";
import { createWebsiteSubmissionWithdrawalPort } from "../../src/modules/website-engagement/application/website-submission-withdrawal-port-adapter";
import { resolveWebsiteEngagementRings } from "../../src/modules/website-engagement/domain/engagement-config";
import {
  SUBMISSION_PHONE_HASH_PURPOSE,
  WITHDRAWAL_REASONS
} from "../../src/modules/website-engagement/domain/website-engagement-constants";

const T1 = "e2340000-0000-4000-8000-000000000001";
const T2 = "e2340000-0000-4000-8000-000000000002";
const U1 = "e2340000-0000-4000-8000-000000000101";
const U2 = "e2340000-0000-4000-8000-000000000201";
const HOSTS: Record<string, string> = {
  [T1]: "one.example.id",
  [T2]: "two.example.id"
};
const WITHDRAWN_EVENT = "awcms.website_engagement.submission.withdrawn";
const WITHDRAW_ACTION = "website_engagement.submission.withdraw";
const LOOKUP_ACTION = "website_engagement.submission.contact_lookup";
const CONSUMER = "guardian_consent";
const LOCAL_FORM = "0812-0000-2340";
const PLUS_FORM = "+62 812 0000 2340";

const keyBytes = (seed: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 5 + seed) % 251)
  ).toString("base64");
const ENV: Record<string, string | undefined> = {
  WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS: `e1:${keyBytes(3)}`,
  WEBSITE_ENGAGEMENT_HASH_KEYS: `h1:${keyBytes(5)}`,
  WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS: undefined,
  WEBSITE_ENGAGEMENT_KEYS: undefined,
  WEBSITE_ENGAGEMENT_RATE_LIMIT_MAX: "10000",
  WEBSITE_ENGAGEMENT_SOURCE_RATE_LIMIT_MAX: "10000"
};
const savedEnv: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** A module of an application, as a deployment's own registry would hold it. */
const consumer = (
  key: string,
  consumes: { capability: string; providedBy: string }[]
) =>
  ({
    key,
    name: key,
    version: "1.0.0",
    status: "active",
    description: key,
    dependencies: [],
    capabilities: { consumes }
  }) as unknown as ModuleDescriptor;

const MODULES: readonly ModuleDescriptor[] = [
  ...listModules(),
  consumer(CONSUMER, [
    { capability: "website_submission", providedBy: "website_engagement" }
  ]),
  consumer("wrong_provider", [
    { capability: "website_submission", providedBy: "crm_leads" }
  ])
];

// The ports as a caller gets them, with the REAL legal-hold guard. Only a test
// that has to act between two statements passes a guard of its own.
const withdrawalPort = (legalHoldGuard?: LegalHoldGuardPort) =>
  legalHoldGuard
    ? createWebsiteSubmissionWithdrawalPort({
        modules: MODULES,
        legalHoldGuard
      })
    : websiteSubmissionWithdrawalPort(MODULES);
const lookupPort = websiteSubmissionLookupPort(MODULES);

type Role = "awcms_app" | "awcms_worker";

const poolOf = (role: Role) =>
  role === "awcms_worker" ? getWorkerRoleSql() : getRuntimeSql();

const inTenant = <T>(
  role: Role,
  tenantId: string,
  work: (tx: Bun.SQL) => Promise<T>
) => withTenantOrThrow(poolOf(role), tenantId, work);

const withdraw = (
  role: Role,
  submissionId: string,
  overrides: Partial<WithdrawSubmissionBySystemInput> = {},
  tenantId = T1
) =>
  inTenant(role, tenantId, (tx) =>
    withdrawalPort().withdrawBySystem(tx, {
      tenantId,
      submissionId,
      reason: "consent_not_confirmed",
      requestingModule: CONSUMER,
      correlationId: "corr-2340",
      ...overrides
    })
  );

const find = (
  input: Partial<FindSubmissionsByContactInput>,
  tenantId = T1,
  role: Role = "awcms_app"
) =>
  inTenant(role, tenantId, (tx) =>
    lookupPort.findIdsByContact(tx, {
      tenantId,
      requestingModule: CONSUMER,
      correlationId: "corr-2340",
      ...input
    })
  );

/** A statement as the worker in the tenant's context, outside the pool guard (a refusal must not trip its breaker). */
const asWorker = <T>(
  statement: (tx: Bun.TransactionSQL) => Promise<T>,
  tenantId = T1
) =>
  getWorkerRoleSql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

    return await statement(tx);
  }) as Promise<T>;

const tokens: Record<string, string> = {};
let eventCounter = 0;

async function seedTenant(tenantId: string, code: string, userId: string) {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${code}, ${code})
  `;
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${code}) RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile!.id}, ${`${code}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${userId}, ${tenantId}, ${identity!.id})
  `;
  const [domain] = (await admin`
    INSERT INTO awcms_tenant_domains
      (tenant_id, hostname, normalized_hostname, domain_type, status, verified_at)
    VALUES (${tenantId}, ${HOSTS[tenantId]!}, ${HOSTS[tenantId]!},
            'custom_domain', 'active', now())
    RETURNING id
  `) as { id: string }[];
  const rings = resolveWebsiteEngagementRings();

  if (!rings.ok) throw new Error(rings.reason);

  const created = await inTenant("awcms_app", tenantId, (tx) =>
    createSource(
      tx,
      tenantId,
      userId,
      {
        code: `site-${code}`,
        name: code,
        consentCopyVersion: "v1",
        challengeMode: "none",
        acceptedKinds: ["contact", "lead", "interaction"],
        domainIds: [domain!.id]
      },
      rings.rings.hash
    )
  );

  if (created.outcome !== "created") throw new Error("fixture: source");

  tokens[tenantId] = created.token;
}

/** One submission through the public intake; answers its id. */
async function submit(
  contact: { email?: string; phone?: string },
  tenantId = T1
): Promise<string> {
  eventCounter += 1;

  const eventId = `evt-2340-${String(eventCounter).padStart(6, "0")}`;
  const url = new URL(
    "https://cms.integration.test/api/v1/website-engagement/submissions"
  );
  const response = await handlePublicSubmission(
    {
      request: new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `https://${HOSTS[tenantId]!}`
        },
        body: JSON.stringify({
          sourceToken: tokens[tenantId],
          eventId,
          kind: "contact",
          contact: { name: "Sari", message: "Halo", ...contact },
          consent: {
            purposes: ["respond_to_inquiry"],
            copyVersion: "v1",
            pagePath: "/kontak"
          }
        })
      }),
      url,
      clientAddress: "203.0.113.40",
      locals: {}
    } as never,
    getRuntimeSql()
  );

  expect(response.status, await response.clone().text()).toBe(200);

  const [row] = (await getAdminSql()`
    SELECT id FROM awcms_engagement_submissions
    WHERE tenant_id = ${tenantId} AND event_id = ${eventId}
  `) as { id: string }[];

  return row!.id;
}

const rowOf = async (id: string) =>
  (
    (await getAdminSql()`
      SELECT * FROM awcms_engagement_submissions WHERE id = ${id}
    `) as Record<string, unknown>[]
  )[0];

const withdrawnEvents = async () =>
  (await getAdminSql()`
    SELECT tenant_id, aggregate_id, actor_tenant_user_id, correlation_id, payload
    FROM awcms_domain_events
    WHERE event_type = ${WITHDRAWN_EVENT}
    ORDER BY event_sequence
  `) as {
    tenant_id: string;
    aggregate_id: string;
    actor_tenant_user_id: string | null;
    correlation_id: string | null;
    payload: Record<string, unknown>;
  }[];

const audits = async (action: string) =>
  (await getAdminSql()`
    SELECT tenant_id, module_key, actor_tenant_user_id, resource_type,
           resource_id, severity, message, attributes, correlation_id
    FROM awcms_audit_events WHERE action = ${action} ORDER BY created_at
  `) as Record<string, unknown>[];

/** The log lines of one call, without the time. */
async function capturingLog(work: () => Promise<unknown>) {
  const lines: Record<string, unknown>[] = [];

  setLogSink(({ timestamp: _timestamp, ...entry }) => lines.push(entry));

  try {
    await work();
  } finally {
    setLogSink(null);
  }

  return lines;
}
/** The module key and nothing else: no tenant, no id, no value. */
const NOT_DECLARED_LINE = {
  level: "warning",
  message: "website_engagement.submission_port.caller_not_declared",
  requestingModule: "nobody"
};

/** Nothing happened: the row, the outbox and the audit log are as they were. */
async function expectUntouched(id: string, before: unknown) {
  expect(await rowOf(id)).toEqual(before as Record<string, unknown>);
  expect(await withdrawnEvents()).toHaveLength(0);
  expect(await audits(WITHDRAW_ACTION)).toHaveLength(0);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("website_submission port against PostgreSQL (Issue #2340)", () => {
  beforeAll(async () => {
    for (const name of Object.keys(ENV)) savedEnv[name] = process.env[name];

    setEnv(ENV);
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    setEnv(savedEnv);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    resetRateLimitForTests();
    setEnv(ENV);
    await resetDatabase();
    await seedTenant(T1, "one", U1);
    await seedTenant(T2, "two", U2);
  });

  test("the worker role is really used here, not skipped", () => {
    expect(workerRoleActivated).toBe(true);
  });

  describe.each(["awcms_worker", "awcms_app"] as const)(
    "withdrawal without a person, as %s",
    (role) => {
      test.each(["consent_not_confirmed", "erasure_request_executed"] as const)(
        "AC1: %s erases the contact, publishes once and names the module",
        async (reason) => {
          const id = await submit({
            email: "sari@example.com",
            phone: PLUS_FORM
          });

          expect(await withdraw(role, id, { reason })).toEqual({
            outcome: "withdrawn"
          });

          const row = (await rowOf(id))!;

          expect(row).toMatchObject({
            status: "withdrawn",
            withdrawal_reason: reason,
            withdrawn_by: null,
            contact_encrypted: null,
            email_hash: null,
            phone_hash: null,
            email_masked: null,
            phone_masked: null,
            // The evidence of the consent stays.
            consent_copy_version: "v1"
          });

          const published = await withdrawnEvents();

          expect(published).toHaveLength(1);
          expect(published[0]).toMatchObject({
            tenant_id: T1,
            aggregate_id: id,
            actor_tenant_user_id: null,
            correlation_id: "corr-2340",
            payload: {
              submissionId: id,
              sourceCode: "site-one",
              reason,
              privacyClass: "personal",
              withdrawnAt: (row.withdrawn_at as Date).toISOString()
            }
          });
          // The one reader in this repository takes it.
          expect(validateDomainEventPayload(published[0]!.payload)).toEqual({
            valid: true
          });
          expect(readEnvelope(WITHDRAWN_EVENT, published[0]!.payload)).toEqual({
            kind: "customer_state",
            sourceKind: "website",
            sourceRef: id,
            state: "withdrawn"
          });

          const audit = await audits(WITHDRAW_ACTION);

          expect(audit).toHaveLength(1);
          expect(audit[0]).toMatchObject({
            tenant_id: T1,
            module_key: "website_engagement",
            actor_tenant_user_id: null,
            resource_type: "website_engagement_submission",
            resource_id: id,
            severity: "warning",
            correlation_id: "corr-2340",
            attributes: {
              reason,
              requestingModule: CONSUMER,
              bySystem: true
            }
          });
        }
      );

      test("AC2: another tenant's id answers like an unknown one, and changes nothing", async () => {
        const foreign = await submit({ phone: PLUS_FORM }, T2);
        const before = await rowOf(foreign);
        const answers = await inTenant(role, T1, async (tx) => {
          const results: unknown[] = [];

          for (const submissionId of [
            foreign,
            crypto.randomUUID(),
            "not-a-uuid"
          ]) {
            results.push(
              await withdrawalPort().withdrawBySystem(tx, {
                tenantId: T1,
                submissionId,
                reason: "consent_not_confirmed",
                requestingModule: CONSUMER
              })
            );
          }

          // The caller's transaction is still usable after each of them.
          await tx`SELECT 1`;

          return results;
        });

        expect(answers).toEqual([
          { outcome: "not_found" },
          { outcome: "not_found" },
          { outcome: "not_found" }
        ]);
        await expectUntouched(foreign, before);
      });

      test("a transaction of another tenant, of none, or a malformed tenant id throws, and changes nothing", async () => {
        const id = await submit({ phone: PLUS_FORM });
        const foreign = await submit({ phone: PLUS_FORM }, T2);
        const before = await rowOf(id);
        const foreignBefore = await rowOf(foreign);
        const attempt = (scope: string | null, tenantId: string) =>
          poolOf(role).begin(async (tx) => {
            if (scope !== null) {
              await tx`SELECT set_config('app.current_tenant_id', ${scope}, true)`;
            }

            return await withdrawalPort().withdrawBySystem(tx, {
              tenantId,
              submissionId: tenantId === T2 ? foreign : id,
              reason: "consent_not_confirmed",
              requestingModule: CONSUMER
            });
          });

        for (const [scope, tenantId] of [
          [T1, T2],
          [null, T1],
          [T1, "not-a-uuid"],
          [T1, ""],
          // What the setting says is not enough: it must be a tenant id.
          ["", ""],
          ["not-a-uuid", "not-a-uuid"]
        ] as const) {
          const error = await assertRejected(
            attempt(scope, tenantId),
            `scope ${scope}, tenant ${tenantId}`
          );

          expect(error.message).toContain("website_submission");
          expect(error.message).not.toContain(T2);
        }

        await expectUntouched(id, before);
        await expectUntouched(foreign, foreignBefore);
        // The same id in capitals is the same tenant.
        expect(await attempt(T1, T1.toUpperCase())).toEqual({
          outcome: "withdrawn"
        });
      });

      test("AC3: a person's reason or an invented one is refused without a person", async () => {
        const id = await submit({ phone: PLUS_FORM });
        const before = await rowOf(id);

        for (const reason of [...WITHDRAWAL_REASONS, "retention_elapsed", ""]) {
          expect(await withdraw(role, id, { reason: reason as never })).toEqual(
            { outcome: "refused", reason: "REASON_NOT_ALLOWED" }
          );
        }

        await expectUntouched(id, before);
      });

      test("a module that did not declare the capability is refused, whatever the id", async () => {
        const id = await submit({ phone: PLUS_FORM });
        const before = await rowOf(id);

        const lines = await capturingLog(async () => {
          expect(
            await withdraw(role, id, { requestingModule: "nobody" })
          ).toEqual({ outcome: "refused", reason: "CALLER_NOT_DECLARED" });
        });

        expect(lines).toEqual([NOT_DECLARED_LINE]);

        for (const requestingModule of [
          "crm_leads",
          "website_engagement",
          "wrong_provider",
          "no_such_module",
          ""
        ]) {
          for (const submissionId of [id, crypto.randomUUID()]) {
            expect(
              await withdraw(role, submissionId, { requestingModule })
            ).toEqual({ outcome: "refused", reason: "CALLER_NOT_DECLARED" });
          }
        }

        await expectUntouched(id, before);
      });

      test("asking again changes nothing: one event and one audit row in total", async () => {
        const id = await submit({ phone: PLUS_FORM });

        await withdraw(role, id);
        const first = await rowOf(id);

        expect(
          await withdraw(role, id, { reason: "erasure_request_executed" })
        ).toEqual({ outcome: "already_withdrawn" });
        expect(await rowOf(id)).toEqual(first);
        expect(await withdrawnEvents()).toHaveLength(1);
        expect(await audits(WITHDRAW_ACTION)).toHaveLength(1);
      });

      test("a person withdrew first: the person and the reason stay", async () => {
        const id = await submit({ phone: PLUS_FORM });

        await inTenant("awcms_app", T1, (tx) =>
          withdrawSubmission(
            tx,
            T1,
            U1,
            id,
            "data_subject_request",
            undefined,
            legalHoldGuardPortAdapter
          )
        );
        const first = await rowOf(id);

        expect(await withdraw(role, id)).toEqual({
          outcome: "already_withdrawn"
        });
        expect(await rowOf(id)).toEqual(first);
        expect(first).toMatchObject({
          withdrawn_by: U1,
          withdrawal_reason: "data_subject_request"
        });
        expect(await withdrawnEvents()).toHaveLength(1);
        expect(await audits(WITHDRAW_ACTION)).toHaveLength(0);
      });

      test("the caller rolls back: nothing of it remains", async () => {
        const id = await submit({ phone: PLUS_FORM });
        const before = await rowOf(id);

        await assertRejected(
          poolOf(role).begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
            expect(
              await withdrawalPort().withdrawBySystem(tx, {
                tenantId: T1,
                submissionId: id,
                reason: "consent_not_confirmed",
                requestingModule: CONSUMER
              })
            ).toEqual({ outcome: "withdrawn" });
            throw new Error("the caller failed later");
          }),
          "the caller's own failure"
        );
        await expectUntouched(id, before);
      });

      test("a legal hold wins, tenant-wide or on the submissions; another hold and a released one do not", async () => {
        const admin = getAdminSql();
        const release = () => admin`
          UPDATE awcms_data_lifecycle_legal_holds
          SET status = 'released', released_by = ${U1}, released_at = now(),
              release_reason = 'done'
          WHERE status = 'active'
        `;
        const hold = (descriptorKey: string | null) => admin`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason,
             authority_reference, requested_by)
          VALUES (${T1}, ${descriptorKey}, 'scope', 'reason', 'ref', ${U1})
        `;
        const id = await submit({ phone: PLUS_FORM });
        const before = await rowOf(id);

        for (const descriptorKey of [null, "website_engagement.submissions"]) {
          await hold(descriptorKey);
          expect(await withdraw(role, id)).toEqual({ outcome: "held" });
          await expectUntouched(id, before);
          await release();
        }

        expect(await withdraw(role, id)).toEqual({ outcome: "withdrawn" });

        await hold("logging.audit_events");
        expect(
          await withdraw(role, await submit({ phone: PLUS_FORM }))
        ).toEqual({ outcome: "withdrawn" });
      });
    }
  );

  describe("two at once", () => {
    test("the system twice and a person: one of them withdraws, and there is one event", async () => {
      const id = await submit({ phone: PLUS_FORM });
      const outcomes = (
        await Promise.all([
          withdraw("awcms_worker", id),
          withdraw("awcms_app", id),
          inTenant("awcms_app", T1, (tx) =>
            withdrawSubmission(
              tx,
              T1,
              U1,
              id,
              "consent_withdrawn",
              undefined,
              legalHoldGuardPortAdapter
            )
          )
        ])
      ).map((result) => result.outcome);

      expect(outcomes.toSorted()).toEqual([
        "already_withdrawn",
        "already_withdrawn",
        "withdrawn"
      ]);
      expect(await withdrawnEvents()).toHaveLength(1);
    });

    // The hold question is the last thing asked before the UPDATE, so a guard
    // that acts through another connection lands exactly between the two.
    const during = (act: () => Promise<unknown>): LegalHoldGuardPort => ({
      isDescriptorHeld: async () => {
        await act();

        return false;
      }
    });
    const withdrawDuring = (
      id: string,
      act: () => Promise<unknown>,
      role: "awcms_worker" | "awcms_app" = "awcms_worker"
    ) =>
      inTenant(role, T1, (tx) =>
        withdrawalPort(during(act)).withdrawBySystem(tx, {
          tenantId: T1,
          submissionId: id,
          reason: "consent_not_confirmed",
          requestingModule: CONSUMER
        })
      );

    // Both roles: the worker's policy hides a withdrawn row, for `awcms_app` only
    // the statement itself does.
    test.each(["awcms_worker", "awcms_app"] as const)(
      "already gone by a person's withdrawal in between, as %s: no second event, no audit row",
      async (role) => {
        const id = await submit({ phone: PLUS_FORM });

        expect(
          await withdrawDuring(
            id,
            () =>
              inTenant("awcms_app", T1, (tx) =>
                withdrawSubmission(
                  tx,
                  T1,
                  U1,
                  id,
                  "consent_withdrawn",
                  undefined,
                  legalHoldGuardPortAdapter
                )
              ),
            role
          )
        ).toEqual({ outcome: "already_withdrawn" });
        expect(await withdrawnEvents()).toHaveLength(1);
        expect(await audits(WITHDRAW_ACTION)).toHaveLength(0);
      }
    );

    test("already gone by the retention purge in between: not_found, no event, no audit row", async () => {
      const id = await submit({ phone: PLUS_FORM });

      expect(
        await withdrawDuring(
          id,
          () =>
            getAdminSql()`DELETE FROM awcms_engagement_submissions WHERE id = ${id}`
        )
      ).toEqual({ outcome: "not_found" });
      expect(await withdrawnEvents()).toHaveLength(0);
      expect(await audits(WITHDRAW_ACTION)).toHaveLength(0);
    });
  });

  test("a live row that nobody could withdraw is an error, never 'already withdrawn'", async () => {
    const id = await submit({ phone: PLUS_FORM });
    const before = await rowOf(id);
    const admin = getAdminSql();

    // A trigger that skips the row: the UPDATE changes nothing and raises nothing.
    await admin.unsafe(
      "CREATE FUNCTION e2340_skip() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'"
    );
    await admin.unsafe(
      "CREATE TRIGGER e2340_skip BEFORE UPDATE ON awcms_engagement_submissions FOR EACH ROW EXECUTE FUNCTION e2340_skip()"
    );

    try {
      const error = await assertRejected(
        withdraw("awcms_app", id),
        "an UPDATE that changed no row"
      );

      expect(error.message).toContain("still received");
    } finally {
      await admin.unsafe(
        "DROP TRIGGER e2340_skip ON awcms_engagement_submissions"
      );
      await admin.unsafe("DROP FUNCTION e2340_skip()");
    }

    await expectUntouched(id, before);
  });

  describe("the worker role, writing SQL of its own", () => {
    const ERASE =
      "contact_encrypted = NULL, email_hash = NULL, phone_hash = NULL, email_masked = NULL, phone_masked = NULL";
    const change = (id: string, set: string, tail = "", tenantId = T1) =>
      asWorker(
        (tx) =>
          tx.unsafe(
            `UPDATE awcms_engagement_submissions SET ${set} WHERE id = '${id}' ${tail}`
          ) as unknown as Promise<unknown[]>,
        tenantId
      );
    const systemWithdrawal = (reason: string, at = "now()") =>
      `status = 'withdrawn', withdrawn_at = ${at}, withdrawal_reason = '${reason}', ${ERASE}`;

    /** What the database answers to a refused statement: all of it that a job can see. */
    const refusal = async (attempt: Promise<unknown>, label: string) => {
      const error = (await assertRejected(attempt, label)) as Error & {
        errno?: string;
        detail?: string;
        hint?: string;
      };

      return {
        label,
        state: error.errno,
        message: error.message,
        detail: error.detail ?? null,
        hint: error.hint ?? null
      };
    };
    const literal = (value: unknown) =>
      value === null ? "NULL" : `'${String(value)}'`;
    const CONTACT_COLUMNS = [
      "contact_encrypted",
      "email_hash",
      "phone_hash",
      "email_masked",
      "phone_masked"
    ] as const;

    test("a guess at a contact value is answered the same when it is right, wrong or NULL", async () => {
      const full = await submit({
        email: "sari@example.com",
        phone: PLUS_FORM
      });
      const phoneOnly = await submit({ phone: PLUS_FORM });
      const before = await rowOf(full);
      const beforePhoneOnly = await rowOf(phoneOnly);
      const answers: Awaited<ReturnType<typeof refusal>>[] = [];

      for (const [id, row] of [
        [full, before],
        [phoneOnly, beforePhoneOnly]
      ] as const) {
        for (const column of CONTACT_COLUMNS) {
          for (const guess of [
            row![column],
            "a wrong guess",
            `h1:${"a".repeat(64)}`,
            null
          ]) {
            const set = `${column} = ${literal(guess)}`;

            answers.push(await refusal(change(id, set), `${column}: ${set}`));

            // The same guess inside an otherwise correct withdrawal.
            if (guess !== null) {
              answers.push(
                await refusal(
                  change(
                    id,
                    systemWithdrawal("consent_not_confirmed").replace(
                      `${column} = NULL`,
                      set
                    )
                  ),
                  `withdrawal with ${column}: ${set}`
                )
              );
            }
          }
        }
      }

      const distinct = new Set(
        answers.map(({ label: _label, ...answer }) => JSON.stringify(answer))
      );

      expect([...distinct], JSON.stringify(answers, null, 1)).toHaveLength(1);
      expect(answers[0]!.state).toBe("42501");
      await expectUntouched(full, before);
      await expectUntouched(phoneOnly, beforePhoneOnly);
    });

    test("the one thing it can still learn is whether a contact column is empty", async () => {
      const withoutEmail = systemWithdrawal("consent_not_confirmed").replace(
        "email_hash = NULL, ",
        ""
      );
      const full = await submit({ email: "sari@example.com" });
      const phoneOnly = await submit({ phone: PLUS_FORM });

      expect(
        (await refusal(change(full, withoutEmail), "a hash left out")).state
      ).toBe("42501");
      await change(phoneOnly, withoutEmail);
      expect(await rowOf(phoneOnly)).toMatchObject({
        status: "withdrawn",
        phone_hash: null
      });
    });

    test("no other column the job may write tells it anything about a live row either", async () => {
      const id = await submit({ email: "sari@example.com", phone: PLUS_FORM });
      const before = await rowOf(id);
      const answers: { state?: string; message: string }[] = [];

      for (const set of [
        ERASE,
        `${ERASE}, status = 'received'`,
        "status = 'received'",
        "status = 'withdrawn'",
        "withdrawn_at = NULL",
        "withdrawn_at = now()",
        "withdrawal_reason = NULL",
        "withdrawal_reason = 'consent_not_confirmed'",
        "withdrawal_reason = 'data_subject_request'"
      ]) {
        const { state, message } = await refusal(change(id, set), set);

        answers.push({ state, message });
      }

      expect(answers).toEqual(answers.map(() => answers[0]!));
      expect(answers[0]!.state).toBe("42501");
      await expectUntouched(id, before);
    });

    test("a guess at a withdrawn row changes no row and raises nothing, right or wrong", async () => {
      const id = await submit({ phone: PLUS_FORM });

      await inTenant("awcms_app", T1, (tx) =>
        withdrawSubmission(
          tx,
          T1,
          U1,
          id,
          "data_subject_request",
          undefined,
          legalHoldGuardPortAdapter
        )
      );
      const before = (await rowOf(id))!;

      for (const set of [
        "withdrawal_reason = 'data_subject_request'",
        "withdrawal_reason = 'consent_withdrawn'",
        `withdrawn_at = '${(before.withdrawn_at as Date).toISOString()}'`,
        "withdrawn_at = now()",
        "status = 'withdrawn'",
        "status = 'received'",
        ...CONTACT_COLUMNS.flatMap((column) => [
          `${column} = NULL`,
          `${column} = 'a guess'`
        ])
      ]) {
        const rows = await change(id, set, "RETURNING id");

        expect([...rows], set).toEqual([]);
      }

      expect(await rowOf(id)).toEqual(before);
    });

    test("a role that is a member of the worker role gets the worker's answer", async () => {
      const id = await submit({ phone: PLUS_FORM });
      const before = (await rowOf(id))!;
      const admin = getAdminSql();

      await admin.unsafe(
        "CREATE ROLE e2340_worker_member NOLOGIN IN ROLE awcms_worker"
      );

      try {
        const answers = [];

        for (const guess of [before.phone_masked, "a wrong guess"]) {
          const { state, message } = await refusal(
            admin.begin(async (tx) => {
              await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
              await tx.unsafe("SET LOCAL ROLE e2340_worker_member");
              await tx.unsafe(
                `UPDATE awcms_engagement_submissions SET phone_masked = ${literal(guess)} WHERE id = '${id}'`
              );
            }),
            `a member guesses ${String(guess)}`
          );

          answers.push({ state, message });
        }

        expect(answers[0]!.state).toBe("42501");
        expect(answers[1]).toEqual(answers[0]!);
      } finally {
        await admin.unsafe("DROP ROLE e2340_worker_member");
      }
    });

    test("it holds exactly these rights on submissions and sources", async () => {
      const rights = (await getAdminSql()`
        SELECT table_name || ':' || privilege_type || ':' || string_agg(column_name::text, ',' ORDER BY column_name::text) AS entry
        FROM information_schema.column_privileges
        WHERE grantee = 'awcms_worker'
          AND table_name IN ('awcms_engagement_submissions', 'awcms_engagement_sources', 'awcms_engagement_source_domains')
        GROUP BY table_name, privilege_type ORDER BY 1
      `) as { entry: string }[];

      expect(rights.map((row) => row.entry)).toEqual([
        "awcms_engagement_sources:SELECT:code,id,tenant_id",
        "awcms_engagement_submissions:SELECT:id,privacy_class,received_at,source_id,status,tenant_id",
        "awcms_engagement_submissions:UPDATE:contact_encrypted,email_hash,email_masked,phone_hash,phone_masked,status,withdrawal_reason,withdrawn_at"
      ]);
    });

    test("it cannot name a person, change evidence, or read a contact while it erases", async () => {
      const id = await submit({ email: "sari@example.com", phone: PLUS_FORM });
      const before = await rowOf(id);
      const erase = systemWithdrawal("consent_not_confirmed");

      for (const attempt of [
        () => change(id, `${erase}, withdrawn_by = '${U1}'`),
        () => change(id, `${erase}, consent_copy_version = 'v9'`),
        () => change(id, `${erase}, origin_host = 'evil.example'`),
        () => change(id, erase, "AND email_hash IS NOT NULL"),
        () => change(id, erase, "AND phone_masked LIKE '%2340'"),
        () => change(id, erase, "RETURNING withdrawal_reason"),
        () => change(id, erase, "RETURNING email_hash"),
        () => change(id, "email_hash = phone_hash")
      ]) {
        const error = await assertRejected(attempt(), "a worker overreach");

        expect(String(error.message)).toContain("permission denied");
      }

      await expectUntouched(id, before);
    });

    test("it cannot use a person's reason, another date, or skip the erasure", async () => {
      const id = await submit({ phone: PLUS_FORM });
      const before = await rowOf(id);

      for (const reason of [...WITHDRAWAL_REASONS, "invented"]) {
        const error = await assertRejected(
          change(id, systemWithdrawal(reason)),
          `the reason ${reason}`
        );

        expect(String(error.message)).toContain("row-level security");
      }

      for (const at of [
        "now() - interval '1 day'",
        "now() + interval '1 day'"
      ]) {
        const error = await assertRejected(
          change(id, systemWithdrawal("consent_not_confirmed", at)),
          `the date ${at}`
        );

        expect(String(error.message)).toContain("row-level security");
      }

      await assertRejected(
        change(
          id,
          "status = 'withdrawn', withdrawn_at = now(), withdrawal_reason = 'consent_not_confirmed'"
        ),
        "a withdrawal that keeps the contact"
      );
      // The worker's UPDATE on these columns can only ever write NULL.
      for (const kept of [
        "contact_encrypted = 'x'",
        `email_hash = 'h1:${"a".repeat(64)}'`,
        `phone_hash = 'h1:${"a".repeat(64)}'`
      ]) {
        await assertRejected(
          change(
            id,
            systemWithdrawal("consent_not_confirmed").replace(
              `${kept.split(" = ")[0]} = NULL`,
              kept
            )
          ),
          `a withdrawal that writes ${kept}`
        );
      }
      await assertRejected(
        change(id, "contact_encrypted = 'x'"),
        "a rewrite of a live contact"
      );
      await expectUntouched(id, before);
    });

    test("it cannot reach a withdrawn row or another tenant's", async () => {
      const id = await submit({ phone: PLUS_FORM });
      const foreign = await submit({ phone: PLUS_FORM }, T2);
      const foreignBefore = await rowOf(foreign);

      await inTenant("awcms_app", T1, (tx) =>
        withdrawSubmission(
          tx,
          T1,
          U1,
          id,
          "data_subject_request",
          undefined,
          legalHoldGuardPortAdapter
        )
      );
      const before = await rowOf(id);

      for (const set of [
        systemWithdrawal("consent_not_confirmed"),
        "withdrawal_reason = 'consent_not_confirmed'",
        "status = 'received', withdrawn_at = NULL, withdrawal_reason = NULL"
      ]) {
        await change(id, set);
        await change(foreign, set);
      }

      expect(await rowOf(id)).toEqual(before);
      expect(await rowOf(foreign)).toEqual(foreignBefore);
    });

    test("no role can write a system reason together with a person", async () => {
      const id = await submit({ phone: PLUS_FORM });

      await assertRejected(
        getAdminSql().unsafe(
          `UPDATE awcms_engagement_submissions SET ${systemWithdrawal("erasure_request_executed")}, withdrawn_by = '${U1}' WHERE id = '${id}'`
        ),
        "a system reason with a person"
      );
    });
  });

  describe("finding by contact", () => {
    test("AC4: two written forms of one number are both found; ids only, one audit row with the count", async () => {
      const lines: string[] = [];
      const local = await submit({ phone: LOCAL_FORM });
      const plus = await submit({ phone: PLUS_FORM });
      await submit({ phone: "0812-9999-2340" });
      const foreign = await submit({ phone: PLUS_FORM }, T2);
      setLogSink((entry) => lines.push(JSON.stringify(entry)));
      let result: Awaited<ReturnType<typeof find>>;

      try {
        result = await find({
          phones: ["081200002340", "6281200002340", "+6281200002340"]
        });
      } finally {
        setLogSink(null);
      }

      expect(result).toEqual({
        outcome: "found",
        submissionIds: [local, plus]
      });
      expect(await find({ phones: [LOCAL_FORM] })).toEqual({
        outcome: "found",
        submissionIds: [local]
      });
      expect(await find({ phones: [PLUS_FORM] }, T2)).toEqual({
        outcome: "found",
        submissionIds: [foreign]
      });

      const audit = await audits(LOOKUP_ACTION);

      expect(audit).toHaveLength(3);
      expect(audit[0]).toMatchObject({
        tenant_id: T1,
        module_key: "website_engagement",
        actor_tenant_user_id: null,
        resource_type: "website_engagement_submission",
        resource_id: null,
        severity: "warning",
        correlation_id: "corr-2340",
        attributes: {
          requestingModule: CONSUMER,
          valuesSearched: 3,
          matches: 2,
          truncated: false,
          unsearchable: false
        }
      });

      const written = JSON.stringify([audit, lines]);

      for (const secret of ["81200002340", "00002340", local, plus, "h1:"]) {
        expect(written).not.toContain(secret);
      }
    });

    test("an address is found however it was typed, and never as a number", async () => {
      const id = await submit({ email: "Sari.Dewi@Example.com" });
      const both = await submit({
        email: "sari.dewi@example.com",
        phone: PLUS_FORM
      });

      expect(await find({ emails: ["  SARI.DEWI@example.COM "] })).toEqual({
        outcome: "found",
        submissionIds: [id, both]
      });
      // One submission that matches twice is one id.
      expect(
        await find({ emails: ["sari.dewi@example.com"], phones: [PLUS_FORM] })
      ).toEqual({ outcome: "found", submissionIds: [id, both] });
      expect(await find({ phones: ["sari.dewi@example.com"] })).toEqual({
        outcome: "invalid_contact"
      });
      expect(await find({ emails: ["081200002340"] })).toEqual({
        outcome: "invalid_contact"
      });
    });

    test("nothing found is an answer and is audited; a withdrawn submission is not found", async () => {
      const id = await submit({ phone: PLUS_FORM });

      await withdraw("awcms_app", id);
      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "found",
        submissionIds: []
      });

      const audit = await audits(LOOKUP_ACTION);

      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        attributes: { matches: 0, valuesSearched: 1 }
      });
    });

    test("no value, more than ten, or a value intake would refuse: nothing is searched", async () => {
      const ten = Array.from({ length: 10 }, (_, i) => `08120000230${i}`);

      for (const input of [
        {},
        { emails: [], phones: [] },
        { emails: ["sari@example.com"], phones: ten },
        { phones: ["12345"] },
        { phones: ["0812+0000"] },
        { phones: [PLUS_FORM, ""] },
        { emails: ["sari"] },
        { emails: [`${"a".repeat(250)}@example.com`] },
        { phones: [812_0000_2340 as never] }
      ]) {
        expect(await find(input), JSON.stringify(input)).toEqual({
          outcome: "invalid_contact"
        });
      }

      expect(await audits(LOOKUP_ACTION)).toHaveLength(0);
      expect((await find({ phones: ten })).outcome).toBe("found");
    });

    test("the person who asked is on the audit row when the caller names one", async () => {
      await find({ phones: [PLUS_FORM], actorTenantUserId: U1 });

      expect((await audits(LOOKUP_ACTION))[0]).toMatchObject({
        actor_tenant_user_id: U1
      });
    });

    test("a transaction of another tenant, of none, or a malformed tenant id throws, and is not searched", async () => {
      await submit({ phone: PLUS_FORM }, T2);

      for (const [scope, tenantId] of [
        [T1, T2],
        [null, T1],
        [T1, "not-a-uuid"],
        ["", ""]
      ] as const) {
        const error = await assertRejected(
          getRuntimeSql().begin(async (tx) => {
            if (scope !== null) {
              await tx`SELECT set_config('app.current_tenant_id', ${scope}, true)`;
            }

            return await lookupPort.findIdsByContact(tx, {
              tenantId,
              phones: [PLUS_FORM],
              requestingModule: CONSUMER
            });
          }),
          `scope ${scope}, tenant ${tenantId}`
        );

        expect(error.message).toContain("website_submission");
      }

      expect(await audits(LOOKUP_ACTION)).toHaveLength(0);

      // The hashes are bound to the tenant id: capitals must not mean "none".
      const own = await submit({ phone: PLUS_FORM });

      expect(
        await inTenant("awcms_app", T1, (tx) =>
          lookupPort.findIdsByContact(tx, {
            tenantId: T1.toUpperCase(),
            phones: [PLUS_FORM],
            requestingModule: CONSUMER
          })
        )
      ).toEqual({ outcome: "found", submissionIds: [own] });
    });

    test("only a module that declared the capability may search", async () => {
      expect(
        await capturingLog(() =>
          find({ phones: [PLUS_FORM], requestingModule: "nobody" })
        )
      ).toEqual([NOT_DECLARED_LINE]);

      for (const requestingModule of [
        "crm_leads",
        "wrong_provider",
        "nobody"
      ]) {
        expect(await find({ phones: [PLUS_FORM], requestingModule })).toEqual({
          outcome: "refused",
          reason: "CALLER_NOT_DECLARED"
        });
      }

      expect(await audits(LOOKUP_ACTION)).toHaveLength(0);
    });

    test("a row under an older key or a legacy key is found; under a key that is gone the answer says incomplete", async () => {
      const old = await submit({ phone: PLUS_FORM });

      // The transition: the source's token moves to h2 on this submission.
      setEnv({
        WEBSITE_ENGAGEMENT_HASH_KEYS: `h2:${keyBytes(9)}`,
        WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS: `h1:${keyBytes(5)}`
      });
      const current = await submit({ phone: PLUS_FORM });

      setEnv({ WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS: undefined });

      // h1 is gone: the old row can no longer be compared with anything.
      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "found_incomplete",
        submissionIds: [current],
        truncated: false,
        unsearchable: true
      });
      expect(await find({ phones: ["081111112340"] })).toEqual({
        outcome: "found_incomplete",
        submissionIds: [],
        truncated: false,
        unsearchable: true
      });
      // It carries no address, so a search by address alone is complete.
      expect(await find({ emails: ["sari@example.com"] })).toEqual({
        outcome: "found",
        submissionIds: []
      });

      setEnv({
        WEBSITE_ENGAGEMENT_HASH_KEYS: `h2:${keyBytes(9)},h1:${keyBytes(5)}`
      });
      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "found",
        submissionIds: [old, current]
      });

      setEnv({
        WEBSITE_ENGAGEMENT_HASH_KEYS: `h2:${keyBytes(9)}`,
        WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS: `h1:${keyBytes(5)}`
      });
      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "found",
        submissionIds: [old, current]
      });
    });

    test("only the kind that was searched can make the answer incomplete", async () => {
      await submit({ email: "sari@example.com" });
      setEnv({ WEBSITE_ENGAGEMENT_HASH_KEYS: `h2:${keyBytes(9)}` });

      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "found",
        submissionIds: []
      });
      expect(await find({ emails: ["sari@example.com"] })).toMatchObject({
        outcome: "found_incomplete",
        unsearchable: true
      });
    });

    test("without usable keys it says so, and does not answer that there is nothing", async () => {
      await submit({ phone: PLUS_FORM });
      setEnv({ WEBSITE_ENGAGEMENT_HASH_KEYS: undefined });

      expect(await find({ phones: [PLUS_FORM] })).toEqual({
        outcome: "misconfigured"
      });
      expect(await audits(LOOKUP_ACTION)).toHaveLength(0);
    });

    test("more than the bound: the oldest ones come back, marked as truncated", async () => {
      const first = await submit({ phone: PLUS_FORM });
      const rings = resolveWebsiteEngagementRings();

      if (!rings.ok) throw new Error(rings.reason);

      const hash = keyedHashPrimary(
        "+6281200002340",
        { purpose: SUBMISSION_PHONE_HASH_PURPOSE, tenantId: T1 },
        rings.rings.hash
      );
      const copies = (n: number, prefix: string) => getAdminSql()`
        INSERT INTO awcms_engagement_submissions
          (tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
           received_at, contact_encrypted, phone_hash, consent_purposes,
           consent_copy_version, consent_at, origin_host, origin_via,
           challenge_outcome)
        SELECT tenant_id, source_id, ${prefix} || lpad(n::text, 6, '0'), kind,
               privacy_class, occurred_at, received_at + n * interval '1 second',
               contact_encrypted, ${hash}, consent_purposes,
               consent_copy_version, consent_at, origin_host, origin_via,
               challenge_outcome
        FROM awcms_engagement_submissions, generate_series(1, ${n}::int) AS n
        WHERE id = ${first}
      `;

      await copies(SUBMISSION_LOOKUP_MAX_RESULTS - 1, "copy-");
      const full = await find({ phones: [PLUS_FORM] });

      expect(full.outcome).toBe("found");

      await copies(1, "more-");
      const over = await find({ phones: [PLUS_FORM] });

      if (over.outcome !== "found_incomplete") throw new Error(over.outcome);

      expect(over.submissionIds).toHaveLength(SUBMISSION_LOOKUP_MAX_RESULTS);
      expect(over.submissionIds[0]).toBe(first);
      expect(over).toMatchObject({ truncated: true, unsearchable: false });
      expect((await audits(LOOKUP_ACTION))[1]).toMatchObject({
        attributes: { matches: 500, truncated: true }
      });
    });

    test("a job cannot search: the worker role may not read a hash", async () => {
      await submit({ phone: PLUS_FORM });

      const error = await assertRejected(
        asWorker((tx) =>
          lookupPort.findIdsByContact(tx, {
            tenantId: T1,
            phones: [PLUS_FORM],
            requestingModule: CONSUMER
          })
        ),
        "a search by the worker role"
      );

      expect(String(error.message)).toContain("permission denied");
    });
  });

  // Events come from the real intake and the real withdrawal paths, never from
  // a hand-written envelope: the inbox once read another aggregate type than
  // the producer writes, and hand-written test events hid it.
  describe("a withdrawal reaches the staff inbox", () => {
    const CONSUMER_NAME = "omnichannel_inbox.conversation_projector";
    const MIGRATION =
      "sql/1550_awcms_inbox_website_withdrawal_aggregate_type.sql";
    let savedSwitch: string | undefined;

    beforeAll(() => {
      savedSwitch = process.env.OMNICHANNEL_INBOX_ENABLED;
      process.env.OMNICHANNEL_INBOX_ENABLED = "true";
    });

    afterAll(() => {
      setEnv({ OMNICHANNEL_INBOX_ENABLED: savedSwitch });
    });

    async function dispatch(tenantId = T1) {
      for (let pass = 0; pass < 5; pass += 1) {
        const result = await dispatchDomainEventsForTenant(
          getWorkerRoleSql(),
          tenantId,
          { limit: 100 }
        );

        if (result.claimed === 0) return;
      }
    }

    const conversationOf = async (id: string, tenantId = T1) =>
      (
        (await getAdminSql()`
          SELECT customer_state, status, awaiting_since, response_due_at, version,
                 customer_state_sequence::text AS sequence
          FROM awcms_inbox_conversations
          WHERE tenant_id = ${tenantId} AND source_ref = ${id}
        `) as Record<string, unknown>[]
      )[0];

    const inboxDeliveries = async () =>
      (
        (await getAdminSql()`
          SELECT status FROM awcms_domain_event_deliveries
          WHERE tenant_id = ${T1} AND consumer_name = ${CONSUMER_NAME}
        `) as { status: string }[]
      ).map((row) => row.status);

    const rebuild = () =>
      inTenant("awcms_app", T1, (tx) => rebuildProjection(tx, T1));

    const migrate = () =>
      getOwnerSql().begin(async (tx) => {
        await tx.unsafe(readFileSync(MIGRATION, "utf8"));
      });

    const CLOSED = {
      customer_state: "withdrawn",
      status: "closed",
      awaiting_since: null,
      response_due_at: null
    };

    test.each(["by the system", "by a person"] as const)(
      "%s: the conversation closes, and a rebuild completes",
      async (who) => {
        const id = await submit({ email: "sari@example.com" });
        await dispatch();
        expect(await conversationOf(id)).toMatchObject({
          customer_state: "active"
        });

        if (who === "by the system") {
          await withdraw("awcms_worker", id);
        } else {
          await inTenant("awcms_app", T1, (tx) =>
            withdrawSubmission(
              tx,
              T1,
              U1,
              id,
              "data_subject_request",
              undefined,
              legalHoldGuardPortAdapter
            )
          );
        }

        await dispatch();

        expect(await conversationOf(id)).toMatchObject(CLOSED);
        expect(await inboxDeliveries()).toEqual(["delivered", "delivered"]);
        expect(await rebuild()).toMatchObject({ complete: true });
      }
    );

    test("sql/1550 settles what stayed open, with or without the event, once", async () => {
      const withEvent = await submit({ email: "one@example.com" });
      const withoutEvent = await submit({ email: "two@example.com" });
      const untouched = await submit({ email: "three@example.com" });
      const notWithdrawn = await submit({ email: "four@example.com" });
      const otherWithdrawn = await submit({ email: "five@example.com" }, T2);
      const otherUntouched = await submit({ email: "six@example.com" }, T2);
      await dispatch();
      await dispatch(T2);

      // Withdrawn, and never dispatched: the conversations are still open.
      await withdraw("awcms_worker", withEvent);
      await withdraw("awcms_worker", withoutEvent);
      await withdraw("awcms_worker", otherWithdrawn, {}, T2);
      await getAdminSql()`
        DELETE FROM awcms_domain_event_deliveries
        WHERE event_id IN (
          SELECT id FROM awcms_domain_events
          WHERE aggregate_id = ${withoutEvent} AND event_type = ${WITHDRAWN_EVENT}
        )
      `;
      await getAdminSql()`
        DELETE FROM awcms_domain_events
        WHERE aggregate_id = ${withoutEvent} AND event_type = ${WITHDRAWN_EVENT}
      `;
      // A withdrawal event for a submission that is stored as received.
      await inTenant("awcms_app", T1, (tx) =>
        appendDomainEvent(tx, T1, {
          eventType: WITHDRAWN_EVENT,
          eventVersion: "1.0",
          aggregateType: WEBSITE_SUBMISSION_AGGREGATE_TYPE,
          aggregateId: notWithdrawn,
          producerModule: "website_engagement",
          payload: { submissionId: notWithdrawn }
        })
      );
      await getAdminSql()`
        DELETE FROM awcms_domain_event_deliveries
        WHERE event_id IN (
          SELECT id FROM awcms_domain_events
          WHERE aggregate_id = ${notWithdrawn} AND event_type = ${WITHDRAWN_EVENT}
        )
      `;

      await migrate();

      const sequenceOfEvent = async (id: string) =>
        (
          (await getAdminSql()`
            SELECT event_sequence::text AS sequence FROM awcms_domain_events
            WHERE aggregate_id = ${id} AND event_type = ${WITHDRAWN_EVENT}
          `) as { sequence: string }[]
        )[0]!.sequence;
      const settledRows = async () => [
        await conversationOf(withEvent),
        await conversationOf(withoutEvent),
        await conversationOf(otherWithdrawn, T2)
      ];

      const settled = await settledRows();
      expect(settled[0]).toMatchObject({
        ...CLOSED,
        sequence: await sequenceOfEvent(withEvent)
      });
      expect(settled[1]).toMatchObject({ ...CLOSED, sequence: "0" });
      expect(settled[2]).toMatchObject({
        ...CLOSED,
        sequence: await sequenceOfEvent(otherWithdrawn)
      });
      for (const [id, tenantId] of [
        [untouched, T1],
        [notWithdrawn, T1],
        [otherUntouched, T2]
      ] as const) {
        expect(await conversationOf(id, tenantId)).toMatchObject({
          customer_state: "active",
          status: "open",
          sequence: "0"
        });
      }

      await migrate();
      // A delivery still waiting (or replayed by an operator) changes nothing.
      await dispatch();
      await dispatch(T2);

      expect(await settledRows()).toEqual(settled);
      expect(new Set(await inboxDeliveries())).toEqual(new Set(["delivered"]));

      expect(
        (await getAdminSql()`
          SELECT tgenabled FROM pg_trigger
          WHERE tgname = 'awcms_inbox_conversations_state_provenance'
        `) as unknown
      ).toEqual([{ tgenabled: "O" }]);
    });
  });
});
