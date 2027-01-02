const tenantId = process.env.E2E_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;

/** An ad needs a verified image, and nothing uploads one here. */
export async function addVerifiedImage(): Promise<string> {
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    return await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${tenantId}'`);
      const key = `news-media/${tenantId}/2031/03/${crypto.randomUUID()}.png`;
      const [row] = await tx`
        INSERT INTO awcms_news_media_objects (
          tenant_id, bucket_name, object_key, public_url, mime_type, status,
          created_by_tenant_user_id
        )
        SELECT ${tenantId}, 'e2e', ${key}, ${`https://media.example.com/${key}`},
          'image/png', 'verified', id
        FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
        RETURNING id
      `;
      return row.id as string;
    });
  } finally {
    await sql.end();
  }
}
