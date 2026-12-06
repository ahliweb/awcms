---
"awcms": patch
---

fix(deps): `deps:license:check` reads a Bun workspace lock with the isolated linker (Issue #1734). Root dependencies are now collected from every `workspaces.*` entry (an empty root entry no longer makes the gate pass over nothing), `workspace:` links are skipped, packages absent at `node_modules/<name>` are resolved by name and exact version in `node_modules/.bun/`, and the gate now FAILS when zero licenses could be read instead of printing `OK`. No change to the allow-list or the exceptions; this repository's own result is unchanged (394 packages, 9 licenses).
