---
"awcms": minor
---

Sync: an administrator can create a node, issue, list and revoke its keys, and set a node back to the shared secret (ADR-0200 slice 3, Refs #2568). A node that registers itself from now on can be activated only once it has its own key, and activating it moves it to `node-v2`, so it no longer accepts the shared secret; nodes that exist at the upgrade are not affected. To activate a newly registered node a deployment needs all of: a key ring (`AWCMS_SYNC_NODE_ENCRYPTION_KEYS`), `AUTH_MFA_ENABLED=true`, an enrolled MFA factor for the person who issues the key, and the new permissions. Run the migrations (`1910`, `1911`), then `bun run identity-access:permissions:backfill` to give the three new permissions to existing owner roles.
