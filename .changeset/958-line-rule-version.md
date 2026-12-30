---
"awcms": patch
---

A payroll run line can record the pay rule version it used (Issue #958, `sql/1350`). The
database accepts a published version of the tenant only, a line of a reversal repeats the
version of the line it negates, and publishing a version writes a digest of its terms that
is checked when a line names it. The totals digest of a run covers the recorded version
(`sql/1351`); runs calculated earlier keep their digest. Payroll stays switched off, no route writes runs or rules,
and no rate is shipped.
