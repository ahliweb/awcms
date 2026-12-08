---
"awcms": patch
---

docs(agents): table cells in agent-loaded files no longer pad whole columns (Issue #1711, part 1). Prettier aligns a markdown table to its widest cell, so one 1,000-character cell had turned `.claude/skills/awcms-security-hardening/SKILL.md` (and its `.id.md` mirror) and the module-map table of `AGENTS.md` into rows of up to 1,045 spaces and dashes. Those three tables are now lists with the same content. New gate `bun run check:agent-doc-tables` (in `bun run check`) fails when a table row in `AGENTS*.md`, `CLAUDE*.md` or `.claude/**/*.md` holds a cell longer than 300 characters or a run of spaces/dashes longer than 300. The other `docs/**` files are not gated (part 2).
