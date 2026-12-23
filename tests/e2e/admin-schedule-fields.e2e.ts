// @e2e-wave: write
/**
 * The schedule of a homepage section and of an ad, edited by a reader in WIB
 * (Issue #2278).
 *
 * Both forms showed the stored time in UTC and read it back as the reader's own
 * time, so every save moved the schedule seven hours. No test without a browser
 * can notice: the server has no way to know the reader's timezone.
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

const run = Date.now().toString(36);

/** 09:15 in WIB, with seconds, which the control cannot show. */
const STARTS_AT = "2031-03-05T02:15:49.988Z";
/** Midnight in WIB, which is the day before in UTC. */
const ENDS_AT = "2031-03-09T17:00:00.000Z";

type Schedule = { id: string; startsAt: string | null; endsAt: string | null };

/** An ad needs a verified image, and nothing uploads one here. */
async function addVerifiedImage(): Promise<string> {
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

const FORMS = [
  {
    kind: "a homepage section",
    api: "/api/v1/news-portal/homepage-sections",
    screen: "/admin/blog-homepage",
    form: "#homepage-section-form",
    startsAt: "#section-starts-at",
    endsAt: "#section-ends-at",
    body: async () => ({
      sectionKey: `jadwal-${run}`,
      sectionType: "latest_posts",
      config: {},
      isEnabled: false
    })
  },
  {
    kind: "an ad",
    api: "/api/v1/news-portal/ad-placements",
    screen: "/admin/blog-ads",
    form: "#ad-placement-form",
    startsAt: "#ad-starts-at",
    endsAt: "#ad-ends-at",
    body: async () => ({
      placementKey: "article_top",
      name: `Jadwal ${run}`,
      mediaObjectId: await addVerifiedImage(),
      isActive: false
    })
  }
];

test.describe("the schedule fields, for a reader in WIB", () => {
  test.use({ timezoneId: "Asia/Jakarta" });
  test.skip(!seeded, "requires a seeded tenant and DATABASE_URL");

  for (const { kind, api, screen, form, startsAt, endsAt, body } of FORMS) {
    test(`of ${kind} show the reader's time and keep the stored one`, async ({
      page
    }) => {
      const created = await page.request.post(api, {
        data: { ...(await body()), startsAt: STARTS_AT, endsAt: ENDS_AT }
      });
      expect(created.ok(), await created.text()).toBe(true);
      const { id } = (await created.json()).data as Schedule;

      const stored = async (): Promise<Partial<Schedule>> => {
        const list = await page.request.get(api);
        const rows = Object.values((await list.json()).data).flat();
        const row = (rows as Schedule[]).find((item) => item.id === id);

        return { startsAt: row?.startsAt, endsAt: row?.endsAt };
      };

      await page.goto(`${screen}?edit=${id}`);
      await expect(page.locator(startsAt)).toHaveValue("2031-03-05T09:15");
      await expect(page.locator(endsAt)).toHaveValue("2031-03-10T00:00");

      await save(page, form);
      expect(await stored()).toEqual({ startsAt: STARTS_AT, endsAt: ENDS_AT });

      // One field changed, the other left alone.
      await page.locator(startsAt).fill("2031-03-06T08:00");
      await save(page, form);
      expect(await stored()).toEqual({
        startsAt: "2031-03-06T01:00:00.000Z",
        endsAt: ENDS_AT
      });

      await page.locator(endsAt).fill("");
      await save(page, form);
      expect((await stored()).endsAt).toBeNull();
    });
  }
});

/** Saves the form and waits for the page to load itself again. */
async function save(page: Page, form: string): Promise<void> {
  const reloaded = page.waitForEvent("load");
  await page.locator(`${form} button[type=submit]`).click();
  await reloaded;
}
