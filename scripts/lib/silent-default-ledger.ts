/**
 * Request fields whose wrong value is replaced by a default today (Issue #2396).
 * `bun run api:silent-defaults:check` compares this list with the tree.
 *
 * A client that sends `"sortOrder": "first"` to one of these routes is not told:
 * the default is used, or the value is stored as it was sent.
 * `docs/input-validation-and-sanitization.md` asks for a refusal: 400, with the
 * field named. Each module gets there in its own change.
 *
 * **The list may only SHRINK.** A field that is not listed fails the gate, and so
 * does a line whose field is refused by now: take the line out with the fix. Do
 * not add a line to get a new route through. Refuse the wrong value instead.
 *
 * `tests/silent-default-check.test.ts` holds the length of each list in this file,
 * so a longer list fails. A line that is swapped for another does not change the
 * length: only a review sees that.
 *
 * `items[].name` is a field of every element, and `*` is a key of any name.
 */
export const SILENT_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  "POST /api/v1/access/evaluate": ["resourceType"],
  "POST /api/v1/analytics/collect": ["referrer"],
  "POST /api/v1/auth/invitations/{token}/accept": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/auth/login": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/auth/mfa/step-up": ["code", "recoveryCode"],
  "POST /api/v1/auth/mfa/totp/verify": ["code", "recoveryCode"],
  "POST /api/v1/auth/password/forgot": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/auth/password/reset": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/auth/register": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/blog/menus": ["items[].sortOrder"],
  "PATCH /api/v1/blog/menus/{id}": ["items[].sortOrder"],
  "POST /api/v1/blog/pages": [
    "contentJson.blocks",
    "contentJson.blocks[]",
    "contentJson.blocks[].items",
    "contentJson.blocks[].items[]",
    "contentJson.blocks[].items[].mediaType",
    "contentJson.blocks[].items[].url",
    "contentJson.blocks[].type"
  ],
  "PATCH /api/v1/blog/pages/{id}": [
    "contentJson.blocks",
    "contentJson.blocks[]",
    "contentJson.blocks[].items",
    "contentJson.blocks[].items[]",
    "contentJson.blocks[].items[].mediaType",
    "contentJson.blocks[].items[].url",
    "contentJson.blocks[].type"
  ],
  "POST /api/v1/blog/posts": [
    "contentJson.blocks",
    "contentJson.blocks[]",
    "contentJson.blocks[].items",
    "contentJson.blocks[].items[]",
    "contentJson.blocks[].items[].mediaType",
    "contentJson.blocks[].items[].url",
    "contentJson.blocks[].type"
  ],
  "PATCH /api/v1/blog/posts/{id}": [
    "contentJson.blocks",
    "contentJson.blocks[]",
    "contentJson.blocks[].items",
    "contentJson.blocks[].items[]",
    "contentJson.blocks[].items[].mediaType",
    "contentJson.blocks[].items[].url",
    "contentJson.blocks[].type"
  ],
  "POST /api/v1/blog/templates": ["isActive"],
  "POST /api/v1/blog/widgets": ["bodyText", "isActive"],
  "POST /api/v1/comments": [
    "*",
    "authorDisplayName",
    "authorEmail",
    "body",
    "challengeAnswer",
    "challengeId",
    "challengeToken",
    "locale",
    "parentId",
    "resourceType",
    "subscribeToReplies",
    "timingToken"
  ],
  "POST /api/v1/comments/admin/bulk-moderate": ["reasonCode"],
  "POST /api/v1/comments/admin/{id}/archive": ["note"],
  "POST /api/v1/comments/admin/{id}/delete": ["note"],
  "POST /api/v1/comments/admin/{id}/moderate": ["note", "reasonCode"],
  "POST /api/v1/comments/admin/{id}/restore": ["note"],
  "POST /api/v1/comments/{id}/replies": [
    "authorDisplayName",
    "authorEmail",
    "body",
    "timingToken"
  ],
  "POST /api/v1/comments/{id}/report": ["detail", "reason"],
  "POST /api/v1/data-lifecycle/dry-run": ["retentionDaysOverride"],
  "POST /api/v1/email/templates/{id}/preview": ["locale", "variables"],
  "DELETE /api/v1/form-drafts/{id}": ["reason"],
  "POST /api/v1/identity/business-scope/exceptions/{id}/approve": [
    "decisionReason"
  ],
  "POST /api/v1/identity/business-scope/exceptions/{id}/reject": [
    "decisionReason"
  ],
  "POST /api/v1/media/objects/{id}/download-url": ["ttlSeconds"],
  "POST /api/v1/news-portal/ad-placements": ["isActive"],
  "POST /api/v1/news-portal/homepage-sections": ["isEnabled"],
  "POST /api/v1/newsletter/subscribe": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "PUT /api/v1/omes/repository-progress/config": ["useToken"],
  "POST /api/v1/profiles/{id}/identifiers": ["isPrimary"],
  "POST /api/v1/push/subscriptions": ["keys", "keys.auth", "keys.p256dh"],
  "POST /api/v1/reports/exports": ["filter"],
  "PUT /api/v1/seo/config": [
    "defaultMetaDescription",
    "defaultSocialMediaId",
    "feedDescription",
    "feedLogoMediaId",
    "feedTitle",
    "organizationLogoMediaId",
    "organizationName",
    "siteName",
    "twitterSiteHandle"
  ],
  "POST /api/v1/seo/redirects": [
    "domainScopeHost",
    "localeScope",
    "preserveQuery",
    "reason"
  ],
  "POST /api/v1/seo/redirects/capture-url-change": [
    "domainScopeHost",
    "localeScope",
    "policy",
    "reason"
  ],
  "POST /api/v1/seo/redirects/validate": [
    "domainScopeHost",
    "localeScope",
    "preserveQuery",
    "reason"
  ],
  "PUT /api/v1/seo/redirects/{id}": [
    "domainScopeHost",
    "localeScope",
    "preserveQuery",
    "reason"
  ],
  "POST /api/v1/setup/initialize": [
    "*",
    "challengeAnswer",
    "challengeId",
    "challengeToken"
  ],
  "POST /api/v1/sync/pull": ["limit"],
  "PUT /api/v1/tenant/navigation/sidebar": [
    "items[].entryKey",
    "items[].hidden",
    "items[].labelOverride",
    "items[].position",
    "items[].typeKey",
    "types[].hidden",
    "types[].labelOverride",
    "types[].position"
  ],
  "POST /api/v1/theming/preview": ["ttlMinutes"],
  "POST /api/v1/workflows/definitions": ["factsSchema[].description"],
  "DELETE /api/v1/workflows/definitions/{id}": ["reason"],
  "PUT /api/v1/workflows/definitions/{id}": ["factsSchema[].description"],
  "POST /api/v1/workflows/definitions/{id}/validate": [
    "factsSchema[].description"
  ],
  "POST /api/v1/workflows/delegations/{id}/revoke": ["reason"]
};

/** Fields the scan reports, for which nothing is replaced. Checked by hand. */
export const NOT_REPLACED: readonly {
  routes: readonly string[];
  fields: readonly string[];
  why: string;
}[] = [
  {
    routes: [
      "POST /api/v1/access/policies",
      "PUT /api/v1/access/policies/{id}"
    ],
    fields: ["conditions.allOf"],
    why: "Refused with 400. The validator reads the key by a computed name, which the scan cannot follow."
  },
  {
    routes: ["POST /api/v1/auth/preferences/locale"],
    fields: ["locale"],
    why: "Refused with 400 UNSUPPORTED_LOCALE. The route turns the value into text first."
  },
  {
    routes: ["POST /api/v1/form-drafts", "PATCH /api/v1/form-drafts/{id}"],
    fields: ["payload.*"],
    why: "A draft holds whatever the form holds. The value is stored as it was sent."
  },
  {
    routes: ["POST /api/v1/comments", "POST /api/v1/comments/{id}/replies"],
    fields: ["website"],
    why: "A value of any type counts as filled. The answer is the same in every case."
  },
  {
    routes: ["POST /api/v1/website-engagement/submissions"],
    fields: ["honeypot"],
    why: "A value of any type counts as filled. The answer is the same in every case."
  },
  {
    routes: ["POST /api/v1/access/evaluate"],
    fields: [
      "resourceAttributes.amount",
      "resourceAttributes.businessScopeId",
      "resourceAttributes.ownerTenantUserId",
      "resourceAttributes.requiredScopeId",
      "resourceAttributes.requiredScopeRelations",
      "resourceAttributes.requiredScopeRelations[]",
      "resourceAttributes.requiredScopeType",
      "resourceAttributes.status",
      "resourceAttributes.tenantId"
    ],
    why: "Facts of any name and type. A question about a fact of the wrong type is answered as a real request with it would be: the fact is absent."
  },
  {
    routes: ["POST /api/v1/access/policies/simulate"],
    fields: [
      "request.resourceAttributes.amount",
      "request.resourceAttributes.businessScopeId",
      "request.resourceAttributes.ownerTenantUserId",
      "request.resourceAttributes.requiredScopeId",
      "request.resourceAttributes.requiredScopeRelations",
      "request.resourceAttributes.requiredScopeRelations[]",
      "request.resourceAttributes.requiredScopeType",
      "request.resourceAttributes.status",
      "request.resourceAttributes.tenantId"
    ],
    why: "The same facts, in a simulation."
  }
];

/**
 * Routes that read a body the scan cannot follow, and what checks it instead.
 * A new one fails the gate, because nobody would look at its fields.
 */
export const NOT_FOLLOWED: Readonly<Record<string, string>> = {
  "POST /api/v1/omes/worker/ai-privacy-posture":
    "The posture is checked against its JSON schema, and the envelope by its signature.",
  "POST /api/v1/omes/worker/enroll":
    "The whole body is checked against its JSON schema.",
  "POST /api/v1/omes/worker/heartbeat":
    "The whole body is checked against its JSON schema.",
  "POST /api/v1/omes/worker/hermes-orchestration-event":
    "The event is checked against its JSON schema, and the envelope by its signature.",
  "POST /api/v1/omes/worker/hermes-orchestration-tree":
    "The tree is checked against its JSON schema, and the envelope by its signature.",
  "POST /api/v1/omes/worker/poll":
    "The whole body is checked against its JSON schema.",
  "POST /api/v1/omes/worker/result":
    "The whole body is checked against its JSON schema."
};
