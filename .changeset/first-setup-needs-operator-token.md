---
"awcms": minor
---

hardening(tenant-admin): the first setup needs the operator's token in production

- **Changes for operators of a new production deployment.** With `APP_ENV=production`, `POST /api/v1/setup/initialize` runs only when the request header `X-Setup-Bootstrap-Token` equals the new variable `SETUP_BOOTSTRAP_TOKEN` (at least 32 characters, for example `openssl rand -hex 32`). Unset, too short or different answers `403 SETUP_TOKEN_REQUIRED`. The steps are in `docs/awcms/deploy-coolify.md`, section "First setup".
- An installation that has already run setup needs nothing. `config:validate` warns in production when the variable is missing, because it cannot see whether setup has run.
- Outside production the token is checked only when the variable is set.
