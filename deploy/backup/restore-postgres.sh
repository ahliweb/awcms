#!/usr/bin/env bash
#
# restore-postgres.sh — restore a dump written by backup-postgres.sh.
#
# Two modes, and the DEFAULT is the harmless one:
#
#   restore-postgres.sh <dump>                  verify-only drill: restore into a
#                                               scratch database, check it, DROP it
#   restore-postgres.sh <dump> --target=<db>    real restore, destructive
#
# A dump that was never test-restored is not evidence of anything. The drill
# exists so "restore tested" can be a fact with a timestamp instead of a belief
# (docs/awcms/07_sprint_testing_production_readiness.md §Restore SOP ringkas,
# docs/awcms/production-preflight-runbook.md §Stage 2).
#
# ## Bash, not Bun (AGENTS.md #14)
#
# Same reason as backup-postgres.sh: this wraps the `pg_restore`/`psql` binaries
# inside an image that has PostgreSQL and no Bun.
#
# ## How this runs against a Coolify-managed database
#
# The database container publishes no port, so run this the same one-shot way
# the migration runbook does (docs/awcms/environments.md §Menjalankan migrasi),
# in the image whose PostgreSQL version matches the server:
#
#   docker run --rm --network container:<db-container> \
#     -v /var/backups/awcms:/backup \
#     -v /opt/awcms/deploy/backup:/scripts:ro \
#     -e DATABASE_URL="postgres://<owner>:<pw>@127.0.0.1:5432/<db>" \
#     postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc \
#     bash /scripts/restore-postgres.sh /backup/awcms_<db>_<timestamp>.dump
#
# The role in DATABASE_URL needs CREATEDB (the drill creates and drops its own
# scratch database) and must be the dump's owner role or a superuser — normally
# the same privileged role that runs `bun run db:migrate`. Restoring as a
# lesser role fails on `COMMENT ON EXTENSION` for pgcrypto/pg_trgm, which is a
# privilege problem wearing a restore error's clothes.
#
# ## Decryption and manifest verification (ADR-0123)
#
# A `<name>.dump.age` artifact (backup-postgres.sh's encrypted output) is
# handled automatically: its authenticated manifest is verified FIRST — HMAC,
# filename, and digest all have to match — and only then is it decrypted with
# `age`, into a private 0700 temp directory, before pg_restore ever sees it.
# Any mismatch (tampering, corruption, wrong key) aborts BEFORE any restore
# mutation. A plain `.dump` (unencrypted mode) is restored exactly as before —
# its `.sha256` sidecar is still verified, no manifest is expected.
#
#   RESTORE_AGE_IDENTITY_FILE   required for `.dump.age` input. Path to the
#                               `age` private identity file
#                               (`AGE-SECRET-KEY-1...`) that can decrypt.
#                               Never printed. This is deliberately a
#                               DIFFERENT variable name from the backup side's
#                               BACKUP_AGE_RECIPIENTS_FILE (public) — the
#                               asymmetry is the point (ADR-0123).
#   BACKUP_HMAC_KEY_FILE        required for `.dump.age` input. Same HMAC key
#                               file used at backup time, to verify the
#                               manifest before decrypting.
#
# ## Environment
#
#   DATABASE_URL            required, non-empty. Never printed.
#   RESTORE_DATABASE_URL    optional override for DATABASE_URL.
#   RESTORE_SCRATCH_DB      scratch database name, default awcms_restore_test

set -euo pipefail

readonly DEFAULT_SCRATCH_DB="awcms_restore_test"

# Globals: read by the EXIT trap and set by the URL parser, both of which have
# to outlive the function that writes them.
SCRATCH_CREATED=""
SOURCE_DATABASE=""
# Private temp dir a decrypted plaintext dump is written into, cleaned up on
# every exit path (success, failure, or signal) — a decrypted dump must never
# outlive the process that decrypted it.
DECRYPT_TMPDIR=""
# Set while a --target database may hold access that has not been ended yet, and
# printed on any failure in that window.
RESTORE_FOLLOW_UP=""

die() {
  printf 'restore-postgres: %s\n' "$*" >&2
  exit 1
}

info() {
  printf 'restore-postgres: %s\n' "$*"
}

usage() {
  cat <<'USAGE'
Usage: restore-postgres.sh <dump-file> [--target=<dbname>] [--yes] [--keep]
                           [--erasure-list=<file>] [--without-outbound-hold]

  <dump-file>     A plain --format=custom dump, OR an age-encrypted
                  <name>.dump.age with its <name>.dump.age.manifest.json next
                  to it (see RESTORE_AGE_IDENTITY_FILE / BACKUP_HMAC_KEY_FILE
                  above) — manifest is verified and the file decrypted before
                  anything below reads it.
  (no --target)   Verify-only drill. Restores into a scratch database, asserts
                  the restored schema looks like AWCMS, then drops it. Never
                  touches a live database.
  --target=<db>   DESTRUCTIVE restore into an existing database using
                  `pg_restore --clean --if-exists`. Refused when <db> is the
                  database named in DATABASE_URL. Afterwards the sessions,
                  links and short-lived codes of <db> are ended
                  (end-restored-access.sql, next to this script).
  --yes           Skip the type-the-database-name confirmation for --target.
                  Required for non-interactive use; there is no other way to
                  make this script destructive without a human present.
  --erasure-list=<file>
                  With --target: the target's erasure ledger is exported before
                  it is overwritten (export-erasures.sh). When that export
                  fails, the restore stops unless this names a list that was
                  exported earlier.
  --without-outbound-hold
                  With --target: restore although this role may not set the
                  outbound hold (awcms.outbound_hold). Without the hold, keep
                  every dispatch job stopped by hand until erasures:replay is
                  done, and write that in the drill log. outbound:release does
                  nothing without a hold: what the backup had queued is sent
                  when the jobs start.
  --keep          Drill only: leave the scratch database in place for
                  inspection instead of dropping it.
USAGE
}

require_command() {
  command -v "$1" >/dev/null 2>&1 ||
    die "'$1' not found in PATH. Run this inside an image that ships the PostgreSQL client binaries (e.g. postgres:18.7), version-matched to the server."
}

urldecode() {
  local encoded="$1"
  printf '%b' "${encoded//%/\\x}"
}

# Same parser as backup-postgres.sh, duplicated on purpose: each of these two
# files has to be copyable to a host on its own, and a shared `_lib.sh` that
# only one of them travels with is a broken script waiting to happen.
# Credentials go into the environment, never onto argv, where `ps` would show
# them to every user on the host.
export_libpq_env_from_url() {
  local url="$1"
  local rest userinfo hostpart hostport query user pass host port dbname

  case "$url" in
    postgres://* | postgresql://*) ;;
    *) die "connection URL must use the postgres:// or postgresql:// scheme." ;;
  esac

  rest="${url#*://}"

  query=""
  case "$rest" in
    *\?*)
      query="${rest#*\?}"
      rest="${rest%%\?*}"
      ;;
  esac

  userinfo=""
  hostpart="$rest"
  case "$rest" in
    *@*)
      userinfo="${rest%@*}"
      hostpart="${rest##*@}"
      ;;
  esac

  case "$hostpart" in
    */*)
      dbname="${hostpart#*/}"
      hostport="${hostpart%%/*}"
      ;;
    *)
      die "connection URL has no database name."
      ;;
  esac

  [ -n "$dbname" ] || die "connection URL has no database name."

  host="${hostport%%:*}"
  port=""
  case "$hostport" in
    *:*) port="${hostport##*:}" ;;
  esac
  [ -n "$host" ] || die "connection URL has no host."

  user="${userinfo%%:*}"
  pass=""
  case "$userinfo" in
    *:*) pass="${userinfo#*:}" ;;
  esac

  PGHOST="$(urldecode "$host")"
  export PGHOST
  PGDATABASE="$(urldecode "$dbname")"
  export PGDATABASE
  if [ -n "$port" ]; then
    export PGPORT="$port"
  fi
  if [ -n "$user" ]; then
    PGUSER="$(urldecode "$user")"
    export PGUSER
  fi
  if [ -n "$pass" ]; then
    PGPASSWORD="$(urldecode "$pass")"
    export PGPASSWORD
  fi

  case "$query" in
    *sslmode=*)
      local sslmode="${query##*sslmode=}"
      export PGSSLMODE="${sslmode%%&*}"
      ;;
  esac

  SOURCE_DATABASE="$PGDATABASE"
}

# Runs against the connection database (PGDATABASE), which is never the scratch
# database — you cannot drop the database you are connected to.
admin_sql() {
  psql --no-password --quiet --no-psqlrc --set=ON_ERROR_STOP=1 --command "$1" >/dev/null
}

scalar_in() {
  local dbname="$1"
  local query="$2"
  psql --dbname="$dbname" --no-password --no-psqlrc --set=ON_ERROR_STOP=1 \
    --tuples-only --no-align --command "$query"
}

drop_scratch() {
  if [ -n "$SCRATCH_CREATED" ]; then
    info "dropping scratch database '${SCRATCH_CREATED}'"
    admin_sql "DROP DATABASE IF EXISTS \"${SCRATCH_CREATED}\" WITH (FORCE)"
    SCRATCH_CREATED=""
  fi
}

# A drill that dies halfway must not leave a half-restored database, or a
# decrypted plaintext dump, behind for the next run to trip over.
on_exit() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    drop_scratch || true
  fi
  if [ -n "$DECRYPT_TMPDIR" ]; then
    rm -rf -- "$DECRYPT_TMPDIR"
    DECRYPT_TMPDIR=""
  fi
  if [ "$status" -ne 0 ] && [ -n "$RESTORE_FOLLOW_UP" ]; then
    printf 'restore-postgres: %s\n' "$RESTORE_FOLLOW_UP" >&2
  fi
  exit "$status"
}

verify_dump_integrity() {
  local dump_path="$1"
  local dump_dir base_name

  dump_dir="$(cd "$(dirname "$dump_path")" && pwd)"
  base_name="$(basename "$dump_path")"

  if [ -f "${dump_dir}/${base_name}.sha256" ]; then
    (cd "$dump_dir" && sha256sum -c "${base_name}.sha256" >/dev/null) ||
      die "sha256 sidecar does not match ${dump_path}. The dump is corrupt or truncated — STOP, and do not restore it anywhere."
    info "sha256 sidecar verified"
  else
    # Loud, not fatal: dumps predating the sidecar convention still restore, and
    # a drill on an unverified dump is more useful than no drill. It just is not
    # the same evidence.
    info "WARNING: no ${base_name}.sha256 sidecar next to the dump — integrity NOT verified"
  fi

  pg_restore --list "$dump_path" >/dev/null ||
    die "${dump_path} is not a readable custom-format archive."
  info "archive table of contents readable"
}

# Verifies the authenticated manifest BEFORE decrypting, and decrypts into a
# private 0700 temp directory. Returns (via echo, captured by the caller) the
# path to the decrypted plaintext dump. Nothing in this function may mutate
# any database — that is the caller's job, strictly after this returns.
decrypt_and_verify() {
  local enc_path="$1"
  local manifest_path="${enc_path}.manifest.json"

  case "$enc_path" in
    *.gpg | *.enc)
      die "'$enc_path' looks encrypted with something other than age. This script only decrypts age-encrypted (.dump.age) artifacts produced by backup-postgres.sh (ADR-0123)."
      ;;
  esac

  [ -n "${RESTORE_AGE_IDENTITY_FILE-}" ] ||
    die "$enc_path is age-encrypted but RESTORE_AGE_IDENTITY_FILE is not set. Point it at the age private identity file that can decrypt this backup."
  [ -f "$RESTORE_AGE_IDENTITY_FILE" ] ||
    die "RESTORE_AGE_IDENTITY_FILE does not exist: $RESTORE_AGE_IDENTITY_FILE"
  [ -n "${BACKUP_HMAC_KEY_FILE-}" ] ||
    die "$enc_path has an authenticated manifest but BACKUP_HMAC_KEY_FILE is not set. Point it at the same HMAC key file used when this backup was created."
  [ -f "$BACKUP_HMAC_KEY_FILE" ] ||
    die "BACKUP_HMAC_KEY_FILE does not exist: $BACKUP_HMAC_KEY_FILE"
  [ -f "$manifest_path" ] ||
    die "$manifest_path not found. An age-encrypted backup with no manifest cannot be trusted (ADR-0123) — refusing to decrypt blind."

  require_command age
  require_command perl

  local script_dir manifest_script
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  manifest_script="${script_dir}/manifest.sh"
  [ -x "$manifest_script" ] || die "manifest.sh not found next to restore-postgres.sh at ${manifest_script}."

  # Verification happens BEFORE decryption and BEFORE any restore mutation —
  # tampering is caught here, not after a scratch/target database has already
  # been touched. The explicit `|| exit 1` is NOT redundant with `set -e`:
  # this function's output is captured via command substitution
  # (`dump_path="$(decrypt_and_verify ...)"`), and bash disables errexit for
  # every command in a function except its last one in exactly that context —
  # relying on `set -e` alone here would let a failed verification silently
  # fall through to decryption. `exit 1` (not `die`) because manifest.sh
  # already printed the specific reason to stderr.
  "$manifest_script" verify \
    --manifest="$manifest_path" \
    --hmac-key-file="$BACKUP_HMAC_KEY_FILE" \
    --artifact="$enc_path" >/dev/null || exit 1

  DECRYPT_TMPDIR="$(mktemp -d)"
  chmod 700 "$DECRYPT_TMPDIR"
  local plain_path="${DECRYPT_TMPDIR}/$(basename "${enc_path%.age}")"

  age --decrypt --identity "$RESTORE_AGE_IDENTITY_FILE" --output "$plain_path" "$enc_path" ||
    die "age decryption of $enc_path failed. Either RESTORE_AGE_IDENTITY_FILE is the wrong identity, or the ciphertext is corrupt — either way, do not restore it."

  # stderr, not info()/stdout: the caller captures this function's stdout as
  # the decrypted path via command substitution, so nothing else may print
  # to stdout here.
  printf 'restore-postgres: decrypted into a private temp directory (removed on exit)\n' >&2
  printf '%s' "$plain_path"
}

# A restore brings back sessions, links and short-lived codes
# that were ended after the backup (Issue #2437). The SQL only takes access
# away, so there is nothing to opt out of.
end_restored_access() {
  local target="$1"
  local sql_file="$2"
  local ended

  ended="$(psql --dbname="$target" --no-password --quiet --no-psqlrc \
    --set=ON_ERROR_STOP=1 --tuples-only --no-align --file="$sql_file")" ||
    die "'${target}' was restored, but ${sql_file} failed."

  # The script ends with one JSON object of counts. Anything else means it is
  # not the script, so nothing shows that access was ended.
  case "$ended" in
    '{"sessions": '*'}') ;;
    *) die "${sql_file} did not report what it ended." ;;
  esac

  info "ended the sessions, links and codes the backup brought back: ${ended}"
}

# The three questions a restored AWCMS database has to answer. Counting rows is
# not the point; the point is that the migration ledger, the tenant table, and
# FORCE RLS all survived the round trip. A restore that silently loses
# `relforcerowsecurity` produces a database where tenant isolation is inert and
# everything still looks fine (docs/awcms/environments.md §Jebakan).
verify_restored_database() {
  local dbname="$1"
  local migrations tenants forced

  migrations="$(scalar_in "$dbname" "SELECT count(*) FROM awcms_schema_migrations")"
  [ "$migrations" -gt 0 ] ||
    die "restored database '${dbname}' has an empty awcms_schema_migrations — the restore produced no schema."

  tenants="$(scalar_in "$dbname" "SELECT count(*) FROM awcms_tenants")"

  forced="$(scalar_in "$dbname" "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND c.relforcerowsecurity AND n.nspname = 'public'")"
  [ "$forced" -gt 0 ] ||
    die "restored database '${dbname}' has ZERO tables with FORCE ROW LEVEL SECURITY. Tenant isolation did not survive the restore — treat this backup as unusable."

  info "verified: ${migrations} applied migration(s), ${tenants} tenant row(s), ${forced} table(s) with FORCE RLS"
}

export_erasures_before_overwrite() {
  local target="$1"
  local erasure_list="$2"
  local ledger

  ledger="$(scalar_in "$target" "SELECT to_regclass('public.awcms_executed_erasures') IS NOT NULL")" ||
    ledger="unknown"

  if [ "$ledger" = "f" ]; then
    info "'${target}' has no erasure ledger: nothing to export"
    return 0
  fi

  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  local backup_dir="${BACKUP_DIR:-/var/backups/awcms}"
  local status=0 started
  started="$(mktemp)"
  env -u DATABASE_URL -u BACKUP_DATABASE_URL \
    "${script_dir}/export-erasures.sh" "--database=${target}" || status=$?

  local fresh=""
  if [ "$status" -eq 3 ] && [ -d "$backup_dir" ]; then
    fresh="$(find "$backup_dir" -maxdepth 1 -type f -newer "$started" \
      \( -name "${BACKUP_LABEL:-awcms}_${target}_*.erasures.jsonl" \
      -o -name "${BACKUP_LABEL:-awcms}_${target}_*.erasures.jsonl.age" \))"
  fi
  rm -f -- "$started"

  if [ "$status" -eq 0 ]; then
    return 0
  fi
  if [ -n "$fresh" ]; then
    info "WARNING: the list is written on this host but not copied off-site. Copy it before this host is at risk."
    return 0
  fi

  [ -n "$erasure_list" ] ||
    die "the erasure list of '${target}' could not be exported. Nothing was changed. Fix the export, or pass --erasure-list=<file> with a list exported earlier: erasures made after that list are lost."

  info "WARNING: going on with ${erasure_list}. Erasures made after it was written are not listed."
}

# The outbound hold (Issue #2437) keeps the dispatch jobs from sending what the
# restored database still has queued. It is a database setting, not part of a
# dump, and only a superuser, or the database owner after
# `GRANT SET ON PARAMETER`, may write it.
require_outbound_hold_permission() {
  local target="$1"
  local allowed role

  allowed="$(scalar_in "$target" "SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) OR (pg_has_role(current_user, datdba, 'USAGE') AND has_parameter_privilege('awcms.outbound_hold', 'SET')) FROM pg_database WHERE datname = current_database()")" ||
    die "could not check whether the outbound hold can be set on '${target}'. Nothing was changed."

  [ "$allowed" != "t" ] || return 0

  role="$(scalar_in "$target" "SELECT quote_ident(current_user)")" || role="<role>"
  die "this role may not set the outbound hold on '${target}'. Nothing was changed. It must own the database, and a superuser must run once: GRANT SET ON PARAMETER awcms.outbound_hold TO ${role}; Where nobody can, --without-outbound-hold restores without it."
}

set_outbound_hold() {
  local target="$1"

  # The start is read from the server, whose clock stamps the queued rows. A
  # DO block, because ALTER DATABASE takes no expression.
  scalar_in "$target" "DO \$do\$ BEGIN EXECUTE format('ALTER DATABASE %I SET awcms.outbound_hold = %L', current_database(), to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')); END \$do\$" >/dev/null ||
    die "the outbound hold could not be set on '${target}'. The database was not restored."
  info "outbound hold set on '${target}': dispatch jobs send nothing. Lift it with 'bun run outbound:release' after erasures:replay."
}

main() {
  local dump_path=""
  local without_hold=""
  local target=""
  local assume_yes=""
  local keep_scratch=""
  local erasure_list=""

  if [ "$#" -eq 0 ]; then
    usage >&2
    exit 1
  fi

  local arg
  for arg in "$@"; do
    case "$arg" in
      --help | -h)
        usage
        exit 0
        ;;
      --target=*)
        target="${arg#--target=}"
        # An empty --target= would fall through to the drill path, which is the
        # opposite of what the operator asked for. Refuse instead.
        [ -n "$target" ] || die "--target= given with an empty database name."
        ;;
      --erasure-list=*)
        erasure_list="${arg#--erasure-list=}"
        [ -f "$erasure_list" ] || die "erasure list not found: $erasure_list"
        ;;
      --yes) assume_yes="1" ;;
      --without-outbound-hold) without_hold="1" ;;
      --keep) keep_scratch="1" ;;
      -*) die "unknown option: $arg" ;;
      *)
        [ -z "$dump_path" ] || die "more than one dump file given."
        dump_path="$arg"
        ;;
    esac
  done

  [ -n "$dump_path" ] || die "no dump file given. See --help."
  [ -z "$erasure_list" ] || [ -n "$target" ] ||
    die "--erasure-list is only for a restore with --target."
  [ -z "$without_hold" ] || [ -n "$target" ] ||
    die "--without-outbound-hold is only for a restore with --target."
  [ -f "$dump_path" ] || die "dump file not found: $dump_path"

  case "$dump_path" in
    *.enc | *.gpg)
      die "'$dump_path' looks encrypted with something other than age. This script only decrypts age-encrypted (.dump.age) artifacts produced by backup-postgres.sh (ADR-0123)."
      ;;
  esac

  require_command pg_restore
  require_command psql
  require_command sha256sum

  local database_url="${RESTORE_DATABASE_URL:-${DATABASE_URL:-}}"
  [ -n "$database_url" ] ||
    die "DATABASE_URL (or RESTORE_DATABASE_URL) is unset or empty. Refusing to run."

  export_libpq_env_from_url "$database_url"
  unset database_url

  trap on_exit EXIT

  case "$dump_path" in
    *.age)
      # Manifest verification + decryption happen here, strictly before
      # verify_dump_integrity/pg_restore ever see the plaintext, and strictly
      # before any database mutation below.
      dump_path="$(decrypt_and_verify "$dump_path")"
      ;;
  esac

  # Integrity first. Nothing below this line is allowed to mutate anything
  # until the bytes on disk have been checked.
  verify_dump_integrity "$dump_path"

  if [ -z "$target" ]; then
    local scratch="${RESTORE_SCRATCH_DB:-$DEFAULT_SCRATCH_DB}"

    [ "$scratch" != "$SOURCE_DATABASE" ] ||
      die "scratch database name '${scratch}' is the database in DATABASE_URL. Set RESTORE_SCRATCH_DB to something disposable."

    info "drill mode: restoring into scratch database '${scratch}' (live databases untouched)"
    admin_sql "DROP DATABASE IF EXISTS \"${scratch}\" WITH (FORCE)"
    admin_sql "CREATE DATABASE \"${scratch}\""
    SCRATCH_CREATED="$scratch"

    pg_restore --dbname="$scratch" --no-password "$dump_path" ||
      die "pg_restore reported errors restoring into '${scratch}'. The drill FAILED — read the errors above before trusting this dump."

    verify_restored_database "$scratch"

    if [ -n "$keep_scratch" ]; then
      info "--keep given: scratch database '${scratch}' left in place. Drop it yourself when done."
      SCRATCH_CREATED=""
    else
      drop_scratch
    fi

    trap - EXIT
    info "restore drill PASSED for ${dump_path}"
    info "record the dump filename, its sha256, and this timestamp as the restore-test evidence (production-preflight-runbook.md Stage 2)"
    return 0
  fi

  # --- destructive path -----------------------------------------------------

  [ "$target" != "$SOURCE_DATABASE" ] ||
    die "--target='${target}' is the database named in DATABASE_URL. Connect through a different maintenance database (e.g. 'postgres') if you really mean to overwrite it — this guard exists so a typo cannot overwrite the database you happened to connect through."

  [ -n "$without_hold" ] || require_outbound_hold_permission "$target"

  if [ -z "$assume_yes" ]; then
    if [ ! -t 0 ]; then
      die "--target requires either an interactive terminal for confirmation or an explicit --yes. Refusing to overwrite '${target}' unattended."
    fi
    printf 'About to OVERWRITE database "%s" with %s.\nThis is destructive (pg_restore --clean --if-exists).\nType the database name to continue: ' "$target" "$dump_path"
    local typed=""
    read -r typed
    [ "$typed" = "$target" ] || die "confirmation did not match '${target}'. Nothing was changed."
  fi

  # The restore rolls the ledger back with everything else, so it is exported
  # first (Issue #2404).
  export_erasures_before_overwrite "$target" "$erasure_list"

  local access_sql
  access_sql="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/end-restored-access.sql"
  [ -s "$access_sql" ] ||
    die "end-restored-access.sql is missing or empty next to restore-postgres.sh. Nothing was changed."

  info "before serving anybody: stop the scheduled export-erasures.sh, then run bun run erasures:replay with the list named above (or, without one, with the newest list written BEFORE this restore). The ledger now holds only what the backup held."

  if [ -z "$without_hold" ]; then
    set_outbound_hold "$target"
  else
    info "WARNING: restoring WITHOUT the outbound hold. Keep every dispatch job stopped by hand until erasures:replay is done, and write this in the drill log. outbound:release does nothing without a hold: what the backup had queued is sent when the jobs start."
  fi

  info "restoring into '${target}' with --clean --if-exists"
  RESTORE_FOLLOW_UP="Sessions, links and codes of '${target}' were NOT ended. Do not point traffic at it until this has succeeded, as its owner or a superuser, with the password in PGPASSWORD or ~/.pgpass: psql --host=<host> --username=<owner role> --dbname=${target} --set=ON_ERROR_STOP=1 --file=${access_sql}"
  pg_restore --dbname="$target" --no-password --clean --if-exists "$dump_path" ||
    die "pg_restore reported errors restoring into '${target}'. The database is now in an UNKNOWN state — do not point traffic at it until the errors above are understood."

  verify_restored_database "$target"
  end_restored_access "$target" "$access_sql"
  RESTORE_FOLLOW_UP=""

  trap - EXIT
  info "restore into '${target}' complete"
}

main "$@"
