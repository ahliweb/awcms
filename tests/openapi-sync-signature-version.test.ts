/**
 * Every HMAC-signed sync operation of the published contract names the
 * signature version header and the material that version signs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

type Operation = {
  parameters?: {
    $ref?: string;
    name?: string;
    in?: string;
    description?: string;
    schema?: { enum?: string[] };
  }[];
};

const bundle = parseYaml(
  readFileSync("openapi/awcms-public-api.openapi.yaml", "utf8")
) as { paths: Record<string, Record<string, Operation>> };

const signed = Object.entries(bundle.paths).flatMap(([path, operations]) =>
  Object.values(operations)
    .filter((operation) =>
      operation.parameters?.some(
        (p) => p.$ref === "#/components/parameters/SyncSignature"
      )
    )
    .map((operation) => ({ path, operation }))
);

describe("the published sync signature contract", () => {
  test("there are five signed operations", () => {
    expect(signed).toHaveLength(5);
  });

  test.each(signed.map((entry) => [entry.path, entry.operation] as const))(
    "%s declares X-AWCMS-Signature-Version with the v2 and v3 material",
    (_path, operation) => {
      const header = operation.parameters?.find(
        (p) => p.name === "X-AWCMS-Signature-Version"
      );

      expect(header?.in).toBe("header");
      expect(header?.schema?.enum).toEqual(["2", "3"]);
      expect(header?.description).toContain(
        "v2:<tenantId>:<nodeCode>:<timestamp>:<body>"
      );
      expect(header?.description).toContain("AWCMS-SYNC-V3");
      expect(operation.parameters?.map((p) => p.$ref)).toEqual(
        expect.arrayContaining([
          "#/components/parameters/SyncKeyId",
          "#/components/parameters/SyncNonce"
        ])
      );
    }
  );
});
