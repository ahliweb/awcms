/**
 * Issue #1829 (follow-up of audit F-3 of #1775): the crm_leads,
 * website_engagement and identifier-protection rings refuse key material shared
 * with ANY secret rule, derived from `secret: true` like the email ring, instead
 * of a hand-kept list that missed `IDEMPOTENCY_HMAC_SECRET`,
 * `AWCMS_SYNC_HMAC_SECRET`, `COMMENTS_TIMING_SECRET` and every later secret.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  crmLeadsForeignKeyVariables,
  crmLeadsKeyProblems,
  identifierProtectionKeyProblems,
  secretForeignKeyVariables,
  websiteEngagementForeignKeyVariables,
  websiteEngagementKeyProblems
} from "../scripts/validate-env";

const newKey = () => randomBytes(32).toString("base64");

/** The secrets the hand-kept lists did NOT carry. */
const MISSED = [
  "IDEMPOTENCY_HMAC_SECRET",
  "AWCMS_SYNC_HMAC_SECRET",
  "COMMENTS_TIMING_SECRET"
];

describe("derived foreign-secret lists (Issue #1829)", () => {
  test("every list carries the secrets the hand-kept lists missed, and not its own ring", () => {
    for (const name of MISSED) {
      expect(crmLeadsForeignKeyVariables()).toContain(name);
      expect(websiteEngagementForeignKeyVariables()).toContain(name);
    }

    expect(crmLeadsForeignKeyVariables()).not.toContain("CRM_LEADS_HASH_KEYS");
    expect(websiteEngagementForeignKeyVariables()).not.toContain(
      "WEBSITE_ENGAGEMENT_HASH_KEYS"
    );
    expect(secretForeignKeyVariables([])).toContain("CRM_LEADS_HASH_KEYS");
  });

  test("crm_leads refuses a key shared with a secret the old list missed", () => {
    for (const name of MISSED) {
      const shared = newKey();
      const problems = crmLeadsKeyProblems({
        CRM_LEADS_ENCRYPTION_KEYS: `k1:${shared}`,
        CRM_LEADS_HASH_KEYS: `h1:${newKey()}`,
        [name]: shared
      });

      expect(
        problems.some((p) => p.includes(name)),
        `${name} shares the crm_leads key and nothing noticed`
      ).toBe(true);
      expect(problems.join(" ")).not.toContain(shared);
    }
  });

  test("website_engagement refuses a key shared with a secret the old list missed", () => {
    for (const name of MISSED) {
      const shared = newKey();
      const problems = websiteEngagementKeyProblems({
        WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS: `k1:${newKey()}`,
        WEBSITE_ENGAGEMENT_HASH_KEYS: `h1:${shared}`,
        [name]: shared
      });

      expect(
        problems.some((p) => p.includes(name)),
        `${name} shares the website_engagement key and nothing noticed`
      ).toBe(true);
      expect(problems.join(" ")).not.toContain(shared);
    }
  });

  test("an identifier-protection ring refuses a key shared with a secret the old list missed", () => {
    for (const name of MISSED) {
      const shared = newKey();
      const problems = identifierProtectionKeyProblems({
        PROFILE_IDENTIFIER_ENCRYPTION_KEYS: `k1:${shared}`,
        PROFILE_IDENTIFIER_HASH_KEYS: `h1:${newKey()}`,
        [name]: shared
      });

      expect(
        problems.some((p) => p.includes(name)),
        `${name} shares the profile ring key and nothing noticed`
      ).toBe(true);
      expect(problems.join(" ")).not.toContain(shared);
    }
  });

  test("distinct material is accepted", () => {
    expect(
      crmLeadsKeyProblems({
        CRM_LEADS_ENCRYPTION_KEYS: `k1:${newKey()}`,
        CRM_LEADS_HASH_KEYS: `h1:${newKey()}`,
        IDEMPOTENCY_HMAC_SECRET: newKey()
      })
    ).toEqual([]);
  });
});
