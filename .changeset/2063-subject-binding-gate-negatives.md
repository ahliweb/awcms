---
"awcms": patch
---

test(channel_accounts): prove the subject-binding readiness gate can go RED

The pins of Issue #2010 say what the one definer `awcms_social_token` may
execute must look like, and the sweep beside them says nothing else may be
reachable. Both were asserted only in the direction that passes: the gate is
green on the real schema. A gate that cannot go red proves nothing, and this is
the half that was missing.

Four cases break one clause each against the real database and put it back in
the existing `readinessAround` helper's `finally`: a second SECURITY DEFINER
function the token role may execute, a widened executor list on the reviewed
definer, a drifted owner (the body runs with the owner's privileges, so the
owner is the boundary), and a drifted body. Each asserts the gate FAILS, names
the offending function in its evidence, and passes again once restored. The body
case puts the original back from `sql/999` itself rather than a retyped copy.

A fifth case covers the claim PR #2060 made about the unclaimed sweep: binding a
subject changes nothing there, because the sweep rests on "no account points at
this connection". That was true in the code and asserted nowhere -- every sweep
case used a NULL subject or a provider the binder does not touch, so the one
case the claim is about had no test. A bound Instagram connection that nobody
claims is now shown to sweep, and to keep its subject when it does.

Tests only; no behaviour changes.
