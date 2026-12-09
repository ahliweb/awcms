---
"awcms": patch
---

test(omes_control): the stale/future timestamp refusal test now uses +/-330 s instead of +/-301 s, so a slow run cannot flake on the 1 s margin over the 300 s window (Issue #1925). In-window acceptance is asserted at -290 s and +290 s. No production code or window change.
