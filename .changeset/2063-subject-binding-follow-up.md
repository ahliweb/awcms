---
"awcms": patch
---

docs(adr): record in ADR-0174 the definer admission the subject binding made

ADR-0174 section 1 decided what the social token role can reach, and its
invariant read "nothing through a definer". Issue #2010 narrowed that to
"nothing except a definer that has been reviewed and pinned", because the
subject has to be recorded at activation while `external_subject_id` stays
outside the role's UPDATE grant (`sql/478`: the unclaimed sweep rests on that
column). Until now that admission was written only in the module README, which
is the wrong home for a bound on what a role can do.

The new follow-up section records it where the decision lives, together with
why the owner's grants are pinned and not only the body, why the definer is
bounded to `instagram` alone rather than the six providers of the `sql/482`
policies, what a provider must prove before it joins that list, both named
residuals, and what Issue #2063 still leaves open.

No behaviour changes. One code comment changes: the caller's `NOT_BINDABLE`
branch is practically unreachable because the caller checks `pending` itself,
and it is kept deliberately as a fail-closed net rather than deleted as dead
code -- reaching it means the row changed under the caller, or that the definer
is stricter than the caller knows, and both are reasons to refuse. The comment
also records that a definer RAISE rolls its transaction back and writes no
audit row.
