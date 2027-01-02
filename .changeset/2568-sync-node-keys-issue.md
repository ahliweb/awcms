---
"awcms": minor
---

Sync: an administrator can create a node, issue, list and revoke its keys, and set a node back to the shared secret (ADR-0200 slice 3, Refs #2568). A node that registers itself from now on can be activated only once it has its own key, so a deployment without `AWCMS_SYNC_NODE_ENCRYPTION_KEYS` cannot activate a newly registered node; nodes that exist at the upgrade are not affected. Run the migrations (`1800`, `1801`), then `bun run identity-access:permissions:backfill` to give the three new permissions to existing owner roles.
