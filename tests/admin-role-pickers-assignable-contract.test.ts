/**
 * The admin role pickers mark roles the acting user may not hand out
 * (ADR-0191 step 5). Pure source contract, sibling of the page-contract tests:
 * a picker that reads `listRoles` WITHOUT the actor silently loses the flag and
 * offers every role as selectable again.
 */
import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";

const PICKERS = [
  "src/pages/admin/users.astro",
  "src/pages/admin/invitations.astro",
  "src/pages/admin/registrations.astro",
  "src/pages/admin/partners.astro"
];

describe("every role picker is computed for the acting user and marks the rest", () => {
  for (const page of PICKERS) {
    test(`${page} passes the actor and renders a disabled, explained option`, async () => {
      const source = (await readFile(page, "utf8")).replace(/\s+/g, " ");

      expect(source).toMatch(
        /listRoles\(\s*tx,\s*ssr\.tenantId,[^)]*ssr\.tenantUserId/
      );
      expect(source).toContain("resolveGranterBoundMode()");
      expect(source).toMatch(/rolePickerDisabled\(/);
      expect(source).toMatch(/rolePicker(Label|Note)\(/);
    });
  }

  test("the users picker offers no system role and passes the actor only with the assign permission", async () => {
    const source = (await readFile(PICKERS[0]!, "utf8")).replace(/\s+/g, " ");

    expect(source).toContain("filter((role) => !role.isSystem)");
    expect(source).toContain("canAssign ? ssr.tenantUserId : undefined");
  });

  test("the roles API computes the flag for the caller", async () => {
    const source = (
      await readFile("src/pages/api/v1/roles/index.ts", "utf8")
    ).replace(/\s+/g, " ");

    expect(source).toContain("actorTenantUserId: auth.context.tenantUserId");
  });

  test("the checkbox list renders disabled with aria-disabled", async () => {
    const source = await readFile(
      "src/components/CheckboxChoiceList.astro",
      "utf8"
    );

    expect(source.match(/aria-disabled=\{option\.disabled/g)?.length).toBe(2);
  });

  test("OpenAPI declares the additive field", async () => {
    const source = await readFile(
      "openapi/modules/identity-access.openapi.yaml",
      "utf8"
    );

    expect(source).toMatch(
      /operationId: listRoles[\s\S]{0,3000}assignable:\s+type: boolean/
    );
  });
});
