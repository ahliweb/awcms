---
"awcms": patch
---

deps: Astro 7.5.4 and `@astrojs/node` 11.2.3, the latest versions on the official registry (replaces the Dependabot updates to 7.5.3 and 11.2.2, #2470, #2471). The `@astrojs/internal-helpers` override is now a floor for versions below 0.14.1 only, so Bun no longer installs 0.14.0 under the newer adapter. The `postgres:18.7` image digest is refreshed to the index digest the tag currently points at, in CI, the backup and restore commands, the cron line, and the load-test compose file (#2473).
