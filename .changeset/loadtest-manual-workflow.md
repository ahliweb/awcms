---
"awcms": patch
---

ci(loadtest): manual `workflow_dispatch` workflow that runs the existing ephemeral load-test harness (`loadtest:env:up`, `loadtest:run`, `loadtest:merge`, `loadtest:compare`) on a GitHub-hosted runner, uploads the results as an artifact and labels every figure "indicative" (owner decision of 2026-12-09 on #1283, #1508, #1632). Never triggered by push, pull request or schedule; reads no secret. `loadtest:env:up` gains `--process-count` (`APP_PROCESS_COUNT`, default 1) and `--app-cpus` (container CPU pin, default none); defaults leave behaviour unchanged. Docs: `docs/awcms/load-testing.md` (en, id).
