/**
 * These validators read a time that an API client sends, and refuse a day that
 * does not exist (Issue #2293). `new Date()` alone reads 30 February as 2 March,
 * without an error.
 */
import { expect, test } from "bun:test";

import { validateCreateAdPlacementInput } from "../src/modules/blog-content/domain/ad-placement-policy";
import { validateCreateAdInput } from "../src/modules/blog-content/domain/ad-policy";
import { validateScheduleBlogPostInput } from "../src/modules/blog-content/domain/blog-post-validation";
import { validateCreateHomepageSectionInput } from "../src/modules/blog-content/domain/homepage-section-policy";
import { validateStopSignal } from "../src/modules/crm-follow-up/domain/crm-follow-up-validation";
import { validateRecordContactLink } from "../src/modules/crm-leads/domain/contact-link-evidence";
import { validateMoveLead } from "../src/modules/crm-leads/domain/crm-leads-validation";
import {
  validateCreateFormDraftInput,
  validateUpdateFormDraftInput
} from "../src/modules/form-drafts/domain/form-draft-validation";
import { validateAccrueBody } from "../src/modules/hr-commission/domain/hr-commission-accrual-validation";
import { validateCreateAssignment } from "../src/modules/hr-workforce/domain/hr-shift-validation";
import { validateIssueMachineCredentialInput } from "../src/modules/identity-access/domain/machine-credential";
import { validatePostMovementInput } from "../src/modules/inventory/domain/inventory-validation";
import { validateRedirectInput } from "../src/modules/seo-distribution/domain/redirect-rule";
import { validateSchedule } from "../src/modules/social-publishing/domain/social-publishing-validation";
import { validateSubmissionRequest } from "../src/modules/website-engagement/domain/submission-request";
import { validateCreateDelegationRequestBody } from "../src/modules/workflow-approval/domain/workflow-delegation";

const DAYS_BEFORE = new Date("2026-02-01T00:00:00Z");
const DAYS_AFTER = new Date("2026-03-05T00:00:00Z");
const NO_HOSTS = { tenantHosts: [], allowedHosts: [] };

// February 2099 where the validator wants the future and reads the clock itself.
test.each<[string, string, string, (time: string) => unknown]>([
  [
    "a blog post schedule",
    "scheduledAt",
    "2099-02",
    (scheduledAt) => validateScheduleBlogPostInput({ scheduledAt })
  ],
  [
    "a blog post schedule",
    "unpublishAt",
    "2099-02",
    (unpublishAt) =>
      validateScheduleBlogPostInput({
        scheduledAt: "2099-01-01T00:00:00Z",
        unpublishAt
      })
  ],
  [
    "an ad",
    "startsAt",
    "2026-02",
    (startsAt) => validateCreateAdInput({ startsAt })
  ],
  [
    "an ad placement",
    "startsAt",
    "2026-02",
    (startsAt) => validateCreateAdPlacementInput({ startsAt })
  ],
  [
    "a homepage section",
    "startsAt",
    "2026-02",
    (startsAt) => validateCreateHomepageSectionInput({ startsAt })
  ],
  [
    "a stop signal",
    "occurredAt",
    "2026-02",
    (occurredAt) => validateStopSignal({ occurredAt })
  ],
  [
    "a contact link",
    "occurredAt",
    "2026-02",
    (occurredAt) => validateRecordContactLink({ occurredAt })
  ],
  [
    "a lead's move",
    "occurredAt",
    "2026-02",
    (occurredAt) => validateMoveLead({ occurredAt })
  ],
  [
    "a new form draft",
    "expiresAt",
    "2026-02",
    (expiresAt) => validateCreateFormDraftInput({ expiresAt })
  ],
  [
    "a changed form draft",
    "expiresAt",
    "2026-02",
    (expiresAt) => validateUpdateFormDraftInput({ expiresAt })
  ],
  [
    "a commission accrual",
    "occurredAt",
    "2026-02",
    (occurredAt) => validateAccrueBody({ occurredAt }, DAYS_AFTER)
  ],
  [
    "a shift",
    "startsAt",
    "2026-02",
    (startsAt) => validateCreateAssignment({ startsAt })
  ],
  [
    "a machine credential",
    "expiresAt",
    "2026-02",
    (expiresAt) =>
      validateIssueMachineCredentialInput({ expiresAt }, DAYS_BEFORE)
  ],
  [
    "a stock movement",
    "occurredAt",
    "2026-02",
    (occurredAt) => validatePostMovementInput({ occurredAt })
  ],
  [
    "a redirect",
    "effectiveFrom",
    "2026-02",
    (effectiveFrom) => validateRedirectInput({ effectiveFrom }, NO_HOSTS)
  ],
  [
    "a social post",
    "notBefore",
    "2026-02",
    (notBefore) => validateSchedule({ notBefore }, DAYS_BEFORE)
  ],
  [
    "a website form",
    "occurredAt",
    "2026-02",
    (occurredAt) => validateSubmissionRequest({ occurredAt }, DAYS_AFTER)
  ],
  [
    "a delegation",
    "effectiveFrom",
    "2099-02",
    (effectiveFrom) =>
      validateCreateDelegationRequestBody({ effectiveFrom }, "someone")
  ],
  [
    "a delegation",
    "effectiveTo",
    "2099-02",
    (effectiveTo) =>
      validateCreateDelegationRequestBody({ effectiveTo }, "someone")
  ]
])("%s: %s", (_name, field, month, validate) => {
  const refuses = (day: number) =>
    JSON.stringify(validate(`${month}-${day}T01:00:00Z`)).includes(
      `"field":"${field}"`
    );

  expect(refuses(28)).toBe(false);
  expect(refuses(30)).toBe(true);
});
