/**
 * Machine-credential intake of `crm_leads` (Issue #1685). No database.
 *
 * What is proven, each by a breakage that turns it red:
 *
 *   - the body is a CLOSED shape that carries no source kind and no owner, and
 *     requires the replay key;
 *   - a person is refused on the machine route, a machine credential is the only
 *     caller it answers, and the deployment switch is read first;
 *   - the per-credential budget counts per tenant AND per credential and answers
 *     `429` with `Retry-After`;
 *   - on the REAL route tree every mutation but the intake refuses a machine
 *     credential (`mutationRefusal`), so "a machine credential cannot use the
 *     admin endpoints" is a property of the tree, not of today's handlers;
 *   - the intake is reachable by a WRITE credential (`create` is in the code
 *     ceiling of ADR-0092) and by nothing of a higher class.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { callsHelper, topLevelChunks } from "../scripts/crm-leads-scope-check";
import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import {
  machineIntakeRateLimit,
  machineIntakeRefusal
} from "../src/modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  HTTP_INTAKE_SOURCE_KINDS,
  MACHINE_INTAKE_RATE_LIMIT,
  MACHINE_INTAKE_REQUEST_SCOPE
} from "../src/modules/crm-leads/domain/crm-leads-constants";
import {
  validateAddTouch,
  validateCreateLead,
  validateMachineIntake
} from "../src/modules/crm-leads/domain/crm-leads-validation";
import {
  MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS,
  isMachineCredentialWriteRefused
} from "../src/modules/identity-access/domain/machine-credential";
import { isHighRiskAction } from "../src/modules/identity-access/domain/access-control";

const PIPELINE = "11111111-1111-4111-8111-111111111111";

const valid = {
  pipelineId: PIPELINE,
  displayName: "Ada",
  contactPoints: [{ kind: "email", value: "ada@example.com" }],
  source: { externalEventId: "evt-1", campaignRef: "spring" }
};

describe("validateMachineIntake: the closed body", () => {
  test("a valid body is the `api` source with no owner", () => {
    const result = validateMachineIntake(valid);

    expect(result.valid).toBe(true);

    if (result.valid) {
      expect(result.value.source.kind).toBe("api");
      expect(result.value.ownerTenantUserId).toBeNull();
      expect(result.value.source.externalEventId).toBe("evt-1");
      expect(result.value.source.legalBasis).toBe("not_stated");
      expect(result.value.source.channelAccountId).toBeNull();
    }
  });

  test("the body cannot name a source kind, even `api`: the route decides it", () => {
    for (const kind of ["api", "manual", "import", "website_form"]) {
      const result = validateMachineIntake({
        ...valid,
        source: { ...valid.source, kind }
      });

      expect(result.valid).toBe(false);

      if (!result.valid) {
        expect(result.errors).toEqual([
          { field: "source.kind", message: "Unknown field." }
        ]);
      }
    }
  });

  test("the body cannot name a channel account or a legal basis: the route files the source under the service account, and the basis is not_stated", () => {
    for (const extra of [
      { channelAccountId: "22222222-2222-4222-8222-222222222222" },
      { legalBasis: "consent" }
    ]) {
      const result = validateMachineIntake({
        ...valid,
        source: { ...valid.source, ...extra }
      });

      expect(result.valid).toBe(false);

      if (!result.valid) {
        expect(result.errors).toEqual([
          {
            field: `source.${Object.keys(extra)[0]}`,
            message: "Unknown field."
          }
        ]);
      }
    }
  });

  test("a person cannot name `api`: it is a machine-only source kind", () => {
    expect([...HTTP_INTAKE_SOURCE_KINDS]).toEqual(["manual", "import"]);

    for (const raw of [
      { pipelineId: PIPELINE, source: { kind: "api", externalEventId: "e1" } },
      { source: { kind: "api", externalEventId: "e1" } }
    ]) {
      expect(validateCreateLead(raw).valid).toBe(false);
    }

    expect(
      validateAddTouch({ source: { kind: "api", externalEventId: "e1" } }).valid
    ).toBe(false);
    expect(
      validateAddTouch({ source: { kind: "import", externalEventId: "e1" } })
        .valid
    ).toBe(true);
  });

  test("the body cannot name an owner", () => {
    const result = validateMachineIntake({
      ...valid,
      ownerTenantUserId: "22222222-2222-4222-8222-222222222222"
    });

    expect(result.valid).toBe(false);

    if (!result.valid) {
      expect(result.errors).toEqual([
        { field: "ownerTenantUserId", message: "Unknown field." }
      ]);
    }
  });

  test("the replay key is required: a machine retries, so an unkeyed delivery would be a second lead", () => {
    const result = validateMachineIntake({ ...valid, source: {} });

    expect(result.valid).toBe(false);

    if (!result.valid) {
      expect(result.errors.map((error) => error.field)).toContain(
        "source.externalEventId"
      );
    }
  });

  test("an unknown field anywhere is refused and no error echoes a submitted value", () => {
    const secret = "ada.lovelace.private@example.com";
    const result = validateMachineIntake({
      ...valid,
      extra: secret,
      source: { externalEventId: `bad value ${secret}` }
    });

    expect(result.valid).toBe(false);
    expect(JSON.stringify(result)).not.toContain("lovelace");
  });

  test("a non-object body is refused", () => {
    for (const body of [null, "x", 3, [valid]]) {
      expect(validateMachineIntake(body).valid).toBe(false);
    }
  });
});

describe("machineIntakeRefusal: machine credentials only", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.CRM_LEADS_ENABLED;
    process.env.CRM_LEADS_ENABLED = "true";
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CRM_LEADS_ENABLED;
    else process.env.CRM_LEADS_ENABLED = saved;
  });

  const person = { context: { tenantUserId: "u" } };
  const machine = {
    context: { tenantUserId: "u", viaMachineCredential: true }
  };

  test("a machine credential passes", () => {
    expect(machineIntakeRefusal(machine)).toBeNull();
  });

  test("a person is refused with a fixed 403 that names no resource", async () => {
    const response = machineIntakeRefusal(person);

    expect(response?.status).toBe(403);
    expect(((await response!.json()) as any).error.code).toBe(
      "MACHINE_CREDENTIAL_REQUIRED"
    );
  });

  test("`viaMachineCredential: false` and any other value is a person", () => {
    for (const flag of [false, undefined, null, "true", 1]) {
      expect(
        machineIntakeRefusal({
          context: { tenantUserId: "u", viaMachineCredential: flag as never }
        })?.status
      ).toBe(403);
    }
  });

  test("the deployment switch is answered first, to a machine and a person alike", () => {
    delete process.env.CRM_LEADS_ENABLED;

    expect(machineIntakeRefusal(machine)?.status).toBe(503);
    expect(machineIntakeRefusal(person)?.status).toBe(503);
  });
});

describe("machineIntakeRateLimit: a budget per tenant and per credential", () => {
  beforeEach(() => resetRateLimitForTests());
  afterEach(() => resetRateLimitForTests());

  async function spend(tenant: string, hash: string, times: number) {
    let last: Response | null = null;

    for (let i = 0; i < times; i += 1) {
      last = await machineIntakeRateLimit(tenant, hash);
    }

    return last;
  }

  test("the budget is spent at maxAttempts + 1, with a Retry-After", async () => {
    const max = MACHINE_INTAKE_RATE_LIMIT.maxAttempts;

    expect(await spend("t1", "mc-sha256:aaa", max)).toBeNull();

    const refused = await machineIntakeRateLimit("t1", "mc-sha256:aaa");

    expect(refused?.status).toBe(429);
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await refused!.json()) as any).error.code).toBe("RATE_LIMITED");
  });

  test("another credential and another tenant have their own budget", async () => {
    const max = MACHINE_INTAKE_RATE_LIMIT.maxAttempts;

    await spend("t1", "mc-sha256:aaa", max + 1);

    expect(await machineIntakeRateLimit("t1", "mc-sha256:bbb")).toBeNull();
    expect(await machineIntakeRateLimit("t2", "mc-sha256:aaa")).toBeNull();
  });
});

type RouteHandler = { id: string; text: string };

const ROUTES_ROOT = "src/pages/api/v1/crm-leads";
const normaliser = new Bun.Transpiler({
  loader: "ts",
  deadCodeElimination: true
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);

    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/** Every `export const <METHOD> =` of a route source, as its printed statement. */
function handlersOf(file: string, source: string): RouteHandler[] {
  return topLevelChunks(normaliser.transformSync(source))
    .map((chunk) => ({
      method: /^export const (GET|POST|PATCH|PUT|DELETE) =/.exec(
        chunk.head
      )?.[1],
      text: chunk.text
    }))
    .filter((chunk) => chunk.method !== undefined)
    .map((chunk) => ({ id: `${file}#${chunk.method}`, text: chunk.text }));
}

/** POST handlers that only READ (a body is the search key): they write nothing, so they have no refusal to make. */
const READ_ONLY_POSTS: Readonly<Record<string, string>> = {
  "leads/lookup.ts#POST":
    "an exact keyed-hash lookup of a contact value: it reads, never writes."
};

/** The ONE mutation a machine credential may reach, with the refusal it must call instead. */
const MACHINE_ROUTE = "intake.ts#POST";

/**
 * The refusal is only a refusal if it is RETURNED: `const r = mutationRefusal(..)`
 * with no `if (r) return r` refuses nothing (audit LOW-2). The pattern of the
 * printed statement is `const x = <refusal>(..); if (x) return x;` and nothing
 * else is accepted.
 */
function refusalIsReturned(text: string, helper: string): boolean {
  return new RegExp(
    `const (\\w+) = ${helper}\\([^)]*\\);\\s*if \\(\\1\\)\\s*return \\1;`
  ).test(text);
}

/** What breaks the rule on a set of handlers: a mutation that does not refuse a machine credential. */
function machineBoundaryProblems(handlers: RouteHandler[]): string[] {
  const problems: string[] = [];

  for (const handler of handlers) {
    if (handler.id.endsWith("#GET")) continue;
    if (handler.id in READ_ONLY_POSTS) continue;

    if (handler.id === MACHINE_ROUTE) {
      if (!callsHelper(handler.text, ["machineIntakeRefusal"])) {
        problems.push(`${handler.id} must call machineIntakeRefusal`);
      } else if (!refusalIsReturned(handler.text, "machineIntakeRefusal")) {
        problems.push(
          `${handler.id} must return machineIntakeRefusal's answer`
        );
      }

      if (callsHelper(handler.text, ["mutationRefusal"])) {
        problems.push(`${handler.id} must not call mutationRefusal`);
      }

      continue;
    }

    if (!callsHelper(handler.text, ["mutationRefusal"])) {
      problems.push(`${handler.id} must call mutationRefusal`);
    } else if (!refusalIsReturned(handler.text, "mutationRefusal")) {
      problems.push(`${handler.id} must return mutationRefusal's answer`);
    }
  }

  return problems;
}

function realHandlers(): RouteHandler[] {
  return filesUnder(ROUTES_ROOT)
    .sort()
    .flatMap((file) =>
      handlersOf(relative(ROUTES_ROOT, file), readFileSync(file, "utf8"))
    );
}

describe("a machine credential reaches ONE crm_leads write (Issue #1685)", () => {
  test("on the real tree every mutation refuses a machine credential, except the intake and the one read-only POST", () => {
    const handlers = realHandlers();

    expect(machineBoundaryProblems(handlers)).toEqual([]);
    // Not a pass over nothing: a good many mutating handlers are judged.
    expect(
      handlers.filter((h) => !h.id.endsWith("#GET")).length
    ).toBeGreaterThan(20);
    expect(handlers.some((h) => h.id === MACHINE_ROUTE)).toBe(true);
  });

  test("a mutation that stops refusing a machine credential is a finding", () => {
    const handlers = realHandlers().map((handler) =>
      handler.id === "leads/[id]/move.ts#POST"
        ? { ...handler, text: handler.text.replaceAll("mutationRefusal", "x") }
        : handler
    );

    expect(handlers.some((h) => h.id === "leads/[id]/move.ts#POST")).toBe(true);
    expect(machineBoundaryProblems(handlers)).toEqual([
      "leads/[id]/move.ts#POST must call mutationRefusal"
    ]);
  });

  test("a refusal that is called and then ignored refuses nothing, and is a finding (audit LOW-2)", () => {
    const ignored = `
      export const POST = defineTenantRoute({
        handler: async (context) => {
          const refused = mutationRefusal(context.auth);
          return ok({});
        }
      });
    `;
    const returned = `
      export const POST = defineTenantRoute({
        handler: async (context) => {
          const refused = mutationRefusal(context.auth);
          if (refused) return refused;
          return ok({});
        }
      });
    `;
    const otherVariable = `
      export const POST = defineTenantRoute({
        handler: async (context) => {
          const refused = mutationRefusal(context.auth);
          if (other) return refused;
          return ok({});
        }
      });
    `;

    expect(machineBoundaryProblems(handlersOf("a.ts", ignored))).toEqual([
      "a.ts#POST must return mutationRefusal's answer"
    ]);
    expect(machineBoundaryProblems(handlersOf("b.ts", returned))).toEqual([]);
    expect(machineBoundaryProblems(handlersOf("c.ts", otherVariable))).toEqual([
      "c.ts#POST must return mutationRefusal's answer"
    ]);
  });

  test("a refusal named only in a comment or a string does not count", () => {
    const source = `
      export const POST = defineTenantRoute({
        handler: async (context) => {
          // const refused = mutationRefusal(context.auth);
          const note = "mutationRefusal(context.auth)";
          return ok({});
        }
      });
    `;

    expect(machineBoundaryProblems(handlersOf("fake.ts", source))).toEqual([
      "fake.ts#POST must call mutationRefusal"
    ]);
  });

  test("the intake that calls `mutationRefusal` would refuse the very credential it exists for", () => {
    const handlers = realHandlers().map((handler) =>
      handler.id === MACHINE_ROUTE
        ? { ...handler, text: `${handler.text}\nmutationRefusal(a);` }
        : handler
    );

    expect(machineBoundaryProblems(handlers)).toEqual([
      "intake.ts#POST must not call mutationRefusal"
    ]);
  });

  test("the intake that forgets to refuse a person is a finding", () => {
    const handlers = realHandlers().map((handler) =>
      handler.id === MACHINE_ROUTE
        ? {
            ...handler,
            text: handler.text.replaceAll("machineIntakeRefusal", "y")
          }
        : handler
    );

    expect(machineBoundaryProblems(handlers)).toEqual([
      "intake.ts#POST must call machineIntakeRefusal"
    ]);
  });

  test("the intake guards with `leads.create`, an action inside the machine write ceiling and outside the high-risk set", () => {
    expect(CRM_LEADS_GUARDS.createLeads.action).toBe("create");
    expect(
      MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS.has(
        CRM_LEADS_GUARDS.createLeads.action
      )
    ).toBe(true);
    expect(isHighRiskAction(CRM_LEADS_GUARDS.createLeads.action)).toBe(false);
  });

  test("a credential reaches `create` only when it names it AND the caller's address is in its CIDRs (ADR-0092)", () => {
    const base = {
      action: "create" as const,
      allowedWriteActions: ["create"],
      allowedIpCidrs: ["203.0.113.0/24"],
      clientIp: "203.0.113.7"
    };

    expect(isMachineCredentialWriteRefused(base)).toBe(false);
    expect(
      isMachineCredentialWriteRefused({ ...base, allowedWriteActions: [] })
    ).toBe(true);
    expect(
      isMachineCredentialWriteRefused({ ...base, clientIp: "198.51.100.1" })
    ).toBe(true);
    expect(
      isMachineCredentialWriteRefused({ ...base, clientIp: undefined })
    ).toBe(true);
  });

  test("the intake has its own idempotency scope, distinct from POST /leads", () => {
    const source = readFileSync(`${ROUTES_ROOT}/leads/index.ts`, "utf8");

    expect(MACHINE_INTAKE_REQUEST_SCOPE).not.toBe("crm_leads_lead_create");
    expect(source).toContain('"crm_leads_lead_create"');
    expect(readFileSync(`${ROUTES_ROOT}/intake.ts`, "utf8")).not.toContain(
      '"crm_leads_lead_create"'
    );
  });

  test("the OpenAPI contract declares the route, its 429 and its closed body", () => {
    const spec = readFileSync("openapi/modules/crm-leads.openapi.yaml", "utf8");

    expect(spec).toContain("/api/v1/crm-leads/intake:");
    expect(spec).toContain("operationId: intakeCrmLeadByMachineCredential");
    expect(spec).toContain("CrmMachineIntakeRequest:");
    expect(spec).toContain("MACHINE_CREDENTIAL_REQUIRED");
  });
});
