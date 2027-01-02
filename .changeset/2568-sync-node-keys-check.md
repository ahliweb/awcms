---
"awcms": minor
---

Sync: the five node routes now share one check that also accepts a node's own key (signature versions 2 and 3), refuses a replayed version 3 nonce and never lets a node move back down to a weaker scheme (ADR-0200 slice 2, Refs #2568). Migration `1640` adds the nonce table. A tenant has at most 50 waiting nodes. No key can be issued yet, so existing nodes keep working with the shared secret.
