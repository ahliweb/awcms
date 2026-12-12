---
"awcms": patch
---

hardening(tenant-admin): the tenant's own names go through the one shared name normalizer (Issue #2016, continuing #1940, #1935, #1922).

`tenantName` and `legalName` of `PATCH /api/v1/settings`, and `tenantName` and `officeName` of the setup wizard and `POST /api/v1/tenants` (one shared validator), each did a bare `trim()`. `trim()` does not remove U+200B, so a name made only of invisible characters passed as "not empty", and two names that look identical on screen could be stored differently. All four now use `normalizeNameAllowingAt`: control, bidirectional and other invisible characters are dropped, at least one visible character must remain, at most 200 characters, and a value that is entirely shaped like an email address is refused. An `@` inside an ordinary name, such as the brand `Warung @ Pojok`, is kept. No refusal repeats the submitted value.

**Owner decision of 2026-12-12**, recorded on the issue: an organisation name follows the same rule as a person's rather than taking a cleaning-only variant, so the module holds one rule instead of four behaviours. The trade-off accepted with it is that a tenant genuinely branded as an address must choose another name, with no override.

**Behaviour that is now stricter.** A previously accepted name is refused if it is longer than 200 characters, consists only of invisible characters, or is entirely address-shaped. `legalName` is unchanged in being optional, and an absent setup name is still the `is required` refusal, which stays a different answer from present-but-unusable. One stored value does change, though: a blank `legalName` is now written as `NULL`, where the old `trim()` wrote `""`. No reader distinguishes the two, so this is a tidying rather than a migration, but it is a content change and not a no-op.

One split is deliberate and now pinned by a test: a `legalName` of only U+200B is refused, while one of only U+FEFF is treated as "no legal name" and stored as `NULL`. `String.prototype.trim()` removes U+FEFF but not U+200B. Both outcomes are safe — neither stores an invisible name — so the rule was left alone rather than bent to make the two paths identical.

**Existing rows are not migrated**, as in #1940: a stored value that the new rule would refuse stays as it is, and the refusal surfaces only when that value is submitted again. The 200-character bound is now declared in the module's OpenAPI for all five request bodies.

**Offices too.** `POST /api/v1/offices` and `PATCH /api/v1/offices/{id}` write the same `office_name` column as the setup wizard, and still used a bare `trim()`, so one later request could store the invisible-only or address-shaped name the wizard refuses. Both now use the same rule: an office name that is invisible-only, address-shaped, or longer than 200 characters is refused there too. This is stricter, user-visible behaviour. An absent or blank `officeName` on create stays `officeName is required.`, and on update `officeName` stays optional.
