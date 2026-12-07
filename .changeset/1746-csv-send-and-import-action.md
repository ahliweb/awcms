---
"awcms": minor
---

feat(admin-ui, identity_access): a `text/csv` sibling of `sendJsonRequest` and an `import` access action (Issue #1746). `sendTextRequest` in `src/lib/ui/admin-form-client.ts` sends a text body verbatim with `Content-Type: text/csv`, through the same single fetch and success-envelope check as `sendJsonRequest`; `public/js/blog-preview-overlay.js` is regenerated. `AccessAction` gains `import`, classified high-risk beside `export` (action-time SoD check, privileged for the tenant MFA policy, never in the machine-credential write ceiling). No permission with this action is seeded, no migration, no API change.
