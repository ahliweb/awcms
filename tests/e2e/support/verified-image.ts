const tenantId = process.env.E2E_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;

/**
 * A verified image row, for an ad or a media list row; nothing uploads one
 * here. A private object has no public address (the database refuses one).
 */
export async function addVerifiedImage(
  options: { visibility?: "public" | "private"; filename?: string } = {}
): Promise<string> {
  const { visibility = "public", filename = null } = options;
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    return await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${tenantId}'`);
      const key = `news-media/${tenantId}/2031/03/${crypto.randomUUID()}.png`;
      const url =
        visibility === "private" ? null : `https://media.example.com/${key}`;
      const [row] = await tx`
        INSERT INTO awcms_news_media_objects (
          tenant_id, bucket_name, object_key, original_filename, public_url,
          visibility, mime_type, status, created_by_tenant_user_id
        )
        SELECT ${tenantId}, 'e2e', ${key}, ${filename}, ${url},
          ${visibility}, 'image/png', 'verified', id
        FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
        RETURNING id
      `;
      return row.id as string;
    });
  } finally {
    await sql.end();
  }
}
