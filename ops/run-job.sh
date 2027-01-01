#!/usr/bin/env bash
#
# AWCMS job runner (host side) — the thing every line of `awcms-jobs.crontab`
# calls.
#
# WHY IT EXISTS
#
# The production runtime image (`Dockerfile.production`, stage `runtime`) ships
# only `dist/`, `node_modules/` and `package.json`. None of the 32 job targets in
# the module registry can execute there — `bun run logs:audit:purge` answers
# `Module not found "scripts/audit-log-purge.ts"`. The `jobs` stage of the same
# Dockerfile is the same commit WITH `scripts/` and `src/`, and this script runs
# jobs in that image.
#
# WHY IT IS IN THE REPO
#
# It used to live only on the host, beside a hand-copied snapshot of the source
# used as a docker build context. That worked and it did not follow releases: a
# deploy changed the app while the snapshot stayed put, so the cron ran the
# PREVIOUS release's code against the NEW schema until somebody remembered to
# refresh it, and nothing reported that. Versioning the runner here means the
# scheduler and the app are updated by the same act.
#
# IMAGE RESOLUTION, in order:
#
#   1. `$AWCMS_JOBS_IMAGE` — an explicit pin, for a rollback or a test.
#   2. `ghcr.io/ahliweb/awcms-jobs:<tag>` — published by `release.yml` from the
#      same commit as the app image. Pulled if absent locally.
#   3. A local build from `$AWCMS_JOBS_CONTEXT` — the legacy path, kept because
#      Coolify prunes unreferenced images after every deploy and `awcms-jobs` is
#      never referenced by a running container, so it IS deleted every time.
#      Observed 2026-08-14: the first run after a redeploy failed with
#      `pull access denied for awcms-jobs`.
#
# IMAGE vs HOST DRIFT (Issue #1131, L5)
#
# This script and its two generated env files are copied to the host by hand,
# while the jobs image is pulled (`:latest` by default) on its own schedule. A
# newer image can add a reader of a scoped secret to a job that an older host
# `awcms-jobs.env-scoped` does not grant: the job then runs without the secret
# and the push / telegram resolvers answer a non-retryable "misconfigured".
# So `Dockerfile.production` (stage `jobs`) ships `run-job.sh` and both env
# files under `$CONTAINER_WORKDIR/ops/`, and before any job starts this runner
# compares the SHA-256 of its three host files with the image's and REFUSES on
# any difference, a missing image copy included. The files list variable NAMES
# only, never values, so shipping them in the image bakes in no secret.
# There is no bypass switch: the fix is to install the image's copy.
#
# Usage:
#   run-job.sh <bun-run-target> [extra args...]
#   run-job.sh logs:audit:purge --dry-run
set -euo pipefail

JOB="${1:?usage: run-job.sh <bun-run-target> [args...]   e.g. run-job.sh email:dispatch --dry-run}"
shift

IMAGE="${AWCMS_JOBS_IMAGE:-}"
REGISTRY_IMAGE="${AWCMS_JOBS_REGISTRY:-ghcr.io/ahliweb/awcms-jobs}"
TAG="${AWCMS_JOBS_TAG:-latest}"
CONTEXT="${AWCMS_JOBS_CONTEXT:-${HOME}/awcms-jobs}"
APP_FILTER="${AWCMS_APP_FILTER:-n3gg3qudm91kqdy62znmyxuq}"
NETWORK="${AWCMS_DOCKER_NETWORK:-coolify}"

# The container's WORKDIR (`Dockerfile.production`) and the directory the two
# artefact-writing jobs default to underneath it. `data-lifecycle:archive-purge`
# writes `./var/data-lifecycle-archive` and `reporting:exports:dispatch` writes
# `./var/reporting-exports`, both relative to the working directory — so ONE
# mount at `var/` covers both without either job needing to be told anything.
CONTAINER_WORKDIR="${AWCMS_JOBS_WORKDIR:-/home/bun/app}"
DATA_DIR="${AWCMS_JOBS_DATA_DIR:-/var/lib/awcms-jobs}"

# The generated companions to this script. Kept beside it deliberately: a runner
# deployed without them must fail loudly rather than fall back to a partial
# environment, because a job missing a variable takes the code's default, does
# the inert thing, and reports success.
#
# `awcms-jobs.env-global` is what EVERY job gets. It is NOT called
# `awcms-jobs.env-allowlist` (Issue #1120): that older name held every variable,
# the job-specific secrets included, and was read by the previous runner. An old
# runner that finds only its old file keeps working with the old, complete list;
# this runner finds only the new names and refuses without them. Reusing the old
# name would have let a half-deployed host hand every job every secret.
GLOBAL="${AWCMS_JOBS_ENV_GLOBAL:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/awcms-jobs.env-global}"

# The job-scoped secrets (Issue #1120): `<job-target> <VAR>` lines. A secret in
# here is NOT in the global file, so it reaches only the job named on its line.
# Same fail-closed rule as the global file: without it a job that reads one of
# these would see it as unset, take the inert default, and report success — so a
# runner deployed without it refuses to run anything.
SCOPED="${AWCMS_JOBS_ENV_SCOPED:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/awcms-jobs.env-scoped}"

log() { echo "$(date -Is) run-job.sh: $*"; }

# The target must be a package script NAME, nothing else (Issue #1131, L4).
# `bun run <path>` runs a file, so `run-job.sh ./scripts/security-readiness.ts`
# would walk straight past the by-name refusal below. Real targets are
# lower-case words joined by `:` and `-`.
case "$JOB" in
  -* | *[!A-Za-z0-9:_-]*)
    log "job target must be a package script name (letters, digits, ':', '-', '_'); refusing" >&2
    exit 1
    ;;
esac

# Operator-only commands never run in a job container (Issue #1131, L4).
# GENERATED from OPERATOR_ONLY_TARGETS: run `bun run jobs:env-allowlist:generate`
# after changing that list; `bun run jobs:env-allowlist:check` fails when this
# block is stale. It is before every docker call on purpose.
# BEGIN GENERATED: operator-only targets (bun run jobs:env-allowlist:generate)
# Source: OPERATOR_ONLY_TARGETS in scripts/jobs-env-allowlist.ts, where each
# entry carries its reason. Do not edit between the markers; regenerate.
case "$JOB" in
  bench:booking | config:validate | database:capacity:check | database:pgbouncer:verify | db:expected-privileges:check | domain-events:consumers:check | erasures:replay | identity-access:granter-bounds:report | identity:reset-link | jobs:env-allowlist:check | jobs:env-allowlist:generate | ops:restore-drill | outbound:release | security:readiness | subject-data:coverage:check | telegram:webhook:register)
    log "$JOB is an operator-only command and does not run in a job container; refusing" >&2
    log "  It needs variables the runner never copies (or is a CI/developer gate), so" >&2
    log "  it would run against a partial environment and print a misleading report." >&2
    log "  Run it with the full deployment environment instead (docs/awcms/deploy-coolify.md)." >&2
    exit 1
    ;;
esac
# END GENERATED: operator-only targets

# CONTAINER HARDENING (Issue #1997). Every job container runs with the minimum
# kernel capabilities and resources: read-only root filesystem, a small tmpfs
# for /tmp, no capabilities, no privilege gain, bounded processes, memory and
# CPU, and an explicit non-root user. The values below are the DEFAULTS; each is
# overridable on the HOST (the cron environment), and memory and CPU can also be
# set for ONE job without touching the others:
#
#   JOB_MEMORY / JOB_CPUS / JOB_USER             every job
#   JOB_MEMORY_<JOB> / JOB_CPUS_<JOB>            one job; <JOB> is the target
#       upper-cased with every character outside [A-Z0-9] turned into `_`, e.g.
#       JOB_MEMORY_REPORTING_EXPORTS_DISPATCH=2g for `reporting:exports:dispatch`.
#
# A malformed value REFUSES the run (exit 1): a typo that silently fell back to
# the default would hide the very limit the operator tried to change.
JOB_KEY=$(printf '%s' "$JOB" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')

# $1 = variable stem (JOB_MEMORY or JOB_CPUS), $2 = default. Prints the per-job
# value when set, else the global one, else the default.
job_setting() {
  local per_job_name="${1}_${JOB_KEY}" value
  value="${!per_job_name:-}"
  if [ -z "$value" ]; then
    local global_name="$1"
    value="${!global_name:-$2}"
  fi
  printf '%s' "$value"
}

JOB_MEMORY_LIMIT=$(job_setting JOB_MEMORY 512m)
JOB_CPUS_LIMIT=$(job_setting JOB_CPUS 1)
JOB_RUN_USER="${JOB_USER:-1000:1000}"

case "$JOB_MEMORY_LIMIT" in
  "" | *[!0-9bkmgBKMG]* | [bkmgBKMG]* | *[bkmgBKMG]?*)
    log "memory limit '$JOB_MEMORY_LIMIT' for $JOB is not <digits>[b|k|m|g] (e.g. 512m); refusing" >&2
    exit 1
    ;;
esac
# Docker reads a zero limit (`0`, `00`, `0m`) as UNLIMITED, which is the opposite
# of the request.
JOB_MEMORY_DIGITS="${JOB_MEMORY_LIMIT%[bkmgBKMG]}"
if [ -z "${JOB_MEMORY_DIGITS//0/}" ]; then
  log "memory limit '$JOB_MEMORY_LIMIT' for $JOB is zero, which Docker treats as unlimited; refusing" >&2
  exit 1
fi
case "$JOB_CPUS_LIMIT" in
  "" | *[!0-9.]* | *.*.* | .* | *.)
    log "cpu limit '$JOB_CPUS_LIMIT' for $JOB is not a positive number (e.g. 1 or 0.5); refusing" >&2
    exit 1
    ;;
esac
# Same for CPUs: `0`, `00`, `0.0` mean unlimited to Docker.
if [ -z "${JOB_CPUS_LIMIT//[0.]/}" ]; then
  log "cpu limit '$JOB_CPUS_LIMIT' for $JOB is zero, which Docker treats as unlimited; refusing" >&2
  exit 1
fi
# root is refused: the point of the flags above is that a compromised job is not
# root inside its container. A name or `uid[:gid]` is accepted; the ownership
# pre-flight below can only check the numeric form. Every spelling of uid 0 (`0`,
# `00`, `000:0`) and of the name `root` is refused, in the user AND the group part.
case "$JOB_RUN_USER" in
  "" | *[!A-Za-z0-9_.:-]* | *:*:* | :* | *:)
    log "JOB_USER='$JOB_RUN_USER' is not <uid|name>[:<gid|group>]; refusing" >&2
    exit 1
    ;;
esac
for part in "${JOB_RUN_USER%%:*}" "${JOB_RUN_USER#*:}"; do
  case "$part" in
    root)
      log "JOB_USER=$JOB_RUN_USER is root; job containers never run as root; refusing" >&2
      exit 1
      ;;
    *[!0-9]*) ;;
    *)
      if [ -z "${part//0/}" ]; then
        log "JOB_USER=$JOB_RUN_USER is root (uid or gid 0); job containers never run as root; refusing" >&2
        exit 1
      fi
      ;;
  esac
done

# Compare the host copies of this script and the two env files with the ones
# baked into $IMAGE (Issue #1131, L5). One `docker run` prints the image's
# SHA-256 for all three; nothing from the image is executed or copied, and the
# container has no network. Any difference, an unreadable host file or an image
# that does not carry the files (built before L5, or the legacy local build)
# refuses the run: a skewed pair is how a job ends up without its secret and
# still reports success.
verify_image_ops() {
  local image_ops="$CONTAINER_WORKDIR/ops" self sums pair name host image_sum host_sum
  local drift=0
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

  if ! sums=$(docker run --rm --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 64 --memory 64m \
    --entrypoint sha256sum "$IMAGE" \
    "$image_ops/run-job.sh" "$image_ops/awcms-jobs.env-global" "$image_ops/awcms-jobs.env-scoped" 2>/dev/null); then
    log "cannot read run-job.sh and the env files from $IMAGE (expected under $image_ops) — refusing to run $JOB" >&2
    log "  The image predates Issue #1131 L5 or is a legacy local build. Use an image" >&2
    log "  built from the same release as this runner (AWCMS_JOBS_IMAGE / AWCMS_JOBS_TAG)." >&2
    exit 1
  fi

  for pair in "run-job.sh|$self" "awcms-jobs.env-global|$GLOBAL" "awcms-jobs.env-scoped|$SCOPED"; do
    name="${pair%%|*}"
    host="${pair#*|}"
    image_sum=$(printf '%s\n' "$sums" | awk -v p="$image_ops/$name" '$2 == p { print $1 }')
    host_sum=$(sha256sum "$host" 2>/dev/null | awk '{ print $1 }') || host_sum=""
    case "$image_sum" in
      *[!0-9a-f]* | "") image_sum="" ;;
    esac
    if [ -z "$image_sum" ] || [ "${#image_sum}" -ne 64 ]; then
      log "image $IMAGE reported no usable checksum for $name — refusing to run $JOB" >&2
      drift=1
    elif [ -z "$host_sum" ]; then
      log "host file $host is not readable — refusing to run $JOB" >&2
      drift=1
    elif [ "$host_sum" != "$image_sum" ]; then
      log "host $name differs from the copy in $IMAGE — refusing to run $JOB" >&2
      log "  host $host_sum  $host" >&2
      log "  image $image_sum  $image_ops/$name" >&2
      drift=1
    fi
  done

  if [ "$drift" -ne 0 ]; then
    log "  Host files and image come from different releases. Install the image's" >&2
    log "  copies next to run-job.sh (write each to a temp file, then mv it into place):" >&2
    log "    docker run --rm --entrypoint cat $IMAGE $image_ops/<file> > <tmp>" >&2
    log "  or pin AWCMS_JOBS_IMAGE to the image that matches the host files (rollback)." >&2
    exit 1
  fi
}

if [ -z "$IMAGE" ]; then
  IMAGE="${REGISTRY_IMAGE}:${TAG}"
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    if docker pull -q "$IMAGE" >/dev/null 2>&1; then
      log "pulled $IMAGE"
    else
      # The registry image does not exist yet (it ships from `release.yml`).
      # Fall back to a local build — but CHECK FIRST whether we already built
      # one. The original version of this branch did not, so with 23 jobs on
      # timers it ran `docker build` every couple of minutes, forever. It was
      # invisible in the job's own output (each run still succeeded) and showed
      # up only as `local build complete` on every single tick.
      IMAGE="awcms-jobs:local"
      if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
        log "$REGISTRY_IMAGE:$TAG unavailable — building $IMAGE from $CONTEXT"
        docker build -q -t "$IMAGE" "$CONTEXT" >/dev/null
        log "local build complete"
      fi
    fi
  fi
fi

APP=$(docker ps --filter "name=${APP_FILTER}" --format '{{.Names}}' | head -1)
if [ -z "$APP" ]; then
  log "app container not running — skipping $JOB" >&2
  exit 1
fi

# Refuse before anything is copied or started if the host files and the image
# disagree (Issue #1131, L5). After the app-container check so a host with no
# app running does not pay a docker run for nothing.
verify_image_ops

# A failed inspect would otherwise surface only as the silent `set -e` exit of a
# pipeline further down. Say so here, naming no value.
if ! docker inspect --type container --format '{{.Id}}' "$APP" >/dev/null 2>&1; then
  log "cannot inspect app container $APP (gone since it was listed?) — refusing to run $JOB" >&2
  exit 1
fi

ENVFILE=$(mktemp /tmp/awcms-job-env.XXXXXX)
chmod 600 "$ENVFILE"
trap 'rm -f "$ENVFILE"' EXIT

if [ ! -r "$GLOBAL" ]; then
  log "global env file not readable at $GLOBAL — refusing to run $JOB" >&2
  log "  Deploy ops/awcms-jobs.env-global beside this script, or point" >&2
  log "  AWCMS_JOBS_ENV_GLOBAL at it. Running with a partial environment" >&2
  log "  makes a job take code defaults and report success." >&2
  exit 1
fi

if [ ! -r "$SCOPED" ]; then
  log "job-scoped env file not readable at $SCOPED — refusing to run $JOB" >&2
  log "  Deploy ops/awcms-jobs.env-scoped beside this script (BOTH generated" >&2
  log "  files go next to run-job.sh), or point AWCMS_JOBS_ENV_SCOPED at it." >&2
  log "  Without it a job that reads a scoped secret takes the code default" >&2
  log "  and reports success." >&2
  exit 1
fi

# Env is read from the RUNNING app container each tick, so a Coolify env change
# takes effect on the next run. The container name changes on every deploy, so it
# is resolved above and never hardcoded.
#
# It is read with `docker inspect` (the container's configured environment:
# image `ENV` plus what Coolify injected), NEVER with `docker exec ... printenv`
# (Issue #1785). The runtime image is distroless — no shell, no `printenv` — so an
# exec has nothing to run, and an exec into the one container holding every
# secret is a door this runner does not need. The names and values are the same
# ones `printenv` printed; it added only HOME and HOSTNAME, which are not in the
# allow-list. The values go straight from the pipe into the 0600 $ENVFILE below:
# never into a variable, a log line or an argument vector.
#
# Selected by exact NAME from the generated global file, not by prefix. The prefix
# pattern this replaced dropped 81 of the 171 variables the code reads —
# including both artefact-root paths, every `TENANT_DOMAIN_CLOUDFLARE_*` (because
# `^CLOUDFLARE_` is anchored and those do not start with it), and every
# `VISITOR_ANALYTICS_*` retention window that `analytics:purge` exists to
# enforce. `-F -x` on the name half is what makes a partial match impossible.
NAMES=$(grep -vE '^\s*(#|$)' "$GLOBAL" || true)

# A comments-only or blank global file makes grep exit 1, which `set -e` would
# turn into a silent exit before any message. Say why instead: a runner with no
# global names would start every job without DATABASE_URL.
if [ -z "$NAMES" ]; then
  log "global env file $GLOBAL lists no variables — refusing to run $JOB" >&2
  log "  It is empty or only comments (truncated or mis-generated). Replace it" >&2
  log "  with the awcms-jobs.env-global from the same release as run-job.sh." >&2
  exit 1
fi

# Add the secrets scoped to THIS job, after checking BOTH files, in one pass.
# Every check below refuses the run, because each one is a way for a job to end
# up with the wrong environment and still report success:
#
# - a carriage return (a CRLF checkout): `PUSH_VAPID_PRIVATE_KEY\r` is a name
#   that matches nothing, so the grant would silently not happen;
# - a line that is not exactly two fields: a skipped grant is a job missing its
#   secret;
# - a scoped VAR that is ALSO in the global file: the global file reaches every
#   job, so the scoping would be void. This is the signature of a version skew —
#   the new scoped file beside an old, complete global list;
# - no grant lines at all: an empty or truncated file would scope nothing;
# - the two files carry different fingerprints, or one has none: the generator
#   writes the SAME digest into both, so a pair that disagrees comes from
#   different releases (an old scoped file beside a new global file runs, exits
#   0, and leaves jobs without their provider secrets).
#
# The job is compared as a whole STRING (`($1 "") == (ENVIRON["JOB"] "")`, never a
# regex or prefix, and never numerically even when a target looks like a number),
# so `push:dispatch` does not match `push:dispatch:dry` or `xpush:dispatch`. It is
# passed through the environment, not `awk -v`, so a backslash in a target is not
# interpreted.
SCOPED_NAMES=$(JOB="$JOB" awk '
  /\r/ { printf "%s line %d has a carriage return (CRLF)\n", FILENAME, FNR > "/dev/stderr"; bad = 1; next }
  /^# awcms-jobs-env-fingerprint: / {
    if ((FILENAME in fp) || NF != 3 || length($3) != 64 || $3 !~ /^[0-9a-f]+$/) {
      printf "%s has a duplicate or malformed fingerprint line\n", FILENAME > "/dev/stderr"; bad = 1
    } else { fp[FILENAME] = $3 }
    next
  }
  /^[[:space:]]*(#|$)/ { next }
  FILENAME == ARGV[1] { gl[$0] = 1; next }
  NF != 2 { printf "malformed line %d: %s\n", FNR, $0 > "/dev/stderr"; bad = 1; next }
  { grants++ }
  ($2 in gl) { printf "%s is in BOTH the global file and the scoped file (stale global file?)\n", $2 > "/dev/stderr"; bad = 1 }
  ($1 "") == (ENVIRON["JOB"] "") { print $2 }
  END {
    if (grants == 0) { print "the scoped file has no grant lines" > "/dev/stderr"; bad = 1 }
    g = (ARGV[1] in fp) ? fp[ARGV[1]] : "none"
    c = (ARGV[2] in fp) ? fp[ARGV[2]] : "none"
    if (g == "none" || c == "none" || g != c) {
      printf "fingerprint mismatch: %s=%s, %s=%s (the files come from different releases, or one has no fingerprint)\n", ARGV[1], g, ARGV[2], c > "/dev/stderr"
      bad = 1
    }
    exit bad
  }
' "$GLOBAL" "$SCOPED") || {
  log "env files $GLOBAL / $SCOPED are inconsistent — refusing to run $JOB" >&2
  log "  Replace awcms-jobs.env-global, awcms-jobs.env-scoped and run-job.sh" >&2
  log "  together from the same release." >&2
  exit 1
}
if [ -n "$SCOPED_NAMES" ]; then
  NAMES=$(printf '%s\n%s\n' "$NAMES" "$SCOPED_NAMES")
fi

# DATABASE_URL is the `awcms_app` credential. A job on the worker client prefers
# WORKER_DATABASE_URL and uses DATABASE_URL only when the first is blank, so once
# the host has configured the worker role the broader login is withheld from every
# job whose code cannot reach the app client (Issue #1132). A job that can reach it
# (the one-off backfills, `telegram:chat:rekey`, a script that opens its own
# connection) keeps it. Which is which is derived from the import closure.
# BEGIN GENERATED: targets that need DATABASE_URL (bun run jobs:env-allowlist:generate)
# Source: appConnectionTargets() in scripts/jobs-env-allowlist.ts, derived from each
# target's import closure. Do not edit between the markers; regenerate.
case "$JOB" in
  blog:legacy:article-paths | blog:legacy:cutover:verify | blog:legacy:import | blog:legacy:redirects:import | blog:portable-text:backfill | changesets:policy:check | channel-accounts:oauth-state:sweep | check:astro-frontmatter:check | check:astro-scripts:check | check:docs | check:docs:translation | ci:evidence:verify | ci:local | crm-follow-up:scope-impact:report | crm-leads:scope-impact:report | data-lifecycle:registry:check | db:migrate | deps:audit:check | deps:freshness | deps:issues:sync | deps:license:check | deps:provider-changelog:check | docs:i18n:stamp | docs:i18n:stamp:check | edge-cache:vcl:smoke | email:templates:seed-defaults | entitlements:backfill | family:conformance:check | graph:artifacts:check | harness:hooks:check | hr-commission:intents:post | identity-access:permissions:backfill | identity-access:sso-jit-display-name:backfill | identity:mfa-collisions:preflight | identity:principals:preflight | modules:table-writes:check | omnichannel-inbox:sla | payroll:catalog-boundary:check | payroll:sql-boundary:check | release:verify | telegram:chat:rekey | version:check)
    WITHHOLD_DATABASE_URL=0
    ;;
  *)
    WITHHOLD_DATABASE_URL=1
    ;;
esac
# END GENERATED: targets that need DATABASE_URL

# A job that runs as its OWN database role (Issue #1156, audit H-A of PR #1260)
# receives none of the shared logins, whatever the host configured: next to its
# key ring, `DATABASE_URL` (awcms_app) or `WORKER_DATABASE_URL` (awcms_worker)
# would be a broader credential than the role it was given.
# BEGIN GENERATED: dedicated-role jobs (bun run jobs:env-allowlist:generate)
# Source: dedicatedRoleTargets() in scripts/jobs-env-allowlist.ts, derived from each
# target's import closure. Do not edit between the markers; regenerate.
case "$JOB" in
  channel-accounts:secrets:rekey | crm-leads:contacts:rekey | email:senders:verify | payroll:catalog-boundary:job | social-publishing:dispatch | social-publishing:token-exchange | social-publishing:token-refresh | telegram-engagement:dispatch | workflow:purge)
    WITHHOLD_ALL_DATABASE_URLS=1
    ;;
  *)
    WITHHOLD_ALL_DATABASE_URLS=0
    ;;
esac
# END GENERATED: dedicated-role jobs

# An app-role job whose code never opens the worker connection (audit L-5 of
# PR #1301) holds the app login and, for the senders job, the secret key ring;
# a third credential it never uses would only widen what a compromised job holds.
# BEGIN GENERATED: app-role jobs that never open the worker connection (bun run jobs:env-allowlist:generate)
# Source: appRoleTargetsWithoutWorkerClient() in scripts/jobs-env-allowlist.ts, derived
# from each app-role exception's import closure. Do not edit between the markers; regenerate.
case "$JOB" in
  channel-accounts:oauth-state:sweep | omnichannel-inbox:sla)
    WITHHOLD_WORKER_DATABASE_URL=1
    ;;
  *)
    WITHHOLD_WORKER_DATABASE_URL=0
    ;;
esac
# END GENERATED: app-role jobs that never open the worker connection

# Job-only secret files (owner decision of 2026-12-01, ADR-0174 slice S2). The web
# container must not hold the Meta app secret or the token role's login, and this
# runner copies a job's secrets from that container, so a job named below reads
# them from a host file instead: see `load_job_secret_file` further down.
# BEGIN GENERATED: job-only secret files (bun run jobs:env-allowlist:generate)
# Source: JOB_SECRET_FILE in scripts/jobs-env-allowlist.ts. Do not edit between the
# markers; regenerate.
case "$JOB" in
  channel-accounts:secrets:rekey)
    JOB_SECRET_REQUIRED="CHANNEL_SECRETS_REKEY_DATABASE_URL"
    JOB_SECRET_OPTIONAL=""
    ;;
  social-publishing:token-exchange)
    JOB_SECRET_REQUIRED="SOCIAL_TOKEN_DATABASE_URL"
    JOB_SECRET_OPTIONAL="SOCIAL_META_APP_SECRET SOCIAL_META_APP_SECRET_NEXT SOCIAL_META_APP_SECRET_INSTAGRAM"
    ;;
  social-publishing:token-refresh)
    JOB_SECRET_REQUIRED="SOCIAL_TOKEN_DATABASE_URL"
    JOB_SECRET_OPTIONAL=""
    ;;
  *)
    JOB_SECRET_REQUIRED=""
    JOB_SECRET_OPTIONAL=""
    ;;
esac
# END GENERATED: job-only secret files

# `WORKER_DATABASE_URL` counts as configured only when it is not blank after
# trimming, exactly as `readConfiguredUrl` in `src/lib/database/client.ts` reads
# it: a blank value falls back to DATABASE_URL, so the credential stays.
docker inspect --type container --format '{{range .Config.Env}}{{println .}}{{end}}' "$APP" \
  | WITHHOLD="$WITHHOLD_DATABASE_URL" DEDICATED="$WITHHOLD_ALL_DATABASE_URLS" NOWORKER="$WITHHOLD_WORKER_DATABASE_URL" awk -F= '
      NR==FNR { want[$0]=1; next }
      ($1 in want) {
        if (ENVIRON["DEDICATED"] == "1" && ($1 == "DATABASE_URL" || $1 == "WORKER_DATABASE_URL" || $1 == "SETUP_DATABASE_URL")) next
        if (ENVIRON["NOWORKER"] == "1" && $1 == "WORKER_DATABASE_URL") next
        # Issue #1733: the pool cap is decided by this runner (below), never by the web container.
        if ($1 == "AWCMS_JOB_POOL_MAX") next
        kept[++n] = $0
        if ($1 == "DATABASE_URL") db = n
        if ($1 == "WORKER_DATABASE_URL") {
          value = substr($0, length($1) + 2)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
          worker = (value != "")
        }
      }
      END {
        for (i = 1; i <= n; i++) {
          if (i == db && ENVIRON["WITHHOLD"] == "1" && worker) continue
          print kept[i]
        }
      }
    ' <(printf '%s\n' "$NAMES") - \
  > "$ENVFILE"

if [ "$WITHHOLD_ALL_DATABASE_URLS" = "1" ]; then
  log "DATABASE_URL, WORKER_DATABASE_URL and SETUP_DATABASE_URL withheld from $JOB (it runs as its own database role)"
elif [ "$WITHHOLD_WORKER_DATABASE_URL" = "1" ]; then
  log "WORKER_DATABASE_URL withheld from $JOB (it runs as awcms_app and never opens the worker connection)"
elif [ "$WITHHOLD_DATABASE_URL" = "1" ] && ! grep -q '^DATABASE_URL=' "$ENVFILE"; then
  log "DATABASE_URL withheld from $JOB (WORKER_DATABASE_URL is configured; this job never opens the app connection)"
fi

# Job-only secret file (see the generated block above). Only a job listed there
# reads one; every other job returns at once and nothing about it changes.
#
# The file is `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/<job-target>.env`,
# `NAME=value` lines. It is REFUSED, with an exit that carries no value, when:
# it is absent, a symlink or not a regular file; its mode gives group or other
# any access, or any execute bit (anything looser than 0600); its owner is not
# the user running this script; a line is not `NAME=value` or holds a CR; a name
# is outside this job's required + optional list (a shared database login gets
# its own message); a name repeats; or a required name is absent or blank.
# Values are appended to the 0600 $ENVFILE that `docker run --env-file` reads:
# never echoed, never logged, never put on a command line (visible in `ps`).
# Names and line numbers are the only things this function prints.
load_job_secret_file() {
  [ -n "$JOB_SECRET_REQUIRED$JOB_SECRET_OPTIONAL" ] || return 0

  local dir file mode owner me line lineno name value seen=" " req
  dir="${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}"
  file="$dir/$JOB.env"

  if [ -L "$file" ] || [ ! -f "$file" ] || [ ! -r "$file" ]; then
    log "job secret file $file is missing, unreadable or not a regular file — refusing to run $JOB" >&2
    log "  $JOB reads its secrets from this host file, not from the web container." >&2
    exit 1
  fi

  mode=$(stat -c '%a' "$file" 2>/dev/null) || mode=""
  owner=$(stat -c '%u' "$file" 2>/dev/null) || owner=""
  me=$(id -u)
  case "$mode" in
    "" | *[!0-7]*)
      log "cannot read the mode of $file — refusing to run $JOB" >&2
      exit 1
      ;;
  esac
  if [ $((8#$mode & 8#177)) -ne 0 ]; then
    log "job secret file $file has mode $mode; it must be 0600 or stricter — refusing to run $JOB" >&2
    exit 1
  fi
  if [ "$owner" != "$me" ]; then
    log "job secret file $file is owned by uid ${owner:-?}, not the runner's uid $me — refusing to run $JOB" >&2
    exit 1
  fi

  lineno=0
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    case "$line" in
      *$'\r'*)
        log "job secret file $file line $lineno has a carriage return — refusing to run $JOB" >&2
        exit 1
        ;;
    esac
    case "$line" in
      "" | "#"*) continue ;;
    esac
    case "$line" in
      [A-Z]*=*) ;;
      *)
        log "job secret file $file line $lineno is not NAME=value — refusing to run $JOB" >&2
        exit 1
        ;;
    esac
    name="${line%%=*}"
    value="${line#*=}"
    case "$name" in
      *[!A-Z0-9_]*)
        log "job secret file $file line $lineno has an invalid variable name — refusing to run $JOB" >&2
        exit 1
        ;;
      DATABASE_URL | WORKER_DATABASE_URL | SETUP_DATABASE_URL)
        log "job secret file $file carries $name, a shared database login; $JOB runs as its own role — refusing to run $JOB" >&2
        exit 1
        ;;
    esac
    case " $JOB_SECRET_REQUIRED $JOB_SECRET_OPTIONAL " in
      *" $name "*) ;;
      *)
        log "job secret file $file carries $name, which $JOB may not read — refusing to run $JOB" >&2
        exit 1
        ;;
    esac
    case "$seen" in
      *" $name "*)
        log "job secret file $file sets $name more than once — refusing to run $JOB" >&2
        exit 1
        ;;
    esac
    seen="$seen$name "
    [ -n "$value" ] || continue
    printf '%s=%s\n' "$name" "$value" >> "$ENVFILE"
  done < "$file"

  for req in $JOB_SECRET_REQUIRED; do
    if ! grep -q "^$req=." "$ENVFILE"; then
      log "job secret file $file lacks a value for $req — refusing to run $JOB" >&2
      exit 1
    fi
  done
  log "job secrets for $JOB read from $file (values not shown)"
}
load_job_secret_file

COPIED=$(wc -l < "$ENVFILE" | tr -d ' ')
if [ "$COPIED" -eq 0 ]; then
  log "copied 0 environment variables from $APP — refusing to run $JOB" >&2
  log "  Every job would run with no DATABASE_URL and most would still exit 0." >&2
  exit 1
fi

# Pool ceiling of THIS job process (Issue #1733). The web container's
# DATABASE_POOL_MAX (default 20) is copied above, and every cron line starts its
# own process with its own pool: ~24 jobs in one minute could claim 480
# connections against max_connections = 100 (observed: ~350 `too many clients`
# at :00/:10/:30). The code takes min(DATABASE_POOL_MAX, AWCMS_JOB_POOL_MAX), so
# the web server, which never sees this variable, keeps its own setting.
# Override on the HOST with `AWCMS_JOB_POOL_MAX=<n>` in the cron environment; the
# floor is 2 (one connection holds the job's advisory lock, one runs the work).
JOB_POOL_MAX="${AWCMS_JOB_POOL_MAX:-3}"
case "$JOB_POOL_MAX" in
  "" | *[!0-9]* | 0 | 1)
    log "AWCMS_JOB_POOL_MAX=$JOB_POOL_MAX is not an integer >= 2; using 3" >&2
    JOB_POOL_MAX=3
    ;;
esac
printf 'AWCMS_JOB_POOL_MAX=%s\n' "$JOB_POOL_MAX" >> "$ENVFILE"

# The volume the finding was really about. Without `-v`, `docker run --rm` gave
# `data-lifecycle:archive-purge` and `reporting:exports:dispatch` a filesystem
# that was deleted seconds later, while `awcms_data_lifecycle_archive_manifests`
# and `awcms_report_export_runs` recorded the artefacts as PRESENT. The README's
# restore procedure could not be executed and a scheduled export 404'd on
# download — and nothing reported either, because writing the file really did
# succeed.
mkdir -p "$DATA_DIR"

# The job container no longer runs as root, so the mounted data directory must
# be writable by $JOB_RUN_USER (Issue #1997). A host directory created by an
# earlier release is owned by root, and the two jobs that WRITE under it would
# fail with a bare EACCES deep inside their own log. Say it here, with the fix.
# Only the numeric `uid:gid` form can be checked from the host. The two writer
# jobs are refused; every other job never writes there, so it only warns.
data_dir_writable_by_job_user() {
  local uid="${JOB_RUN_USER%%:*}" gid owner_uid owner_gid mode
  case "$uid" in "" | *[!0-9]*) return 0 ;; esac
  case "$JOB_RUN_USER" in
    *:*) gid="${JOB_RUN_USER#*:}" ;;
    *) gid="$uid" ;;
  esac
  case "$gid" in "" | *[!0-9]*) return 0 ;; esac
  read -r owner_uid owner_gid mode < <(stat -L -c '%u %g %a' "$DATA_DIR" 2>/dev/null) || return 0
  [ -n "${mode:-}" ] || return 0
  [ "$owner_uid" = "$uid" ] && return 0
  [ "$owner_gid" = "$gid" ] && [ $(((8#$mode) & 8#020)) -ne 0 ] && return 0
  [ $(((8#$mode) & 8#002)) -ne 0 ] && return 0
  return 1
}
if ! data_dir_writable_by_job_user; then
  log "$DATA_DIR is not writable by JOB_USER=$JOB_RUN_USER (owner $(stat -L -c '%u:%g' "$DATA_DIR" 2>/dev/null || echo '?'))" >&2
  log "  Job containers run as that user with a read-only root filesystem. Fix once:" >&2
  log "    chown -R $JOB_RUN_USER $DATA_DIR      # or set JOB_USER to the directory's owner" >&2
  case "$JOB" in
    data-lifecycle:archive-purge | reporting:exports:dispatch)
      log "  $JOB writes under it; refusing to run" >&2
      exit 1
      ;;
  esac
fi

# A path the operator has overridden to somewhere OUTSIDE the mount is the same
# defect wearing a configuration. Named rather than silently tolerated, because
# the symptom is identical to success. The purge deletes rows once they are in
# its archive, so it is refused instead (Issue #1397). `..` leaves the mount
# whatever the prefix says.
while IFS='=' read -r name value; do
  case "$name" in
    DATA_LIFECYCLE_ARCHIVE_ROOT_PATH | REPORTING_EXPORT_ROOT_PATH)
      case "$value" in
        *..*) ;;
        ./var | var | "$CONTAINER_WORKDIR"/var) continue ;;
        ./var/* | var/* | "$CONTAINER_WORKDIR"/var/*) continue ;;
      esac
      log "WARNING: $name=$value is outside the mounted $CONTAINER_WORKDIR/var" >&2
      log "  Artefacts written there vanish with the container while the" >&2
      log "  database keeps recording them as present." >&2
      # Blank means unset: the default path is under the mount.
      if [ "$JOB" = data-lifecycle:archive-purge ] &&
        [ "$name" = DATA_LIFECYCLE_ARCHIVE_ROOT_PATH ] &&
        [ -n "${value//[[:space:]]/}" ]; then
        log "  $JOB deletes rows it has archived there; refusing to run" >&2
        exit 1
      fi
      ;;
  esac
done < "$ENVFILE"

# HARD TIME LIMIT (Issue #2002). Every cron line wraps this script in `flock -n`,
# so a job that hangs holds its lock forever and every later tick is skipped.
# The limit is `AWCMS_JOB_MAX_SECONDS` when the operator sets it, otherwise twice
# the job's cron interval (never below `AWCMS_JOB_MIN_MAX_SECONDS`, 300s): the crontab generator knows the interval (it lives in
# the descriptor's schedule) and passes it as `AWCMS_JOB_INTERVAL_SECONDS` on the
# line. A run by hand has neither, and gets `AWCMS_JOB_DEFAULT_MAX_SECONDS`.
JOB_DEFAULT_MAX="${AWCMS_JOB_DEFAULT_MAX_SECONDS:-21600}"
JOB_INTERVAL="${AWCMS_JOB_INTERVAL_SECONDS:-}"
JOB_MAX="${AWCMS_JOB_MAX_SECONDS:-}"
case "$JOB_MAX" in
  "") ;;
  *[!0-9]* | 0)
    log "AWCMS_JOB_MAX_SECONDS=$JOB_MAX is not a positive integer; ignoring it" >&2
    JOB_MAX=""
    ;;
esac
case "$JOB_INTERVAL" in
  "") ;;
  *[!0-9]* | 0)
    log "AWCMS_JOB_INTERVAL_SECONDS=$JOB_INTERVAL is not a positive integer; ignoring it" >&2
    JOB_INTERVAL=""
    ;;
esac
case "$JOB_DEFAULT_MAX" in
  "" | *[!0-9]* | 0) JOB_DEFAULT_MAX=21600 ;;
esac
JOB_MIN_MAX="${AWCMS_JOB_MIN_MAX_SECONDS:-300}"
case "$JOB_MIN_MAX" in
  "" | *[!0-9]* | 0) JOB_MIN_MAX=300 ;;
esac
if [ -z "$JOB_MAX" ]; then
  if [ -n "$JOB_INTERVAL" ]; then
    JOB_MAX=$((JOB_INTERVAL * 2))
    # A per-minute job would otherwise get 120s, which kills a run that today just
    # makes `flock -n` skip a tick or two. The floor only lifts the DERIVED value;
    # an explicit AWCMS_JOB_MAX_SECONDS is taken as written.
    if [ "$JOB_MAX" -lt "$JOB_MIN_MAX" ]; then
      JOB_MAX="$JOB_MIN_MAX"
    fi
  else
    JOB_MAX="$JOB_DEFAULT_MAX"
  fi
fi
JOB_KILL_AFTER=30

# A name so that a container which outlives the TERM can be told apart from every
# other container on the host and removed. The pid makes it ours alone: nothing
# else is ever removed by this script.
CONTAINER_NAME="awcms-job-${JOB//:/-}-$(date +%s)-$$"

# Where the last success of each job is recorded (read by `synthetic-check.sh`).
# It is on the HOST, beside this script by default, and deliberately not under
# `$DATA_DIR`, which is mounted into the job container.
STATE_DIR="${AWCMS_JOB_STATE:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/state}"

record_success() {
  local stamp="$STATE_DIR/${JOB//:/-}.last-success" tmp
  if ! mkdir -p "$STATE_DIR" 2>/dev/null; then
    log "cannot create $STATE_DIR; the last-success age of $JOB will not be recorded" >&2
    return 0
  fi
  tmp="$stamp.$$"
  if printf '%s %s\n' "$(date +%s)" "${JOB_INTERVAL:-0}" > "$tmp" 2>/dev/null && mv -f "$tmp" "$stamp" 2>/dev/null; then
    return 0
  fi
  rm -f "$tmp"
  log "cannot write $stamp; the last-success age of $JOB will not be recorded" >&2
}

log "$JOB $* (image=$IMAGE app=$APP env=$COPIED vars data=$DATA_DIR limit=${JOB_MAX}s mem=$JOB_MEMORY_LIMIT cpus=$JOB_CPUS_LIMIT user=$JOB_RUN_USER name=$CONTAINER_NAME)"
SECONDS=0
set +e
timeout --signal=TERM --kill-after="${JOB_KILL_AFTER}s" "${JOB_MAX}s" \
  docker run --rm --name "$CONTAINER_NAME" --network "$NETWORK" --env-file "$ENVFILE" \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 \
  --memory "$JOB_MEMORY_LIMIT" --cpus "$JOB_CPUS_LIMIT" --user "$JOB_RUN_USER" \
  -e HOME=/tmp -e TMPDIR=/tmp -e BUN_INSTALL_CACHE_DIR=/tmp/.bun-cache \
  -e BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
  -v "$DATA_DIR:$CONTAINER_WORKDIR/var" \
  "$IMAGE" bun run "$JOB" "$@"
STATUS=$?
set -e

case "$STATUS" in
  0)
    record_success
    ;;
  124 | 137)
    # `timeout` sent TERM (124) or had to KILL (137). It killed the docker CLIENT;
    # the container may still be running and holding the job's connections.
    #
    # 137 well BEFORE the limit is not the timeout: it is the kernel killing the
    # container for exceeding its memory limit (Issue #1997), or something else
    # sending SIGKILL. Say so, because "TIMEOUT" would send the operator hunting
    # for a hang when the fix is JOB_MEMORY_<JOB>.
    if [ "$STATUS" = 137 ] && [ "$SECONDS" -lt "$JOB_MAX" ]; then
      log "KILLED: $JOB exited 137 after ${SECONDS}s, before the ${JOB_MAX}s limit; likely out of memory (limit $JOB_MEMORY_LIMIT, raise JOB_MEMORY_${JOB_KEY}); removing container $CONTAINER_NAME" >&2
    else
      log "TIMEOUT: $JOB exceeded ${JOB_MAX}s and was stopped (exit $STATUS); removing container $CONTAINER_NAME" >&2
    fi
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
    ;;
esac

exit "$STATUS"
