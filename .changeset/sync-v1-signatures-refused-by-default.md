---
"awcms": major
---

hardening(sync)!: legacy v1 sync signatures are refused by default, and the signature time window is capped at 600 seconds.

**Breaking for deployments with `AWCMS_SYNC_ENABLED=true`.**

- A node that does not send `X-AWCMS-Signature-Version: 2` (with the v2 material `v2:<tenantId>:<nodeCode>:<timestamp>:<body>`) now receives `401`, unless the server sets `SYNC_HMAC_ALLOW_LEGACY=true`.
- Upgrade order: update every node to v2 first, check that they sync, then upgrade the server. If a node cannot be updated in time, set `SYNC_HMAC_ALLOW_LEGACY=true` on the server before upgrading it, and remove it once that node is on v2.
- A `.env` copied from an earlier `.env.example` contains `SYNC_HMAC_ALLOW_LEGACY=true` and keeps accepting v1. Remove that line or set it to `false`.
- `bun run security:readiness` now fails in production when sync is enabled and v1 is allowed.
- `AWCMS_SYNC_MAX_SKEW_SEC` accepts 1 to 600. `config:validate` refuses a larger value; the running server caps it at 600 and reads a non-number as 300.
- Each accepted v1 request is logged as `sync.legacy_signature_accepted` with the node code (at most once per node per hour and process), which shows which nodes are left.
