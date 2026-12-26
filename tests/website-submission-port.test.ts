/**
 * The parts of `website_submission` (Issue #2340, ADR-0155 addendum of 26
 * December 2026) that need no database: one list of reasons in every place that
 * repeats it, the declared capability, the pinned worker rights, and the one
 * normalization that intake and lookup share. The behaviour itself is in
 * `tests/integration/website-submission-port.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  ENGAGEMENT_SUBMISSION_TRIGGERS,
  ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY,
  WORKER_COLUMN_GRANTS
} from "../scripts/security-readiness";
import { websiteSubmissionWithdrawalPort } from "../src/lib/retention/website-submission-withdrawal";
import { withdrawalReasonLabel } from "../src/lib/i18n/labels/website-engagement";
import { listModules } from "../src/modules";
import { CAPABILITY_CONTRACT_VERSIONS } from "../src/modules/_shared/capability-contract-versions";
import { SYSTEM_WITHDRAWAL_REASONS } from "../src/modules/_shared/ports/website-submission-port";
import {
  normalizeSubmissionEmail,
  normalizeSubmissionPhone
} from "../src/modules/website-engagement/domain/contact-normalization";
import { validateWithdraw } from "../src/modules/website-engagement/domain/source-validation";
import { WITHDRAWAL_REASONS } from "../src/modules/website-engagement/domain/website-engagement-constants";

const read = (path: string) => readFileSync(path, "utf8");
const migration = read(
  "sql/1025_awcms_website_engagement_system_withdrawal.sql"
).replace(/^\s*--.*$/gm, "");
const quoted = (reasons: readonly string[]) =>
  reasons.map((reason) => `'${reason}'`).join(", ");
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("the reasons of the system", () => {
  test("are the two the owner chose, apart from a person's", () => {
    expect([...SYSTEM_WITHDRAWAL_REASONS]).toEqual([
      "consent_not_confirmed",
      "erasure_request_executed"
    ]);
    expect(
      SYSTEM_WITHDRAWAL_REASONS.filter((reason) =>
        (WITHDRAWAL_REASONS as readonly string[]).includes(reason)
      )
    ).toEqual([]);
  });

  test("a person's request with one of them is refused", () => {
    for (const reason of SYSTEM_WITHDRAWAL_REASONS) {
      expect(validateWithdraw({ reason }).valid).toBe(false);
    }

    for (const reason of WITHDRAWAL_REASONS) {
      expect(validateWithdraw({ reason }).valid).toBe(true);
    }
  });

  test("the migration, the event contract and the response say the same list", () => {
    const all = [...WITHDRAWAL_REASONS, ...SYSTEM_WITHDRAWAL_REASONS];

    expect(flat(migration)).toContain(
      `withdrawal_reason IN ( ${quoted(all)} )`
    );
    expect(
      flat(migration).split(`IN (${quoted(SYSTEM_WITHDRAWAL_REASONS)})`)
    ).toHaveLength(3);

    type Yaml = { components: { schemas: Record<string, any> }; paths: any };
    const events = Bun.YAML.parse(
      read("asyncapi/awcms-domain-events.asyncapi.yaml")
    ) as Yaml;
    const api = Bun.YAML.parse(
      read("openapi/modules/website-engagement.openapi.yaml")
    ) as Yaml;

    expect(
      events.components.schemas.WebsiteEngagementSubmissionWithdrawn.properties
        .reason.enum
    ).toEqual(all);
    expect(
      api.components.schemas.WebsiteEngagementSubmission.properties
        .withdrawalReason.enum
    ).toEqual([...all, null]);
    // The REQUEST of a person stays as it was.
    expect(
      api.paths["/api/v1/website-engagement/submissions/{id}/withdraw"].post
        .requestBody.content["application/json"].schema.properties.reason.enum
    ).toEqual([...WITHDRAWAL_REASONS]);
  });

  test("the screen names each of them, and offers only a person's", () => {
    for (const reason of SYSTEM_WITHDRAWAL_REASONS) {
      expect(
        withdrawalReasonLabel(((s: string) => s) as never, reason)
      ).not.toBe(reason);
    }

    expect(read("src/pages/admin/website-engagement/[id].astro")).not.toContain(
      "SYSTEM_WITHDRAWAL_REASONS"
    );
  });
});

describe("the capability", () => {
  test("is provided by website_engagement at 1.0.0, and nothing here consumes it yet", () => {
    expect(CAPABILITY_CONTRACT_VERSIONS.website_submission).toBe("1.0.0");
    expect(
      listModules()
        .filter((module) =>
          module.capabilities?.provides?.includes("website_submission")
        )
        .map((module) => module.key)
    ).toEqual(["website_engagement"]);
    expect(
      listModules().filter((module) =>
        module.capabilities?.consumes?.some(
          (entry) => entry.capability === "website_submission"
        )
      )
    ).toEqual([]);
  });

  test("the withdrawal adapter reads no key, so a job needs no new variable", () => {
    const adapter = read(
      "src/modules/website-engagement/application/website-submission-withdrawal-port-adapter.ts"
    );

    expect(adapter).not.toMatch(
      /engagement-config|field-encryption|process\.env/
    );
  });
});

describe("where the ports are built", () => {
  // The person who writes a caller cannot forget the legal hold or pass a guard
  // that always says no: the factories are out of reach, the two helpers bind the
  // real guard and the real module list.
  const HELPERS: Record<string, string> = {
    createWebsiteSubmissionWithdrawalPort:
      "src/lib/retention/website-submission-withdrawal.ts",
    createWebsiteSubmissionLookupPort:
      "src/lib/retention/website-submission-lookup.ts"
  };

  test("only the two helpers and tests name a factory or its file", () => {
    const sources = ["src", "scripts"].flatMap((root) =>
      [...new Bun.Glob("**/*.{ts,tsx,mts,js,mjs,astro}").scanSync(root)].map(
        (path) => `${root}/${path}`
      )
    );

    expect(sources.length).toBeGreaterThan(1000);

    for (const [factory, helper] of Object.entries(HELPERS)) {
      const file =
        factory === "createWebsiteSubmissionWithdrawalPort"
          ? "website-submission-withdrawal-port-adapter"
          : "website-submission-lookup-port-adapter";

      expect(
        sources
          .filter((path) => !path.endsWith(`${file}.ts`))
          .filter((path) => {
            const text = read(path);

            return (
              text.includes(factory) ||
              new RegExp(`(from|import)\\s*\\(?\\s*["'][^"']*${file}`).test(
                text
              )
            );
          }),
        factory
      ).toEqual([helper]);
    }
  });

  test("the withdrawal helper binds the real guard and offers no way to pass another", () => {
    const helper = read(HELPERS.createWebsiteSubmissionWithdrawalPort!);

    expect(helper).toContain("legalHoldGuard: legalHoldGuardPortAdapter");
    expect(websiteSubmissionWithdrawalPort.length).toBe(0);
    expect(helper.match(/^export /gm)).toHaveLength(1);
    // A job that withdraws must not reach the key rings.
    expect(helper).not.toContain("website-submission-lookup");
  });
});

describe("the worker's rights", () => {
  test("the pinned grants and policy are the ones the migration makes", () => {
    const submissions = WORKER_COLUMN_GRANTS.awcms_engagement_submissions!;

    expect(submissions).toEqual({
      SELECT: [
        "id",
        "tenant_id",
        "received_at",
        "status",
        "source_id",
        "privacy_class"
      ],
      UPDATE: [
        "contact_encrypted",
        "email_hash",
        "phone_hash",
        "email_masked",
        "phone_masked",
        "status",
        "withdrawn_at",
        "withdrawal_reason"
      ]
    });
    expect(WORKER_COLUMN_GRANTS.awcms_engagement_sources).toEqual({
      SELECT: ["id", "tenant_id", "code"]
    });
    expect(flat(migration)).toContain(
      `GRANT UPDATE ( ${submissions.UPDATE!.join(", ")} ) ON awcms_engagement_submissions TO awcms_worker;`
    );
    expect(migration.match(/\bGRANT\b/g)).toHaveLength(3);
    expect(ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY).toMatchObject({
      table: "awcms_engagement_submissions",
      role: "awcms_worker",
      command: "w"
    });
  });

  test("the policy and the evidence guard both demand five empty columns, and both are pinned", () => {
    const contact = [
      "contact_encrypted",
      "email_hash",
      "phone_hash",
      "email_masked",
      "phone_masked"
    ];
    const policy = flat(migration.slice(migration.indexOf("CREATE POLICY")));

    for (const column of contact) {
      expect(policy).toContain(`AND ${column} IS NULL`);
      expect(
        ENGAGEMENT_SUBMISSION_WORKER_WITHDRAWAL_POLICY.withCheck
      ).toContain(`(${column} IS NULL)`);
    }

    const [guard, ...others] = ENGAGEMENT_SUBMISSION_TRIGGERS;

    expect(others).toEqual([]);
    expect(guard).toMatchObject({
      table: "awcms_engagement_submissions",
      trigger: "awcms_engagement_submissions_evidence_guard",
      events: "update"
    });

    // The worker's branch comes before the first look at the old row.
    const worker = guard!.body.indexOf("'awcms_worker'");

    expect(worker).toBeGreaterThan(0);
    expect(worker).toBeLessThan(guard!.body.indexOf("OLD."));

    for (const column of contact) {
      expect(guard!.body.slice(0, guard!.body.indexOf("OLD."))).toContain(
        `NEW.${column} IS NOT NULL`
      );
    }
  });
});

describe("one normalization for intake and lookup", () => {
  test("an address: NFC, trimmed, lower case", () => {
    expect(normalizeSubmissionEmail("  Jose\u0301@Example.COM ")).toEqual({
      value: "jos\u00e9@example.com",
      valid: true
    });

    for (const raw of ["", "sari", "a@b", "a b@example.com", "a@@b.co"]) {
      expect(normalizeSubmissionEmail(raw).valid, raw).toBe(false);
    }
  });

  test("a number: digits and a leading plus; nothing is converted", () => {
    expect(normalizeSubmissionPhone(" +62 812-0000 (2340) ")).toEqual({
      value: "+6281200002340",
      valid: true
    });
    expect(normalizeSubmissionPhone("0812.0000.2340").value).toBe(
      "081200002340"
    );

    for (const raw of [
      "",
      "12345",
      "0812+0000",
      "1".repeat(17),
      "++628120000"
    ]) {
      expect(normalizeSubmissionPhone(raw).valid, raw).toBe(false);
    }
  });

  test("intake has no second copy of either", () => {
    const intake = read(
      "src/modules/website-engagement/domain/submission-request.ts"
    );

    expect(intake).not.toContain("normalizeIdentifierValue");
    expect(intake).not.toContain("EMAIL_SHAPE");
  });
});
