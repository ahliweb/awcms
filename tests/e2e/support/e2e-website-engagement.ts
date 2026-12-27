/**
 * Website sources and submissions for the browser specs of
 * `/admin/website-engagement` (Issues #2355 and #2379).
 *
 * The rows are written straight to the database, like the seed rows of
 * `auth.setup.ts`: registering a source through the app needs the module's key
 * rings, which the smoke job does not set. The contact is a placeholder that
 * nothing can decrypt, and the token hash is one that no token has.
 */
const tenantId = process.env.E2E_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;

export const websiteEngagementSeedable = Boolean(tenantId && databaseUrl);

export async function withDatabase<T>(
  run: (sql: Bun.SQL, tenant: string) => Promise<T>
): Promise<T> {
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    return await run(sql, tenantId!);
  } finally {
    await sql.end();
  }
}

export type SeededSource = { id: string; code: string };

/** A source that asks for consent. The code is new each time, so a retry never meets an older row. */
export function seedWebsiteSource(prefix: string): Promise<SeededSource> {
  const code = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  return withDatabase(async (sql, tenant) => {
    const rows = (await sql`
      INSERT INTO awcms_engagement_sources
        (tenant_id, code, name, consent_copy_version, challenge_mode,
         accepted_kinds, token_hash, token_prefix)
      VALUES (${tenant}, ${code}, 'E2E website', 'v1', 'none',
              ARRAY['contact'], ${"h1:" + "0".repeat(64)}, 'e2eSrc')
      RETURNING id
    `) as { id: string }[];

    return { id: rows[0]!.id, code };
  });
}

/** One contact. With `notice`, it saw a notice with a legitimate interest; otherwise it consented. */
export function seedWebsiteContact(
  source: SeededSource,
  notice?: { reference: string }
): Promise<string> {
  return withDatabase(async (sql, tenant) => {
    const rows = (await sql`
      INSERT INTO awcms_engagement_submissions
        (tenant_id, source_id, event_id, kind, privacy_class, occurred_at,
         contact_encrypted, email_hash, email_masked, consent_mode,
         notice_lawful_basis, notice_lawful_basis_reference, consent_purposes,
         consent_copy_version, consent_at, origin_host, origin_via,
         challenge_outcome)
      VALUES (${tenant}, ${source.id}, ${`e2e-${crypto.randomUUID()}`},
              'contact', 'personal', now(), 'placeholder',
              ${"h1:" + "0".repeat(64)}, 'v•••@example.test',
              ${notice ? "notice" : "consent"},
              ${notice ? "legitimate_interest" : null},
              ${notice?.reference ?? null},
              ${sql.array(notice ? [] : ["respond_to_inquiry"], "text")}, 'v1',
              ${notice ? null : new Date()}, 'e2e.example.test', 'origin',
              'source_none')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

export function removeWebsiteSource(source: SeededSource): Promise<void> {
  return withDatabase(async (sql, tenant) => {
    await sql`
      DELETE FROM awcms_engagement_submissions
      WHERE tenant_id = ${tenant} AND source_id = ${source.id}
    `;
    await sql`
      DELETE FROM awcms_engagement_sources
      WHERE tenant_id = ${tenant} AND id = ${source.id}
    `;
  });
}
