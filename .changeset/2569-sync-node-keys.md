---
"awcms": minor
---

Storage and signing primitives for a key per sync node (ADR-0200 slice 1, `sql/1560`). New table `awcms_sync_node_keys` (the web role reads a ciphertext only through `awcms_sync_node_keys_live`, the worker role has nothing), new columns `auth_scheme`, `last_contact_at` and `old_scheme_refused_at` on `awcms_sync_nodes`, a new optional setting `AWCMS_SYNC_NODE_ENCRYPTION_KEYS`, the v3 signing functions, and a `security:readiness` check that pins the rights, the function, the trigger and the owner role. No route changes, no key can be issued yet, and a deployment without the new setting behaves as before. The migration creates the role `awcms_sync_node_key_reader` (no login).
