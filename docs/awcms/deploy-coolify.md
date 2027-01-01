🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](deploy-coolify.id.md)

# Deploy Coolify

> **This repo's deployment: ONE environment** (the production host),
> `APP_ENV=production`. There is no second deployed environment —
> [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md). The reason
> is not cost saving: this repo is a **template**, and its live deployment exists
> to demonstrate and validate the template, not to serve a business. What would
> be "staged" is the template itself, and that is validated by the CI gate chain
> plus the Postgres-backed integration suite — not by a second copy that has to
> be maintained (another set of secrets, another database that needs backups,
> another migration queue).
>
> **`staging` is no longer a deployment profile.** It was removed from the
> vocabulary — `ModuleDeploymentProfile` in `src/modules/_shared/module-contract.ts`
> is now `development`, `production`, `offline-lan` (three, not four; see
> [`deployment-profiles.md`](deployment-profiles.md)). What did **not** disappear
> is its isolation contract: it moved house to
> [`environments.md`](environments.md) §Second-environment isolation contract
> (its own database, its own secrets, outbound integrations off) and now applies
> to **any second environment** someone stands up alongside their production one,
> whatever they call it. For anyone running more than one environment, one rule
> must not be broken: **one Coolify app per environment**, not one app with two
> domains. Environments that share an app share env vars, and that is exactly how
> a second environment accidentally writes to production data. Every piece of
> guidance in this document (the two deploy patterns, topologies, PostgreSQL
> options, security checklist) applies per environment, however many you run.
>
> **Verify against the control-plane, not with `curl`.** As of 11 August 2026
> `https://awcms.example.com` answers 200 all the time — while its production
> application row (`<app-uuid>`) **does not exist** in Coolify's
> `applications` table (not a soft-delete) and there is no production database in
> `standalone_postgresqls`. The `awcms-staging-varnish` container installs a
> Traefik rule matching `awcms-staging.example.com` **and**
> `awcms.example.com`, so the production domain is being served by another
> deployment on top of the `awcms_staging` database. **A 200 on the production
> domain is not proof that production is alive**; what proves it is `applications`
> and `standalone_postgresqls`. Those `awcms-staging-*` resources are being torn
> down as separate infrastructure work — the names here are resource names as of
> 11 August 2026, not the name of a profile.

> **Document status:** partly a target guide. The `awcms` repo does not have a real `docker-compose.yml` yet, but `Dockerfile.production` DOES exist — real, at the repo root (multi-stage, non-root user `bun`, healthcheck) and already used actively by the `build` job in `.github/workflows/release.yml` to build+push the image to `ghcr.io/ahliweb/awcms` on every release (see [`release-process.md`](release-process.md) for an accurate status description). Because of that, **Pattern 1 and Pattern 2 below (build from `Dockerfile.production`) are usable today** — this document adapts the Coolify operational guidance already proven on the `awcms-mini` codebase for the Coolify-specific details (VPS topology, PostgreSQL options, security checklist) that are still a target standard until genuinely practised against a real deployment.

Operational guidance for deploying AWCMS to [Coolify](https://coolify.io) using `Dockerfile.production` as the registry-based release artifact + server-side deployment path, alongside `docker-compose.yml` which remains the recommended LAN-first/offline path (see [`deployment-profiles.md`](deployment-profiles.md) §production (online) — registry image). This document does **not replace** that one — it adds the Coolify-specific details: single-VPS topology, multi-application-on-one-VPS topology, PostgreSQL options, practical capacity, and a security checklist.

**Three separate concerns, not one "CI-push" step.** This repo used to describe this path with that conflated label; `ahliweb/awcms-one` issue #224/ADR-0022 had to draw the line explicitly after a derived repository's CI workflow held production deploy credentials and called a production deploy API directly from `workflow_dispatch`:

1. **CI checks** — `.github/workflows/ci.yml` (jobs `quality`, `e2e-smoke`, `integration-tests`, `minimum-supported`, `hygiene`) builds, tests, and scans the repo on every push/PR. It runs with `permissions: contents: read` and holds no production credential of any kind.
2. **Artifact publication** — `.github/workflows/release.yml`'s `build` job builds `Dockerfile.production` and pushes the image (plus a jobs image) to `ghcr.io/ahliweb/awcms`/`ghcr.io/ahliweb/awcms-jobs`, authenticated only with the ephemeral, repo-scoped `GITHUB_TOKEN` (`packages: write`). `sign-attest-publish` — gated behind a maintainer-approved `release` GitHub Environment (see [`release-process.md`](release-process.md)) — then signs the digest with cosign, attests provenance/SBOM, publishes the GitHub Release, and moves the `:latest` tag. None of this reaches a production host; it only publishes and attests an artifact in the registry.
3. **Production activation** — a separate, host-controlled step that pulls the already-published image and activates it: Coolify's own pull (Pattern 2 below), or an operator running `docker compose -f docker-compose.prod.yml up`/`docker run` by hand. **Neither `ci.yml` nor `release.yml` performs this step or holds credentials for a production deploy API** — GitHub Actions in this repo builds and publishes an artifact; it never activates one in production.

Coolify's Pattern 1 below folds (1)+(2)+(3) into Coolify's own build-and-run pipeline on a single VPS; Pattern 2 keeps CI to (1)+(2) and leaves (3) to Coolify pulling the already-published image.

## Two deploy patterns on Coolify

### Pattern 1 — Build from the GitHub repo

Coolify clones the repo and runs `docker build -f Dockerfile.production` itself on every deploy (building on the Coolify server, or on a separate build server if configured).

1. Coolify → **New Resource** → **Application** → **Public/Private Repository** (GitHub) → pick the `ahliweb/awcms` repo (or a fork/derived repo).
2. **Build Pack**: pick **Dockerfile**, point it at `Dockerfile.production` (not the default `Dockerfile` — this repo has no `Dockerfile` at the root, only `Dockerfile.production`).
3. **Port**: `4321` (the image does `EXPOSE 4321`, `ENV PORT=4321`).
4. **Health Check Path**: `/api/v1/health` (see §Health check below). Do **not** configure a Coolify health check _command_ (`curl`, `wget`, `sh -c ...`): the image has none of those binaries (§Distroless runtime image). The path check and the image's own exec-form `HEALTHCHECK` are what work.
5. Set the environment variables (§Minimum environment variables below) before the first deploy.
6. Run the one-shot migration (§One-shot migration below) **before** the first app container deploy against a new database.
7. Deploy. Coolify builds the image, runs the container, checks the health check path.

Good for: fast iteration, no separate registry needed, Coolify manages the build pipeline entirely.

### Pattern 2 — Pull the image from a registry

CI (GitHub Actions or otherwise) runs `docker build -f Dockerfile.production` and pushes to a registry (GHCR, Docker Hub, etc.); Coolify only pulls + runs the finished image.

1. CI: `docker build -f Dockerfile.production -t ghcr.io/<org>/awcms:<tag> . && docker push ghcr.io/<org>/awcms:<tag>`.
2. Coolify → **New Resource** → **Application** → **Docker Image** → fill in the image name + tag, plus registry credentials if private.
3. The **Port**/**Health Check Path**/environment variable/migration steps are the same as Pattern 1.

Good for: an immutable image per release, one build used in many environments, or when the Coolify build server should be kept light.

This repo ALREADY has an automatic registry CI/CD workflow for this: the `build` job in `.github/workflows/release.yml` builds `Dockerfile.production` and pushes to `ghcr.io/ahliweb/awcms` on every release tag (see [`release-process.md`](release-process.md)) — operators use that image directly in Coolify without having to set up their own build-push pipeline, unless they want a different registry/tagging.

**Image tags do not carry a `v` prefix.** The workflow strips it (`VERSION="${GITHUB_REF_NAME#v}"`), so the Git tag `v7.0.1` produces `ghcr.io/ahliweb/awcms:7.0.1` — not `:v7.0.1`, which does not exist and will fail to pull. Also available are `:sha-<first 12 characters of the commit>` and `:latest`; for a traceable deployment, fill Coolify in with an explicit version, not `latest`.

## Single VPS / same Docker host topology

The recommended default pattern for one small-to-medium VPS: Coolify, the application, and PostgreSQL run as Docker containers on the same host, inside the same internal Docker/Coolify network.

```mermaid
flowchart TB
  subgraph VPS["One VPS / Docker host"]
    Coolify["Coolify (control-plane container)"]
    App["awcms (app container)"]
    DB[("PostgreSQL (container)")]
    Coolify -->|deploy/manage| App
    App -->|internal network, internal hostname| DB
  end
  Internet(("Internet")) -->|":443 HTTPS"| App
  Internet -.->|"not needed — Coolify dashboard\nif required, restrict access"| Coolify
```

Key points:

- **The database needs no public port** when it is only reached by the app on the same host/Docker network — use the internal Coolify hostname, not the VPS public IP, in `DATABASE_URL`.
- The database public port (`5432`) is only opened when genuinely needed (e.g. external admin access for operational purposes) — restricted by firewall/IP allowlist/VPN, and using SSL if the connection crosses a public network.
- The Coolify dashboard itself should be restricted (firewall/VPN/IP allowlist) if the VPS faces the internet directly.
- A single VPS means a single point of failure — if the host dies, Coolify, every app, and the database inside it die with it. This is a deliberate trade-off for MVP/demo/small-to-medium production/single-server clients, not a recommendation for high load or HA requirements (see §When to split off to another VPS/managed database). For a production ERP platform (financial transactions, payroll), consider HA/managed database earlier than for an equivalent CMS client — the downtime impact on critical business processes (transaction posting, payroll run) is generally higher.

## Multi-application-on-one-VPS topology

A single Coolify instance can manage several applications/projects on the same VPS — common for operators hosting several clients or several AWCMS instances (e.g. an isolated deployment per client) on one server.

```mermaid
flowchart TB
  subgraph VPS["One VPS"]
    Coolify["Coolify"]
    subgraph AppA["Application A"]
      A1["app container A"]
      DBA[("database A\n(its own cluster OR\nits own schema+user)")]
      A1 --> DBA
    end
    subgraph AppB["Application B"]
      B1["app container B"]
      DBB[("database B")]
      B1 --> DBB
    end
    Coolify --> AppA
    Coolify --> AppB
  end
```

Mandatory rules per application:

- **Its own domain/subdomain**, its own env vars/secrets, its own deployment config in Coolify (separate project/app, not one app with many domains).
- **A separate database per application**, or at minimum a separate schema + role with limited privileges when sharing one PostgreSQL cluster (see §PostgreSQL options below). NEVER share one database/schema between different applications — for a multi-client ERP, this also means one client's financial/HR data never shares a physical database with another client unless an explicit isolation policy allows it.
- **`IDEMPOTENCY_HMAC_SECRET` is required in production** (>= 32 characters, e.g. `openssl rand -base64 48`; ADR-0145). It keys the HMAC of every idempotency request hash. Without it idempotent mutations are refused (fail closed) and `config:validate` fails. To rotate: set the new value and redeploy; retries of requests recorded before the change answer `409 IDEMPOTENCY_CONFLICT` (safe, never a double run), so rotate in a quiet period.
- **Do not reuse secrets** across applications: `AUTH_IP_HASH_SECRET`, `IDEMPOTENCY_HMAC_SECRET`, `AWCMS_SYNC_HMAC_SECRET`, `AUTH_MFA_SECRET_ENCRYPTION_KEY`, `AUTH_MFA_RECOVERY_PEPPER_KEYS`, external integration credentials (payment gateway/marketplace/Coretax/logistics), and database role passwords must be unique per application.
- **Do not share the default superuser/`postgres` role** for any app runtime — every application still uses the two-role model (§Two-role model in `deployment-profiles.md`): a privileged migration role separate from the least-privilege app role (`awcms_app` or another app-specific role per application).
- **App-to-DB uses the internal network/internal hostname**, not a public URL, exactly as in the single-app topology above.
- **Backup and restore per application/database** — retention and schedule may differ per application, but every application must be restorable selectively without touching another application's data (see §Backup below).

## PostgreSQL options for multiple applications

| Option                                          | Description                                                                                                   | Good for                                                                                                                       | Trade-off                                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. One cluster, many databases**              | One PostgreSQL container/instance, each application gets its own `CREATE DATABASE` + role in the same cluster | Several small-to-medium applications on a VPS with limited resources                                                           | Resource-efficient (one Postgres process); larger blast radius — a down/corrupt cluster hits every application; needs role/permission discipline per database to prevent cross-access |
| **2. One PostgreSQL container per application** | Every application has its own Postgres container, fully isolated                                              | Clients/data that need harder separation (e.g. per-client financial compliance), applications with very different load/schemas | Best isolation; more resource-hungry (RAM/CPU/disk per Postgres instance, not one shared)                                                                                             |
| **3. External/managed PostgreSQL**              | The database lives outside the Coolify VPS — a managed DB provider or a separate Postgres server              | Larger production, high HA/replication/compliance requirements (common for ERP financial/payroll data), or heavy query load    | Shares no resources with Coolify/other apps; needs a secure network connection (TLS, firewall/VPC) off the VPS; managed-service operating cost                                        |

Rules that hold in all three options: the application runtime role is always least-privilege (not the cluster superuser/owner), `FORCE ROW LEVEL SECURITY` is still applied per the two-role model, and migrations are always run as a separate step with the privileged role — see [`deployment-profiles.md`](deployment-profiles.md) §Two-role database model for the full detail, which applies identically on Coolify.

## Practical capacity limits (rule-of-thumb, not an SLA)

| VPS resource      | Estimated safe capacity                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| 2 CPU / 4 GB RAM  | 1-3 light applications + 1 small PostgreSQL                                                                      |
| 4 CPU / 8 GB RAM  | 3-8 light/medium applications + 1-3 active PostgreSQL/databases                                                  |
| 8 CPU / 16 GB RAM | Several more serious applications — resource monitoring and separate per-application backups are still mandatory |

The numbers above are a **rule-of-thumb**, not a guarantee (SLA). Real capacity depends on query load, database size, build frequency, and the backup/log retention active simultaneously on the same host. For ERP modules with heavy reporting/reconciliation load (e.g. monthly financial reports, payroll reconciliation), plan resources more conservatively than a CMS-only estimate.

### Running more than one application replica

The table above is about CPU/RAM per VPS for _several different applications_ on one host. Raising the **replica/instance count of the SAME application** (e.g. Coolify horizontal scaling, or several app containers behind one load balancer) is a different dimension — every replica opens its own connection pool to the same PostgreSQL/PgBouncer. Before raising the replica count, run (once available):

```bash
DATABASE_CAPACITY_APP_INSTANCES_MAX=<target replica count> \
bun run database:capacity:check
```

Read-only, pure config arithmetic — it touches no Coolify/PostgreSQL at all. Formula details and worked examples: `database-capacity-runbook.md` (to follow).

## When to split the database or an application off to another VPS/managed database

Consider splitting off (external/managed database, or a separate VPS) once any of the following starts happening:

- High traffic or heavy/slow database queries.
- The database grows fast toward the VPS disk limit.
- You need high availability/replication that is impractical to run as a single container on one VPS.
- Strict backup retention/compliance/audit requirements (common for financial/payroll/tax data).
- VPS resources (CPU/RAM/disk/I/O) are consistently filling up.
- One application's build/deploy process starts hurting the performance of other applications on the same VPS.
- You need harder blast-radius isolation between clients/applications (e.g. a client SLA contract requires separate infrastructure).

## Build host: CPU without AVX (`@astrojs/compiler-rs` pin)

The prebuilt native binding `@astrojs/compiler-binding-linux-x64-gnu` **0.5.3**
(pulled in by `@astrojs/compiler-rs` 0.5.3, which astro 7.4.12 resolves) executes
AVX instructions and dies with `SIGILL` during `astro build` on x86-64 CPUs that
lack AVX (older Xeon/Opteron VPS, some emulated or nested-virtualisation CPU
models). The template therefore pins `@astrojs/compiler-rs` to **0.5.2** through
`package.json` `overrides` (astro accepts `^0.5.2`), and records the pin in the
"Pinned transitive overrides" table in `dependency-governance.md` (Issue #1367) with
its release condition: a binding release that runs on the x86-64 baseline. Do not
remove the override or run `bun update` on it while the build host has no AVX.
Check a host with `grep -c avx /proc/cpuinfo` (0 means no AVX).

## Minimum environment variables

The following values must be injected through Coolify environment variables (not baked into the image) for every application/deployment. See `.env.example` (to follow) for the full list and per-variable comments:

| Variable                                               | Required            | Notes                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | Yes                 | The least-privilege app role (`awcms_app` or equivalent), **not** the migration role. Internal hostname when app+DB are on one network.                                                                                                                                      |
| `APP_URL`                                              | Yes                 | The application's public URL. Required by `scripts/validate-env.ts` alongside `APP_ENV` and `DATABASE_URL` — and only those three.                                                                                                                                           |
| `AUTH_COOKIE_SECURE`                                   | Yes                 | `true` for a Coolify deployment (always behind HTTPS).                                                                                                                                                                                                                       |
| `IDEMPOTENCY_HMAC_SECRET`                              | Yes                 | At least 32 characters, e.g. `openssl rand -base64 48` (ADR-0145). Keys the HMAC of every idempotency request hash. Production refuses to boot, and `config:validate` fails, without it.                                                                                     |
| `SETUP_BOOTSTRAP_TOKEN`                                | Until setup has run | At least 32 characters, e.g. `openssl rand -hex 32`. See §First setup.                                                                                                                                                                                                       |
| `APP_ENV`                                              | Yes                 | This repo's deployment: always `production`. A second environment standing alongside production also uses `production` — what separates them is the database/secrets/outbound integrations, not the label — and different environments **never** share the same Coolify app. |
| `AWCMS_SYNC_HMAC_SECRET`, `AWCMS_SYNC_ENABLED`, `R2_*` | Conditional         | Required when sync/R2 is used — see `bun run config:validate` (`deployment-profiles.md` §Configuration validation), which enforces these conditional rules at boot.                                                                                                          |

`bun run config:validate` refuses with a clear message when a required variable is missing or the conditionals are inconsistent — run it yourself before relying on a first Coolify deploy, **from a repo checkout**, not from inside the app container (the runtime image does not ship `scripts/` — see §Scheduled dispatchers). It can also check an env file directly: `bun scripts/validate-env.ts --file <path>`.

> **`bun run production:preflight` DOES NOT EXIST in this repo.** The orchestrator doc 07 refers to has not been implemented and is listed as a deferred target in [`scripts/README.md`](../../scripts/README.md) §Deferred — scheduling it will fail, not block a deploy. What is real today: `bun run config:validate` (env contract, no DB) and `bun run security:readiness` (a series of checks against a live DB, exiting non-zero when a `critical` one fails — the check count grows, do not memorise the number; `runSecurityReadinessChecks()` in `scripts/security-readiness.ts` is the list that applies).

When the release changes `src/modules/omes-control/contracts/v1/` or the OMES host worker is upgraded, also run `bun run omes:contract:preflight` from a repo checkout (add `-- --worker <descriptor.json> --require-digest` to evaluate a worker). It is offline and read-only, and refuses a vendored contract that is not the one `domain/contracts/compatibility.ts` declares, or a worker outside the declared range; an unknown capability is reported as `unsupported_capability`. See the `omes_control` README, section "Worker contract compatibility and deploy preflight".

## One-shot migration

Exactly as described in [`deployment-profiles.md`](deployment-profiles.md) §Two-role database model: `Dockerfile.production` does **not** run migrations — the image's runtime role (`awcms_app`) has no DDL/GRANT rights.

Against an already-live database, **§Backup below is step zero** — the backup is taken and proven restorable first, because migrations here are forward-only and this repo has no preceding environment to rehearse them on ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)).

On Coolify, run the migration as a separate step **before** the app's first deploy against a new database:

- **A one-off command in Coolify** (if available for your application/database resource): run `bun run db:migrate` with a privileged `DATABASE_URL` (the migration/superuser role), not the app runtime URL.
- **Manually from a local checkout**: `DATABASE_URL=<privileged-migration-url> bun run db:migrate` pointing at the Coolify database hostname/port (internal when run from the same host, or a temporary public port when run from outside — make sure the port is closed again afterwards if you opened it just for the migration).
- **A separate CI job** before triggering the Coolify deploy, if the operator has set up a registry CI/CD pipeline (out of scope for this document).

Every application/database in a multi-app topology has its own one-shot migration — do not run one application's migration against another application's database.

### First setup

A new database has no tenant and no account. `POST /api/v1/setup/initialize` creates the first ones, once. In production it runs only for whoever holds the server's `SETUP_BOOTSTRAP_TOKEN`:

1. Generate a token (`openssl rand -hex 32`), set it as `SETUP_BOOTSTRAP_TOKEN` on the app, and deploy.
2. Write the setup input to `setup.json` (mode 600, it holds the owner's password): `tenantCode`, `tenantName`, `officeCode`, `officeName`, `ownerDisplayName`, `ownerLoginIdentifier`, `ownerPassword`.
3. Send both. `read` waits for the token without showing it, and the header is read from a file, so the token stays out of the shell history and the process list:

```bash
umask 077
read -rs SETUP_BOOTSTRAP_TOKEN
printf 'X-Setup-Bootstrap-Token: %s\n' "$SETUP_BOOTSTRAP_TOKEN" > setup-header
curl --fail-with-body -X POST "$APP_URL/api/v1/setup/initialize" \
  -H "Content-Type: application/json" -H @setup-header -d @setup.json
rm setup-header setup.json
unset SETUP_BOOTSTRAP_TOKEN
```

4. Remove `SETUP_BOOTSTRAP_TOKEN` from the app. It is not used again.

`403 SETUP_TOKEN_REQUIRED` means the token is missing, too short or different. The server log line `setup.bootstrap_token.refused` says whether the server has no usable token (`not_configured`) or the two values differ (`mismatch`). A deployment where setup has already run needs none of this.

Switch a captcha provider on after setup, not before: this repo has no setup page that could answer the challenge.

### Schema drift: the running app version must match the applied migrations (Issue #1733)

The app queries tables its migrations create. On 2026-12-06 production answered
`relation does not exist` about 177 times an hour for `awcms_tax_snapshots`
(`sql/172`), `awcms_procurement_document_events` (`sql/174`) and
`awcms_inventory_low_stock_signals` (`sql/169`): the image was newer than the
schema, because migrations run as a separate step (above) and nothing forces it.

Procedure, every release, before you call the deploy done:

1. Run `bun run db:migrate` with the migration role from a checkout **of the same
   commit as the image** (after the backup in the next section). It applies only
   what is missing and is idempotent.
2. Confirm: `GET /api/v1/modules/<moduleKey>/health` (authenticated) must show
   `migrations_applied` as `pass`. When it fails, its detail now names the first
   five pending files and how many more remain.
3. After a first install, or after finding drift, apply ALL pending files in
   order; do not cherry-pick the three tables, because later files assume the
   earlier ones.

Do not edit an already-applied migration to "fix" drift: applied files are
immutable and the runner checks their checksum.

## Health check — two endpoints, two questions

Endpoint: `GET /api/v1/health` — used as the **Health Check Path** in the Coolify application configuration (see §Two deploy patterns above). Coolify uses this endpoint to decide the container is healthy before marking the deploy successful/before routing traffic.

```bash
curl https://awcms.example.com/api/v1/health
```

Every application in a multi-app topology is checked via its own health endpoint — there is no shared cross-application health check. Note the limit of what it proves: this endpoint proves **the container answering that domain** is healthy, not which container is answering. For the question "is deployment X really alive", the answer is in Coolify's `applications`/`standalone_postgresqls` — see the verification note at the head of this document.

### It is LIVENESS, and it answers 200 with the database on fire

`/api/v1/health` touches no dependency by design. Coolify, the container `HEALTHCHECK` and the Varnish backend probe all use it, and all three are right to: they RESTART or REROUTE, and restarting an app does not repair a database — a probe that cycles containers through a database outage turns one incident into two.

The consequence, and it is the one finding **D10** of the 17 August 2026 round names: **a release whose database is unreachable is marked successful and cut over.** Nothing in the deploy path asks whether the new container can actually serve.

### The readiness endpoint, and where it is now read

`GET /api/v1/database/pool/health` is equally unauthenticated and reports `databaseReachable`, `circuitBreakerState`, per-work-class saturation and this process's pool capacity.

```bash
curl -s https://awcms.example.com/api/v1/database/pool/health
# {"status":"healthy","databaseReachable":true,"circuitBreakerState":"closed", …}
```

- **`ops/synthetic-check.sh` reads it** (every 10 minutes, from outside, alerting once on the transition) — that is the automatic reader D10 asked for, and it alerts a human rather than restarting a container.
- **Run it yourself as the last step of a deploy**, before you call the deploy done. `status` must be `healthy`; `databaseReachable` must be `true`; `circuitBreakerState` must not be `open`. A `200` from the domain is not evidence the release works — the container answering it may be the previous one, and it answers `/api/v1/health` either way.

**Do NOT point Coolify's Health Check Path at the readiness endpoint.** That configuration is not in this repo, so nothing here can enforce the choice — which is exactly why it is written down: it drives restart, and readiness belongs on the path that pages a person.

## Backup — mandatory, and mandatory BEFORE a migration

`deploy/backup/backup-postgres.sh` and `deploy/backup/restore-postgres.sh` **exist in this repo** (pure Bash, wrapping `pg_dump`/`pg_restore`; each script's comment header carries its full command). Both apply identically on Coolify — for a periodic schedule, via a Coolify scheduled task (if available) or cron on the VPS.

**Before every `bun run db:migrate` against a live deployment, take AND verify a backup.** This is not advice. This repo deploys to one environment ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)): there is no preceding environment that receives `sql/NNN` first, while migrations here are forward-only (there is no `down`). ADR-0083 §Consequences records **a backup already verified as restorable** as the thing that replaces that missing pre-production rehearsal — a mitigation, not an equivalent replacement, so do not skip it.

The Coolify PostgreSQL database publishes no port, so both scripts are run as a **one-shot container** sharing the DB container's network namespace (which is why the DSN is `127.0.0.1`), using a PostgreSQL image whose **version matches the server** — an older `pg_dump` refuses a newer server:

```bash
# 1. take the backup (custom format + .sha256 sidecar, verified on the spot)
docker run --rm --network container:<container-db> \
  -v /var/backups/awcms:/backup \
  -v /opt/awcms/deploy/backup:/scripts:ro \
  -e DATABASE_URL="postgres://<owner>:<pw>@127.0.0.1:5432/<db>" \
  -e BACKUP_DIR=/backup \
  postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc bash /scripts/backup-postgres.sh

# 2. prove the dump really can be restored — a verify-only drill:
#    restore into a throwaway database, inspect it, then DROP it.
#    WITHOUT --target this script never touches the live database.
docker run --rm --network container:<container-db> \
  -v /var/backups/awcms:/backup \
  -v /opt/awcms/deploy/backup:/scripts:ro \
  -e DATABASE_URL="postgres://<owner>:<pw>@127.0.0.1:5432/<db>" \
  postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc bash /scripts/restore-postgres.sh /backup/awcms_<db>_<timestamp>.dump
```

Step 2 is not optional: `backup-postgres.sh` only proves **the file** is readable, `restore-postgres.sh` is what proves **its contents** become a database again — including that tables with `FORCE ROW LEVEL SECURITY` survive the round-trip. Tenant isolation lost during a restore is a silent failure: everything looks healthy, and not one tenant is separated. The role in `DATABASE_URL` is the same **owner/privileged** role that runs migrations (the drill creates and drops its own scratch database), not `awcms_app`. Record the dump file name, its `sha256`, and the drill time in the deploy notes. Full procedure with its migration context: [`database-migrations.md`](database-migrations.md) §Step 0.

In a multi-app topology: every application/database has its own backup schedule and `BACKUP_DIR`, so restoring one application never touches another application's dumps. Retention (`BACKUP_RETENTION_DAYS`) may differ per application according to each one's needs (mind the legal retention obligations for financial/tax/payroll data where relevant). Run periodic restore drills (`restore-postgres.sh` without `--target` always restores into a disposable database, it never overwrites the live one) for every application/database considered important.

Backup storage/R2 (when used) follows the per-application R2 bucket/prefix scope already configured through `R2_BUCKET` and the other R2 variables in each application's environment variables — do not share a bucket/prefix between applications without a clear path separation.

## Scheduled dispatchers

`bun run email:dispatch` and similar dispatchers (sync objects, transaction posting/external integrations — see [`deployment-profiles.md`](deployment-profiles.md) §Scheduled dispatchers for the full detail) are CLIs, not endpoints.

**Not `docker exec` into the app container.** `Dockerfile.production` produces a **runtime-only** image: the `runtime` stage copies only `node_modules`, `dist/`, and `package.json` — `scripts/` is not included. So `docker exec <container-app> bun run email:dispatch` fails with `Module not found "scripts/email-dispatch.ts"`; it sends not a single email while looking "scheduled". Since Issue #1785 the image also has **no shell at all** (distroless, §Distroless runtime image below), so there is nothing to `docker exec` even for a one-off command. This image shape is deliberate and does not need changing — it is exactly the same problem and pattern as migrations, see [`environments.md`](environments.md) §Running migrations: a one-shot container, not `docker exec`.

Run it as a **one-shot container** from a repo checkout at the **release tag currently deployed**, sharing the DB container's network namespace so the DSN is `127.0.0.1`:

```bash
# Once per deploy: prepare a checkout at the release tag that is ACTUALLY running
# (vX.Y.Z, not `main` — the job must match the deployed schema).
git clone --depth 1 --branch vX.Y.Z https://github.com/ahliweb/awcms.git /opt/awcms-jobs
cd /opt/awcms-jobs && bun install --frozen-lockfile --production

# Every tick (from the scheduled runner):
docker run --rm --network container:<container-db> \
  -v /opt/awcms-jobs:/app -w /app \
  --env-file /opt/awcms-jobs/.env.jobs \
  oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 \
  bun run email:dispatch
```

`.env.jobs` carries the same env as the app for the feature in question — for email: `WORKER_DATABASE_URL` (used first by `getWorkerDatabaseClient`, falling back to `DATABASE_URL` when empty), `EMAIL_ENABLED`, `EMAIL_PROVIDER`, and the provider credentials. Use the app/worker runtime role; do **not** use the owner/migration user. `bun install` is run once at deploy time into the same volume, not on every tick.

That runner is what gets scheduled through a Coolify **Scheduled Task** (if your plan/version supports it) or cron on the VPS host every 1-2 minutes — exactly the same pattern is used by the edge cache purge worker (`environments.md` §Edge cache (ADR-0042)). Just like backups, in a multi-app topology every application has its own checkout, `.env.jobs`, and schedule — there is no shared cross-application dispatcher. When the related feature is `false`, this command is a no-op (exit 0), so it is safe to schedule even before it is activated.

Other jobs (audit purge, sync objects, etc.) are scheduled with exactly the same one-shot container pattern, only the command name differs — see [`deployment-profiles.md`](deployment-profiles.md) §Job registry for the full job list and which ones are on-demand (not a repeating cron).

### Rollout: jobs started through `ops/run-job.sh` now use `WORKER_DATABASE_URL`

`ops/awcms-jobs.env-global` (named `ops/awcms-jobs.env-allowlist` until Issue #1120) is generated from what the code reads, and until Issue #1119 it silently missed `WORKER_DATABASE_URL` (read only as `process.env[name]`), the three `PUSH_VAPID_*` variables and a few others. A host that sets `WORKER_DATABASE_URL` therefore ran every `run-job.sh` job on the `DATABASE_URL` (`awcms_app`) connection. After the regenerated allowlist is deployed, those jobs run as the least-privilege **`awcms_worker`** role. That is the documented intent, but it is a role switch on a production host:

1. **Verify grants before redeploying the allowlist.** For each job's tables run `has_table_privilege('awcms_worker', '<table>', 'SELECT,INSERT,UPDATE,DELETE')` (with the privilege that job needs), or run one manual tick per job with the worker DSN (`--dry-run` where the job has one).
2. **Watch the first ticks** in `$AWCMS_JOB_LOG`, in particular `push:dispatch`, `booking:holds:expire` and `booking:reminders:dispatch`, `tenant-domain:dns:sync`, and `idn-regions:*` if you schedule them. A missing grant shows up as `permission denied for table …`, and the job may still exit 0.
3. **Do not roll back by clearing `WORKER_DATABASE_URL` or pointing it at `DATABASE_URL`.** That removes the isolation again; fix the grant (a migration for the role in `sql/`) instead.

Hosts that pass the whole env file (compose `env_file:`) were never affected.

### Enabling commission intake (ADR-0147, Issue #1189)

After `bun run db:migrate` (`sql/316`, `sql/317`) and replacing `ops/run-job.sh` and `ops/awcms-jobs.crontab` with this release's copies, four steps remain, in this order:

1. **Backfill the permissions for existing tenants.** `hr_commission.intake.read` and `hr_commission.intake.configure` reach only tenants created after the migration; run `bun run identity-access:permissions:backfill` (dry-run by default, `--tenant <code>`) and grant them to the roles that should hold them. Nothing grants either by default.
2. **Switch intake on per tenant** with `PUT /api/v1/hr-commission/intake/settings` (`hr_commission.intake.configure`), naming the intake system actor (`intakeActorTenantUserId`, an active tenant user: every posted accrual and audit row carries it, never the event consumer's own claim). It is off, and the poster claims nothing, until then.
3. **Know the void window.** A void is posted only for an accrual this intake created, and the row proving that is kept 90 days (other posted rows 30). A void arriving later than that is refused as `no_intake_origin`, shows in `GET /api/v1/hr-commission/intake/exceptions` and needs a human; a ledger-side "created via intake" marker is the follow-up if longer windows are needed. If the intake system actor is deactivated, the poster claims nothing and the settings report `actor_inactive`.
4. **Watch the first ticks** of `hr-commission:intents:post` in `$AWCMS_JOB_LOG`; it runs as `awcms_app`, so the job container needs `DATABASE_URL`, which `run-job.sh` arranges.

### Deploy BOTH generated env files beside `run-job.sh` (Issue #1120)

`ops/run-job.sh` selects a job's environment from **two** generated files, and refuses to run any job unless both are readable and consistent:

| File                        | Contents                                                                                     | Reaches                                            |
| --------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `ops/awcms-jobs.env-global` | every variable the code reads, minus tooling-only, web-only and job-scoped names             | **every** job container                            |
| `ops/awcms-jobs.env-scoped` | `<job-target> <VAR>` lines: secrets only the named job reads (`JOB_SCOPED` in the generator) | the job whose `bun run` target matches **exactly** |

Copy both next to `run-job.sh` on the host (or point `AWCMS_JOBS_ENV_GLOBAL` and `AWCMS_JOBS_ENV_SCOPED` at them). Since Issue #1131 (L5) the jobs image carries the same two files and `run-job.sh`, and the runner refuses to run when the host copies differ from the image's; see the next sections.

**What is scoped, what is web-only, and what stays global.** `JOB_SCOPED` holds the secrets a few jobs read: the push keys and FCM credentials (`push:dispatch`, `push:auth-secret:*`), the Telegram rings and bot token (`telegram:dispatch`, `telegram:chat:rekey`), the two crm_leads contact-point rings and the rekey job's own login (`crm-leads:contacts:rekey` only, Issue #1683), the WhatsApp tokens and recipient hash ring (`whatsapp:dispatch`, `booking:reminders:dispatch`), the Cloudflare DNS token (`tenant-domain:dns:sync`), the Mailketing token (`email:*`), the Redis connection string (`redis:health`), the edge-cache purge token (`edge-cache:purge` only), the OMES GitHub token, the direct app-role login `APP_DIRECT_DATABASE_URL` (`hr-commission:intents:post`, `omnichannel-inbox:sla` and `channel-accounts:oauth-state:sweep` only, for deployments with `DATABASE_PGBOUNCER=true`; Issue #2102), and the two R2 credential pairs (the news-media pair goes to `blog:publish:scheduled` and `news-media:reconcile`; the `sync-storage` pair goes to `sync:objects:dispatch`, and also to `blog:publish:scheduled`, whose managed-media readiness check compares the two pairs); the private-media pair, `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` and `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY` (ADR-0186), goes to `news-media:reconcile` alone (it reconciles the private bucket; no other job container receives it), while the private bucket NAME, `NEWS_MEDIA_R2_PRIVATE_BUCKET`, is plain configuration that the jobs may read). Secrets that no job reads (the MFA, SSO, URL-parameter and subscriber encryption keys, the comment reply-subscription hash ring (`COMMENTS_EMAIL_HASH_KEYS`, ADR-0179), the comment timing secret, the sync HMAC secret, the Turnstile secret and the visitor-analytics hash salt) are web-only and reach no job container. A job gets a secret only if its import graph reaches a file that reads it, so a config module that mixes settings with a secret is split: `blog:ads:ingest` and `blog:legacy:import` receive no R2 credential, `blog:publish:scheduled` no purge token and `analytics:purge` no salt, because each imports only the non-secret half (`media-r2-public-config.ts`, `media-reference-safety.ts`, `edge-cache/mode.ts`, `visitor-analytics-settings.ts`). What stays in the global list is plain configuration plus three secrets (Issue #1132 decided the last two rows): `WORKER_DATABASE_URL`, which every job that opens the database needs; `DATABASE_URL`, which `ops/run-job.sh` withholds at run time from every job that never opens the `awcms_app` connection whenever the app container has a non-blank `WORKER_DATABASE_URL` (the worker client falls back to `DATABASE_URL` only when that is blank, so a host without a worker role is unchanged, and the one-off scripts that run as `awcms_app` on purpose, such as `telegram:chat:rekey`, `blog:legacy:import` and the backfills, keep it; exactly one scheduled job does, `hr-commission:intents:post` (ADR-0147, Issue #1189), which posts the commission intake queue into the accrual ledger and so must run as the only role the payroll boundary allows, while the event consumer that feeds that queue stays the worker with `INSERT` only, and `appConnectionTargets()` derives the list from each target's import closure into a generated block in `run-job.sh`); and `IDEMPOTENCY_HMAC_SECRET`, which stays global **by recorded decision**: the only request-hashing code reachable from a scheduled job is booking's `BookingPort` adapter, which the module registry imports and which a consumer's job (for example a domain-event consumer that books) is meant to call, so a file-level trace cannot separate callers from loaders. A missing key is loud, not silent (production throws `IdempotencyConfigurationError`). The residual risk is that a compromised job container holding the key and `awcms_worker`'s `SELECT` on `awcms_idempotency_keys` could test guesses of low-entropy request bodies offline. Narrowing it needs the adapter to be resolved lazily; then scope the key to `domain-events:dispatch`. Replacing `run-job.sh` is required for the `DATABASE_URL` withholding, and the image-drift check below enforces that the host copy matches the image. A few names that only look like secrets (public URLs, TTLs, public keys) also stay, each with a written reason in `GLOBAL_SECRETS`. `bun run jobs:env-allowlist:check` fails when any other name that matches the secret-looking pattern (`SECRET`, `TOKEN`, `_KEY(S)`, `PASSWORD`, `CREDENTIAL`, `PRIVATE`, `SALT`, `_URL`, `_DSN`, `ACCESS_KEY`, `PEPPER`, `HMAC`, `_AUTH`) is left in the global list without such a reason.

**Deploy order: replace all three files together.** The new global file is deliberately NOT called `awcms-jobs.env-allowlist`, so the two runner generations cannot be confused:

1. Copy `awcms-jobs.env-global` and `awcms-jobs.env-scoped` to the host, **next to** the existing `run-job.sh` and the old `awcms-jobs.env-allowlist`. Nothing changes yet.
2. Replace `run-job.sh` with the new one. From the next tick the runner reads the two new files.
3. Remove the old `awcms-jobs.env-allowlist` once the first ticks look right (see the log below). It is no longer read.

Both generated files carry the same `# awcms-jobs-env-fingerprint:` line, a digest of the names and grants in the pair. The runner compares the two and refuses when they differ or when either is missing, so a pair taken from different releases cannot run. Failure modes, all closed rather than open:

- **New runner, a new file missing:** the runner refuses with `global env file not readable` or `job-scoped env file not readable`.
- **New runner, a stale global file that still lists a scoped secret** (the new scoped file beside an old complete list): the runner refuses with `<VAR> is in BOTH the global file and the scoped file`. Before this check that combination handed `email:dispatch` every secret.
- **Old runner, new files:** the old runner only reads `awcms-jobs.env-allowlist`, so it keeps working with its old complete list and **ignores the new files**. That is safe but means the narrowing has not happened yet: the push and Telegram secrets still reach every job until `run-job.sh` itself is replaced (step 2).
- **New runner, files from different releases** (for example the previous release's scoped file beside this release's global file): the runner refuses with `fingerprint mismatch`, naming both files and the digest each carries (`none` when a file predates fingerprints). Before this check that pair ran with exit 0 and left `whatsapp:dispatch`, `email:dispatch` and others without their provider secrets.
- **A CRLF or truncated file:** a carriage return in either file, a line that is not exactly two fields, or a scoped file with no grants also refuses the run, and so does a global file that lists no variables at all.

Regenerate with `bun run jobs:env-allowlist:generate`; `bun run jobs:env-allowlist:check` (part of `bun run check`) fails when either file is stale. `tests/jobs-env-scoped-reach.test.ts` traces each package script's imports and fails when a job that reaches a reader of a scoped secret is not granted it (the job would silently take the code default), when a granted job cannot reach one (a stale grant), or when a web-only secret is reachable from a job. Run an operator CLI that needs a scoped secret (for example `push:auth-secret:rekey`) through `run-job.sh` as usual; commands that need web-only variables (`config:validate`, `security:readiness`, `telegram:webhook:register`) run with the deployment's full environment instead.

**Upgrade note: identifier-protection key rings (ADR-0182, Issue #1704).** Provision **all four** rings BEFORE deploying release N: `PROFILE_IDENTIFIER_ENCRYPTION_KEYS`, `PROFILE_IDENTIFIER_HASH_KEYS`, `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS`, `PROCUREMENT_IDENTIFIER_HASH_KEYS` (`keyId:base64`, 32 random bytes per key, four DISTINCT keys; format and rotation in `.env.example`). They are web-only secrets: set them on the web application, not on job containers. A deployment that skips them still starts, but a profile NIK/NPWP write and every supplier-identifier add or reveal answer `503 IDENTIFIER_PROTECTION_UNCONFIGURED` from the moment the release is live. `bun run config:validate` warns in production when a pair is absent and rejects an unusable or shared key; `bun run security:readiness` fails (critical, production only) for an active module whose pair is missing or invalid.

**Payout account key rings (ADR-0137, Issue #959).** `HR_PAYOUT_ENCRYPTION_KEYS` and `HR_PAYOUT_HASH_KEYS` are needed only where payroll is switched on (the DPIA addendum is recorded, #1449). They have the format of the rings above, share no key with any other secret, and belong to the web application only. Back them up apart from the database: without the encryption key every account has to be entered again. Never reuse a key id for another key. Rotation, and what to do for suspended tenants: [`hr-payroll.md`](hr-payroll.md) section 7.1.

**Upgrade note: the role `awcms_channel_reply` (`sql/1005`, Issue #2333).** The migration creates it without LOGIN and no job uses it, so nothing has to be configured for the application. `security:readiness` probes the role. A production run keeps the application `DATABASE_URL` and sets `SECURITY_READINESS_PROBE_DATABASE_URL` to a superuser login of the same database, for that command only (see [`production-readiness.md`](production-readiness.md) §Probe login); then there is nothing else to do. Outside production, a run without it skips the probe with a warning. If you want it to run there, first list the login in `SECURITY_READINESS_DEDICATED_ROLE_MEMBERS`, then `GRANT awcms_channel_reply TO <probe login>`; the login must also be able to write the probe's test rows, which are rolled back.

**Upgrade note: location evidence (`sql/1160` to `sql/1162`, Issue #2402).** Run `bun run db:migrate` before the new code starts. If the code starts first, a tenant whose switch is stored as on records verdicts again, and the approval of an erasure request about a person with verdicts fails until the migrations have run. `sql/1161` turns every stored switch off. Run the query in [`hr-payroll.md`](hr-payroll.md) section 4.3 at once and keep the result: it lists the tenants that were switched off, and a tenant drops out as soon as somebody changes its settings. `sql/1162` scans `awcms_idempotency_keys` once under a lock, so every write with an `Idempotency-Key` waits: on a very large installation, migrate in a quiet moment (the same holds for `sql/1170`).

**Upgrade note: webhook secrets (`sql/1085`, `sql/1086`, Issue #2352).** Run the migrations before the new code starts: inbound webhooks are refused until `sql/1085` is applied. Replace `ops/run-job.sh` on the host from the same release, because the key rotation job needs its own login (see below).

**Upgrade note: the web role stops reading channel ciphertext (`sql/1340`, Issue #2352).** Run 12.1.0 first: it has `sql/1085`, `sql/1086` and the code that uses them, so it keeps working while this migration is applied. A version older than 12.1.0 that is still running after the migration refuses signed webhooks until the new web application starts. With `CHANNEL_ACCOUNTS_ENABLED=true`, set `WORKER_DATABASE_URL` to the `awcms_worker` login before the migration: `email:dispatch`, `whatsapp:dispatch` and `whatsapp:media:fetch` fall back to `DATABASE_URL` without it, and `awcms_app` can no longer open a tenant's channel credential. On that fallback:

- `email:dispatch` sends nothing from a tenant's own sender: it holds each such message (`SECRET_STORE_UNAVAILABLE`, log event `email.dispatch.sender_credential_refused`), fails it for good once it is more than one hour old, and still exits 0. Messages from the deployment sender are not affected.
- `whatsapp:dispatch` and `whatsapp:media:fetch` hold a tenant's messages and files; nothing is sent or fetched, and the usual limits on how long a held item waits still apply.
- Jobs with a database role of their own, such as `telegram-engagement:dispatch`, never use that fallback and are not affected.

Going back to 12.1.0 needs no database change, but its `security:readiness` then fails the runtime-role grant check, reporting that `awcms_app` is missing `SELECT` on `awcms_channel_secrets`. That finding is expected: the 12.1.0 application works with the column grant. Going back further needs a forward migration that grants the table `SELECT` again.

**Upgrade note: end of a tenant's service (`sql/1171`, `sql/1172`, Issue #1698).** Run the migrations before the new code starts. If the code starts first, suspending and restoring a tenant fail until the migrations have run. See the [end of service runbook](tenant-end-of-service-runbook.md) for who holds the new permission.

**Operator-only commands are refused by `run-job.sh` (Issue #1131).** `bench:booking`, `config:validate`, `security:readiness`, `subject-data:coverage:check` and `telegram:webhook:register` (`OPERATOR_ONLY_TARGETS` in the generator) need a variable the runner never copies, or are CI gates. In a job container `security:readiness` cannot resolve the platform tenant and prints a report that looks real, so `ops/run-job.sh <target>` now exits 1 for them before it calls docker, and names the reason. The list is a generated block inside `run-job.sh` between `# BEGIN GENERATED` and `# END GENERATED` markers (regenerate with `bun run jobs:env-allowlist:generate`; `bun run jobs:env-allowlist:check` fails when it is stale), so replace `run-job.sh` from the same release as the env files. The runner also refuses a target that is not a plain package-script name (a path such as `./scripts/security-readiness.ts`, an option or anything containing spaces or `;`), because `bun run <path>` would otherwise run a file past the by-name refusal. Run these commands with the deployment's full environment, as before.

### Job-only secret file for `social-publishing:token-exchange` (ADR-0174 slice S2)

The web application refuses to start with `SOCIAL_META_APP_SECRET` (or `_NEXT`) or `SOCIAL_TOKEN_DATABASE_URL` in its environment, and the runner copies a job's secrets from the web container, so these three never reach the job that way. For this one dedicated-role job the runner reads a host file instead:

`${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/social-publishing:token-exchange.env`, `NAME=value` lines, owner = the user that runs `run-job.sh`, **mode 0600 or stricter**:

```
SOCIAL_TOKEN_DATABASE_URL=postgres://awcms_social_token:<secret>@<host>:5432/awcms   # required
SOCIAL_META_APP_SECRET=<meta app secret>                                            # optional
SOCIAL_META_APP_SECRET_NEXT=<rotation value>                                        # optional
SOCIAL_META_APP_SECRET_INSTAGRAM=<Instagram App secret>                             # optional (Issue #1147; the refresh job needs none)
```

The runner **refuses** (exit non-zero, naming the file or variable, never a value) when the file is missing or a symlink, its mode lets group or other in (or sets an execute bit), its owner is not the runner's user, a line is malformed or has a CR, a variable outside the three above appears (`DATABASE_URL`, `WORKER_DATABASE_URL` and `SETUP_DATABASE_URL` get their own message), a variable repeats, or `SOCIAL_TOKEN_DATABASE_URL` is absent or blank. Values are appended to the runner's 0600 temporary env file and handed to the job container through `--env-file`; they are never echoed, logged or placed on a command line. No other job reads the directory. The list lives in `JOB_SECRET_FILE` in `scripts/jobs-env-allowlist.ts` (only a dedicated-role job may be listed); `tests/jobs-runner-secret-file.test.ts` runs the real runner against a fake `docker`. Install: `install -d -m 0700 /etc/awcms/job-secrets` and create the file with `umask 077`.

**`social-publishing:token-refresh` (ADR-0174 slice S3) has its OWN file**, `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/social-publishing:token-refresh.env`, with the same rules (mode 0600 or stricter, the runner's owner, no symlink, no repeat, no shared login) and exactly one variable:

```
SOCIAL_TOKEN_DATABASE_URL=postgres://awcms_social_token:<secret>@<host>:5432/awcms   # required; the same login as the exchange
```

No provider client secret is listed yet: no connector registers a refresher, and the secret a future connector needs is added to this entry of `JOB_SECRET_FILE` in that connector's change, so the refresh job holds nothing it does not use. The two jobs are separate files on purpose: a leak of one file is not a leak of the other job's optional secrets. Until a connector registers a refresher the job is a no-op, but the runner still refuses it without the file, like any listed job.

**`channel-accounts:secrets:rekey` (Issue #2352) has its own file too**, `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/channel-accounts:secrets:rekey.env`, with the same rules and exactly one variable:

```
CHANNEL_SECRETS_REKEY_DATABASE_URL=postgres://awcms_channel_secret_rekey:<secret>@<host>:5432/awcms   # required
```

An operator needs it for a key rotation only: give the role `LOGIN` and a password (`ALTER ROLE awcms_channel_secret_rekey LOGIN PASSWORD '...'`), write the file, run the job until it exits 0, then set the role back to `NOLOGIN PASSWORD NULL` and delete the file. The key ring still comes from the web container.

### Hard time limit, skip trace and last-success age of scheduled jobs (Issue #2002)

Every crontab line wraps `run-job.sh` in `flock -n`. Before this change a job that
hung held its lock forever, every later tick was skipped, and nothing said so.

- **Time limit.** `run-job.sh` runs the job container under
  `timeout --signal=TERM --kill-after=30s` and gives it a name
  (`awcms-job-<job>-<epoch>-<pid>`). The default limit is **twice the job's
  shortest cron interval, never below 300 seconds**: the generated crontab line
  passes the interval as `AWCMS_JOB_INTERVAL_SECONDS` (the interval lives in the
  descriptor's `schedule`, which `run-job.sh` cannot see). Set
  `AWCMS_JOB_MAX_SECONDS` to fix the limit outright, `AWCMS_JOB_MIN_MAX_SECONDS`
  to move the 300 s floor, or `AWCMS_JOB_DEFAULT_MAX_SECONDS` (default 21600) for
  a run by hand, which has no interval. On a timeout the runner exits `124` (or
  `137` after the KILL), logs `TIMEOUT: ...` and runs `docker rm -f` on its OWN
  container name, because `timeout` only kills the docker client. A hung job
  therefore ends, its `flock` is released, and the next tick runs.
- **Skip trace.** The line uses `flock -n -E 111`. `flock -n` alone exits 1 both
  when the lock is held and when the job itself exits 1, so a failure would be
  mislabelled a skip; `111` is returned only for a held lock. A trailing `||`
  appends `<timestamp> run-job: SKIPPED <job>: the previous run still holds the
lock` to the job's own log. Any other non-zero status keeps its code.
- **Last success.** After a run that exits 0, `run-job.sh` writes
  `$AWCMS_JOB_STATE/<job>.last-success` (`<epoch> <interval>`, default
  directory `state/` beside the script; the crontab sets
  `/opt/awcms-jobs/state`). A failed or timed-out run does not touch it. The
  directory is on the host, not under the `$AWCMS_JOBS_DATA_DIR` mount.
  `ops/synthetic-check.sh` reads it (same `AWCMS_JOB_STATE`) and fails a job
  whose last success is older than three of its own intervals; a job run by hand
  (interval `0`) reports its age and never alarms. A job that has never
  succeeded has no stamp and is invisible to this probe.

**Operator action.** Install the regenerated crontab and the new `run-job.sh`
and `synthetic-check.sh` together (the runner refuses on drift from the jobs
image). `timeout` and `flock` are from util-linux/coreutils and already present.
A job that legitimately runs longer than its limit needs `AWCMS_JOB_MAX_SECONDS`
on its own crontab line.

### Hardened job containers (Issue #1997)

The job container used to run with Docker's default capabilities, a writable root
filesystem and no memory, CPU or process bound, while holding the database and
worker credentials. `ops/run-job.sh` now starts it with:

```text
--read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m
--cap-drop ALL --security-opt no-new-privileges --pids-limit 256
--memory ${JOB_MEMORY:-512m} --cpus ${JOB_CPUS:-1} --user ${JOB_USER:-1000:1000}
-e HOME=/tmp -e TMPDIR=/tmp -e BUN_INSTALL_CACHE_DIR=/tmp/.bun-cache
-e BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
```

The image checksum probe of Issue #1131 (`--network none --entrypoint sha256sum`)
carries the same flags (`--pids-limit 64 --memory 64m`). A `docker run` that is
not hardened is a test failure unless it is a written exception
(`tests/jobs-runner-container-hardening.test.ts`; the only exceptions are the
three legacy lines of `deploy/cron/awcms.crontab`, a manifest an operator applies
by hand and `run-job.sh` does not install; they run as container root against
bind mounts owned by other users, so `--cap-drop ALL` would break their writes
unless the operator also chooses a `--user`).

**Writable paths.** With a read-only root a job can write only to `/tmp` (tmpfs)
and to the mounted data volume (`$AWCMS_JOBS_DATA_DIR` at
`/home/bun/app/var`). Inventory of the filesystem writes reachable from the 46
job targets of `ops/awcms-jobs.crontab` (transitive imports of every
`scripts/*.ts` they run; searched for `Bun.write`, `writeFile`, `mkdir`,
`createWriteStream`, `rename`, `mkdtemp`, `tmpdir`):

| Writer                                                        | Target                                                                     | Under                     |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------- |
| `data-lifecycle:archive-purge` (`local-archive-adapter.ts`)   | `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH`, default `./var/data-lifecycle-archive` | the volume                |
| `reporting:exports:dispatch` (`local-export-adapter.ts`)      | `REPORTING_EXPORT_ROOT_PATH`, default `./var/reporting-exports`            | the volume                |
| any job with `--json-output=<path>` (`writeJobTelemetry`)     | the path given; no crontab line passes it                                  | `/tmp` or the volume only |
| the Bun runtime (transpiler cache, install cache, temp files) | redirected by the `-e` flags above                                         | `/tmp`                    |

No other job writes to the filesystem (the object-sync, news-media and OMES
jobs only read). A `*_ROOT_PATH` set outside `var/` was already logged as a
warning by the runner; with a read-only root it now also fails at the first
write, so the warning is the early signal. `data-lifecycle:archive-purge` is
refused (exit 1) when `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` points outside `var/`
or contains `..`, because it deletes rows it has archived (Issue #1397). `/tmp`
is a 64 MB tmpfs and counts against the memory limit.

**Memory and CPU limits.** Defaults 512 MB and 1 CPU for every job, set on the
host (the cron environment): `JOB_MEMORY` and `JOB_CPUS` for all jobs, and
`JOB_MEMORY_<JOB>` / `JOB_CPUS_<JOB>` for one job, where `<JOB>` is the target
upper-cased with every character outside `A-Z0-9` turned into `_`
(`JOB_MEMORY_REPORTING_EXPORTS_DISPATCH=2g` for `reporting:exports:dispatch`).
Memory is `<digits>[b|k|m|g]`, CPUs a positive number. A malformed value, a zero limit (Docker reads `0`, `00`, `0.0` as unlimited), or a
`JOB_USER` that is root in any spelling (`0`, `00`, `000:0`, `root`; user or group), **refuses the run (exit 1)** instead of falling back to
the default. A job killed for exceeding its memory exits `137` well before its
time limit; the runner then logs `KILLED: ... likely out of memory` naming the
variable to raise, instead of the misleading `TIMEOUT`.

**The job user and the data directory.** The container runs as `JOB_USER`
(default `1000:1000`, the `bun` user of the image). A data directory created by
an earlier release is owned by root, so the artefact jobs could no longer write.
The runner checks the directory before starting (numeric `uid:gid` only): the two
jobs that write there are **refused** with the exact `chown`; every other job
only logs the warning and runs.

**Operator action, once per host, before installing the new `run-job.sh`:**

```bash
chown -R 1000:1000 "${AWCMS_JOBS_DATA_DIR:-/var/lib/awcms-jobs}"   # or set JOB_USER to the directory's owner
```

Then install `run-job.sh` (the runner refuses on drift from the jobs image),
watch one tick of every job, and raise `JOB_MEMORY_<JOB>` for any job that logs
`KILLED`. Rollback: install the previous `run-job.sh` together with its image.

**Distroless jobs stage: evaluated, not done.** Moving the `jobs` stage to
`oven/bun:<pin>-distroless` (as the application image did in Issue #1785) would
remove the Debian userland from the container that holds the credentials, but
three things in the runner depend on a shell and `coreutils` that a distroless
image does not have, so it is not a drop-in:

1. `bun run <target>` runs a `package.json` script through `/bin/sh` on POSIX; with no
   shell it fails. The runner would have to resolve each target to its file and
   run `bun scripts/<file>.ts` (a second source of truth beside `package.json`,
   which `modules:jobs:check` would have to guard).
2. The drift check of Issue #1131 uses `--entrypoint sha256sum`; it would need a
   `bun` one-liner instead.
3. The stage needs `scripts/`, `src/` and `node_modules` copied from a build stage
   with no `RUN`, as `runtime` already does, and has no `apt`/`curl`/`sh` to
   debug a failing job with.

Benefit versus this change: capabilities, filesystem, resources and user are
already bounded by the flags above, so the remaining gain is fewer OS packages
(the same class of findings Issue #1785 measured on the app image, not
re-measured for `jobs`). Recommendation: do it as its own change, after this
one has run in production, with the three items above as its acceptance
criteria and a rehearsal like the one in §Distroless runtime image. Nothing was
built or measured for this evaluation.

### The jobs image carries the runner and both env files; the runner refuses on drift (Issue #1131, L5)

`ops/run-job.sh`, `ops/awcms-jobs.env-global` and `ops/awcms-jobs.env-scoped` are copied to the host by hand, while the jobs image (`ghcr.io/ahliweb/awcms-jobs`, `:latest` unless pinned) arrives on its own schedule. A newer image can read a scoped secret in a job that an older host `awcms-jobs.env-scoped` does not grant; the job then runs without it and the push and Telegram resolvers answer a non-retryable "misconfigured" provider. So:

- `Dockerfile.production` (stage `jobs`) copies exactly those three files to `/home/bun/app/ops/`. The env files list variable **names** and `<job> <VAR>` grants only, never a value (`tests/jobs-image-ops-files.test.ts` asserts this line by line), so no secret is baked into the image.
- Before any job container starts, and after the app-container check, `run-job.sh` runs one `docker run --rm --network none --entrypoint sha256sum <image> ...` and compares the SHA-256 of its **own** host copies (the script itself, the global file and the scoped file, wherever `AWCMS_JOBS_ENV_GLOBAL` / `AWCMS_JOBS_ENV_SCOPED` point) with the image's. Any difference, an unreadable host file, or an image that lacks the files (built before this change, or the legacy local build from `$AWCMS_JOBS_CONTEXT`) exits 1 with both digests and the fix. There is no switch to skip the comparison. The existing `# awcms-jobs-env-fingerprint:` pair check still runs afterwards, on the files that passed.

**Operator action, once per release that changes any of the three files** (and once now):

1. Pull the new jobs image (`docker pull ghcr.io/ahliweb/awcms-jobs:<tag>`).
2. Install the image's copies next to `run-job.sh`. Write each to a temporary file and `mv` it into place; never redirect into a script that cron may be executing:

```bash
IMG=ghcr.io/ahliweb/awcms-jobs:latest
for f in awcms-jobs.env-global awcms-jobs.env-scoped run-job.sh; do
  docker run --rm --entrypoint cat "$IMG" "/home/bun/app/ops/$f" > "/path/to/ops/.$f.new" \
    && mv "/path/to/ops/.$f.new" "/path/to/ops/$f"
done
chmod 755 /path/to/ops/run-job.sh
```

Do this before the image that carries the change becomes the one cron pulls (a Coolify prune followed by a pull of `:latest` is how it arrives). Until the host matches, **every** job refuses to run, which is the intended fail-closed behaviour: a skipped tick is visible in `$AWCMS_JOB_LOG`, a job running without its secret is not.

**Trade-offs.** Operational cost: a release that changes `run-job.sh` or an env file now needs a host copy before its image is used, where before a stale host copy ran silently. Rollback: pinning `AWCMS_JOBS_IMAGE` to an older image works only if the host files are that image's too; use step 2 with the pinned image's tag, which restores the matching files. Reading the env files from the image on every tick was rejected for the env files' sake alone: `run-job.sh` itself would still have to be compared (it is the thing doing the reading), and the host files are the reviewed, auditable copy an operator can diff. The bootstrap is a one-time manual copy: a host runner older than this change does not compare anything.

## Distroless runtime image and the mandatory deploy rehearsal (Issue #1785)

Owner decision of 2026-12-07: the application image (`Dockerfile.production`, stage `runtime`, the one a bare `docker build` and `release.yml` produce) starts from `oven/bun:<pin>-distroless@sha256:<index digest>` instead of the full Debian `oven/bun:<pin>`. The proposal reports (OSV-Scanner v2.7.1, measured downstream on this stage, not re-measured here) 694 MB to 476 MB, critical/high OS findings 2/71 to 1/6, and findings with a fixed version 0/54 to 0/3: the 54 that disappear have fixes only in newer Debian releases, so `apt-get upgrade` could never close them. The `jobs` image keeps the full base.

What is different for an operator:

| Before                                                            | Now                                                                                                                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker exec <app> sh`, `docker exec <app> printenv`              | Neither exists, nor any other binary. See §Debugging a container without a shell.                                                                                          |
| `ops/run-job.sh` read the env with `docker exec <app> printenv`   | It reads `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}'`: same names and values (`printenv` added only `HOME`, `HOSTNAME`).                          |
| user `bun` (uid 1000)                                             | `USER 1000:1000`, numeric: same uid, so a volume that was writable stays writable. `/home/bun/app` itself is root-owned: the process reads there, it does not write there. |
| `CMD ["bun", ...]` behind the base image's `docker-entrypoint.sh` | `ENTRYPOINT []` plus the same `CMD`; the base's entrypoint is `/usr/local/bin/bun`, which would otherwise turn the command into `bun bun ./dist/...`.                      |
| `HEALTHCHECK CMD bun -e "..."` (shell form)                       | The same probe, exec form (`CMD ["bun", "-e", "..."]`).                                                                                                                    |
| `apt-get upgrade` closed fixable Debian CVEs on every rebuild     | There is no apt in the image; the way to pick up a base fix is a new pin (below).                                                                                          |

The pin is a **digest of the multi-arch index**, with the tag kept in the reference. To move it: `docker buildx imagetools inspect oven/bun:<pin>-distroless` prints the `Digest:`; edit the tag and the digest together; run the rehearsal below. `bun run deps:freshness` still compares the tag with the newest one and now reports a digest that no longer matches the tag. `tests/runtime-image-distroless.test.ts` fails on a tag without a digest, a version other than `packageManager`, a `RUN` in the stage, a shell-form `CMD`/`HEALTHCHECK`, a missing `ENTRYPOINT []`, or a non-numeric/root `USER`.

### Deploy rehearsal (mandatory before the FIRST production deploy of this image)

The tests above are static: nothing in CI starts this image. The owner's condition for the adoption is therefore a rehearsal by the **operator**, on a non-production host (not the production Coolify application), before the first production deploy; the issue stays open until the evidence below is recorded. Rehearse with the production-shaped environment variables and a throwaway database, never the production one.

1. **Image shape.** Build (`docker build -f Dockerfile.production --target runtime -t awcms-rehearsal .`) or pull the release image, then `docker image inspect --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{.Config.User}}' <image>` must print `[] ["bun","./dist/standalone-entry.mjs"] 1000:1000`.
2. **Start and health.** Start it with the rehearsal environment. It must still be running after the `HEALTHCHECK` start period (10 s), `docker inspect --format '{{.State.Health.Status}}' <container>` must reach `healthy` (this proves `bun` resolves on `PATH` in exec form and the probe works without a shell), and `/api/v1/health` must answer 200 through the same proxy path Coolify will use.
3. **Real work, not just liveness.** `/api/v1/database/pool/health` reports `databaseReachable`; one authenticated admin page loads; `/api/v1/modules/<moduleKey>/health` shows `migrations_applied`/`openapi_documented` passing (these read `sql/`, `openapi/`, `asyncapi/` from the working directory); if OMES is enabled, `/admin/omes/arsitektur` loads its vendored contracts. `docker logs <container>` has no `EACCES`, `ENOENT` or `Module not found`.
4. **Volumes.** If a volume is mounted at `/home/bun/app/var` (report export downloads), confirm uid 1000 can read it from inside the container (a download of an existing export succeeds).
5. **Jobs through `ops/run-job.sh`, against THIS container.** Install the image's copies of `run-job.sh` and both env files (§The jobs image carries the runner), then run one job that is safe to repeat (`ops/run-job.sh logs:audit:purge --dry-run`) and one that needs a scoped or dedicated-role secret if production uses it (for example `social-publishing:token-exchange`). The log must show `copied N environment variables from <app>`, the job container must start and exit 0, the run must need no `docker exec` at all, and the job log must contain **no secret value**.
6. **Coolify specifics.** The application has no custom health check command; the Coolify web terminal for this container will not open (there is no shell); a Coolify redeploy replaces the container and the next `run-job.sh` tick finds the new one by name.
7. **Rollback rehearsal.** Redeploy the previous (Debian-based) release image on the same rehearsal host, confirm it starts and is `healthy`, and that `ops/run-job.sh` still runs a job against it (`docker inspect` works on the old image too, which is what makes the rollback safe).
8. **Record the evidence in Issue #1785:** the image reference with its digest (`docker image inspect --format '{{index .RepoDigests 0}}' <image>`), the date, the operator, and the result of each of the eight steps. A failed step is a finding, not a retry: report it before any production deploy.

**Rollback in production** is the ordinary Coolify one (§Rollback): redeploy the previous image tag. Nothing in the database or the job host files changes with this image, so there is no data step. `ops/run-job.sh` from this release works against both the old and the new application image.

### Debugging a container without a shell

- Logs and state: `docker logs --tail 200 <container>`, `docker top <container>`, `docker stats --no-stream <container>`, `docker inspect --format '{{.State.Health.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' <container>`.
- **Never run `docker inspect <container>` bare**: its `.Config.Env` is every secret the app holds. Always pass `--format` selecting only what you need. `ops/run-job.sh` does the same and writes the values only to a mode-0600 temporary file.
- Files: `docker cp <container>:/home/bun/app/dist - | tar -t | head` lists the shipped build without running anything inside it.
- A shell next to it, when logs are not enough: `docker run --rm -it --user 1000:1000 --pid container:<container> --network container:<container> --entrypoint sh oven/bun:<pin>` shares its process and network namespaces (`ps`, `bun -e "fetch('http://localhost:4321/api/v1/health')..."`, and `ls /proc/1/root/home/bun/app` for its filesystem; that image has no `curl`). The same-uid requirement for `/proc/1/root` is expected from kernel rules but **confirm it during the rehearsal** rather than discover it during an incident.
- Migrations and every CLI keep their own one-shot container (§One-shot migration, §Scheduled dispatchers); nothing was ever supposed to be run inside the app container.

## Telegram webhook: do not log response bodies

If `TELEGRAM_ENABLED=true`, the verification PIN (Issue #1008) is returned **in the HTTP response body** of `POST /api/v1/telegram/webhook` (the Bot API's webhook-reply form). A reverse proxy, WAF, API gateway or APM agent in front of the app must therefore **not log or capture response bodies for `/api/v1/telegram/webhook`** (nor request bodies, which carry chat ids). The app itself never logs them. The PIN is short-lived (10 minutes), hashed at rest and limited to five wrong answers, but a body log would hand it to whoever reads the log.

## Rollback

- **Registry image (Pattern 2)**: rollback = redeploy the previous image tag in Coolify. Because `Dockerfile.production` is immutable per build, a pure application rollback is a fast operation.
- **Migration caution**: an image rollback does **not** automatically undo schema migrations already applied. If the new deploy included a breaking migration, rolling the image back to the old version can leave the old app running against an incompatible new schema. Test that migrations are backward-compatible (expand-first) before deploying, and make sure a restore from backup really is available as the schema rollback path (§Backup — that is exactly why its verify-only drill is mandatory, not ceremonial) — for financial/payroll modules, test extra carefully, because a botched rollback can trigger transaction data inconsistencies.
- **Build-from-repo (Pattern 1)**: rollback = redeploy the previous Git commit/tag in Coolify.
- **Distroless runtime (Issue #1785)**: the same operation. A release before the distroless change is a Debian-based image; `ops/run-job.sh` works against it and against the distroless one. Rehearse the rollback once (§Deploy rehearsal, step 7) before the first production deploy.

## Security — single VPS and multiple applications

This checklist applies to both topologies (single-app and multi-app); points marked **(multi)** are specifically relevant when several applications share one VPS/Coolify:

- SSH key-only, root login restricted per the server/VPS provider policy.
- Firewall: only open the ports you need — `80`/`443` public, SSH restricted by IP/VPN where possible, the Coolify dashboard restricted if the VPS faces the internet directly.
- Create the Coolify admin account immediately after installation — do not leave the dashboard without a configured admin account.
- Database public port **disabled by default** — open it only when needed, restricted by firewall/IP/VPN, and use SSL when it crosses a public network.
- App and database on the same internal network use the internal hostname, not a public URL.
- Scheduled PostgreSQL backups to S3-compatible storage/R2, plus periodic restore drills.
- Monitor CPU/RAM/disk/I/O — builds, Coolify, the app, the database, backups, and logs all share the same host resources; set up resource limits/reservations if one application/database risks eating the shared resources.
- Log/audit retention active (`AUDIT_LOG_RETENTION_DAYS`, `bun run logs:audit:purge`).
- Update Docker/Coolify regularly.
- **(multi)** Per-application secrets must not be reused — see §Multi-application topology above.
- **(multi)** Database isolation per application (a separate database, or at minimum a separate schema+role) — see §PostgreSQL options.
- **(multi)** Backup/restore per application/database, not one combined cross-application backup.

## See also

- [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md) — why this repo deploys to one environment, why `staging` was removed from the profile vocabulary, and what was given up along with it.
- [`deployment-profiles.md`](deployment-profiles.md) — the three deployment profiles (`development`/`production`/`offline-lan`), the two-role database model, and the `docker-compose.yml` vs `Dockerfile.production` comparison.
- [`database-migrations.md`](database-migrations.md) §Step 0 — the backup + restore drill procedure that must precede every migration.
- `deploy/backup/backup-postgres.sh`, `deploy/backup/restore-postgres.sh` — the real scripts; each file's comment header is its documentation (env vars, modes, limits deliberately left unimplemented).
- [`database-capacity-runbook.md`](database-capacity-runbook.md) — the cross-instance connection capacity model, mandatory to check before raising the application replica count.
- `Dockerfile.production` — the registry-based production image, real at the repo root and used by the `build` job in `release.yml`.
- [The official Coolify documentation](https://coolify.io/docs) — installation, applications, databases, backups, and resource monitoring at the platform level (out of scope for this document, which focuses on AWCMS-specific configuration).
