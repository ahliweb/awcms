---
"awcms": patch
---

A payroll run line can record the pay rule version it used (Issue #958, `sql/1350`). The
database accepts a published version of the tenant only, a line of a reversal repeats the
version of the line it negates, and publishing a version writes a digest of its terms that
is checked when a line names it. Payroll stays switched off, no route writes runs or rules,
and no rate is shipped.
