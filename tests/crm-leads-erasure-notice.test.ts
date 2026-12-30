/**
 * The structural half of the lead erasure notice (Issue #2378, `sql/1080`).
 * Pure: no database. The behavioural half is
 * `tests/integration/crm-leads-erasure-notice.integration.test.ts`.
 *
 * Each assertion names the mutation it answers:
 *   - import the adapter that decrypts anywhere unreviewed   -> "importers" fails;
 *   - give a job the key without adding its file here        -> "the key" fails;
 *   - build the adapter with the lookup ring too             -> "one ring" fails;
 *   - add a condition, a window or an action to the sweep's
 *     due function and not to the notice, or the reverse     -> "the sweep's own condition" fails.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { JOB_SCOPED } from "../scripts/jobs-env-allowlist";
import {
  CRM_LEAD_ERASURE_NOTICE_FUNCTION,
  CRM_LEAD_IDENTITY_ERASED_FUNCTION,
  CRM_LEAD_NOTICE_READER_FLOOR_POLICIES
} from "../scripts/lib/crm-lead-erasure-notice-readiness";
import { stripComments } from "../scripts/lib/source-text";
import { CRM_LEAD_RETENTION_FUNCTIONS } from "../scripts/security-readiness";

const ADAPTER =
  "src/modules/crm-leads/application/crm-lead-erasure-notice-adapter.ts";
const NAME = "crm-lead-erasure-notice-adapter";
const source = (path: string) => stripComments(readFileSync(path, "utf8"));

/**
 * The files that may build the adapter. Empty now: AWCMS itself tells nobody. A
 * product adds the ONE job that sends its notices, by a reviewed change, and in
 * the same change adds that job to `CRM_LEADS_ENCRYPTION_KEYS` in
 * `scripts/jobs-env-allowlist.ts` (owner decision of 27 December 2026).
 */
const NOTICE_ADAPTER_IMPORTERS: readonly string[] = [];

describe("the adapter that decrypts for a job", () => {
  test("importers are a reviewed list, of one job at most", () => {
    const importers: string[] = [];

    for (const root of ["src", "scripts"]) {
      for (const file of new Bun.Glob("**/*.{ts,tsx,mjs,astro}").scanSync(
        root
      )) {
        const path = `${root}/${file}`;

        if (path === ADAPTER) continue;
        // Comments are stripped only where the name occurs: that is the slow part.
        if (
          readFileSync(path, "utf8").includes(NAME) &&
          source(path).includes(NAME)
        ) {
          importers.push(path);
        }
      }
    }

    expect(importers.sort()).toEqual([...NOTICE_ADAPTER_IMPORTERS].sort());
    expect(NOTICE_ADAPTER_IMPORTERS.length).toBeLessThanOrEqual(1);
    // It reads every source file, which takes long on a busy machine.
  }, 60_000);

  test("the key goes to the rekey job, and to one notice job only when that job is in the list above", () => {
    const jobs = JOB_SCOPED.find(
      ({ name }) => name === "CRM_LEADS_ENCRYPTION_KEYS"
    )!.jobs.map(({ target }) => target);

    expect(jobs).toContain("crm-leads:contacts:rekey");
    expect(jobs).toHaveLength(1 + NOTICE_ADAPTER_IMPORTERS.length);
  });

  test("one ring: it asks for the encryption keys and not for the lookup keys", () => {
    const adapter = source(ADAPTER);

    expect(adapter).toContain("resolveCrmLeadsEncryptionRingUnchecked()");
    expect(adapter).not.toMatch(/resolveCrmLeadsRings|HashRing|process\.env/);
    // The rest of the port stays without a key.
    expect(adapter).toContain("...createCrmLeadPortAdapter()");
  });
});

describe("the sweep's own condition, 7 days ahead", () => {
  const sweep = CRM_LEAD_RETENTION_FUNCTIONS.find(({ signature }) =>
    signature.startsWith("awcms_crm_lead_retention_due(")
  )!.body;
  const notice = CRM_LEAD_ERASURE_NOTICE_FUNCTION.body;
  const between = (text: string, from: string, to: string, start = 0) => {
    const begin = text.indexOf(from, start);
    const end = text.indexOf(to, begin);

    expect({ from, to, found: begin >= 0 && end > begin }).toEqual({
      from,
      to,
      found: true
    });

    return text.slice(begin, end).trim();
  };
  const actions = (text: string) =>
    [...text.matchAll(/SELECT (?:l\.id, )?'([a-z_]+)'::text/g)].map(
      (match) => match[1]!
    );

  test("the sweep has four actions, and every one but the erasure of free text is announced", () => {
    expect(actions(sweep)).toEqual([
      "anonymize",
      "anonymize_merged",
      "erase_text",
      "erase_identity"
    ]);
    expect([...new Set(actions(notice))]).toEqual([
      "anonymize",
      "anonymize_merged",
      "erase_identity"
    ]);
  });

  test("each branch has the sweep's WHERE, word for word, with each comparison turned round to the due date", () => {
    for (const action of ["anonymize", "anonymize_merged", "erase_identity"]) {
      const wanted = between(
        sweep,
        "WHERE l.tenant_id",
        "ORDER BY",
        sweep.indexOf(`'${action}'::text`)
      ).replaceAll(
        /([\w.]+) <= now\(\) - (make_interval\([^()]*\)|interval '[^']*')/g,
        "$1 AT TIME ZONE INTERVAL '0' + $2 <= v_ahead"
      );
      const start = notice.indexOf(`'${action}'::text`);
      const [got, second] =
        action === "erase_identity"
          ? between(notice, "WHERE l.tenant_id", "), page AS", start).split(
              / UNION ALL SELECT .*? (?=WHERE l\.tenant_id)/
            )
          : [
              between(notice, "WHERE l.tenant_id", "UNION ALL", start)
                // The bounds for the index are the notice's own.
                .replace(
                  / AND l\.stage_entered_at BETWEEN v_(open|closed)_from AND v_\1_to/g,
                  ""
                )
            ];

      expect(wanted).toContain("v_ahead");
      expect(wanted).not.toContain("now()");

      if (action !== "erase_identity") {
        expect({ action, got }).toEqual({ action, got: wanted });
        continue;
      }

      // "A name or a contact point" is two branches here, for the plan.
      const [common, contact] = wanted
        .replace(/ \)$/, "")
        .split(" AND ( l.display_name IS NOT NULL OR ");

      expect(contact).toStartWith("EXISTS (");
      expect(got).toBe(`${common} AND l.display_name IS NOT NULL`);
      expect(second).toBe(
        `${common} AND l.display_name IS NULL AND ${contact}`
      );
    }

    expect(notice).toContain(
      "v_ahead constant timestamp := now() AT TIME ZONE INTERVAL '0' + interval '7 days';"
    );
    // The one use of the clock.
    expect(notice.match(/now\(\)/g)).toHaveLength(1);
  });

  test("the windows, their limits and the legal hold are read the same way", () => {
    for (const [from, to] of [
      ["SELECT s.retention_unconverted_months", "RETURN QUERY"],
      ["IF EXISTS ( SELECT 1 FROM awcms_data_lifecycle_legal_holds", "RETURN;"]
    ] as const) {
      const strip = (text: string) => text.replace(/ -- .*$/, "");

      expect(
        strip(between(notice, from, to === "RETURN QUERY" ? "v_from := " : to))
      ).toBe(strip(between(sweep, from, to)));
    }
  });

  test("the floor of the leads names every clock with the 7 days, and the floor of the contacts rests on it", () => {
    const [leads, contacts] = CRM_LEAD_NOTICE_READER_FLOOR_POLICIES.map(
      ({ expression }) => expression
    );

    expect(leads!.match(/now\(\)/g)).toHaveLength(7);
    expect(
      leads!.match(
        / <= \(\(now\(\) AT TIME ZONE '00:00:00'::interval\) \+ '7 days'::interval\)/g
      )
    ).toHaveLength(7);
    // The NAME 'UTC' depends on the session's zone since PostgreSQL 18.
    expect(leads!.match(/AT TIME ZONE '00:00:00'::interval/g)).toHaveLength(14);
    expect(leads! + notice).not.toContain("'UTC'");
    expect(leads).toContain("awcms_data_lifecycle_legal_holds");
    expect(contacts).toContain("FROM awcms_crm_leads l");
  });
});

// sql/1311 replaced the body of the first function; its grants stay in sql/1080.
for (const [file, bodyFile, pin] of [
  [
    "sql/1080_awcms_crm_leads_erasure_notice_due.sql",
    "sql/1311_awcms_lead_retention_waits_for_a_processing_restriction.sql",
    CRM_LEAD_ERASURE_NOTICE_FUNCTION
  ],
  [
    "sql/1081_awcms_crm_leads_identity_erased.sql",
    "sql/1081_awcms_crm_leads_identity_erased.sql",
    CRM_LEAD_IDENTITY_ERASED_FUNCTION
  ]
] as const) {
  test(`${file} holds the pinned function, and grants it to the background role alone`, () => {
    const migration = readFileSync(file, "utf8");
    const flat = (text: string) => text.replace(/\s+/g, " ").trim();
    const executors = [
      ...migration.matchAll(/GRANT EXECUTE ON FUNCTION[^;]*TO ([^;]+);/g)
    ].map((match) => match[1]!.trim());

    expect(flat(readFileSync(bodyFile, "utf8"))).toContain(flat(pin.body));
    expect(executors).toEqual(["awcms_worker"]);
    // The owner role reads. No other verb is granted anywhere in the file.
    for (const text of [migration, readFileSync(bodyFile, "utf8")]) {
      expect(text.match(/^GRANT (?!SELECT|USAGE|EXECUTE)/gm)).toBeNull();
    }
  });
}
