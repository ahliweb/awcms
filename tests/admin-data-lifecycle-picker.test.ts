/**
 * The dry-run plan form's table picker on `/admin/data-lifecycle` renders one
 * `<option>` per tenant-scoped registry row.
 *
 * `tenantDescriptors` holds ROWS (`{ descriptor, owner, ownerKind }`), not bare
 * descriptors. A callback that names the row `descriptor` renders every option
 * with an empty value and text, so the operator sees a picker with no choices.
 *
 * Pure — no database, no network. Source-level check, like its siblings.
 */
import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";

const PAGE = "src/pages/admin/data-lifecycle.astro";

describe("data-lifecycle dry-run table picker", () => {
  test("maps tenant-scoped registry rows by destructuring the descriptor", async () => {
    const source = await readFile(PAGE, "utf8");

    // Row shape must be unwrapped before `.key` is read.
    expect(source).toContain("tenantDescriptors.map(({ descriptor }) =>");
    expect(source).not.toMatch(/tenantDescriptors\.map\(\s*\(descriptor\)/);
  });

  test("each option carries the descriptor key as value and text", async () => {
    const source = await readFile(PAGE, "utf8");
    const block = source.slice(source.indexOf("tenantDescriptors.map("));
    const option = block.slice(
      0,
      block.indexOf("</option>") + "</option>".length
    );

    expect(option).toContain(
      "<option value={descriptor.key}>{descriptor.key}</option>"
    );
  });
});
