/**
 * erasure-replay.ts — `bun run erasures:replay` (ADR-0202, Issue #2404).
 *
 * After a restore, and before the database serves anybody, repeats the erasures
 * and the final revocations of access (ADR-0208) of the list, and takes away the
 * passwords and second factors that were changed since (ADR-0209). The list is what
 * `deploy/backup/export-erasures.sh` wrote beside the backups.
 * A dry run unless `--apply` is given. The output holds counts and line numbers
 * of the list, never an id, an address, a number or a hash.
 *
 *   bun run erasures:replay --list=<file> --backup=<restored dump> \
 *     --actor=<tenant_code>:<tenant_user_id> [--actor=...] [--apply] \
 *     [--accept-source-database=<name>]   the database was renamed
 *
 *   DATABASE_URL                     the restored database as awcms_app
 *   ERASURE_REPLAY_OWNER_DATABASE_URL  its owner, with --apply only: writes the
 *                                    ledger entries back, and the result on the
 *                                    outbound hold of the restore (ADR-0204)
 *   BACKUP_HMAC_KEY_FILE, RESTORE_AGE_IDENTITY_FILE, BACKUP_ALLOW_PLAINTEXT
 *                                    as for restore-postgres.sh
 *   EMAIL_RECIPIENT_HASH_KEYS        the ring of the application, to remove a
 *                                    suppressed newsletter address again and to
 *                                    put back an e-mail suppression
 *   WHATSAPP_RECIPIENT_HASH_KEYS     the ring of the application, to put back a
 *                                    WhatsApp suppression
 *
 * Exit code 0: nothing is left open. 2: entries are held, have no usable actor,
 * name a tenant the restore does not have, or have to be checked or repeated by
 * hand. 1: refused, or an entry or a ledger write failed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { getDatabaseClient } from "../src/lib/database/client";
import { readOutboundHold } from "../src/lib/database/outbound-hold";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import { installEmailRecipientRingFromEnv } from "../src/modules/email/domain/email-recipient-ring-env";
import {
  ERASURE_KINDS,
  ErasureListError,
  isCredentialChangeKind,
  isDeliveryStopKind,
  isRevocationKind,
  isStopKind,
  isSuppressionKind,
  isTelegramStopKind,
  parseErasureList
} from "../src/lib/retention/erasure-list";
import {
  OPEN_OUTCOMES,
  REPLAY_OUTCOMES,
  replayErasures,
  serverStartEpoch
} from "../src/lib/retention/erasure-replay";
import { relist } from "./lib/erasure-ledger-relist";
import {
  mayWriteOutboundHold,
  missingGrantHint,
  unreadableStartHint,
  writeReplayMark
} from "./lib/outbound-hold-owner";

const MANIFEST_SCRIPT = path.resolve(
  import.meta.dir,
  "../deploy/backup/manifest.sh"
);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Refusal extends Error {}

type Args = {
  list: string;
  backup: string;
  actors: [string, string][];
  apply: boolean;
  /** The list's database, named by the operator when it was renamed. */
  acceptSourceDatabase: string | null;
};

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    list: "",
    backup: "",
    actors: [],
    apply: false,
    acceptSourceDatabase: null
  };

  for (const arg of argv) {
    if (arg === "--apply") {
      args.apply = true;
    } else if (arg.startsWith("--accept-source-database=")) {
      args.acceptSourceDatabase = arg.slice("--accept-source-database=".length);
    } else if (arg.startsWith("--list=")) {
      args.list = arg.slice("--list=".length);
    } else if (arg.startsWith("--backup=")) {
      args.backup = arg.slice("--backup=".length);
    } else if (arg.startsWith("--actor=")) {
      const [code, user, ...rest] = arg.slice("--actor=".length).split(":");

      if (!code || !user || !UUID.test(user) || rest.length > 0) {
        throw new Refusal("--actor takes <tenant_code>:<tenant_user_id>.");
      }
      args.actors.push([code, user]);
    } else {
      throw new Refusal("unknown argument. See the header of this script.");
    }
  }

  if (!existsSync(args.list)) throw new Refusal("--list=<file> not found.");
  if (!existsSync(args.backup)) {
    throw new Refusal("--backup=<restored dump> not found.");
  }

  return args;
}

/** Throws unless the authenticated manifest beside `file` matches it. */
function verifyManifest(file: string): string {
  const key = process.env.BACKUP_HMAC_KEY_FILE;

  if (!key) throw new Refusal("BACKUP_HMAC_KEY_FILE is not set.");

  const result = Bun.spawnSync([
    "bash",
    MANIFEST_SCRIPT,
    "verify",
    `--artifact=${file}`,
    `--manifest=${file}.manifest.json`,
    `--hmac-key-file=${key}`
  ]);

  if (result.exitCode !== 0) {
    throw new Refusal(
      `the manifest of ${path.basename(file)} does not verify.`
    );
  }

  return result.stdout.toString();
}

/**
 * When the restored backup was begun (the earlier of its name and manifest),
 * and whether it is a backup of the database the list was read from. The
 * manifest names that database exactly; an unencrypted dump only by its name.
 */
function backupTime(
  backup: string,
  sourceDatabase: string,
  accepted: string | null
): Date {
  const named = /_(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)Z\.dump(\.age)?$/.exec(
    backup
  );

  if (!named) {
    throw new Refusal("--backup is not a file of backup-postgres.sh.");
  }

  const [, year, month, day, hour, minute, second, encrypted] = named;
  let time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  let same = path
    .basename(backup.slice(0, named.index))
    .endsWith(`_${sourceDatabase}`);

  if (encrypted) {
    const manifest = verifyManifest(backup);
    const made = /^CREATED_AT=(.+)$/m.exec(manifest);

    same = /^SOURCE_DATABASE=(.*)$/m.exec(manifest)?.[1] === sourceDatabase;

    time = Math.min(time, Date.parse(made?.[1] ?? ""));
  }

  if (Number.isNaN(time)) throw new Refusal("the backup has no readable time.");

  if (!same) {
    if (accepted !== sourceDatabase) {
      throw new Refusal(
        "the list is of another database than the backup. After a rename, --accept-source-database=<the list's source_database> accepts it."
      );
    }
    console.log(
      `WARNING: accepted a list of the database ${sourceDatabase} for a backup of another name.`
    );
  }

  return new Date(time);
}

/** Checksum and HMAC first; nothing is read from a list that fails either. */
function readVerifiedList(file: string): string {
  const bytes = readFileSync(file);
  const sidecar = `${file}.sha256`;
  const expected = existsSync(sidecar)
    ? readFileSync(sidecar, "utf8").split(/\s/)[0]
    : "";

  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Refusal("the list does not match its checksum.");
  }

  if (!file.endsWith(".age")) {
    if (process.env.BACKUP_ALLOW_PLAINTEXT !== "1") {
      throw new Refusal(
        "the list is not encrypted, so its origin cannot be checked. Set BACKUP_ALLOW_PLAINTEXT=1 to accept it on purpose."
      );
    }
    console.log(
      "WARNING: the list is not encrypted, so its origin is not checked."
    );
    return bytes.toString("utf8");
  }

  verifyManifest(file);

  const identity = process.env.RESTORE_AGE_IDENTITY_FILE;

  if (!identity) throw new Refusal("RESTORE_AGE_IDENTITY_FILE is not set.");

  const decrypted = Bun.spawnSync([
    "age",
    "--decrypt",
    "--identity",
    identity,
    file
  ]);

  if (decrypted.exitCode !== 0) {
    throw new Refusal("the list could not be decrypted.");
  }

  return decrypted.stdout.toString("utf8");
}

async function connect(apply: boolean) {
  if (!process.env.DATABASE_URL) throw new Refusal("DATABASE_URL is not set.");

  const sql = getDatabaseClient();
  const [role] = (await sql`
    SELECT rolsuper OR rolbypassrls AS unconfined, current_database() AS name
    FROM pg_roles WHERE rolname = current_user
  `) as { unconfined: boolean; name: string }[];

  // The erasers rely on row-level security to stay inside one tenant.
  if (role!.unconfined) {
    throw new Refusal("DATABASE_URL must be the application role (awcms_app).");
  }

  if (!apply) return { sql, ownerSql: null };

  const ownerUrl = process.env.ERASURE_REPLAY_OWNER_DATABASE_URL;

  if (!ownerUrl) {
    throw new Refusal("ERASURE_REPLAY_OWNER_DATABASE_URL is not set.");
  }

  const ownerSql = new Bun.SQL(ownerUrl, { max: 1 });
  const [owner] = (await ownerSql`
    SELECT current_database() AS name,
           has_table_privilege('awcms_executed_erasures', 'INSERT') AS writes
  `) as { name: string; writes: boolean }[];

  // The start time tells two clusters with a database of one name apart.
  if (
    owner!.name !== role!.name ||
    (await serverStartEpoch(ownerSql)) !== (await serverStartEpoch(sql)) ||
    !owner!.writes
  ) {
    throw new Refusal(
      "ERASURE_REPLAY_OWNER_DATABASE_URL must be the owner of the same database."
    );
  }

  return { sql, ownerSql };
}

/**
 * The start of the outbound hold `outbound:release` waits on (Issue #2437), or
 * null where none is set. Refuses a hold this run could not mark, and takes an
 * earlier mark away: it stands only for a run that completed.
 */
async function openOutboundHold(ownerSql: Bun.SQL): Promise<Date | null> {
  const hold = await ownerSql.begin((tx) => readOutboundHold(tx));

  if (!hold.held) {
    console.log(
      "no outbound hold is set: the dispatch jobs send as soon as they start."
    );
    return null;
  }
  if (hold.since === null) {
    throw new Refusal(await unreadableStartHint(ownerSql));
  }
  if (!(await mayWriteOutboundHold(ownerSql))) {
    throw new Refusal(
      `the owner role may not write the outbound hold. ${await missingGrantHint(ownerSql)}`
    );
  }
  if (hold.openErasures !== null) {
    await writeReplayMark(ownerSql, hold.since, null);
  }

  return hold.since;
}

/**
 * Whether the backup was taken before sql/1370 ran. The restored database then
 * got that migration after the restore, so its own ledger tells.
 */
async function changesUnrecordedAfter(
  sql: Bun.SQL,
  backupTakenAt: Date
): Promise<boolean> {
  const [row] = (await sql`
    SELECT executed_at <= ${backupTakenAt} AS recorded
    FROM awcms_schema_migrations
    WHERE migration_name = '1370_awcms_executed_erasures_credential_changes.sql'
  `) as { recorded: boolean }[];

  return !row?.recorded;
}

/** Holds of the restored database: one placed after the backup is missing. */
async function countHolds(
  sql: Bun.SQL,
  tenantIds: ReadonlySet<string>
): Promise<number> {
  const known = (await sql`SELECT id FROM awcms_tenants`) as { id: string }[];
  let total = 0;

  for (const { id } of known) {
    if (!tenantIds.has(id)) continue;
    total += await withTenantOrThrow(sql, id, async (tx) => {
      const [row] = (await tx`
        SELECT count(*)::int AS n FROM awcms_data_lifecycle_legal_holds
        WHERE tenant_id = ${id} AND status = 'active'
      `) as { n: number }[];

      return row!.n;
    });
  }

  return total;
}

async function main(): Promise<number> {
  // A repeated removal of a suppressed address keeps its keyed hash.
  installEmailRecipientRingFromEnv();
  const args = parseArgs(process.argv.slice(2));
  const list = parseErasureList(readVerifiedList(args.list));
  const backupTakenAt = backupTime(
    args.backup,
    list.sourceDatabase,
    args.acceptSourceDatabase
  );

  if (list.generatedAt < backupTakenAt) {
    throw new Refusal("the list is older than the backup.");
  }
  if (list.coversFrom > backupTakenAt) {
    throw new Refusal("the list does not reach back to the backup.");
  }

  const { sql, ownerSql } = await connect(args.apply);
  const actors = new Map<string, string>();

  for (const [code, user] of args.actors) {
    const [tenant] = (await sql`
      SELECT id FROM awcms_tenants WHERE tenant_code = ${code}
    `) as { id: string }[];

    if (!tenant) throw new Refusal("--actor names an unknown tenant code.");
    if (actors.has(tenant.id)) {
      throw new Refusal("--actor names one tenant twice.");
    }
    actors.set(tenant.id, user);
  }

  console.log(
    `erasures:replay ${args.apply ? "APPLY" : "DRY RUN (nothing is changed; add --apply)"}: ${list.entries.length} entries, backup of ${backupTakenAt.toISOString()}`
  );

  if (!args.apply) {
    const tenantIds = new Set(list.entries.map((entry) => entry.tenantId));

    console.log(
      `active legal holds in the listed tenants: ${await countHolds(sql, tenantIds)}`
    );
  }

  if (!list.entries.some((entry) => isRevocationKind(entry.kind))) {
    console.log(
      "WARNING: the list holds no revocation of access. A list written before sql/1330 never does: review them by hand (restore drill, section 5, step 8)."
    );
  }

  if (!list.entries.some((entry) => isCredentialChangeKind(entry.kind))) {
    console.log(
      "NOTE: the list holds no change of a password or second factor. A list written before sql/1370 never does: then review them by hand (restore drill, section 5, step 8)."
    );
  }

  if (!list.entries.some((entry) => isStopKind(entry.kind))) {
    console.log(
      "NOTE: the list holds no opt-out and no processing restriction. A list written before sql/1580 never does: then review them by hand (restore drill, section 5, step 8)."
    );
  }

  if (!list.entries.some((entry) => isSuppressionKind(entry.kind))) {
    console.log(
      "NOTE: the list holds no e-mail or WhatsApp suppression. A list written before sql/1700 never does: then review them by hand (restore drill, section 5, step 8)."
    );
  }
  if (!list.entries.some((entry) => isTelegramStopKind(entry.kind))) {
    console.log(
      "NOTE: the list holds no Telegram opt-out or ended binding. A list written before sql/1900 never does: then review them by hand (restore drill, section 5, step 8)."
    );
  }

  if (!list.entries.some((entry) => isDeliveryStopKind(entry.kind))) {
    console.log(
      "NOTE: the list holds no removed push subscription, CRM follow-up stop or revoked bot endpoint. A list written before sql/2200 never does: then review them by hand (restore drill, section 5, step 8)."
    );
  }

  // Changes made between the backup and sql/1370 are in no list.
  const unrecorded = await changesUnrecordedAfter(sql, backupTakenAt);

  if (unrecorded) {
    console.log(
      "WARNING: the backup is older than sql/1370, so the list cannot name every changed password or second factor. Review them by hand (restore drill, section 5, step 8). Counted as open on every run."
    );
  }

  const holdSince = ownerSql && (await openOutboundHold(ownerSql));
  const report = await replayErasures({
    sql,
    relist: ownerSql && ((entry) => relist(ownerSql, entry)),
    entries: list.entries,
    backupTakenAt,
    actors
  });

  for (const note of report.notes) console.log(note);

  if (list.entries.some((entry) => entry.kind === "mfa_changed")) {
    console.log(
      "NOTE: a person whose second factor changed gets no session until a new one is set up at the next sign-in. The app needs AUTH_MFA_ENABLED=true for that (restore drill, section 5, step 7)."
    );
  }

  const total: Record<string, number> = {};

  for (const kind of ERASURE_KINDS) {
    const parts = REPLAY_OUTCOMES.flatMap((outcome) => {
      const count = report.counts[kind][outcome];

      if (!count) return [];
      total[outcome] = (total[outcome] ?? 0) + count;
      const revokes = isRevocationKind(kind) || isCredentialChangeKind(kind);
      // A repeated removal erases.
      const stops = isStopKind(kind) && kind !== "newsletter_removed";
      const done = stops ? "stopped" : revokes ? "revoked" : "erased";
      const label =
        outcome !== "erased"
          ? outcome
          : args.apply
            ? done
            : stops
              ? "would_stop"
              : revokes
                ? "would_revoke"
                : "would_erase";

      return [`${label}=${count}`];
    });

    if (parts.length > 0) console.log(`${kind}: ${parts.join(" ")}`);
  }

  if (report.unlisted > 0) {
    console.log(
      `${report.unlisted} repeated entries could NOT be written back to the ledger. Keep this list and run again.`
    );
  }
  if (total.failed || report.unlisted > 0) return 1;

  const open =
    OPEN_OUTCOMES.reduce((sum, o) => sum + (total[o] ?? 0), 0) +
    (unrecorded ? 1 : 0);

  console.log(`open: ${open}`);

  if (ownerSql && holdSince) {
    await writeReplayMark(ownerSql, holdSince, open);
    console.log(
      "outbound hold: marked as replayed. Lift it with outbound:release."
    );
  }

  return open > 0 ? 2 : 0;
}

let code = 1;

try {
  code = await main();
} catch (error) {
  console.error(
    error instanceof Refusal || error instanceof ErasureListError
      ? `erasures:replay refused: ${safeErrorDetail(error)}`
      : "erasures:replay failed. Check the database connection and the files."
  );
}

process.exit(code);
