/**
 * The procurement schema and posting core against a real PostgreSQL, as the
 * least-privilege runtime role, with FORCE RLS in force (Issue #888, ADR-0128).
 *
 * `procurement-api.integration.test.ts` proves the HTTP wiring. This file attacks
 * the invariants that live in the DATABASE and must hold even if the application
 * code were bypassed:
 *
 *   * no reference crosses tenants — composite (tenant_id, id) foreign keys,
 *     including the cross-MODULE ones to the inventory ledger;
 *   * the document state machine and immutability are triggers, enforced against
 *     the table OWNER too;
 *   * the movement-link and event tables are append-only;
 *   * reconciliation notices a missing link and a ledger row nothing links;
 *   * the reporting projections count what happened and `awcms_worker` can read
 *     their source.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
  assertRejected as assertRejectedByDatabase,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { inventoryLedgerPortAdapter } from "../../src/modules/inventory/application/inventory-ledger-port-adapter";
import { createLocation } from "../../src/modules/inventory/application/inventory-location-directory";
import {
  cancelDocument,
  createDocument,
  getDocument,
  submitDocument
} from "../../src/modules/procurement/application/procurement-document-directory";
import {
  finaliseDocument,
  reverseDocument
} from "../../src/modules/procurement/application/procurement-posting";
import {
  resolveReconciliationScope,
  type ReconciliationScope
} from "../../src/modules/procurement/application/procurement-reconciliation-range";
import { reconcileDocuments } from "../../src/modules/procurement/application/procurement-reporting";
import { createSupplier } from "../../src/modules/procurement/application/procurement-supplier-directory";
import type { CreateDocumentInput } from "../../src/modules/procurement/domain/procurement-validation";
import { runIncrementalUpdateForTenant } from "../../src/modules/reporting/application/projection-incremental-worker";
import { getProjectionMetrics } from "../../src/modules/reporting/application/projection-metric-store";
import { reconcileProjection } from "../../src/modules/reporting/application/projection-reconciliation";
import { listModules } from "../../src/modules";
import { collectProjectionDescriptors } from "../../src/modules/reporting/domain/projection-registry";

/**
 * The harness's `assertRejected` takes a label; this wrapper also pins WHY the
 * database refused (SQLSTATE or message), so a test cannot pass on an unrelated
 * failure such as a typo'd column.
 */
async function assertRejected(
  promise: Promise<unknown>,
  expected: RegExp
): Promise<Error> {
  const error = await assertRejectedByDatabase(promise, String(expected));
  // Deliberate refusals through the tenant context count as database failures
  // and would open the circuit breaker, turning the NEXT expected error into
  // "Database circuit breaker is open" — so each refusal starts from closed.
  resetDatabaseCircuitBreakerForTests();
  const text = `${error.message} ${String((error as { errno?: unknown }).errno ?? "")}`;
  expect(text).toMatch(expected);
  return error;
}

const TENANT_A = "a8880000-0000-4000-8000-00000000000a";
const TENANT_B = "a8880000-0000-4000-8000-00000000000b";

// A REAL tenant user per tenant: the schema now requires `finalised_by` beside
// `finalised_at` (and `reversed_by` beside `reversed_at`), and each is a
// composite foreign key into the tenant's own users.
const ACTOR_IDS = new Map<string, string>();

function actorOf(tenantId: string) {
  return {
    actorTenantUserId: ACTOR_IDS.get(tenantId) ?? null,
    correlationId: "corr-888-db"
  };
}

async function seedActor(tenantId: string, tag: string): Promise<void> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Actor ${tag}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

  ACTOR_IDS.set(tenantId, user[0]!.id);
}
/**
 * A real workflow definition + instance for a procurement document, written by
 * the admin (the runtime role cannot mint a verdict - sql/252). The instance is
 * what the engine would have created at submit: `procurement_document`, the
 * document id as text, requested by the submitter.
 */
async function seedApprovalInstance(
  tenantId: string,
  spec: {
    resourceId: string;
    requestedBy: string;
    status?: string;
    resourceType?: string;
  }
): Promise<string> {
  const sql = getAdminSql();
  const definition = (await sql`
    INSERT INTO awcms_workflow_definitions
      (tenant_id, workflow_key, name, version, lifecycle_status, graph)
    VALUES (${tenantId}, ${`procurement.document_approval.${crypto.randomUUID()}`},
            'Approval', 1, 'active',
            ${APPROVAL_GRAPH}::jsonb)
    RETURNING id
  `) as { id: string }[];
  const instance = (await sql`
    INSERT INTO awcms_workflow_instances
      (tenant_id, workflow_definition_id, resource_type, resource_id, status,
       requested_by_tenant_user_id)
    VALUES (${tenantId}, ${definition[0]!.id},
            ${spec.resourceType ?? "procurement_document"}, ${spec.resourceId}, 'pending', ${spec.requestedBy})
    RETURNING id
  `) as { id: string }[];
  await sql`
    INSERT INTO awcms_workflow_tasks (tenant_id, workflow_instance_id, node_id)
    VALUES (${tenantId}, ${instance[0]!.id}, 'approval')
  `;

  // A verdict "the workflow already reached" is reached the way the engine
  // reaches it, not written in at creation (sql/301 refuses that).
  if (spec.status !== undefined && spec.status !== "pending") {
    await setInstanceStatus(instance[0]!.id, spec.status);
  }

  return instance[0]!.id;
}

/**
 * One approval node whose verdict picks the end, as the engine's graph would:
 * the database accepts an `approved` / `rejected` instance only when the
 * decisions of its completed tasks lead to that end (sql/301).
 */
const APPROVAL_GRAPH = {
  startNodeId: "approval",
  nodes: [
    { id: "approval", type: "approval", onApprove: "ok", onReject: "no" },
    { id: "ok", type: "end", outcome: "approved" },
    { id: "no", type: "end", outcome: "rejected" }
  ]
};

/**
 * Gives an instance a verdict through the writes the engine makes, in one
 * transaction (sql/252, sql/301): a seated user of the tenant decides, the task
 * completes, the instance takes the verdict. A bare
 * `UPDATE awcms_workflow_instances SET status = 'approved'` is refused.
 * `cancelled` is not a verdict of the decisions and is written directly.
 */
async function setInstanceStatus(instanceId: string, status: string) {
  await getAdminSql().begin(async (tx) => {
    const found = (await tx`
      SELECT i.tenant_id, t.id AS task_id
      FROM awcms_workflow_instances i
      JOIN awcms_workflow_tasks t ON t.workflow_instance_id = i.id
      WHERE i.id = ${instanceId}
    `) as { tenant_id: string; task_id: string }[];

    if (status === "approved" || status === "rejected") {
      const { tenant_id: tenantId, task_id: taskId } = found[0]!;
      const decider = ACTOR_IDS.get(tenantId)!;
      const decision = status === "approved" ? "approve" : "reject";

      await tx`
        INSERT INTO awcms_workflow_task_assignments
          (tenant_id, workflow_task_id, tenant_user_id)
        VALUES (${tenantId}, ${taskId}, ${decider})
      `;
      await tx`
        INSERT INTO awcms_workflow_decisions
          (tenant_id, workflow_task_id, decision, decided_by_tenant_user_id)
        VALUES (${tenantId}, ${taskId}, ${decision}, ${decider})
      `;
      await tx`
        UPDATE awcms_workflow_task_assignments
        SET status = 'decided', decided_at = now()
        WHERE workflow_task_id = ${taskId} AND tenant_user_id = ${decider}
      `;
      await tx`UPDATE awcms_workflow_tasks SET status = 'completed' WHERE id = ${taskId}`;
    }

    await tx`
      UPDATE awcms_workflow_instances SET status = ${status} WHERE id = ${instanceId}
    `;
  });
}

const ITEM = { itemType: "commerce.variant", unitCode: "unit" };

function inTenant<T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getRuntimeSql(), tenantId, fn);
}

async function newLocation(tenantId: string, code: string): Promise<string> {
  const result = await inTenant(tenantId, (tx) =>
    createLocation(tx, tenantId, null, { code, name: code, officeId: null })
  );

  if (result.outcome !== "created") {
    throw new Error(`fixture: location ${code}`);
  }

  return result.location.id;
}

async function newSupplier(tenantId: string, code: string): Promise<string> {
  const result = await inTenant(tenantId, (tx) =>
    createSupplier(tx, tenantId, actorOf(tenantId), {
      vendorCode: code,
      name: `Supplier ${code}`,
      status: "active",
      profileId: null,
      categories: ["food"],
      tags: []
    })
  );

  if (result.outcome !== "ok") {
    throw new Error(`fixture: supplier ${code}`);
  }

  return result.supplier.id;
}

function lines(...specs: [string, string, string | null][]) {
  return specs.map(([itemRef, quantity, unitCost]) => ({
    ...ITEM,
    itemRef,
    sku: `SKU-${itemRef}`,
    itemName: `Item ${itemRef}`,
    quantity,
    unitCost
  }));
}

async function receivedDocument(
  tenantId: string,
  input: CreateDocumentInput
): Promise<string> {
  return inTenant(tenantId, async (tx) => {
    const created = await createDocument(
      tx,
      tenantId,
      actorOf(tenantId),
      input
    );

    if (created.outcome !== "ok") {
      throw new Error(`fixture: document ${created.outcome}`);
    }

    const id = created.document.id;
    const submitted = await submitDocument(
      tx,
      tenantId,
      id,
      actorOf(tenantId),
      new Date()
    );

    if (submitted.outcome !== "ok") {
      throw new Error(`fixture: submit ${submitted.outcome}`);
    }

    const done = await finaliseDocument(
      tx,
      inventoryLedgerPortAdapter,
      tenantId,
      id,
      actorOf(tenantId)
    );

    if (done.outcome !== "ok") {
      throw new Error(`fixture: finalise ${done.outcome}`);
    }

    return id;
  });
}

function scopeOf(input: {
  documentId?: string | null;
  from?: string | null;
  to?: string | null;
}): ReconciliationScope {
  const resolved = resolveReconciliationScope(
    {
      documentId: input.documentId ?? null,
      from: input.from ?? null,
      to: input.to ?? null
    },
    new Date()
  );

  if (!resolved.ok) {
    throw new Error(resolved.message);
  }

  return resolved.scope;
}

/** The default window: documents finalised in the last 31 days. */
const WINDOW = scopeOf({});
const forDocument = (id: string) => scopeOf({ documentId: id });

const suite = integrationEnabled ? describe : describe.skip;

suite("procurement database invariants (Issue #888, ADR-0128)", () => {
  let locA = "";
  let locA2 = "";
  let locB = "";
  let supA = "";
  let supB = "";

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'proc-a', 'Procurement A'),
             (${TENANT_B}, 'proc-b', 'Procurement B')
    `;
    await seedActor(TENANT_A, "actor-a");
    await seedActor(TENANT_B, "actor-b");
    locA = await newLocation(TENANT_A, "main");
    locA2 = await newLocation(TENANT_A, "annex");
    locB = await newLocation(TENANT_B, "main");
    supA = await newSupplier(TENANT_A, "ACME");
    supB = await newSupplier(TENANT_B, "OTHER");
  });

  const receive = (
    supplierId: string,
    locationId: string,
    specs: [string, string, string | null][]
  ): CreateDocumentInput => ({
    mode: "receive",
    supplierId,
    locationId,
    sourceLocationId: null,
    externalReference: null,
    documentDate: null,
    notes: null,
    currencyCode: "IDR",
    lines: lines(...specs)
  });

  describe("tenant isolation", () => {
    test("a document cannot reference another tenant's supplier or stock location, even for the table owner", async () => {
      const admin = getAdminSql();
      const insert = (supplierId: string, locationId: string) =>
        admin`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, supplier_id, location_id)
          VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, 'receive',
                  ${supplierId}, ${locationId})
        `;

      await assertRejected(insert(supB, locA), /foreign key|23503/i);
      await assertRejected(insert(supA, locB), /foreign key|23503/i);
      // The control: the same shape with this tenant's own references works.
      await insert(supA, locA);
    });

    test("a movement link cannot name another tenant's ledger movement, nor a document line that is not its own", async () => {
      const admin = getAdminSql();
      const docB = await receivedDocument(
        TENANT_B,
        receive(supB, locB, [["iso-1", "1", "1"]])
      );
      const movementB = (await admin`
        SELECT movement_id FROM awcms_procurement_document_movements
        WHERE tenant_id = ${TENANT_B} AND document_id = ${docB}
      `) as { movement_id: string }[];
      const docA = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["iso-a", "1", "1"]])
      );

      await assertRejected(
        admin`
          INSERT INTO awcms_procurement_document_movements
            (tenant_id, document_id, line_no, operation, movement_id)
          VALUES (${TENANT_A}, ${docA}, 1, 'reversal', ${movementB[0]!.movement_id})
        `,
        /foreign key|23503/i
      );
      await assertRejected(
        admin`
          INSERT INTO awcms_procurement_document_movements
            (tenant_id, document_id, line_no, operation, movement_id)
          VALUES (${TENANT_A}, ${docB}, 1, 'post', ${movementB[0]!.movement_id})
        `,
        /foreign key|23503/i
      );
    });

    test("a supplier cannot link another tenant's party; labels and identifiers cannot cross either", async () => {
      const admin = getAdminSql();
      const profileB = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${TENANT_B}, 'organization', 'Party B')
        RETURNING id
      `) as { id: string }[];

      await assertRejected(
        admin`
          UPDATE awcms_procurement_suppliers SET profile_id = ${profileB[0]!.id}
          WHERE tenant_id = ${TENANT_A} AND id = ${supA}
        `,
        /foreign key|23503/i
      );
      await assertRejected(
        admin`
          INSERT INTO awcms_procurement_supplier_labels
            (tenant_id, supplier_id, label_kind, label)
          VALUES (${TENANT_A}, ${supB}, 'tag', 'x')
        `,
        /foreign key|23503/i
      );
      await assertRejected(
        admin`
          INSERT INTO awcms_procurement_supplier_identifiers
            (tenant_id, supplier_id, identifier_type, normalized_value,
             value_hash, masked_value)
          VALUES (${TENANT_A}, ${supB}, 'other', 'v', 'h', 'm')
        `,
        /foreign key|23503/i
      );
    });

    test("FORCE RLS: the runtime role sees only its own tenant, and cannot write another's rows", async () => {
      await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["rls-1", "1", "1"]])
      );

      const seenByB = await inTenant(
        TENANT_B,
        (tx) =>
          tx`SELECT count(*)::int AS n FROM awcms_procurement_documents` as Promise<
            { n: number }[]
          >
      );
      expect(seenByB[0]!.n).toBe(0);

      await assertRejected(
        inTenant(
          TENANT_B,
          (tx) => tx`
            INSERT INTO awcms_procurement_suppliers (tenant_id, vendor_code, name)
            VALUES (${TENANT_A}, 'SNEAK', 'Sneak')
          `
        ),
        /row-level security|42501/i
      );
    });

    test("every procurement table is RLS-enabled AND forced", async () => {
      const rows = (await getAdminSql()`
        SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname LIKE 'awcms\\_procurement\\_%' AND relkind = 'r'
      `) as {
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }[];

      expect(rows.length).toBe(8);
      for (const row of rows) {
        expect([
          row.relname,
          row.relrowsecurity,
          row.relforcerowsecurity
        ]).toEqual([row.relname, true, true]);
      }
    });
  });

  describe("the state machine and immutability are enforced by the database", () => {
    async function submittedDraft(): Promise<string> {
      return inTenant(TENANT_A, async (tx) => {
        const created = await createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [["sm-1", "2", "3"]])
        );
        const id = (created as { document: { id: string } }).document.id;

        await submitDocument(tx, TENANT_A, id, actorOf(TENANT_A), new Date());

        return id;
      });
    }

    test("a finalised document cannot be edited, un-finalised, re-pointed or deleted — even by the table owner", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["im-1", "2", "3"]])
      );
      const admin = getAdminSql();

      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET location_id = ${locA2}
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|may not change|illegal/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET notes = 'tampered'
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|may not change|illegal/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET status = 'draft', finalised_at = NULL,
              finalised_by = NULL WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|illegal/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET status = 'cancelled',
              cancelled_at = now() WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|illegal/i
      );
      await assertRejected(
        admin`DELETE FROM awcms_procurement_documents
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|append-only|not allowed/i
      );
      // Lines of a finalised document are frozen too.
      await assertRejected(
        admin`UPDATE awcms_procurement_document_lines SET quantity = 999
              WHERE tenant_id = ${TENANT_A} AND document_id = ${id}`,
        /55000|immutable/i
      );
      await assertRejected(
        admin`DELETE FROM awcms_procurement_document_lines
              WHERE tenant_id = ${TENANT_A} AND document_id = ${id}`,
        /55000|immutable/i
      );
      await assertRejected(
        admin`INSERT INTO awcms_procurement_document_lines
                (tenant_id, document_id, line_no, item_type, item_ref, sku,
                 item_name, unit_code, quantity)
              VALUES (${TENANT_A}, ${id}, 99, 'x', 'y', 's', 'n', 'unit', 1)`,
        /55000|immutable/i
      );
    });

    test("illegal transitions are refused: draft cannot jump to finalised, a submitted document cannot go back, terminal states stay terminal", async () => {
      const admin = getAdminSql();
      const created = await inTenant(TENANT_A, (tx) =>
        createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [["tr-1", "1", "1"]])
        )
      );
      const id = (created as { document: { id: string } }).document.id;

      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET status = 'finalised',
              submitted_at = now(), finalised_at = now()
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|illegal/i
      );

      const submitted = await submittedDraft();
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET status = 'draft',
              submitted_at = NULL WHERE tenant_id = ${TENANT_A} AND id = ${submitted}`,
        /55000|illegal/i
      );

      await inTenant(TENANT_A, (tx) =>
        cancelDocument(
          tx,
          TENANT_A,
          submitted,
          actorOf(TENANT_A),
          "no longer needed"
        )
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET status = 'submitted',
              cancelled_at = NULL WHERE tenant_id = ${TENANT_A} AND id = ${submitted}`,
        /55000|illegal/i
      );
    });

    test("approval is a one-way door: pending/rejected can never be finalised, approval moves only pending -> approved|rejected, the instance never changes (audit M4)", async () => {
      const admin = getAdminSql();
      const actor = actorOf(TENANT_A).actorTenantUserId!;
      const pendingSubmitted = async (): Promise<string> => {
        const created = await inTenant(TENANT_A, (tx) =>
          createDocument(
            tx,
            TENANT_A,
            actorOf(TENANT_A),
            receive(supA, locA, [[`ap-${crypto.randomUUID()}`, "1", "1"]])
          )
        );
        const id = (created as { document: { id: string } }).document.id;

        const instanceId = await seedApprovalInstance(TENANT_A, {
          resourceId: id,
          requestedBy: actor
        });
        instanceOf.set(id, instanceId);

        await admin`
          UPDATE awcms_procurement_documents
          SET status = 'submitted', submitted_at = now(), submitted_by = ${actor},
              approval_status = 'pending', approval_instance_id = ${instanceId}
          WHERE tenant_id = ${TENANT_A} AND id = ${id}`;

        return id;
      };
      const instanceOf = new Map<string, string>();
      const finalise = (id: string, by: string | null) =>
        admin`UPDATE awcms_procurement_documents
              SET status = 'finalised', finalised_at = now(), finalised_by = ${by}
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`;

      // pending cannot be finalised, whatever the application did.
      const pending = await pendingSubmitted();
      await assertRejected(
        finalise(pending, actor),
        /23514|finalise_approval/i
      );

      // The instance is fixed at submit.
      await assertRejected(
        admin`UPDATE awcms_procurement_documents
              SET approval_instance_id = gen_random_uuid()
              WHERE tenant_id = ${TENANT_A} AND id = ${pending}`,
        /55000|may not change/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents
              SET approval_status = 'not_required'
              WHERE tenant_id = ${TENANT_A} AND id = ${pending}`,
        /55000|pending ->/i
      );

      // pending -> rejected is allowed, and rejected is final: it can neither
      // be finalised nor flipped to approved.
      await setInstanceStatus(instanceOf.get(pending)!, "rejected");
      await admin`UPDATE awcms_procurement_documents SET approval_status = 'rejected'
                  WHERE tenant_id = ${TENANT_A} AND id = ${pending}`;
      await assertRejected(
        finalise(pending, actor),
        /23514|finalise_approval/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET approval_status = 'approved'
              WHERE tenant_id = ${TENANT_A} AND id = ${pending}`,
        /55000|pending ->/i
      );

      // pending -> approved is allowed; approved cannot go back.
      const approved = await pendingSubmitted();
      await setInstanceStatus(instanceOf.get(approved)!, "approved");
      await admin`UPDATE awcms_procurement_documents SET approval_status = 'approved'
                  WHERE tenant_id = ${TENANT_A} AND id = ${approved}`;
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET approval_status = 'pending'
              WHERE tenant_id = ${TENANT_A} AND id = ${approved}`,
        /55000|pending ->/i
      );

      // A finalise stamp without its actor is refused (audit L7) ...
      await assertRejected(finalise(approved, null), /23514|actor_stamps/i);
      // ... and with one, the approved document finalises.
      await finalise(approved, actor);
      const status = (await admin`
        SELECT status FROM awcms_procurement_documents
        WHERE tenant_id = ${TENANT_A} AND id = ${approved}`) as {
        status: string;
      }[];
      expect(status[0]!.status).toBe("finalised");

      // A reversal needs both its actor and its reason.
      await assertRejected(
        admin`UPDATE awcms_procurement_documents
              SET status = 'reversed', reversed_at = now(), reversed_by = ${actor}
              WHERE tenant_id = ${TENANT_A} AND id = ${approved}`,
        /23514|actor_stamps/i
      );
    });

    // --- approval is bound to the workflow engine's verdict (#1045) -----------------
    //
    // Everything below runs as the RUNTIME role (`awcms_app`) under the tenant
    // context - the role a compromised handler would hold - not as the table owner.

    async function draftDocument(): Promise<string> {
      const created = await inTenant(TENANT_A, (tx) =>
        createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [[`ab-${crypto.randomUUID()}`, "1", "1"]])
        )
      );

      return (created as { document: { id: string } }).document.id;
    }

    /** The runtime role's draft -> submitted write, binding whatever it is told to. */
    function runtimeSubmit(
      id: string,
      approvalStatus: string,
      instanceId: string | null
    ) {
      const actor = ACTOR_IDS.get(TENANT_A)!;

      return inTenant(
        TENANT_A,
        (tx) => tx`
          UPDATE awcms_procurement_documents
          SET status = 'submitted', submitted_at = now(), submitted_by = ${actor},
              approval_status = ${approvalStatus},
              approval_instance_id = ${instanceId}
          WHERE tenant_id = ${TENANT_A} AND id = ${id}`
      );
    }

    function runtimeSetApproval(id: string, approvalStatus: string) {
      return inTenant(
        TENANT_A,
        (tx) => tx`
          UPDATE awcms_procurement_documents SET approval_status = ${approvalStatus}
          WHERE tenant_id = ${TENANT_A} AND id = ${id}`
      );
    }

    async function submittedWithInstance(): Promise<{
      id: string;
      instanceId: string;
    }> {
      const id = await draftDocument();
      const instanceId = await seedApprovalInstance(TENANT_A, {
        resourceId: id,
        requestedBy: ACTOR_IDS.get(TENANT_A)!
      });
      await runtimeSubmit(id, "pending", instanceId);

      return { id, instanceId };
    }

    test("a forged approval is refused while the bound instance is still pending (#1045, exploit e10)", async () => {
      const { id, instanceId } = await submittedWithInstance();

      await assertRejected(
        runtimeSetApproval(id, "approved"),
        /PROCUREMENT_APPROVAL_VERDICT_MISMATCH/
      );
      await assertRejected(
        runtimeSetApproval(id, "rejected"),
        /PROCUREMENT_APPROVAL_VERDICT_MISMATCH/
      );

      // The verdict must also AGREE: an approved document needs an approved
      // instance, a rejected one a rejected (or cancelled) instance.
      await setInstanceStatus(instanceId, "rejected");
      await assertRejected(
        runtimeSetApproval(id, "approved"),
        /PROCUREMENT_APPROVAL_VERDICT_MISMATCH/
      );

      // The document is still pending, so it cannot be finalised either.
      await assertRejected(
        inTenant(
          TENANT_A,
          (tx) => tx`
          UPDATE awcms_procurement_documents
          SET status = 'finalised', finalised_at = now(),
              finalised_by = ${ACTOR_IDS.get(TENANT_A)!}
          WHERE tenant_id = ${TENANT_A} AND id = ${id}`
        ),
        /23514|finalise_approval/i
      );
    });

    test("submit refuses an instance that does not exist, names another document or type, belongs to another tenant, was requested by someone else, or disagrees with the status (#1045)", async () => {
      const actor = ACTOR_IDS.get(TENANT_A)!;

      // Not an instance at all.
      const a = await draftDocument();
      await assertRejected(
        runtimeSubmit(a, "pending", crypto.randomUUID()),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // An instance that names ANOTHER document.
      const b = await draftDocument();
      const other = await draftDocument();
      const otherInstance = await seedApprovalInstance(TENANT_A, {
        resourceId: other,
        requestedBy: actor
      });
      await assertRejected(
        runtimeSubmit(b, "pending", otherInstance),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // An instance of another resource TYPE that happens to carry this id.
      const c = await draftDocument();
      const wrongType = await seedApprovalInstance(TENANT_A, {
        resourceId: c,
        requestedBy: actor,
        resourceType: "hr_attendance_correction"
      });
      await assertRejected(
        runtimeSubmit(c, "pending", wrongType),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // Another TENANT's instance, even one that names this very document id.
      const d = await draftDocument();
      const foreign = await seedApprovalInstance(TENANT_B, {
        resourceId: d,
        requestedBy: actor // every other field matches; only the tenant differs
      });
      await assertRejected(
        runtimeSubmit(d, "pending", foreign),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );
      // RLS already hides it from the runtime role; the trigger's own tenant
      // check must hold for a role that sees every tenant (the table owner).
      await assertRejected(
        getAdminSql()`
          UPDATE awcms_procurement_documents
          SET status = 'submitted', submitted_at = now(),
              submitted_by = ${actor}, approval_status = 'pending',
              approval_instance_id = ${foreign}
          WHERE tenant_id = ${TENANT_A} AND id = ${d}`,
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // An instance somebody else requested.
      const e = await draftDocument();
      const notMine = await seedApprovalInstance(TENANT_A, {
        resourceId: e,
        requestedBy: ACTOR_IDS.get(TENANT_B)!
      });
      await assertRejected(
        runtimeSubmit(e, "pending", notMine),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // A pending instance cannot be recorded as already approved at submit ...
      const f = await draftDocument();
      const pendingInstance = await seedApprovalInstance(TENANT_A, {
        resourceId: f,
        requestedBy: actor
      });
      await assertRejected(
        runtimeSubmit(f, "approved", pendingInstance),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // ... and a document that needs no approval binds no instance.
      await assertRejected(
        runtimeSubmit(f, "not_required", pendingInstance),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // The honest bindings are accepted: pending against a pending instance,
      // and a verdict the workflow already reached when it started.
      await runtimeSubmit(f, "pending", pendingInstance);
      const g = await draftDocument();
      const settled = await seedApprovalInstance(TENANT_A, {
        resourceId: g,
        requestedBy: actor,
        status: "approved"
      });
      await runtimeSubmit(g, "approved", settled);
    });

    test("a pg_temp table named like the instance table cannot stand in for it (#1045)", async () => {
      const actor = ACTOR_IDS.get(TENANT_A)!;

      // At submit: a TEMP instance that says everything the trigger wants to hear.
      const a = await draftDocument();
      const fakeId = crypto.randomUUID();
      await assertRejected(
        inTenant(TENANT_A, async (tx) => {
          await tx`CREATE TEMP TABLE awcms_workflow_instances
                   (LIKE public.awcms_workflow_instances INCLUDING DEFAULTS) ON COMMIT DROP`;
          await tx`INSERT INTO pg_temp.awcms_workflow_instances
                     (id, tenant_id, workflow_definition_id, resource_type,
                      resource_id, status, requested_by_tenant_user_id)
                   VALUES (${fakeId}, ${TENANT_A}, gen_random_uuid(),
                           'procurement_document', ${a}, 'approved', ${actor})`;

          return tx`
            UPDATE awcms_procurement_documents
            SET status = 'submitted', submitted_at = now(), submitted_by = ${actor},
                approval_status = 'approved', approval_instance_id = ${fakeId}
            WHERE tenant_id = ${TENANT_A} AND id = ${a}`;
        }),
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW/
      );

      // At the verdict: the real instance is pending; a TEMP twin with the same id
      // says approved.
      const { id, instanceId } = await submittedWithInstance();
      await assertRejected(
        inTenant(TENANT_A, async (tx) => {
          await tx`CREATE TEMP TABLE awcms_workflow_instances
                   (LIKE public.awcms_workflow_instances INCLUDING DEFAULTS) ON COMMIT DROP`;
          await tx`INSERT INTO pg_temp.awcms_workflow_instances
                     (id, tenant_id, workflow_definition_id, resource_type,
                      resource_id, status, requested_by_tenant_user_id)
                   VALUES (${instanceId}, ${TENANT_A}, gen_random_uuid(),
                           'procurement_document', ${id}, 'approved', ${actor})`;

          return tx`
            UPDATE awcms_procurement_documents SET approval_status = 'approved'
            WHERE tenant_id = ${TENANT_A} AND id = ${id}`;
        }),
        /PROCUREMENT_APPROVAL_VERDICT_MISMATCH/
      );
    });

    test("the legitimate engine path still finalises: finalise refreshes the verdict from the instance (#1045)", async () => {
      // The engine decided; the application refreshes inside finalise.
      const { id, instanceId } = await submittedWithInstance();
      await setInstanceStatus(instanceId, "approved");

      const outcome = await inTenant(TENANT_A, (tx) =>
        finaliseDocument(
          tx,
          inventoryLedgerPortAdapter,
          TENANT_A,
          id,
          actorOf(TENANT_A)
        )
      );
      expect(outcome.outcome).toBe("ok");
      const rows = (await getAdminSql()`
        SELECT status, approval_status FROM awcms_procurement_documents
        WHERE tenant_id = ${TENANT_A} AND id = ${id}`) as {
        status: string;
        approval_status: string;
      }[];
      expect(rows[0]).toEqual({
        status: "finalised",
        approval_status: "approved"
      });

      // A rejected (or cancelled) instance is recorded as a rejection.
      const rejected = await submittedWithInstance();
      await setInstanceStatus(rejected.instanceId, "rejected");
      await runtimeSetApproval(rejected.id, "rejected");
      const cancelled = await submittedWithInstance();
      await setInstanceStatus(cancelled.instanceId, "cancelled");
      await runtimeSetApproval(cancelled.id, "rejected");

      // A document that needed no approval submits and finalises as before
      // (the whole real flow, no instance).
      await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["ab-plain", "1", "1"]])
      );
    });

    test("a reversed document frees its external reference so the same delivery can be received again; a live one still blocks it (audit L7)", async () => {
      const withRef = (): CreateDocumentInput => ({
        ...receive(supA, locA, [["xr-1", "2", "1"]]),
        externalReference: "DN-REUSE"
      });
      const first = await receivedDocument(TENANT_A, withRef());

      const blocked = await inTenant(TENANT_A, (tx) =>
        createDocument(tx, TENANT_A, actorOf(TENANT_A), withRef())
      );
      expect(blocked.outcome).toBe("duplicate_external_reference");

      const reversed = await inTenant(TENANT_A, (tx) =>
        reverseDocument(
          tx,
          inventoryLedgerPortAdapter,
          TENANT_A,
          first,
          actorOf(TENANT_A),
          "wrong delivery"
        )
      );
      expect(reversed.outcome).toBe("ok");

      const again = await inTenant(TENANT_A, (tx) =>
        createDocument(tx, TENANT_A, actorOf(TENANT_A), withRef())
      );
      expect(again.outcome).toBe("ok");
    });

    test("a submitted document's lines and header are frozen; a draft's are not", async () => {
      const admin = getAdminSql();
      const id = await submittedDraft();

      await assertRejected(
        admin`UPDATE awcms_procurement_document_lines SET quantity = 50
              WHERE tenant_id = ${TENANT_A} AND document_id = ${id}`,
        /55000|immutable/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_documents SET notes = 'late edit'
              WHERE tenant_id = ${TENANT_A} AND id = ${id}`,
        /55000|may not change/i
      );

      const draft = await inTenant(TENANT_A, (tx) =>
        createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [["fr-1", "1", "1"]])
        )
      );
      const draftId = (draft as { document: { id: string } }).document.id;

      await admin`UPDATE awcms_procurement_document_lines SET quantity = 8
                  WHERE tenant_id = ${TENANT_A} AND document_id = ${draftId}`;
    });

    test("a line cannot be MOVED out of a submitted document into a draft (the OLD parent is checked too)", async () => {
      const admin = getAdminSql();
      const frozenId = await submittedDraft();
      const draft = await inTenant(TENANT_A, (tx) =>
        createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [["mv-1", "1", "1"]])
        )
      );
      const draftId = (draft as { document: { id: string } }).document.id;

      // The NEW parent is a draft (writable); the OLD parent is not.
      await assertRejected(
        admin`UPDATE awcms_procurement_document_lines
              SET document_id = ${draftId}, line_no = 99
              WHERE tenant_id = ${TENANT_A} AND document_id = ${frozenId}`,
        /55000|immutable/i
      );

      const rows = (await admin`
        SELECT count(*)::int AS n FROM awcms_procurement_document_lines
        WHERE tenant_id = ${TENANT_A} AND document_id = ${frozenId}
      `) as { n: number }[];
      expect(rows[0]!.n).toBeGreaterThan(0);
    });

    test("a document is born a draft and never in a stamped state", async () => {
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, status, supplier_id, location_id,
             submitted_at, finalised_at)
          VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, 'receive',
                  'finalised', ${supA}, ${locA}, now(), now())
        `,
        /55000|born|created as draft/i
      );
    });

    test("a draft is born UNBOUND: the runtime role cannot pin a workflow instance (real or invented) on a new draft (#1919)", async () => {
      const actor = ACTOR_IDS.get(TENANT_A)!;
      // A REAL instance of this tenant that names some other document: what a
      // compromised session would pin to keep it out of every purge.
      const realInstance = await seedApprovalInstance(TENANT_A, {
        resourceId: crypto.randomUUID(),
        requestedBy: actor
      });
      const insertAsRuntime = (
        approvalStatus: string,
        instanceId: string | null
      ) =>
        inTenant(
          TENANT_A,
          (tx) => tx`
            INSERT INTO awcms_procurement_documents
              (tenant_id, document_no, mode, supplier_id, location_id,
               approval_status, approval_instance_id)
            VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, 'receive',
                    ${supA}, ${locA}, ${approvalStatus}, ${instanceId})`
        );

      // The control first: the shape the application writes is accepted.
      await insertAsRuntime("not_required", null);

      for (const [status, instanceId] of [
        // an invented instance id
        ["not_required", crypto.randomUUID()],
        // a real instance of the tenant
        ["not_required", realInstance],
        // a pending / approved approval on a real instance
        ["pending", realInstance],
        ["approved", realInstance]
      ] as const) {
        await assertRejected(
          insertAsRuntime(status, instanceId),
          /PROCUREMENT_APPROVAL_BAD_WORKFLOW|23514/
        );
      }

      // A non-default approval status with no instance is refused too (the
      // CHECK of sql/174 and the guard agree; neither lets it through).
      await assertRejected(insertAsRuntime("pending", null), /23514/);

      // Nothing pinned the instance: no document names it.
      const pinned = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_procurement_documents
        WHERE tenant_id = ${TENANT_A} AND approval_instance_id = ${realInstance}
      `) as { n: number }[];

      expect(pinned[0]!.n).toBe(0);

      // The owner is bound too: the guard is a trigger, not a privilege.
      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, supplier_id, location_id,
             approval_status, approval_instance_id)
          VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, 'receive',
                  ${supA}, ${locA}, 'not_required', ${realInstance})`,
        /PROCUREMENT_APPROVAL_BAD_WORKFLOW|23514/
      );
    });

    test("MUTATION: with the insert guard reverted to its pre-#1919 body, the same pin is accepted (the test above is sensitive to it)", async () => {
      const admin = getAdminSql();
      const original = (await admin`
        SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
        WHERE p.proname = 'awcms_procurement_guard_document_insert'
      `) as { def: string }[];
      const instanceId = await seedApprovalInstance(TENANT_A, {
        resourceId: crypto.randomUUID(),
        requestedBy: ACTOR_IDS.get(TENANT_A)!
      });
      const pin = () =>
        inTenant(
          TENANT_A,
          (tx) => tx`
            INSERT INTO awcms_procurement_documents
              (tenant_id, document_no, mode, supplier_id, location_id,
               approval_instance_id)
            VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, 'receive',
                    ${supA}, ${locA}, ${instanceId})`
        );

      await assertRejected(pin(), /PROCUREMENT_APPROVAL_BAD_WORKFLOW|23514/);

      await admin.unsafe(`
        CREATE OR REPLACE FUNCTION awcms_procurement_guard_document_insert()
        RETURNS trigger LANGUAGE plpgsql
        SET search_path = pg_catalog, public, pg_temp AS $$
        BEGIN
          IF NEW.status <> 'draft' THEN
            RAISE EXCEPTION 'awcms_procurement: a document is created as draft, not %', NEW.status
              USING ERRCODE = '55000';
          END IF;
          RETURN NEW;
        END;
        $$`);
      try {
        await pin();
        resetDatabaseCircuitBreakerForTests();

        const pinned = (await admin`
          SELECT count(*)::int AS n FROM awcms_procurement_documents
          WHERE tenant_id = ${TENANT_A} AND approval_instance_id = ${instanceId}
        `) as { n: number }[];

        expect(pinned[0]!.n).toBe(1);
      } finally {
        await admin.unsafe(original[0]!.def);
      }

      await assertRejected(pin(), /PROCUREMENT_APPROVAL_BAD_WORKFLOW|23514/);
    });

    test("a draft still binds its instance at submit (the only place), and a draft cannot move either column before that (#1919)", async () => {
      const id = await draftDocument();
      const actor = ACTOR_IDS.get(TENANT_A)!;
      const instanceId = await seedApprovalInstance(TENANT_A, {
        resourceId: id,
        requestedBy: actor
      });

      // draft -> draft cannot bind (the update guard's allowed set).
      await assertRejected(
        inTenant(
          TENANT_A,
          (tx) => tx`
            UPDATE awcms_procurement_documents
            SET approval_instance_id = ${instanceId}
            WHERE tenant_id = ${TENANT_A} AND id = ${id}`
        ),
        /55000|may not change/i
      );

      // draft -> submitted binds it, validated by sql/300.
      await runtimeSubmit(id, "pending", instanceId);

      const row = (await getAdminSql()`
        SELECT status, approval_status, approval_instance_id
        FROM awcms_procurement_documents
        WHERE tenant_id = ${TENANT_A} AND id = ${id}
      `) as {
        status: string;
        approval_status: string;
        approval_instance_id: string;
      }[];

      expect(row[0]).toEqual({
        status: "submitted",
        approval_status: "pending",
        approval_instance_id: instanceId
      });
    });

    test("the mode decides the shape: supplier modes need a supplier, location modes need two different locations", async () => {
      const admin = getAdminSql();
      const base = (
        mode: string,
        supplier: string | null,
        source: string | null
      ) =>
        admin`
          INSERT INTO awcms_procurement_documents
            (tenant_id, document_no, mode, supplier_id, location_id, source_location_id)
          VALUES (${TENANT_A}, ${`X-${crypto.randomUUID()}`}, ${mode},
                  ${supplier}, ${locA}, ${source})
        `;

      await assertRejected(base("receive", null, null), /mode_shape|23514/i);
      await assertRejected(base("transfer", null, null), /mode_shape|23514/i);
      await assertRejected(base("transfer", null, locA), /mode_shape|23514/i);
      await assertRejected(base("transfer", supA, locA2), /mode_shape|23514/i);
      await base("transfer", null, locA2);
    });

    test("the runtime role holds no DELETE on documents, suppliers, links or events, and no UPDATE on links or events", async () => {
      const runtime = (sql: string) =>
        inTenant(TENANT_A, (tx) => tx.unsafe(sql));

      for (const table of [
        "awcms_procurement_documents",
        "awcms_procurement_suppliers",
        "awcms_procurement_document_movements",
        "awcms_procurement_document_events"
      ]) {
        await assertRejected(
          runtime(`DELETE FROM ${table}`),
          /permission denied|42501/i
        );
      }

      for (const table of [
        "awcms_procurement_document_movements",
        "awcms_procurement_document_events"
      ]) {
        await assertRejected(
          runtime(`UPDATE ${table} SET created_at = now()`),
          /permission denied|42501/i
        );
      }
    });

    test("links and events are append-only by trigger as well, for any role", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["ao-1", "1", "1"]])
      );
      const admin = getAdminSql();

      await assertRejected(
        admin`DELETE FROM awcms_procurement_document_movements
              WHERE tenant_id = ${TENANT_A} AND document_id = ${id}`,
        /55000|append-only/i
      );
      await assertRejected(
        admin`UPDATE awcms_procurement_document_events SET line_count = 9
              WHERE tenant_id = ${TENANT_A} AND document_id = ${id}`,
        /55000|append-only/i
      );
    });

    test("a document reaches each of finalised/cancelled/reversed at most once (unique event)", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["ev-1", "1", "1"]])
      );

      await assertRejected(
        getAdminSql()`
          INSERT INTO awcms_procurement_document_events
            (tenant_id, document_id, mode, event_kind, supplier_id)
          VALUES (${TENANT_A}, ${id}, 'receive', 'finalised', ${supA})
        `,
        /unique|duplicate|23505/i
      );
    });
  });

  describe("reconciliation against the ledger", () => {
    test("the finalisation range bounds the scan; a single document ignores the default window (Issue #1989)", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["rg-1", "5", "2"]])
      );

      expect(
        await inTenant(TENANT_A, (tx) =>
          reconcileDocuments(tx, TENANT_A, WINDOW)
        )
      ).toMatchObject({ documentsChecked: 1, linesChecked: 1 });

      // A range that ends before the document was finalised sees nothing.
      expect(
        await inTenant(TENANT_A, (tx) =>
          reconcileDocuments(
            tx,
            TENANT_A,
            scopeOf({ from: "2020-01-01", to: "2020-01-31" })
          )
        )
      ).toMatchObject({
        reconciled: true,
        documentsChecked: 0,
        linesChecked: 0,
        range: { from: "2020-01-01", to: "2020-01-31" }
      });

      // Age the document past the default window (operator-level edit; the
      // update guard would refuse it for the application role).
      const admin = getAdminSql();

      await admin`ALTER TABLE awcms_procurement_documents
                  DISABLE TRIGGER awcms_procurement_documents_update_guard`;
      try {
        await admin`UPDATE awcms_procurement_documents
                    SET finalised_at = now() - interval '200 days'
                    WHERE tenant_id = ${TENANT_A} AND id = ${id}`;
      } finally {
        await admin`ALTER TABLE awcms_procurement_documents
                    ENABLE TRIGGER awcms_procurement_documents_update_guard`;
      }

      expect(
        await inTenant(TENANT_A, (tx) =>
          reconcileDocuments(tx, TENANT_A, WINDOW)
        )
      ).toMatchObject({ documentsChecked: 0 });
      expect(
        await inTenant(TENANT_A, (tx) =>
          reconcileDocuments(tx, TENANT_A, forDocument(id))
        )
      ).toMatchObject({ documentsChecked: 1, linesChecked: 1, range: null });
    });

    test("a clean ledger reconciles; a movement posted outside procurement under a procurement identity is reported", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["rc-1", "5", "2"]])
      );

      const clean = await inTenant(TENANT_A, (tx) =>
        reconcileDocuments(tx, TENANT_A, WINDOW)
      );
      expect(clean).toMatchObject({
        reconciled: true,
        documentsChecked: 1,
        linesChecked: 1,
        unlinkedLedgerMovements: 0
      });

      // Someone posts to the ledger under this document's identity directly.
      await inTenant(TENANT_A, (tx) =>
        inventoryLedgerPortAdapter.postReceipt(tx, TENANT_A, null, {
          ...ITEM,
          itemRef: "rc-1",
          locationId: locA,
          quantity: "1",
          source: { type: "procurement_receipt", id, line: "9" }
        })
      );

      const drifted = await inTenant(TENANT_A, (tx) =>
        reconcileDocuments(tx, TENANT_A, WINDOW)
      );
      expect(drifted.reconciled).toBe(false);
      expect(drifted.unlinkedLedgerMovements).toBe(1);
    });

    test("a missing link is reported as a discrepancy for exactly that line and operation", async () => {
      const id = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [
          ["dl-1", "5", "2"],
          ["dl-2", "1", "2"]
        ])
      );
      const admin = getAdminSql();

      // The append-only trigger would refuse this; an operator repairing a
      // damaged database is the only actor who could, so disable it for the test.
      await admin`ALTER TABLE awcms_procurement_document_movements
                  DISABLE TRIGGER awcms_procurement_document_movements_append_only`;
      try {
        await admin`DELETE FROM awcms_procurement_document_movements
                    WHERE tenant_id = ${TENANT_A} AND document_id = ${id}
                      AND line_no = 2`;
      } finally {
        await admin`ALTER TABLE awcms_procurement_document_movements
                    ENABLE TRIGGER awcms_procurement_document_movements_append_only`;
      }

      const report = await inTenant(TENANT_A, (tx) =>
        reconcileDocuments(tx, TENANT_A, forDocument(id))
      );

      expect(report.reconciled).toBe(false);
      expect(report.discrepancies).toEqual([
        {
          documentId: id,
          lineNo: 2,
          operation: "post",
          expectedMovements: 1,
          linkedMovements: 0,
          matchingMovements: 0
        }
      ]);
      // The orphaned ledger row is also visible as unlinked.
      expect(report.unlinkedLedgerMovements).toBe(1);
    });

    test("every mode and a reversal reconcile, including the two-leg transfer in both directions", async () => {
      await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["all-1", "10", "1"]])
      );
      const transfer = await receivedDocument(TENANT_A, {
        mode: "transfer",
        supplierId: null,
        locationId: locA2,
        sourceLocationId: locA,
        externalReference: null,
        documentDate: null,
        notes: null,
        currencyCode: "IDR",
        lines: lines(["all-1", "4", null])
      });
      const supplierReturn = await receivedDocument(TENANT_A, {
        mode: "supplier_return",
        supplierId: supA,
        locationId: locA,
        sourceLocationId: null,
        externalReference: null,
        documentDate: null,
        notes: null,
        currencyCode: "IDR",
        lines: lines(["all-1", "1", "1"])
      });

      for (const id of [transfer, supplierReturn]) {
        const outcome = await inTenant(TENANT_A, (tx) =>
          reverseDocument(
            tx,
            inventoryLedgerPortAdapter,
            TENANT_A,
            id,
            actorOf(TENANT_A),
            "recalled"
          )
        );
        expect(outcome.outcome).toBe("ok");
      }

      const report = await inTenant(TENANT_A, (tx) =>
        reconcileDocuments(tx, TENANT_A, WINDOW)
      );
      expect(report).toMatchObject({
        reconciled: true,
        documentsChecked: 3,
        unlinkedLedgerMovements: 0
      });
      // receive(post) + 2 reversed docs x (post + reversal).
      expect(report.linesChecked).toBe(5);
    });

    test("reconciliation is tenant-scoped", async () => {
      await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["ts-1", "1", "1"]])
      );

      const other = await inTenant(TENANT_B, (tx) =>
        reconcileDocuments(tx, TENANT_B, WINDOW)
      );

      expect(other).toMatchObject({
        reconciled: true,
        documentsChecked: 0,
        linesChecked: 0
      });
    });
  });

  describe("the reporting projections", () => {
    test("both procurement projections count the lifecycle events, reconcile, and awcms_worker can read their source but not write it", async () => {
      const keys = collectProjectionDescriptors(listModules())
        .filter((d) => d.key.startsWith("procurement."))
        .map((d) => d.key)
        .sort();
      expect(keys).toEqual(["procurement.receiving", "procurement.suppliers"]);

      const received = await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["pj-1", "5", "1"]])
      );
      await receivedDocument(
        TENANT_A,
        receive(supA, locA, [["pj-2", "5", "1"]])
      );
      await inTenant(TENANT_A, (tx) =>
        reverseDocument(
          tx,
          inventoryLedgerPortAdapter,
          TENANT_A,
          received,
          actorOf(TENANT_A),
          "recalled"
        )
      );
      const toCancel = await inTenant(TENANT_A, async (tx) => {
        const created = await createDocument(
          tx,
          TENANT_A,
          actorOf(TENANT_A),
          receive(supA, locA, [["pj-3", "1", "1"]])
        );

        return (created as { document: { id: string } }).document.id;
      });
      await inTenant(TENANT_A, (tx) =>
        cancelDocument(
          tx,
          TENANT_A,
          toCancel,
          actorOf(TENANT_A),
          "ordered twice"
        )
      );

      const descriptors = collectProjectionDescriptors(listModules()).filter(
        (d) => d.key.startsWith("procurement.")
      );
      const previous = process.env.REPORTING_PROJECTION_LAG_SECONDS;
      process.env.REPORTING_PROJECTION_LAG_SECONDS = "0";

      try {
        await new Promise((resolve) => setTimeout(resolve, 10));

        for (const descriptor of descriptors) {
          const outcome = await runIncrementalUpdateForTenant(
            getWorkerRoleSql(),
            descriptor,
            TENANT_A
          );

          expect(outcome.failed).toBe(false);
          expect(outcome.rowsProcessed).toBeGreaterThan(0);
        }
      } finally {
        if (previous === undefined) {
          delete process.env.REPORTING_PROJECTION_LAG_SECONDS;
        } else {
          process.env.REPORTING_PROJECTION_LAG_SECONDS = previous;
        }
      }

      const receiving = await inTenant(TENANT_A, (tx) =>
        getProjectionMetrics(tx, TENANT_A, "procurement.receiving")
      );
      const suppliers = await inTenant(TENANT_A, (tx) =>
        getProjectionMetrics(tx, TENANT_A, "procurement.suppliers")
      );

      expect(receiving.receipts_finalised).toBe(2);
      expect(receiving.documents_reversed).toBe(1);
      expect(receiving.documents_cancelled).toBe(1);
      expect(suppliers.supplier_documents_finalised).toBe(2);
      expect(suppliers.supplier_documents_reversed).toBe(1);
      expect(suppliers.supplier_documents_cancelled).toBe(1);

      for (const descriptor of descriptors) {
        const run = await inTenant(TENANT_A, (tx) =>
          reconcileProjection(tx, TENANT_A, descriptor, null)
        );

        expect(run.mismatch).toBe(false);
      }

      await getWorkerRoleSql()`
        SELECT count(*) FROM awcms_procurement_document_events
      `;
      await assertRejected(
        getWorkerRoleSql()`
          DELETE FROM awcms_procurement_document_events
        `,
        /permission denied|42501/i
      );
    });
  });

  test("the detail read shows lines, snapshots and the ledger links of a finalised document", async () => {
    const id = await receivedDocument(
      TENANT_A,
      receive(supA, locA, [["dt-1", "2", "3.5"]])
    );

    const detail = await inTenant(TENANT_A, (tx) =>
      getDocument(tx, TENANT_A, id)
    );

    expect(detail).toMatchObject({
      status: "finalised",
      totalCost: "7",
      supplier: { code: "ACME", name: "Supplier ACME" },
      lines: [{ lineNo: 1, quantity: "2", unitCost: "3.5", lineTotal: "7" }]
    });
    expect(detail!.movements).toHaveLength(1);
  });
});
