/**
 * Log the owner in ONCE for the whole suite (Playwright "setup project").
 *
 * ## Why: argon2id is expensive on purpose, and 11 specs were paying it
 *
 * Every authenticated spec used to drive the real `/login` form itself. With
 * `fullyParallel: true` that meant up to five simultaneous argon2id
 * verifications — `Bun.password.verify` on Bun's defaults, which is memory- and
 * CPU-hard by design — on top of a server already rendering admin pages.
 *
 * The result was a suite that usually finished in ~15s and occasionally took
 * four minutes with six or seven failures, every one of them a 30s
 * `waitForURL` timeout **at the login step**, in specs with nothing to do with
 * each other. It reproduced with the screen-sweep specs removed, so it predates
 * them; `--workers=1` made it disappear. CI hid it behind `retries: 1`, which
 * is why it surfaced as one "flaky" line rather than as a problem.
 *
 * Nothing about argon2's cost is wrong — that cost is the control. What was
 * wrong is paying it eleven times to test things that are not authentication.
 *
 * ## What this does NOT change
 *
 * `login.e2e.ts` still drives the real form, because the login flow is its
 * subject. So do the two specs that authenticate as somebody other than the
 * owner. Four logins instead of thirteen, and only one of them contends with
 * anything.
 */
import { test as setup, expect } from "@playwright/test";
import { SQL } from "bun";
import path from "node:path";

import { provideTenant } from "./support/e2e-auth";

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const password = process.env.E2E_PASSWORD;

export const OWNER_STORAGE_STATE = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  "../../playwright/.auth/owner.json"
);

setup("authenticate as the seeded owner", async ({ page }) => {
  setup.skip(
    !(tenantId && loginIdentifier && password),
    "requires a seeded tenant — CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
  );

  await page.goto("/login");
  await provideTenant(page, tenantId!);
  await page.locator("#login-identifier").fill(loginIdentifier!);
  await page.locator("#password").fill(password!);
  await page.locator("#login-submit").click();
  await page.waitForURL("**/admin");

  // Prove the session is real before saving it. A storage state captured from a
  // page that never reached `/admin` would hand every dependent spec a
  // logged-out session, and they would fail somewhere far from the cause.
  await expect(page.locator(".admin-shell")).toBeAttached();

  await page.context().storageState({ path: OWNER_STORAGE_STATE });

  // Issue #2262. "Reason" and "Release" of a legal hold were too small as
  // targets, and no scan could tell, because a new tenant has no hold. The key
  // is fixed, so a second run against the same tenant adds none.
  await postJson(
    page,
    "POST",
    "/api/v1/data-lifecycle/legal-holds",
    {
      descriptorKey: "visitor_analytics.visit_events",
      scopeDescription: "E2E seed hold",
      reason: "Seeded so that the scans of the screen see a hold.",
      authorityReference: "E2E-SEED"
    },
    "e2e-seed-legal-hold"
  );

  // Issue #1166. The dynamic-route sweep in `admin-screens-render.e2e.ts`
  // derives a real id for `/admin/crm-leads/[id]*` and `/admin/crm-follow-up/
  // rules/[id]*` from the section listing, so the tenant must HOLD a lead and a
  // follow-up rule BEFORE the read wave starts. Seeding happens here, in the
  // setup project, through the real API as the owner (the read wave itself may
  // not mutate — see `support/e2e-waves.ts`). CI turns the deployment switches
  // on and sets `E2E_CRM=1`; without it nothing is seeded and the sweep fails
  // loudly rather than skipping.
  if (process.env.E2E_CRM === "1") await seedCrm(page);

  // Three more sections list rows that only a background consumer or the public
  // internet can create (a follow-up task from a domain event, an inbox
  // conversation from a projection, a website submission from the public
  // intake), none of which runs in this smoke job. The sweep still owes each of
  // them a real id, so those rows are written straight to the database, as
  // `support/e2e-restricted-user.ts` does for its user. CI connects as the
  // job's superuser; the rows carry the tenant explicitly.
  if (process.env.E2E_CRM === "1" && process.env.DATABASE_URL) {
    await seedConsumerOwnedRows(tenantId!);
  }

  // Issue #1634. `/admin/social-publishing/[id]` needs a publication to derive
  // its id from. Creating one through the API needs a publisher account, so the
  // row is written directly, like the consumer-owned rows above.
  if (process.env.E2E_SOCIAL_PUBLISHING === "1" && process.env.DATABASE_URL) {
    await seedSocialPublication(tenantId!);
  }
});

/** One inert manual draft waiting for approval: no job, no media, no link. */
async function seedSocialPublication(tenant: string): Promise<void> {
  const sql = new SQL(process.env.DATABASE_URL!);

  try {
    await sql`
      INSERT INTO awcms_social_publications
        (tenant_id, source_kind, trigger_event, state, title, caption,
         content_hash, approval_required)
      VALUES (${tenant}, 'manual', 'manual_editor_action', 'pending_approval',
              'CI seed publication', 'Inert seed caption for the render sweep.',
              repeat('0', 64), true)
    `;
  } finally {
    await sql.close();
  }
}

/**
 * One follow-up task, one inbox conversation, one website submission. Inert
 * placeholders: no contact detail, no credential (the source's token hash is a
 * well-formed value nothing can present).
 */
async function seedConsumerOwnedRows(tenant: string): Promise<void> {
  const sql = new SQL(process.env.DATABASE_URL!);

  try {
    const rules = (await sql`
      SELECT r.id AS rule_id, v.id AS revision_id
      FROM awcms_crm_follow_up_rules r
      JOIN awcms_crm_follow_up_rule_revisions v
        ON v.tenant_id = r.tenant_id AND v.rule_id = r.id
      WHERE r.tenant_id = ${tenant} AND r.code = 'e2e-qualified-callback'
      LIMIT 1
    `) as { rule_id: string; revision_id: string }[];
    const leads = (await sql`
      SELECT id FROM awcms_crm_leads WHERE tenant_id = ${tenant} LIMIT 1
    `) as { id: string }[];

    expect(rules[0], "the seeded follow-up rule is missing").toBeTruthy();
    expect(leads[0], "the seeded lead is missing").toBeTruthy();

    await sql`
      INSERT INTO awcms_crm_follow_up_tasks
        (tenant_id, lead_id, rule_id, rule_revision_id, source_event_id,
         trigger_kind, title, assignee_mode, due_at)
      VALUES (${tenant}, ${leads[0]!.id}, ${rules[0]!.rule_id},
              ${rules[0]!.revision_id}, gen_random_uuid(), 'stage_entered',
              'E2E seed task', 'lead_owner', now() + interval '1 day')
    `;

    await sql`
      INSERT INTO awcms_inbox_conversations
        (tenant_id, source_kind, source_ref, first_inbound_at, last_inbound_at)
      VALUES (${tenant}, 'website', gen_random_uuid(), now(), now())
    `;

    const source = (await sql`
      INSERT INTO awcms_engagement_sources
        (tenant_id, code, name, consent_copy_version, challenge_mode,
         token_hash, token_prefix)
      VALUES (${tenant}, 'e2e-seed', 'E2E seed source', 'v1', 'none',
              ${"h1:" + "0".repeat(64)}, 'e2eSd0')
      RETURNING id
    `) as { id: string }[];

    await sql`
      INSERT INTO awcms_engagement_submissions
        (tenant_id, source_id, event_id, kind, interaction_type, privacy_class,
         occurred_at, origin_host, origin_via, challenge_outcome)
      VALUES (${tenant}, ${source[0]!.id}, 'e2e-seed-event-0001', 'interaction',
              'cta_click', 'anonymous', now(), 'e2e.example.test', 'origin',
              'source_none')
    `;
  } finally {
    await sql.close();
  }
}

type ApiPage = import("@playwright/test").Page;

async function postJson(
  page: ApiPage,
  method: "POST" | "PATCH",
  url: string,
  body: unknown,
  key: string = crypto.randomUUID()
): Promise<{ id?: string }> {
  const response = await page.request.fetch(url, {
    method,
    data: body,
    headers: { "Idempotency-Key": key }
  });
  const text = await response.text();

  expect(
    response.ok(),
    `${method} ${url} -> ${response.status()}: ${text}`
  ).toBe(true);

  return (JSON.parse(text) as { data?: { id?: string } }).data ?? {};
}

/** A neutral example catalog (no product vocabulary), as the API suites use. */
async function seedCrm(page: ApiPage): Promise<void> {
  await postJson(page, "PATCH", "/api/v1/crm-leads/settings", {
    enabled: true
  });
  await postJson(page, "PATCH", "/api/v1/crm-follow-up/settings", {
    enabled: true
  });

  const pipeline = await postJson(page, "POST", "/api/v1/crm-leads/pipelines", {
    code: "e2e-sales",
    name: "E2E sales",
    timeZone: "Asia/Jakarta",
    definition: {
      initialStageKey: "new",
      stages: [
        { key: "new", name: "New", category: "new" },
        { key: "contacted", name: "Contacted", category: "working" },
        { key: "qualified", name: "Qualified", category: "qualified" },
        { key: "won", name: "Won", category: "converted" },
        { key: "lost", name: "Lost", category: "lost" }
      ],
      transitions: [
        { from: "new", to: "contacted" },
        { from: "contacted", to: "qualified" },
        { from: "qualified", to: "won" },
        { from: "new", to: "lost", guards: ["reason_required"] },
        { from: "contacted", to: "lost" }
      ]
    }
  });

  await postJson(page, "POST", "/api/v1/crm-leads/leads", {
    pipelineId: pipeline.id,
    displayName: "E2E seed lead",
    contactPoints: [{ kind: "email", value: "e2e-seed-lead@example.com" }],
    source: { kind: "manual" }
  });

  await postJson(page, "POST", "/api/v1/crm-follow-up/rules", {
    code: "e2e-qualified-callback",
    name: "E2E qualified call-back",
    definition: {
      trigger: { kind: "stage_entered", stageCategory: "qualified" },
      taskTitle: "Call the qualified lead",
      dueAfterMinutes: 60,
      assignee: { mode: "lead_owner" },
      notify: { onAssign: true, onDue: true },
      calendar: {
        timeZone: "Asia/Jakarta",
        workingDays: [1, 2, 3, 4, 5],
        workStartMinute: 540,
        workEndMinute: 1020,
        holidays: []
      }
    }
  });
}
