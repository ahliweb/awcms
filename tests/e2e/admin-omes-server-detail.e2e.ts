// @e2e-wave: write
/**
 * The detail of an OMES server, before and after its worker enrols (Issue
 * #2279).
 *
 * A token creates an enrollment without a public key. The detail took a
 * fingerprint of that missing key, and the whole screen answered that the
 * console could not be loaded.
 */
import { test, expect, type Page } from "@playwright/test";

const tenantId = process.env.E2E_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;
const seeded = Boolean(
  tenantId &&
  databaseUrl &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

async function post<T>(page: Page, url: string, data = {}): Promise<T> {
  const response = await page.request.post(url, {
    data,
    headers: { "Idempotency-Key": crypto.randomUUID() }
  });
  expect(response.ok(), await response.text()).toBe(true);

  return (await response.json()).data as T;
}

/** What the worker's own answer to the token does to the row. */
async function enrol(workerId: string): Promise<void> {
  const sql = new Bun.SQL(databaseUrl!, { max: 1 });

  try {
    await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${tenantId}'`);
      await tx`
        UPDATE awcms_omes_enrollments
        SET status = 'enrolled', public_key = 'e2e key', enrolled_at = now()
        WHERE tenant_id = ${tenantId} AND worker_id = ${workerId}
      `;
    });
  } finally {
    await sql.end();
  }
}

test("a server opens while its token waits, and after its worker enrolled", async ({
  page
}) => {
  test.skip(!seeded, "requires a seeded tenant and DATABASE_URL");

  const { server } = await post<{ server: { id: string } }>(
    page,
    "/api/v1/omes/servers",
    {
      hostname: `rincian-${Date.now().toString(36)}.example.com`,
      platform: { os: "ubuntu", version: "24.04", arch: "amd64" }
    }
  );
  const token = await post<{ workerId: string }>(
    page,
    `/api/v1/omes/servers/${server.id}/enrollment-challenges`
  );

  await page.goto(`/admin/omes/servers?selected=${server.id}`);
  const row = page
    .locator("#omes-server-evidence tr")
    .filter({ hasText: token.workerId });
  const pill = row.locator(".admin-status-pill");

  await expect(row.locator("[data-status]")).toHaveAttribute(
    "data-status",
    "pending"
  );
  await expect(row).not.toContainText(/[0-9a-f]{64}/);

  await enrol(token.workerId);
  await page.reload();

  await expect(pill).toHaveAttribute("data-tone", "success");
  await expect(row).toContainText(/[0-9a-f]{64}/);
});
