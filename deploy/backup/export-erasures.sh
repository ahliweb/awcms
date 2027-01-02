#!/usr/bin/env bash
#
# export-erasures.sh - write the list of executed erasures beside the backups
# (Issue #2404).
#
# A restore brings back what was erased after the backup was taken. This list
# says what to erase again. It is read from `awcms_executed_erasures`
# (sql/1180) and written to BACKUP_DIR, encrypted and authenticated exactly as
# a dump is (ADR-0123), and copied off-site when OFFSITE_SSH_TARGET is set.
#
# The list holds tenant ids, record ids, kinds, times and, for an erased
# WhatsApp recipient or a suppressed recipient, the stored hashes of the number
# or address (keyed; an e-mail suppression from before Issue #1663 has an
# unkeyed SHA-256). Ids and hashes are never printed or
# logged: only counts and file names are.
#
# Every run writes the whole list, so the newest file is enough. Older lists are
# pruned with the backups, and after 400 days when BACKUP_RETENTION_DAYS is 0 or
# longer; the newest is never removed. The off-site destination is not pruned:
# it has to expire lists after 400 days itself.
#
# Exit code 3, and only then: the list is written here but was not copied
# off-site.
#
# Usage: export-erasures.sh [--database=<name>]
#
#   DATABASE_URL or BACKUP_DATABASE_URL   the connection, as for the backup;
#                                         without it the PG* variables are used
#   BACKUP_DIR, BACKUP_LABEL, BACKUP_RETENTION_DAYS,
#   BACKUP_AGE_RECIPIENTS_FILE, BACKUP_HMAC_KEY_FILE, BACKUP_ALLOW_PLAINTEXT,
#   OFFSITE_SSH_TARGET                    as for backup-postgres.sh
#
# The role must see every tenant (superuser or BYPASSRLS, as pg_dump needs).
# Any other role FAILS: it never writes a shorter list.

set -euo pipefail

readonly DEFAULT_BACKUP_DIR="/var/backups/awcms"
readonly DEFAULT_BACKUP_LABEL="awcms"
readonly DEFAULT_RETENTION_DAYS="14"
# The ledger keeps entries for 400 days (data_lifecycle.executed_erasures).
readonly LEDGER_DAYS="400"

PARTIAL_PATH=""
STAGING_DIR=""
SOURCE_DATABASE=""

die() {
  printf 'export-erasures: %s\n' "$*" >&2
  exit 1
}

info() {
  printf 'export-erasures: %s\n' "$*"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 ||
    die "'$1' not found in PATH. Run this inside the image backup-postgres.sh runs in."
}

# Fail closed on partial encryption/manifest configuration (ADR-0123): an
# operator who sets only one of the two variables almost certainly intended
# both, and silently falling back to plaintext would leave them believing a
# backup is protected when it is not.
require_paired_encryption_config() {
  local recipients="${BACKUP_AGE_RECIPIENTS_FILE-}"
  local hmac_key="${BACKUP_HMAC_KEY_FILE-}"

  if [ -n "$recipients" ] && [ -z "$hmac_key" ]; then
    die "BACKUP_AGE_RECIPIENTS_FILE is set but BACKUP_HMAC_KEY_FILE is not. Both are required together (ADR-0123) — an encrypted backup with no authenticated manifest cannot be trusted on restore. Set BACKUP_HMAC_KEY_FILE or unset BACKUP_AGE_RECIPIENTS_FILE."
  fi
  if [ -n "$hmac_key" ] && [ -z "$recipients" ]; then
    die "BACKUP_HMAC_KEY_FILE is set but BACKUP_AGE_RECIPIENTS_FILE is not. Both are required together (ADR-0123) — a manifest with no matching encrypted artifact is pointless. Set BACKUP_AGE_RECIPIENTS_FILE or unset BACKUP_HMAC_KEY_FILE."
  fi
  if [ -n "$recipients" ] && [ ! -f "$recipients" ]; then
    die "BACKUP_AGE_RECIPIENTS_FILE points to a file that does not exist: $recipients"
  fi
  if [ -n "$hmac_key" ] && [ ! -f "$hmac_key" ]; then
    die "BACKUP_HMAC_KEY_FILE points to a file that does not exist: $hmac_key"
  fi
}

# Issue #1999: the paired check above keeps a HALF-configured encryption from
# falling back to plaintext, but it says nothing about a host that configured
# NEITHER variable. On the offline/LAN profile that is the documented default
# and it stays allowed. Two situations are different:
#
#   * `APP_ENV=production` — the dump is the whole database, every S2/S3 row of
#     it, in one file under BACKUP_DIR.
#   * `OFFSITE_SSH_TARGET` is set — offsite-copy.sh is configured on this host,
#     so the artifact is meant to LEAVE it. rsync over SSH protects it in
#     flight and not at rest on the far end.
#
# Either one refuses a plaintext dump. `BACKUP_ALLOW_PLAINTEXT=1` accepts it
# anyway, because an operator who has weighed it is allowed to say so out loud
# — and saying it out loud is exactly the point: the variable appears in the
# unit file or the cron line where a reviewer can see it, which a silent
# default never does.
require_encryption_where_plaintext_would_escape() {
  local recipients="${BACKUP_AGE_RECIPIENTS_FILE-}"
  local hmac_key="${BACKUP_HMAC_KEY_FILE-}"

  # Encrypted mode: nothing to decide. (The pairing is already enforced, so
  # one set and the other empty never reaches here.)
  if [ -n "$recipients" ] && [ -n "$hmac_key" ]; then
    return 0
  fi

  local reason=""
  if [ "${APP_ENV-}" = "production" ]; then
    reason="APP_ENV=production"
  elif [ -n "${OFFSITE_SSH_TARGET-}" ]; then
    reason="OFFSITE_SSH_TARGET is set, so this host is configured to copy the artifact away"
  else
    return 0
  fi

  if [ "${BACKUP_ALLOW_PLAINTEXT-}" = "1" ]; then
    info "WARNING: writing an UNENCRYPTED list even though ${reason}. BACKUP_ALLOW_PLAINTEXT=1 says that is deliberate."
    return 0
  fi

  die "refusing to write an unencrypted list: ${reason}, and BACKUP_AGE_RECIPIENTS_FILE and BACKUP_HMAC_KEY_FILE are not both set (ADR-0123). Set both to encrypt the list and authenticate its manifest, or set BACKUP_ALLOW_PLAINTEXT=1 to accept an unencrypted copy on purpose."
}

# Percent-decoding, because libpq wants the decoded value and a URL-encoded
# password ("%40" for "@") is the normal way to carry one through a DSN.
urldecode() {
  local encoded="$1"
  printf '%b' "${encoded//%/\\x}"
}

# Splits DATABASE_URL into libpq environment variables instead of passing the
# DSN on the command line: argv is world-readable through `ps`, a process's
# environment is not. Sets PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE and the
# global SOURCE_DATABASE.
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
  # Rightmost '@' is the separator: everything before it is userinfo.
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

  # Every assignment is its own `if`: under `set -e` a bare `[ ... ] && x=y`
  # whose test is false returns 1 and kills the script.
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

# One statement, so the header, the entries and the trailer see one snapshot.
readonly LIST_QUERY="
WITH e AS (
  SELECT tenant_id, kind, target_id, scope, subject_tenant_user_id,
    recipient_hashes, executed_at
  FROM awcms_executed_erasures
)
SELECT line FROM (
  SELECT 0 AS part, NULL::timestamptz AS at, json_build_object(
    'format', 'awcms-erasures/1',
    'source_database', current_database(),
    'generated_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
    'covers_from', to_char((now() - interval '${LEDGER_DAYS} days') AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
  )::text AS line
  UNION ALL
  SELECT 1, executed_at, json_build_object(
    'tenant_id', tenant_id, 'kind', kind, 'id', target_id, 'scope', scope,
    'subject_tenant_user_id', subject_tenant_user_id,
    'recipient_hashes', recipient_hashes,
    'executed_at', to_char(executed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
  )::text
  FROM e
  UNION ALL
  SELECT 2, NULL, json_build_object(
    'count', count(*),
    'manual_repeat', count(*) FILTER (WHERE target_id IS NULL AND recipient_hashes IS NULL)
  )::text
  FROM e
) lines
ORDER BY part, at"

main() {
  local database=""
  local arg

  for arg in "$@"; do
    case "$arg" in
      --database=?*) database="${arg#--database=}" ;;
      *) die "unknown argument: $arg" ;;
    esac
  done

  require_paired_encryption_config
  require_encryption_where_plaintext_would_escape
  require_command psql
  require_command sha256sum
  if [ -n "${BACKUP_AGE_RECIPIENTS_FILE-}" ]; then
    require_command age
    require_command perl
  fi

  local database_url="${BACKUP_DATABASE_URL:-${DATABASE_URL:-}}"
  if [ -n "$database_url" ]; then
    export_libpq_env_from_url "$database_url"
    unset database_url
  fi
  if [ -n "$database" ]; then
    export PGDATABASE="$database"
  fi
  [ -n "${PGDATABASE-}" ] ||
    die "DATABASE_URL (or BACKUP_DATABASE_URL) is unset or empty. Refusing to run."
  SOURCE_DATABASE="$PGDATABASE"

  local backup_dir="${BACKUP_DIR:-$DEFAULT_BACKUP_DIR}"
  local label="${BACKUP_LABEL:-$DEFAULT_BACKUP_LABEL}"
  local retention_days="${BACKUP_RETENTION_DAYS:-$DEFAULT_RETENTION_DAYS}"

  case "$retention_days" in
    '' | *[!0-9]*) die "BACKUP_RETENTION_DAYS must be a non-negative integer." ;;
  esac

  umask 077
  mkdir -p "$backup_dir"

  local timestamp
  timestamp="$(date -u +%Y%m%d_%H%M%SZ)"
  local list_path="${backup_dir}/${label}_${SOURCE_DATABASE}_${timestamp}.erasures.jsonl"

  [ ! -e "$list_path" ] && [ ! -e "${list_path}.age" ] ||
    die "refusing to overwrite an existing list: $list_path"

  # A killed run leaves its partial file or staging directory behind, the
  # partial one in plain text. No run takes an hour, so older ones are removed.
  find "$backup_dir" -mindepth 1 -maxdepth 1 -mmin +60 \
    \( -name "${label}_*.erasures.jsonl.partial" -o -name '.erasures.??????' \) \
    -exec rm -rf -- {} +

  PARTIAL_PATH="${list_path}.partial"
  trap 'rm -f -- "$PARTIAL_PATH"' EXIT

  # row_security = off makes a role that would be filtered fail instead.
  PGOPTIONS="${PGOPTIONS-} -c row_security=off" psql --no-password --no-psqlrc \
    --quiet --tuples-only --no-align --set=ON_ERROR_STOP=1 \
    --command "$LIST_QUERY" >"$PARTIAL_PATH" ||
    die "could not read the erasure ledger of '${SOURCE_DATABASE}'. No list was written."

  # The trailer proves the list is whole. It holds counts only.
  local trailer count manual
  trailer="$(tail -n 1 "$PARTIAL_PATH")"
  count="$(printf '%s' "$trailer" | sed -n 's/.*"count" *: *\([0-9]*\).*/\1/p')"
  manual="$(printf '%s' "$trailer" | sed -n 's/.*"manual_repeat" *: *\([0-9]*\).*/\1/p')"
  [ -n "$count" ] && [ -n "$manual" ] ||
    die "the list has no trailer. No list was written."
  # Header and trailer are the two lines that are not entries.
  local lines
  lines="$(wc -l <"$PARTIAL_PATH")"
  [ "$((lines - 2))" -eq "$count" ] ||
    die "the trailer counts ${count} entries and the list holds $((lines - 2)). No list was written."

  local final_path="$list_path"
  local artifacts=()

  if [ -n "${BACKUP_AGE_RECIPIENTS_FILE-}" ]; then
    local manifest_script
    manifest_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/manifest.sh"
    [ -x "$manifest_script" ] || die "manifest.sh not found at ${manifest_script}."

    final_path="${list_path}.age"
    # Everything is made in a staging directory and the list is moved last, so a
    # list with its final name always has its manifest.
    STAGING_DIR="$(mktemp -d "${backup_dir}/.erasures.XXXXXX")"
    trap 'rm -rf -- "$PARTIAL_PATH" "$STAGING_DIR"' EXIT
    local name staged
    name="$(basename "$final_path")"
    staged="${STAGING_DIR}/${name}"

    age --encrypt --recipients-file "$BACKUP_AGE_RECIPIENTS_FILE" \
      --output "$staged" "$PARTIAL_PATH" ||
      die "age encryption failed. No list was written."
    [ -s "$staged" ] || die "age wrote an empty file. No list was written."

    "$manifest_script" generate \
      --artifact="$staged" \
      --hmac-key-file="$BACKUP_HMAC_KEY_FILE" \
      --out="${staged}.manifest.json" \
      --source-db="$SOURCE_DATABASE" \
      --pg-dump-version="$(psql --version)" \
      --recipients-file="$BACKUP_AGE_RECIPIENTS_FILE" ||
      die "the manifest could not be made. No list was written."
    [ -s "${staged}.manifest.json" ] && [ -s "${staged}.manifest.json.hmac" ] ||
      die "the manifest is missing or empty. No list was written."
    (cd "$STAGING_DIR" && sha256sum "$name" >"${name}.sha256")

    mv -- "${staged}.manifest.json" "${staged}.manifest.json.hmac" \
      "${staged}.sha256" "$backup_dir/"
    mv -- "$staged" "$final_path"
    rm -rf -- "$PARTIAL_PATH" "$STAGING_DIR"
    artifacts=("$final_path" "${final_path}.sha256"
      "${final_path}.manifest.json" "${final_path}.manifest.json.hmac")
  else
    (cd "$backup_dir" &&
      sha256sum "$(basename "$PARTIAL_PATH")" |
      sed "s/\.partial$//" >"$(basename "$final_path").sha256")
    mv -- "$PARTIAL_PATH" "$final_path"
    artifacts=("$final_path" "${final_path}.sha256")
  fi
  trap - EXIT

  info "wrote ${final_path}: ${count} entries, ${manual} to repeat by hand"

  # A list holds ids, so it does not outlive the ledger even where backups are
  # kept for ever.
  local list_days="$retention_days"
  if [ "$list_days" -eq 0 ] || [ "$list_days" -gt "$LEDGER_DAYS" ]; then
    list_days="$LEDGER_DAYS"
    info "BACKUP_RETENTION_DAYS=${retention_days}: lists are still pruned after ${LEDGER_DAYS} days"
  fi

  local stale
  while IFS= read -r -d '' stale; do
    [ "$stale" != "$final_path" ] || continue
    rm -f -- "$stale" "${stale}.sha256" "${stale}.manifest.json" "${stale}.manifest.json.hmac"
    info "pruned ${stale}"
  done < <(find "$backup_dir" -maxdepth 1 -type f \
    \( -name "${label}_*.erasures.jsonl" -o -name "${label}_*.erasures.jsonl.age" \) \
    -mtime "+${list_days}" -print0)

  if [ -n "${OFFSITE_SSH_TARGET-}" ]; then
    "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/offsite-copy.sh" "${artifacts[@]}" ||
      {
        printf 'export-erasures: the list was written to %s but NOT copied off-site.\n' "$final_path" >&2
        exit 3
      }
  fi
}

main "$@"
