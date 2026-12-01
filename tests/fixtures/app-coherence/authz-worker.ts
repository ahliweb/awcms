/**
 * Test fixture worker (Issue #1508, ADR-0172 measurement plan item 3): each
 * worker is one REAL app process holding its OWN in-memory ABAC policy cache,
 * connected to the shared database as the least-privilege `awcms_app` login
 * (`FIXTURE_DB_URL`). It runs the real authorization chokepoint
 * (`authorizeInTransaction`) and the real writers a policy/session change goes
 * through, and is addressable on its own private port
 * (`FIXTURE_PORT_BASE` + cluster worker id) so a test can write on process A
 * and read on process B.
 *
 * The writer endpoints call `invalidatePolicyCache` after commit exactly as the
 * real admin endpoints do (a local optimisation): it clears A's own cache and
 * never reaches B, which is the point of the test.
 */
import cluster from "node:cluster";
import http from "node:http";

import { withTenantOrThrow } from "../../../src/lib/database/tenant-context";
import { authorizeInTransaction } from "../../../src/modules/identity-access/application/access-guard";
import {
  insertAbacPolicy,
  setAbacPolicyActive
} from "../../../src/modules/identity-access/application/abac-policy-directory";
import { invalidatePolicyCache } from "../../../src/modules/identity-access/application/policy-cache";
import { revokeSessionsForTenantUser } from "../../../src/modules/identity-access/application/admin-session-directory";
import { revokeAllSessionsForIdentity } from "../../../src/modules/identity-access/application/session-revocation";
import { validateAbacPolicyInput } from "../../../src/modules/identity-access/domain/abac-policy";

const workerId = cluster.worker?.id ?? 0;
const sql = new Bun.SQL(process.env.FIXTURE_DB_URL!, { max: 2 });

const GUARD = {
  moduleKey: "identity_access",
  activityCode: "access_control",
  action: "read"
} as const;

const handler: http.RequestListener = async (req, res) => {
  const url = new URL(req.url ?? "/", "http://fixture");
  const q = (name: string) => url.searchParams.get(name) ?? "";
  const send = (body: unknown) => {
    res.setHeader("Connection", "close");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ worker: workerId, ...(body as object) }));
  };

  try {
    if (url.pathname === "/who") return send({});

    if (url.pathname === "/authorize") {
      const result = await withTenantOrThrow(sql, q("tenant"), (tx) =>
        authorizeInTransaction(tx, q("tenant"), q("token"), new Date(), GUARD)
      );

      return send({
        allowed: result.allowed,
        status: result.allowed ? 200 : result.denied.status
      });
    }

    if (url.pathname === "/policy/insert-deny") {
      const validation = validateAbacPolicyInput({
        ...GUARD,
        policyCode: q("code"),
        effect: "deny",
        conditions: { allOf: [] }
      });

      if (!validation.valid) throw new Error(validation.errors.join("; "));

      const policy = await withTenantOrThrow(sql, q("tenant"), (tx) =>
        insertAbacPolicy(tx, q("tenant"), validation.value, true)
      );

      invalidatePolicyCache(q("tenant"));

      return send({ id: policy.id });
    }

    if (url.pathname === "/policy/active") {
      await withTenantOrThrow(sql, q("tenant"), (tx) =>
        setAbacPolicyActive(tx, q("tenant"), q("id"), q("active") === "1")
      );
      invalidatePolicyCache(q("tenant"));

      return send({});
    }

    if (url.pathname === "/session/revoke-user") {
      const result = await withTenantOrThrow(sql, q("tenant"), (tx) =>
        revokeSessionsForTenantUser(
          tx,
          q("tenant"),
          q("tenantUser"),
          q("caller"),
          new Date()
        )
      );

      return send({ outcome: result.outcome });
    }

    if (url.pathname === "/session/revoke-identity") {
      await withTenantOrThrow(sql, q("tenant"), (tx) =>
        revokeAllSessionsForIdentity(tx, q("tenant"), q("identity"), new Date())
      );

      return send({});
    }

    res.statusCode = 404;
    send({});
  } catch (error) {
    res.statusCode = 500;
    send({ error: String(error) });
  }
};

http
  .createServer(handler)
  .listen(Number(process.env.FIXTURE_PORT_BASE) + workerId, "127.0.0.1");
http.createServer(handler).listen(Number(process.env.FIXTURE_PORT));
