🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Approved payroll DPIA addenda (per deployment)

This directory holds the **approved** addendum of a deployment that uses the
`hr_payroll` module (Issue #1449). It is empty in the template on purpose: the
template carries no deployment's addendum, and an empty directory is the
fail-closed state (payroll cannot be enabled).

- The template to copy:
  [`../dpia-addendum-hr-payroll-template.md`](../dpia-addendum-hr-payroll-template.md).
- The processing terms to turn into an agreement:
  [`../payroll-processing-terms-template.md`](../payroll-processing-terms-template.md).
- One file per approved addendum: `<ref>.md`, where `<ref>` is lowercase letters,
  digits and hyphens.

## How the gate uses it

The gate opens only after the controller adopted **both** the platform DPIA
(document A) and the addendum. `HR_PAYROLL_DPIA_ADDENDUM_REF`,
`HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON`, `HR_PAYROLL_DPIA_ADDENDUM_SHA256` and
`HR_PAYROLL_DPIA_ADOPTED_VERSION` (which must be the current version of the DPIA)
name the file, its approval date, its digest and the adopted version. Without all
four, well formed, the `hr_payroll` module cannot be enabled for a tenant
(`409 PAYROLL_DPIA_ADDENDUM_REQUIRED`) and every guarded endpoint of it answers
`403 PAYROLL_DPIA_ADDENDUM_REQUIRED`, whatever the caller holds. `bun run
config:validate` and `bun run security:readiness` additionally check that the file
exists, matches its digest, says `status: approved`, carries the current
`template-version`, names a signatory, records the version, date and adopter role
(no name) of the DPIA adoption, keeps every required section and has no unfilled
double-square-bracket marker. A counsel review is optional: `counsel-reviewed-on`
may be absent or `none`; a date there must be real and not in the future. A key
given twice or a second gate record heading is refused, and lines in a code fence or
an HTML comment are not read. An addendum written for an earlier template is refused
until the current template is completed and adopted.

## What the gate does not prove

That the signatory is who the record says, or that the content is legally
adequate. It proves a deployment cannot go live without a completed, signed-off,
unmodified document. Legal sufficiency stays with the controller (owner decision K13).
This repository gives the project's reading of the law, not legal advice
([`legal-basis-and-retention.md`](../legal-basis-and-retention.md)).

## Which change raises the DPIA version

The gate accepts an adoption of the current version of the DPIA only
(`PAYROLL_DPIA_VERSION`, exact match). Only a change that alters risk, purposes,
data, recipients or measures raises that version; an editorial change does not. A planned measure that becomes built does not either, when no score changes and no other measure gets weaker. The decision is written in the pull request. A
test pins the digest of the DPIA text, so each edit is decided one way or the other.

A version rise closes a running deployment's payroll at the upgrade that brings it,
until the controller adopts the new version or the deployment unsets the four
variables (payroll off).

"Today" for the dates in the gate record is the date in UTC. A date entered as today
between 00:00 and 07:00 WIB is refused until 07:00.

## This repository is public

An approved addendum names a signatory and describes who can reach payroll data. Do not
add one to the public template. A deployment keeps it in its own private fork.

The design, and why it is enforced at the module-enable path and at the
`authorizeInTransaction` chokepoint, is in
`src/modules/_shared/payroll-dpia-addendum-gate.ts`.
