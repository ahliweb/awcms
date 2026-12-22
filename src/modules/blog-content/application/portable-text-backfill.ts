import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import type { PortableTextDocument } from "../domain/portable-text";
import {
  contentBlocksToPortableText,
  portableTextToPlainText,
  readLegacyBlocks
} from "../domain/portable-text-conversion";
import { validatePortableTextDocument } from "../domain/portable-text-validation";

/**
 * One-shot conversion of every legacy `content_json.blocks` body into
 * `body_portable_text` (ADR-0100, Issue #588).
 *
 * ## Why this is a script and not migration DML
 *
 * `awcms_blog_posts` is `FORCE ROW LEVEL SECURITY`. DML inside a migration
 * against a FORCE RLS table runs fine on an empty CI database — there are no
 * rows for a policy to refuse — and then fails or silently touches nothing in
 * production, where `app.current_tenant_id` is not set for the migration
 * session. So `sql/134` adds the columns and stops, and the rows are converted
 * here, per tenant, inside `withTenantOrThrow`.
 *
 * ## Why every statement still carries an explicit `tenant_id`
 *
 * Belt and braces, and the repo has been bitten before: a per-tenant script
 * that leans on RLS alone converts whatever the GUC happens to say, which is
 * the wrong tenant the first time a caller loops without resetting it.
 *
 * ## Idempotent, and re-runnable after a partial failure
 *
 * The predicate is `body_portable_text = '[]'::jsonb` — a row already
 * converted is not selected again. Combined with the converter being
 * DETERMINISTIC (position-derived keys, no clock, no randomness), a second run
 * after a crash converts only what the first one missed and rewrites nothing.
 *
 * ## A body the write path would refuse is not written (Issue #2212)
 *
 * Legacy `blocks` were never validated structurally, so a conversion can yield
 * a document `validatePortableTextDocument` rejects, such as a level 7 heading.
 * Storing it would leave an article its author can no longer save. The row is
 * left alone instead: it keeps rendering through the `content_json` fallback of
 * `renderBlogBodyHtml`, and the run counts it and logs its id, never its text.
 *
 * ## What it deliberately does NOT do
 *
 * It does not touch `content_json`. The compatibility projection into
 * `content_json.blocks` is what the WRITE PATH maintains from now on; the
 * legacy `blocks` already sitting in those rows is a correct projection of the
 * body being converted, so rewriting it here would be a no-op with a risk
 * attached — every row's envelope rewritten, including the `awcmsAstro`
 * sidecar it must not disturb.
 */

export type PortableTextBackfillOptions = {
  /** `false` (the default) counts and reports; `true` writes. */
  commit?: boolean;
  batchLimit?: number;
  correlationId?: string;
};

export type PortableTextBackfillResult = {
  scanned: number;
  converted: number;
  /** Rows with nothing to convert: no `blocks` array, or no block of a known type. */
  skippedNoBlocks: number;
  /** Rows whose converted body the write path would refuse. Left unchanged. */
  skippedInvalid: number;
  /** `true` when this run filled its batch; the remainder is finished on the next run. */
  partial: boolean;
};

export const PORTABLE_TEXT_BACKFILL_BATCH_LIMIT = 500;

/** How many refused rows one log line names; `skippedInvalid` has the full count. */
const MAX_LOGGED_INVALID_ROWS = 20;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

type LegacyRow = {
  id: string;
  content_json: unknown;
};

const TABLES = ["awcms_blog_posts", "awcms_blog_pages"] as const;

export type PortableTextBackfillTable = (typeof TABLES)[number];

/** Names a refused row for the operator. `field` is a path, never content. */
type InvalidRow = {
  table: PortableTextBackfillTable;
  id: string;
  field: string;
};

type ConvertedBody =
  | { kind: "converted"; document: PortableTextDocument }
  | { kind: "nothing-to-convert" }
  | { kind: "invalid"; field: string };

function convertLegacyBody(contentJson: unknown): ConvertedBody {
  const blocks = readLegacyBlocks(contentJson);

  if (blocks === null) {
    return { kind: "nothing-to-convert" };
  }

  let document: PortableTextDocument;

  try {
    document = contentBlocksToPortableText(blocks);
  } catch {
    // The converter trusts its input type; a stored `list` without `items` is
    // enough to make it throw, which would abort the whole tenant.
    return { kind: "invalid", field: "content_json.blocks" };
  }

  // Also covers a body made only of unknown block types. Writing that back as
  // `[]` would select the row again on every run and blank its `content_text`.
  if (document.length === 0) {
    return { kind: "nothing-to-convert" };
  }

  const result = validatePortableTextDocument(document);

  return result.valid
    ? { kind: "converted", document }
    : { kind: "invalid", field: result.errors[0]!.field };
}

async function selectLegacyRows(
  tx: Bun.SQL,
  tenantId: string,
  table: PortableTextBackfillTable,
  afterId: string,
  limit: number
): Promise<LegacyRow[]> {
  // Table name is from the module-local `TABLES` literal, never from input —
  // it cannot be a bound parameter, so the only safe source is a constant.
  return (await (table === "awcms_blog_posts"
    ? tx`
        SELECT id, content_json
        FROM awcms_blog_posts
        WHERE tenant_id = ${tenantId}
          AND body_portable_text = '[]'::jsonb
          AND id > ${afterId}
        ORDER BY id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `
    : tx`
        SELECT id, content_json
        FROM awcms_blog_pages
        WHERE tenant_id = ${tenantId}
          AND body_portable_text = '[]'::jsonb
          AND id > ${afterId}
        ORDER BY id ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `)) as LegacyRow[];
}

async function backfillOneTable(
  tx: Bun.SQL,
  tenantId: string,
  table: PortableTextBackfillTable,
  commit: boolean,
  batchLimit: number
): Promise<PortableTextBackfillResult & { invalidRows: InvalidRow[] }> {
  const invalidRows: InvalidRow[] = [];
  let scanned = 0;
  let converted = 0;
  let skippedNoBlocks = 0;
  let afterId = NIL_UUID;

  // A skipped row still matches the predicate, so the scan pages past it by id.
  // One fixed batch would let 500 skipped rows hide every row behind them.
  for (;;) {
    const rows = await selectLegacyRows(
      tx,
      tenantId,
      table,
      afterId,
      batchLimit
    );
    scanned += rows.length;

    for (const row of rows) {
      const body = convertLegacyBody(row.content_json);

      if (body.kind === "nothing-to-convert") {
        skippedNoBlocks += 1;
        continue;
      }

      if (body.kind === "invalid") {
        invalidRows.push({ table, id: row.id, field: body.field });
        continue;
      }

      if (commit) {
        const { document } = body;
        const plainText = portableTextToPlainText(document);

        // `content_text` is rewritten from the converted body in the same
        // statement. Leaving the client-supplied value would preserve exactly the
        // drift ADR-0100 §3 exists to end — a search index that believes text
        // nobody can find in the article.
        if (table === "awcms_blog_posts") {
          await tx`
            UPDATE awcms_blog_posts
            SET body_portable_text = ${document}::jsonb,
                content_text = ${plainText}
            WHERE tenant_id = ${tenantId} AND id = ${row.id}
          `;
        } else {
          await tx`
            UPDATE awcms_blog_pages
            SET body_portable_text = ${document}::jsonb,
                content_text = ${plainText}
            WHERE tenant_id = ${tenantId} AND id = ${row.id}
          `;
        }
      }

      converted += 1;
    }

    const exhausted = rows.length < batchLimit;

    if (exhausted || converted >= batchLimit) {
      return {
        scanned,
        converted,
        skippedNoBlocks,
        skippedInvalid: invalidRows.length,
        partial: !exhausted,
        invalidRows
      };
    }

    afterId = rows[rows.length - 1]!.id;
  }
}

/** Converts one tenant's posts and pages. */
export async function backfillPortableTextForTenant(
  sql: Bun.SQL,
  tenantId: string,
  options: PortableTextBackfillOptions = {}
): Promise<PortableTextBackfillResult> {
  const commit = options.commit ?? false;
  const batchLimit = options.batchLimit ?? PORTABLE_TEXT_BACKFILL_BATCH_LIMIT;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const totals: PortableTextBackfillResult = {
        scanned: 0,
        converted: 0,
        skippedNoBlocks: 0,
        skippedInvalid: 0,
        partial: false
      };
      const invalidRows: InvalidRow[] = [];

      for (const table of TABLES) {
        const result = await backfillOneTable(
          tx,
          tenantId,
          table,
          commit,
          batchLimit
        );

        totals.scanned += result.scanned;
        totals.converted += result.converted;
        totals.skippedNoBlocks += result.skippedNoBlocks;
        totals.skippedInvalid += result.skippedInvalid;
        totals.partial = totals.partial || result.partial;
        invalidRows.push(...result.invalidRows);
      }

      log("info", "blog-content.portable-text.backfill", {
        correlationId: options.correlationId,
        tenantId,
        moduleKey: "blog_content",
        commit,
        ...totals,
        invalidRows: invalidRows.slice(0, MAX_LOGGED_INVALID_ROWS)
      });

      return totals;
    },
    { workClass: "maintenance" }
  );
}
