/**
 * #1644 — structural properties of `POST /api/v1/auth/sessions/end-everywhere`
 * and the sql/485 function that a database test cannot express as cheaply.
 * Behaviour is pinned by the two `end-sessions-everywhere*` integration files.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const route = readFileSync(
  "src/pages/api/v1/auth/sessions/end-everywhere.ts",
  "utf8"
);
const code = route.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const migration = readFileSync(
  "sql/485_awcms_end_own_sessions_everywhere.sql",
  "utf8"
).replace(/--.*$/gm, "");

describe("the route is self-service and names nobody", () => {
  test("self-service seam, no permission, no chokepoint", () => {
    expect(code).toContain("defineSelfServiceTenantRoute");
    expect(code).not.toContain("authorizeInTransaction");
    expect(code).not.toContain("moduleKey:");
  });

  test("no query, and the body carries only the re-authentication password", () => {
    expect(code).not.toContain("request.json");
    expect(code).toContain("bodyRead.value?.currentPassword");
    expect(code).not.toMatch(/bodyRead\.value\?\.(?!currentPassword)/);
    expect(code).not.toContain("searchParams");
    expect(code).not.toContain("params.");
    expect(code).toContain("tokenHash");
  });

  test("a machine credential is refused before any database work", () => {
    expect(code.indexOf("isMachineCredentialToken")).toBeGreaterThan(-1);
    expect(code.indexOf("isMachineCredentialToken")).toBeLessThan(
      code.indexOf("handler:")
    );
  });

  test("refusals come before the Idempotency-Key is consulted", () => {
    const caller = code.indexOf("if (!caller) return authRequired()");
    const stepUp = code.indexOf("requireStepUp(");
    const lookup = code.indexOf("findIdempotencyRecord(");

    expect(caller).toBeGreaterThan(-1);
    expect(stepUp).toBeGreaterThan(caller);
    expect(lookup).toBeGreaterThan(stepUp);
  });

  test("step-up only for a person with a second factor (ADR-0058)", () => {
    expect(code).toMatch(
      /if \(mfa\.enabled\) \{\s*const stepUp = await requireStepUp/
    );
  });

  test("every response is uncacheable", () => {
    expect(code).toContain('"cache-control": "private, no-store"');
  });
});

describe("the sql/485 function is bound to the caller and returns no tenant", () => {
  test("the principal comes from the caller's live session in the transaction tenant", () => {
    expect(migration).toMatch(
      /WHERE s\.tenant_id = v_origin\s+AND s\.token_hash = p_token_hash\s+AND s\.revoked_at IS NULL\s+AND s\.expires_at > now\(\)/
    );
    expect(migration).not.toMatch(/p_principal_id|p_tenant_id|p_identity_id/);
  });

  test("it returns two counts and nothing else", () => {
    expect(migration).toContain(
      "RETURNS TABLE (tenant_count integer, revoked_count integer)"
    );
  });

  test("the caller's session must be epoch-current", () => {
    expect(migration).toContain(
      "AND COALESCE(s.credential_epoch, 0) >= p.credential_epoch;"
    );
  });

  test("the calling session is spared and the caller's tenant is restored", () => {
    expect(migration).toContain("AND id <> v_keep");
    expect(migration).toContain(
      "PERFORM set_config('app.current_tenant_id', v_origin_text, true);"
    );
  });

  test("EXECUTE is for awcms_app only", () => {
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION awcms_end_own_sessions_everywhere(text, text) FROM PUBLIC;"
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text) TO awcms_app;"
    );
  });
});
