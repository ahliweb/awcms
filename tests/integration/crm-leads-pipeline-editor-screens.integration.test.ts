/**
 * The loaders behind the pipeline editor screens (Issue #1670), run through the
 * REAL `loadAdminScreen` chokepoint against a real PostgreSQL with real
 * sessions: `/admin/crm-leads/settings/pipelines/new`, `/admin/crm-leads/settings/{id}`
 * and the links and revision viewer of `/admin/crm-leads/settings`.
 *
 * What this proves (ADR-0181, ADR-0153 section 3):
 *
 *   * default-deny: a viewer with every lead key but not `pipelines.configure`
 *     is denied the entry of both screens;
 *   * a TENANT-WIDE viewer may create a pipeline and open the revision screen of
 *     any pipeline;
 *   * a viewer confined to one office is NOT offered the create form, and the
 *     revision screen of another office's pipeline, of a tenant-wide pipeline
 *     and of an unknown id are the one same `found: false` (the route answers
 *     the same `404 Pipeline`);
 *   * the screen's own write is the existing endpoint: the body the form builds
 *     publishes revision 2, an old revision stays readable, and the endpoint
 *     refuses a stale `expectedVersion` (`409 VERSION_CONFLICT`) and an
 *     unchanged definition (`409 REVISION_UNCHANGED`).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  ALL_PERMISSIONS,
  BASE,
  createCrmFixture,
  DEFINITION,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { buildDefinition } from "../../src/lib/ui/crm-leads-pipeline-editor";
import {
  loadPipelineCreate,
  loadPipelineEditorAccess,
  loadPipelineRevision,
  loadRevisionView,
  mayRevise
} from "../../src/modules/crm-leads/application/screen-pipeline-editor-loaders";
import type { CrmLeadsScreenContext } from "../../src/modules/crm-leads/application/screen-loaders";
import { CRM_LEADS_GUARDS } from "../../src/modules/crm-leads/domain/crm-leads-constants";
import { POST as publishRevision } from "../../src/pages/api/v1/crm-leads/pipelines/[id]/revisions";

const fx = createCrmFixture("editor-1670");
const { call } = fx;

type World = Awaited<ReturnType<typeof fx.buildBase>> & {
  noConfigure: Caller;
};

let world: World;

const suite = integrationEnabled ? describe : describe.skip;

async function screen<T>(
  caller: Caller,
  run: (context: CrmLeadsScreenContext) => Promise<T>
): Promise<
  | { state: "allowed"; data: T }
  | { state: "denied" | "error"; data?: undefined }
> {
  const tokenHash = hashSessionToken(caller.token);

  return (await loadAdminScreen({
    ssr: { tenantId: world.tenantId, tokenHash } as unknown as SsrContext,
    sql: getHandlerDatabaseClient(),
    workClass: "interactive",
    authorize: CRM_LEADS_GUARDS.configurePipelines,
    load: ({ tx, auth }) =>
      run({
        tx,
        tenantId: world.tenantId,
        me: auth.context.tenantUserId,
        tokenHash,
        auth,
        now: new Date(),
        request: new Request("http://localhost/screen"),
        clientAddress: undefined
      }),
    onError: (error) => {
      throw error;
    }
  })) as never;
}

const revisionOf = (caller: Caller, pipelineId: string) =>
  screen(caller, (context) => loadPipelineRevision({ context, pipelineId }));

suite("crm_leads pipeline editor screens (Issue #1670)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();

    const base = await fx.buildBase("editor-1670");

    world = {
      ...base,
      noConfigure: await base.mk("no-configure", {
        tenantWideKeys: ALL_PERMISSIONS.filter(
          (key) => key !== "crm_leads.pipelines.configure"
        )
      })
    };
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test("a viewer without pipelines.configure is denied the entry", async () => {
    expect(
      (
        await screen(world.noConfigure, (context) =>
          loadPipelineCreate({ context })
        )
      ).state
    ).toBe("denied");
    expect((await revisionOf(world.noConfigure, world.pipe.a)).state).toBe(
      "denied"
    );
  });

  test("a tenant-wide viewer may create a pipeline and revise any pipeline", async () => {
    const create = await screen(world.wide, (context) =>
      loadPipelineCreate({ context })
    );
    const access = await screen(world.wide, (context) =>
      loadPipelineEditorAccess(context)
    );

    expect((create as any).data).toEqual({ enabled: true, allowed: true });
    expect((access as any).data.canCreate).toBe(true);
    expect((access as any).data.revisableIds).toBeNull();

    for (const id of [world.pipe.a, world.pipe.b, world.pipe.wide]) {
      const view = (await revisionOf(world.wide, id)) as any;

      expect(view.data.found).toBe(true);
      expect(view.data.pipeline.id).toBe(id);
      expect(view.data.pipeline.currentRevision.revisionNumber).toBe(1);
    }
  });

  test("a confined viewer is offered neither the create form nor another scope's revision", async () => {
    const create = (await screen(world.confA, (context) =>
      loadPipelineCreate({ context })
    )) as any;
    const access = (await screen(world.confA, (context) =>
      loadPipelineEditorAccess(context)
    )) as any;

    expect(create.data).toEqual({ enabled: true, allowed: false });
    expect(access.data.canCreate).toBe(false);
    expect(mayRevise(access.data, world.pipe.a)).toBe(true);
    expect(mayRevise(access.data, world.pipe.b)).toBe(false);
    expect(mayRevise(access.data, world.pipe.wide)).toBe(false);
  });

  test("another office's pipeline, a tenant-wide one and an unknown id are one and the same answer", async () => {
    const own = (await revisionOf(world.confA, world.pipe.a)) as any;
    const other = (await revisionOf(world.confA, world.pipe.b)) as any;
    const wide = (await revisionOf(world.confA, world.pipe.wide)) as any;
    const unknown = (await revisionOf(
      world.confA,
      "00000000-0000-4000-8000-00000000dead"
    )) as any;

    expect(own.data.found).toBe(true);
    expect(other.data).toEqual({ enabled: true, found: false });
    expect(wide.data).toEqual(other.data);
    expect(unknown.data).toEqual(other.data);
  });

  test("the body the form builds publishes revision 2; revision 1 stays readable; a stale or unchanged request is refused", async () => {
    const before = (await revisionOf(world.wide, world.pipe.wide)) as any;
    const pipeline = before.data.pipeline;
    const revision = pipeline.currentRevision;
    const definition = buildDefinition({
      initialStageKey: revision.initialStageKey,
      stages: [
        ...revision.stages.map((stage: any) => ({
          key: stage.key,
          name: stage.key === "contacted" ? "Contacted by phone" : stage.name,
          category: stage.category
        }))
      ],
      edges: revision.transitions
    });
    const publish = (body: unknown, key?: string) =>
      call(publishRevision, {
        method: "POST",
        path: `${BASE}/pipelines/${pipeline.id}/revisions`,
        params: { id: pipeline.id },
        body,
        token: world.wide.token,
        ...(key ? { idempotencyKey: key } : {})
      });

    const unchanged = await publish({
      expectedVersion: pipeline.version,
      definition: buildDefinition({
        initialStageKey: revision.initialStageKey,
        stages: revision.stages,
        edges: revision.transitions
      }),
      stageMigrations: {}
    });

    expect(unchanged.status).toBe(409);
    expect(unchanged.body.error?.code).toBe("REVISION_UNCHANGED");

    const published = await publish(
      { expectedVersion: pipeline.version, definition, stageMigrations: {} },
      "editor-1670-publish"
    );

    expect(published.status).toBe(201);
    expect(published.body.data.currentRevisionNumber).toBe(2);

    const stale = await publish({
      expectedVersion: pipeline.version,
      definition: buildDefinition({
        initialStageKey: revision.initialStageKey,
        stages: revision.stages.map((stage: any) => ({
          ...stage,
          name: `${stage.name}!`
        })),
        edges: revision.transitions
      }),
      stageMigrations: {}
    });

    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("VERSION_CONFLICT");

    const old = await screen(world.wide, (context) =>
      loadRevisionView(context.tx, context.tenantId, pipeline.id, 1)
    );
    const next = (await revisionOf(world.wide, pipeline.id)) as any;

    expect((old as any).data.revisionNumber).toBe(1);
    expect(
      (old as any).data.stages.find((s: any) => s.key === "contacted").name
    ).toBe(DEFINITION.stages.find((s) => s.key === "contacted")!.name);
    expect(next.data.pipeline.currentRevision.revisionNumber).toBe(2);
    expect(
      next.data.pipeline.currentRevision.stages.find(
        (s: any) => s.key === "contacted"
      ).name
    ).toBe("Contacted by phone");
  });
});
