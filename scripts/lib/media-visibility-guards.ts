/**
 * The readiness pins and the behavioural probe of the media registry's
 * visibility class (ADR-0186 section 1, 2 and 4, Issue #1745, `sql/890` and
 * `sql/892`), used by `scripts/security-readiness.ts`.
 *
 * What they protect: a private object has NO URL in its row, the class is set
 * once and never flipped, and a private object is never `attached` to a
 * consumer. The pins say the column, the three CHECKs and the set-once trigger
 * are the reviewed ones (exact expressions as `pg_get_constraintdef` prints
 * them, normalised; substring tests are deliberately not used: a widened
 * CHECK, say `true OR ...`, would still contain the reviewed text). The probe
 * says they DO what the review assumed, whatever the text says.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

/** Whitespace- and case-insensitive; local so this file does not import the readiness script back. */
function normalise(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

const TABLE = "awcms_news_media_objects";

/** The reviewed CHECKs, exactly as `pg_get_constraintdef` prints them. */
export const MEDIA_VISIBILITY_CHECKS: readonly {
  name: string;
  definition: string;
}[] = [
  {
    name: "awcms_news_media_objects_visibility_check",
    definition:
      "CHECK ((visibility = ANY (ARRAY['public'::text, 'private'::text])))"
  },
  {
    name: "awcms_news_media_objects_visibility_public_url_check",
    definition:
      "CHECK ((((visibility = 'public'::text) AND (public_url IS NOT NULL)) OR ((visibility = 'private'::text) AND (public_url IS NULL))))"
  },
  {
    name: "awcms_news_media_objects_private_not_attached_check",
    definition:
      "CHECK (((visibility = 'public'::text) OR (status <> 'attached'::text)))"
  }
];

/** The partial index of sql/890 (the issuance lookup), as `pg_indexes.indexdef` prints it. */
export const MEDIA_PRIVATE_INDEX = {
  name: "idx_awcms_news_media_objects_tenant_private",
  definition:
    "CREATE INDEX idx_awcms_news_media_objects_tenant_private ON public.awcms_news_media_objects USING btree (tenant_id, id) WHERE ((deleted_at IS NULL) AND (visibility = 'private'::text))"
} as const;

export const MEDIA_VISIBILITY_SET_ONCE_TRIGGER = {
  table: TABLE,
  trigger: "awcms_news_media_objects_visibility_set_once",
  fn: "awcms_news_media_objects_visibility_set_once_guard",
  // BEFORE UPDATE OF visibility, per row: tgtype 1 ROW | 2 BEFORE | 16 UPDATE.
  tgtype: 1 | 2 | 16,
  updateOf: "visibility",
  body: `
BEGIN
  IF NEW.visibility IS DISTINCT FROM OLD.visibility THEN
    RAISE EXCEPTION 'the visibility of a media object is set once at creation; create a new object instead'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
`
} as const;

/**
 * Exact pins: `visibility` is `text NOT NULL` defaulting to `'public'` (an
 * unspecified row is the legacy class, never a private one by accident),
 * `public_url` is nullable (a private row has none), each CHECK is present,
 * validated and equal to its reviewed expression, and the set-once trigger
 * exists, is enabled for ordinary sessions, fires on exactly BEFORE UPDATE OF
 * visibility, is `SECURITY INVOKER` with a pinned `search_path`, and runs the
 * reviewed body.
 */
export async function pinMediaVisibilityGuards(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const columns = (await sql`
    SELECT a.attname AS name, a.attnotnull AS not_null,
           format_type(a.atttypid, a.atttypmod) AS type,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass(${TABLE})
      AND a.attname IN ('visibility', 'public_url') AND NOT a.attisdropped
  `) as {
    name: string;
    not_null: boolean;
    type: string;
    default_expr: string | null;
  }[];
  const visibility = columns.find((column) => column.name === "visibility");
  const publicUrl = columns.find((column) => column.name === "public_url");

  if (!visibility) {
    findings.push(`${TABLE}.visibility is missing`);
  } else {
    if (!visibility.not_null || visibility.type !== "text") {
      findings.push(`${TABLE}.visibility is not text NOT NULL`);
    }
    if (visibility.default_expr !== "'public'::text") {
      findings.push(
        `${TABLE}.visibility defaults to ${visibility.default_expr ?? "nothing"}, not 'public'`
      );
    }
  }

  if (!publicUrl) {
    findings.push(`${TABLE}.public_url is missing`);
  } else if (publicUrl.not_null) {
    findings.push(
      `${TABLE}.public_url is NOT NULL again: a private object could not exist without a URL`
    );
  }

  for (const check of MEDIA_VISIBILITY_CHECKS) {
    const rows = (await sql`
      SELECT pg_get_constraintdef(c.oid) AS def, c.convalidated AS validated
      FROM pg_constraint c
      WHERE c.conrelid = to_regclass(${TABLE}) AND c.conname = ${check.name}
    `) as { def: string; validated: boolean }[];
    const row = rows[0];

    if (!row) {
      findings.push(`${check.name} is missing`);
    } else if (
      !row.validated ||
      normalise(row.def) !== normalise(check.definition)
    ) {
      findings.push(
        `${check.name} is not validated or no longer equals its reviewed expression (got: ${row.def.slice(0, 160)})`
      );
    }
  }

  const indexes = (await sql`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = ${TABLE}
      AND indexname = ${MEDIA_PRIVATE_INDEX.name}
  `) as { indexdef: string }[];

  if (!indexes[0]) {
    findings.push(`${MEDIA_PRIVATE_INDEX.name} is missing`);
  } else if (
    normalise(indexes[0].indexdef) !== normalise(MEDIA_PRIVATE_INDEX.definition)
  ) {
    findings.push(
      `${MEDIA_PRIVATE_INDEX.name} no longer equals its reviewed definition (got: ${indexes[0].indexdef.slice(0, 200)})`
    );
  }

  const pin = MEDIA_VISIBILITY_SET_ONCE_TRIGGER;
  const triggers = (await sql`
    SELECT t.tgenabled AS enabled, t.tgtype AS tgtype,
           t.tgfoid = to_regproc(${pin.fn}) AS fn_ok,
           t.tgqual IS NULL AS unconditional,
           ARRAY(
             SELECT att.attname FROM unnest(t.tgattr) AS k(attnum)
             JOIN pg_attribute att
               ON att.attrelid = t.tgrelid AND att.attnum = k.attnum
             ORDER BY att.attname) AS update_of,
           p.prosecdef AS definer, p.proconfig AS config, p.prosrc AS body
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = to_regclass(${pin.table})
      AND t.tgname = ${pin.trigger} AND NOT t.tgisinternal
  `) as {
    enabled: string;
    tgtype: number;
    fn_ok: boolean;
    unconditional: boolean;
    update_of: string[];
    definer: boolean;
    config: string[] | null;
    body: string;
  }[];
  const trigger = triggers[0];
  const label = `${pin.table} trigger ${pin.trigger}`;

  if (!trigger) {
    findings.push(`${label} is missing`);
  } else {
    const differences: string[] = [];

    if (trigger.enabled !== "O" && trigger.enabled !== "A") {
      differences.push("not enabled for ordinary sessions");
    }
    if (trigger.tgtype !== pin.tgtype)
      differences.push("fires on other events");
    if (!trigger.fn_ok) differences.push("runs another function");
    // A WHEN clause lets an UPDATE that flips the class skip the function.
    if (!trigger.unconditional) differences.push("has a WHEN condition");
    if (trigger.update_of.join() !== pin.updateOf) {
      differences.push("its UPDATE OF column list changed");
    }
    if (trigger.definer) differences.push("SECURITY DEFINER");
    if (
      !trigger.config ||
      trigger.config.length !== 1 ||
      trigger.config[0] !== "search_path=public, pg_temp"
    ) {
      differences.push(`search_path is not exactly "public, pg_temp"`);
    }
    if (normalise(trigger.body) !== normalise(pin.body)) {
      differences.push("its body is no longer the reviewed one");
    }

    if (differences.length > 0) {
      findings.push(
        `${label} differs from its reviewed definition (${differences.join("; ")}): the visibility of a registered object could be flipped`
      );
    }
  }

  return findings;
}

class ProbeRollback extends Error {}

/**
 * The behavioural half: in ONE transaction that is always rolled back, seed a
 * throwaway tenant and require what the pins only promise. Positive controls
 * come first and after each refusal, so a guard that refuses EVERYTHING fails
 * too: a public row with a URL, a private row without one, an `attached` public
 * row, and a no-op `visibility` write are accepted.
 *
 * Returns `null` when this connection cannot seed a throwaway tenant (the
 * runtime role is not meant to create tenants), as the other probes do.
 */
export async function probeMediaVisibilityGuards(
  sql: Bun.SQL
): Promise<string[] | null> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           OR (
             has_table_privilege(current_user, 'awcms_tenants', 'INSERT')
             AND has_table_privilege(current_user, ${TABLE}, 'INSERT')
             AND has_table_privilege(current_user, ${TABLE}, 'UPDATE')
           ) AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) return skipProbe("probeMediaVisibilityGuards", null);

  const findings: string[] = [];

  // A transaction handle has `savepoint` and no `begin`; the root client is the
  // reverse. Either way the work is rolled back, so a caller that already holds
  // a transaction (a test that mutated the schema inside one) can pass it.
  const nested = (sql as { savepoint?: unknown }).savepoint !== undefined;
  const scope = (
    work: (tx: Bun.TransactionSQL) => Promise<void>
  ): Promise<unknown> =>
    nested ? (sql as Bun.TransactionSQL).savepoint(work) : sql.begin(work);

  try {
    await scope(async (tx) => {
      const tenant = crypto.randomUUID();
      const actor = crypto.randomUUID();
      const code = `mv-${tenant.slice(0, 8)}`;

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;

      const insert = (
        db: Bun.SQL,
        id: string,
        visibility: string,
        publicUrl: string | null
      ) => db`
        INSERT INTO awcms_news_media_objects
          (id, tenant_id, bucket_name, object_key, public_url, visibility,
           mime_type, status, created_by_tenant_user_id)
        VALUES (${id}, ${tenant}, 'probe',
                ${`news-media/${tenant}/2026/12/${id}.jpg`},
                ${publicUrl}, ${visibility}, 'image/jpeg', 'verified', ${actor})
      `;
      const urlFor = (id: string) => `https://media.example/${id}.jpg`;

      /** SQLSTATE 23514 expected: success, or any other code, is a finding. */
      const refuses = async (
        label: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        let code: string | undefined;
        let threw = false;

        try {
          await tx.savepoint(async (savepoint) => {
            await statement(savepoint);
          });
        } catch (error) {
          // tx-swallow-ok: savepoint — the CHECK or the guard refusing the
          // statement rolls back to the savepoint only; the probe records the
          // SQLSTATE and the enclosing transaction is rolled back regardless.
          threw = true;
          const failure = error as { errno?: string; code?: string };

          code = failure.errno ?? failure.code;
        }

        if (!threw) findings.push(`${label}: was allowed`);
        else if (code !== "23514") {
          findings.push(
            `${label}: refused with ${code ?? "an unknown error"}, not a check violation`
          );
        }
      };
      /** A positive control: a guard that refuses everything is no guard. */
      const allows = async (
        label: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        try {
          await tx.savepoint(async (savepoint) => {
            await statement(savepoint);
          });
        } catch {
          // tx-swallow-ok: savepoint — a refused control is recorded, and the
          // enclosing transaction is rolled back regardless.
          findings.push(`${label}: was refused`);
        }
      };

      const publicId = crypto.randomUUID();
      const privateId = crypto.randomUUID();

      await allows("a public object with a URL", (db) =>
        insert(db, publicId, "public", urlFor(publicId))
      );
      await allows("a private object without a URL", (db) =>
        insert(db, privateId, "private", null)
      );
      await refuses("a private object WITH a URL", (db) => {
        const id = crypto.randomUUID();

        return insert(db, id, "private", urlFor(id));
      });
      await refuses("a public object WITHOUT a URL", (db) =>
        insert(db, crypto.randomUUID(), "public", null)
      );
      await refuses("a visibility outside public/private", (db) => {
        const id = crypto.randomUUID();

        return insert(db, id, "secret", urlFor(id));
      });

      await refuses(
        "flipping a public object to private",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET visibility = 'private', public_url = NULL WHERE id = ${publicId}`
      );
      await refuses(
        "flipping a private object to public",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET visibility = 'public', public_url = ${urlFor(privateId)}
           WHERE id = ${privateId}`
      );
      await allows(
        "writing the same visibility back",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET visibility = visibility WHERE id = ${privateId}`
      );
      await allows(
        "an unrelated update of a private object",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET alt_text = 'x' WHERE id = ${privateId}`
      );

      await refuses(
        "attaching a private object",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET status = 'attached', owner_resource_type = 'blog_post',
               owner_resource_id = ${crypto.randomUUID()}
           WHERE id = ${privateId}`
      );
      await allows(
        "attaching a public object",
        (db) =>
          db`UPDATE awcms_news_media_objects
           SET status = 'attached', owner_resource_type = 'blog_post',
               owner_resource_id = ${crypto.randomUUID()}
           WHERE id = ${publicId}`
      );

      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) {
      findings.push(
        `the behavioural probe could not run: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }

  return findings;
}
