---
"awcms": patch
---

security(readiness): `pinTriggerFunction` now also pins the trigger FUNCTION's attributes (Issue #1768). A pinned trigger function must be SECURITY INVOKER (`ALTER FUNCTION ... SECURITY DEFINER` made `current_user` the owner, so a guard keyed on `current_user` returned early while the pin stayed green) and must carry exactly one `proconfig` entry, `search_path=public, pg_temp` (`pg_catalog, pg_temp` for the omes scheme guard) -- a function that lost it resolved unqualified names through the caller's `pg_temp`. A trigger function that is a definer by design declares `definerOwner` on its pin (then SECURITY DEFINER and that exact owner are required); no pin needs it today, because `awcms_crm_follow_up_pipeline_stamp` is pinned by `pinDefinerFunction`. No schema, API or runtime change; `security:readiness` is stricter.
