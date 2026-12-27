---
"awcms": minor
---

feat(payroll): the go-live gate requires the adoption of the DPIA as well as the addendum (#1449)

One condition is tighter and one is looser, both by the owner's decision of 27 December 2026.

**Tighter.** Payroll stays off until the deployment records that the controller adopted both the DPIA and its addendum. A new variable, `HR_PAYROLL_DPIA_ADOPTED_VERSION`, must name the current version of the DPIA; the addendum's gate record needs `dpia-version`, `dpia-adopted-on` and `dpia-adopted-by-role` (a role, not a name) and `template-version: 2`. A deployment that set only the three earlier variables, or whose addendum follows the earlier template, is refused until it completes the current template. The current version is 2.0.

**A version rise turns payroll off.** An upgrade that raises the DPIA version closes the payroll of a running deployment until the controller adopts the new version, or the deployment unsets the four variables (payroll off). Only a change of risk, purposes, data, recipients or measures raises the version; an editorial change does not.

**The gate record is read more strictly.** A key given twice or a second gate record heading is refused, lines in a code fence or an HTML comment are not read, `controller-signed-on` may not be in the future, and `dpia-adopted-on` must lie between the date of the DPIA version and `approved-on`. "Today" is the date in UTC.

**Looser.** A counsel review is optional: `counsel-reviewed-on` may be absent or `none`. A date given there must be a real date that is not in the future.

The messages of `config:validate` and `security:readiness` name gate record keys and no longer repeat their values.
