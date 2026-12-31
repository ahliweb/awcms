---
"awcms": patch
---

`omnichannel_inbox`: a conversation of another module's source keeps the key of that module (`source_module`, `sql/1371`), and the SLA job applies consent changes and erasures only of that module, also after the interaction has left the event log. An erasure now closes a conversation even when a newer consent change was applied first (Refs #2322).
