/**
 * The tables an erasure writes whose module declares no lifecycle descriptor
 * can only be held by a tenant-wide legal hold. `docs/awcms/data-lifecycle.md` names them;
 * this keeps that list true.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { listModules } from "../src/modules";
import { collectAllLifecycleDescriptorTables } from "../src/modules/data-lifecycle/domain/infrastructure-lifecycle-registry";
import {
  buildSubjectPlan,
  erasureWrites
} from "../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../src/modules/data-lifecycle/domain/subject-data-registry";

describe("subject erasure and legal hold coverage", () => {
  test.each(["data-lifecycle.md", "data-lifecycle.id.md"])(
    "%s names every written table that no named hold can keep",
    (file) => {
      const covered = new Set(
        collectAllLifecycleDescriptorTables(listModules()).map(
          (descriptor) => descriptor.tableName
        )
      );
      const plan = buildSubjectPlan(
        collectSubjectDataDescriptors(listModules()),
        {
          tenantId: "00000000-0000-4000-8000-000000000000",
          tenantUserId: "00000000-0000-4000-8000-000000000001",
          identityId: "00000000-0000-4000-8000-000000000002",
          profileId: "00000000-0000-4000-8000-000000000003"
        }
      );
      const uncovered = [
        ...new Set(erasureWrites(plan).map((entry) => entry.tableName))
      ]
        .filter((tableName) => !covered.has(tableName))
        .filter((tableName) => {
          const owner = erasureWrites(plan)
            .find((entry) => entry.tableName === tableName)!
            .key.split(".")[0];

          return !collectAllLifecycleDescriptorTables(listModules()).some(
            (descriptor) => descriptor.key.startsWith(`${owner}.`)
          );
        })
        .sort();
      const document = readFileSync(`docs/awcms/${file}`, "utf8");
      const listed = [
        ...document
          .split("409 ERASURE_BLOCKED")[1]!
          .split("\n### ")[0]!
          .matchAll(/^- `(awcms_[a-z_]+)`$/gm)
      ].map((match) => match[1]!);

      expect(listed).toEqual(uncovered);
    }
  );
});
