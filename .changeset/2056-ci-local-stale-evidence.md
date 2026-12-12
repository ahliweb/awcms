---
"awcms": patch
---

test(ci-local): evidence is bound to the commit it was produced for (#2056). `bun run ci:local` now reads `HEAD` before and after the jobs; if the SHA changed, or could not be read at either end, the run is reported `STALE` and exits 3 instead of 0 (`--allow-skip` does not soften it; a failing job still exits 1). Tests pin the stale, fail-closed and failing-leg behavior. No change to which jobs run or to any workflow.
