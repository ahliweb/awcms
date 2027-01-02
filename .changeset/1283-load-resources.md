---
"awcms": patch
---

Load-test harness: a run against an ephemeral environment on the same machine now records application and database CPU and the peak number of database connections, and `loadtest:merge` prints them. Adds the indicative GitHub-hosted-runner capacity report with the state of each ADR-0161 value (Refs #1283). No application, schema or workflow change.
