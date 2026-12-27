---
"awcms": minor
---

fix(payroll): the go-live gate requires the adoption of the DPIA as well as the addendum (#1449)

One condition is tighter and one is looser, both by the owner's decision of 27 December 2026.

**Tighter.** Payroll stays off until the deployment records that the controller adopted both the DPIA and its addendum. A new variable, `HR_PAYROLL_DPIA_ADOPTED_VERSION`, must name the current version of the DPIA; the addendum's gate record needs `dpia-version`, `dpia-adopted-on` and `dpia-adopted-by-role` (a role, not a name) and `template-version: 2`. A deployment that set only the three earlier variables, or whose addendum follows the earlier template, is refused until it completes the current template. A new version of the DPIA closes the gate until the controller adopts it.

**Looser.** A counsel review is optional: `counsel-reviewed-on` may be absent or `none`. A date given there must be a real date that is not in the future.

The messages of `config:validate` and `security:readiness` name gate record keys and no longer repeat their values.
