---
"awcms": minor
---

The staff inbox now shows the conversations of a source another module declares (Issue #2322, ADR-0206 `Proposed`): the four neutral events are projected and rebuilt without any message content, a staff reply ends the wait, and consent changes and erasure reach every conversation of the contact. `sql/1360` grants the projector `contact_ref` and the response stamps behind a guard trigger. A source may name a channel account only of a provider it lists in `channelProviders` (module contract 4.40.0).
