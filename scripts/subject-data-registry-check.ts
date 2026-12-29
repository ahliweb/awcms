#!/usr/bin/env bun
/**
 * `bun run subject-data:registry:check` — ADR-0094 wave 2, Issue #557.
 *
 * `subject-data:coverage:check` asks whether every table ANSWERED. This asks
 * whether the answers are TRUE.
 *
 * The distinction is the whole reason this file exists, and this repo has paid
 * for learning it more than once: a coverage gate can be green while every
 * answer under it is wrong. A descriptor naming a column the table does not
 * have produces an export that reads zero rows and reports success. One that
 * forgets `redactedColumns` names a real column produces an export that carries
 * a token hash. One that claims `tenantColumn: null` for a table that does have
 * a `tenant_id` silently removes that table from every per-tenant answer, and
 * the operator reads it as "global, out of scope" instead of "missing".
 *
 * None of those is visible in review — they are all one plausible-looking
 * string — and all of them fail SILENTLY at runtime, in the direction of a
 * report that is signed and incomplete.
 *
 * So this gate resolves every descriptor against `sql/` and refuses anything it
 * cannot prove. Pure: reads `sql/` and the module registry, no database.
 */

import { loadMigrations } from "./lib/migrations";
import { listModules } from "../src/modules";
import type { SubjectDataDescriptor } from "../src/modules/_shared/module-contract";

/**
 * The descriptor `severed_with_subject_row` depends on: anonymising THIS table
 * is what makes ~90 stamp columns stop resolving to a person.
 *
 * Checked rather than assumed, because the dependency runs the wrong way for
 * review to catch. If somebody later changed `identity_access.identities` to
 * `hard_delete` or `retain_under_obligation`, every one of those ninety
 * descriptors would keep saying "already severed" and none of them would be —
 * a whole schema's worth of erasure quietly becoming a no-op, with no edit
 * anywhere near the tables it broke.
 */
const SEVERANCE_ANCHOR_TABLE = "awcms_identities";

/**
 * The single column `runSubjectErasure` writes for a
 * `status_transition_then_purge` descriptor.
 *
 * Named here rather than left implicit in the executor, because the coupling is
 * invisible from both sides: the descriptor says "flip a status" without saying
 * WHICH, and the executor writes one hard-coded column. A future descriptor
 * choosing that mode on a table without this column would fail in the middle of
 * an erasure, after the request had already been claimed.
 */
const STATUS_TRANSITION_COLUMN = "revoked_at";
/** Written WITH `revoked_at` (Issue #1845): a revoked row names its revoker. */
const STATUS_TRANSITION_REVOKER_COLUMN = "revoked_by_tenant_user_id";

/**
 * What an `actorRowColumns` entry may be named (Issue #1845). An actor-only row
 * is somebody else's, so the only columns it may carry are KIND or CATEGORY
 * columns (`profile_type`, `status`, `event_version`, `producer_module`) and
 * the one reference to a thing, `aggregate_id`. A name-based rule on purpose:
 * the gate cannot know what a free-text column holds, but it can refuse every
 * column that is not named like a category, and it refuses the usual personal
 * names outright even when they are dressed as one (`reason_type` is fine,
 * `contact_name_type` is not).
 */
export const ACTOR_ROW_COLUMN_ALLOWED =
  /(?:^|_)(?:type|status|version|kind|category|module)$|^aggregate_id$/;
export const ACTOR_ROW_COLUMN_PERSONAL =
  /name|email|login|identifier|phone|address|note|reason|comment|body|title|message|token|hash|secret|password|text|description|label/;

/**
 * The columns an `actorRowColumns` entry may name although the name rule above
 * would refuse them, each with its reason. EXACT `<descriptor key>.<column>`
 * keys, never a pattern, so an exception cannot be inherited by the next table
 * that also has a `name` column. Adding one is a decision with its own record.
 *
 * `identity_access.machine_credentials.name` (Issue #1845, F-4, owner decision
 * of 2026-12-09): the credentials a person CREATED for another service account
 * are not revoked by the erasure, so the owner asked that they appear in the
 * subject-access export as metadata, by NAME. The name is the label an
 * administrator typed for a MACHINE credential ("ci-deploy-key"), an asset of
 * the tenant, not a person's name and not a field of the person who owns the
 * service account. The secret, the permission keys, the IP ranges and the
 * service account's id never ride along (not on the allow-list).
 */
export const ACTOR_ROW_COLUMN_EXCEPTIONS: ReadonlyMap<string, string> = new Map(
  [
    [
      "identity_access.machine_credentials.name",
      "Issue #1845 F-4, owner decision of 2026-12-09: the label an administrator typed for a machine credential (a tenant asset), shown so the credential can be revoked by hand."
    ]
  ]
);

export type TableColumns = ReadonlyMap<string, ReadonlySet<string>>;

/** `"<table>.<column>"` -> the table its foreign key points at. */
export type ForeignKeyTargets = ReadonlyMap<string, string>;

/** What each `SubjectDataColumn.references` value claims the column points at. */
const REFERENCE_TARGET_TABLE = {
  tenant_user: "awcms_tenant_users",
  identity: "awcms_identities",
  profile: "awcms_profiles",
  principal: "awcms_principals"
} as const;

/**
 * Resolve the declared foreign key of every column, so `references` can be
 * checked against the schema instead of against the author's memory.
 *
 * This is the exact trap ADR-0094 names: `awcms_sessions` reaches the person
 * through `identity_id` while `awcms_audit_events` reaches them through
 * `actor_tenant_user_id`, and a descriptor that swaps them binds a valid uuid
 * to the wrong column — no error, no empty-result signal, just an export that
 * returns nothing and an erasure that erases nothing.
 *
 * Only checkable where a foreign key exists. Most `created_by`-style stamps in
 * this schema are bare `uuid` columns with no FK, and the gate says so rather
 * than pretending to have verified them.
 */
export function parseForeignKeyTargets(
  files: readonly { name: string; sql: string }[]
): Map<string, string> {
  const targets = new Map<string, string>();

  for (const file of files) {
    for (const match of file.sql.matchAll(
      /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(awcms_[a-z0-9_]+)\s*\(([\s\S]*?)\n\);/gi
    )) {
      const table = match[1]!.toLowerCase();
      const body = match[2]!;

      for (const inline of body.matchAll(
        /^\s+([a-z_][a-z0-9_]*)\s+[a-z][a-z0-9 ()]*?\s*(?:NOT NULL\s+)?REFERENCES\s+(awcms_[a-z0-9_]+)/gim
      )) {
        targets.set(
          `${table}.${inline[1]!.toLowerCase()}`,
          inline[2]!.toLowerCase()
        );
      }

      // Composite FKs carry `tenant_id` as their leading column (the pattern
      // office/media rows use for cross-tenant safety); it is the OTHER column
      // that names the subject.
      for (const composite of body.matchAll(
        /FOREIGN KEY\s*\(([^)]*)\)\s*REFERENCES\s+(awcms_[a-z0-9_]+)/gi
      )) {
        for (const raw of composite[1]!.split(",")) {
          const column = raw.trim().toLowerCase();

          if (column && column !== "tenant_id") {
            targets.set(`${table}.${column}`, composite[2]!.toLowerCase());
          }
        }
      }
    }
  }

  return targets;
}

/**
 * Column names per table, accumulated across `CREATE TABLE` and later
 * `ALTER TABLE ... ADD COLUMN`.
 *
 * A column added by a migration after the table was created is still a column,
 * and a parser that only read `CREATE TABLE` would reject perfectly good
 * descriptors for the newest fields — pushing authors to drop the field from
 * the descriptor rather than fix the parser, which is the failure mode that
 * matters.
 */
export function parseTableColumns(
  files: readonly { name: string; sql: string }[]
): Map<string, Set<string>> {
  const columns = new Map<string, Set<string>>();

  const add = (table: string, column: string): void => {
    const set = columns.get(table) ?? new Set<string>();
    set.add(column);
    columns.set(table, set);
  };

  for (const file of files) {
    for (const match of file.sql.matchAll(
      /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(awcms_[a-z0-9_]+)\s*\(([\s\S]*?)\n\);/gi
    )) {
      const table = match[1]!.toLowerCase();
      // Ensure the table is known even if every line fails the column shape.
      if (!columns.has(table)) {
        columns.set(table, new Set<string>());
      }

      for (const line of match[2]!.split("\n")) {
        const declaration = /^\s{2,}([a-z_][a-z0-9_]*)\s+[a-z]/.exec(line);

        if (
          declaration &&
          !/^(primary|unique|constraint|check|foreign|exclude|like)$/i.test(
            declaration[1]!
          )
        ) {
          add(table, declaration[1]!.toLowerCase());
        }
      }
    }

    // One ALTER TABLE may add several columns, each in a clause of its own.
    for (const match of file.sql
      .replace(/--[^\n]*/g, " ")
      .matchAll(
        /ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?(awcms_[a-z0-9_]+)\s+([^;]*)/gi
      )) {
      for (const added of match[2]!.matchAll(
        /\bADD COLUMN(?:\s+IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/gi
      )) {
        add(match[1]!.toLowerCase(), added[1]!.toLowerCase());
      }
    }
  }

  return columns;
}

/** The erasure modes that WRITE to a row (as opposed to severing or retaining it). */
export const ERASURE_WRITE_MODES: readonly string[] = [
  "anonymize",
  "hard_delete",
  "status_transition_then_purge"
];

/** The runtime role every erasure statement executes as. */
const APP_ROLE = "awcms_app";

/** What each erasure mode needs `awcms_app` to be allowed to do. */
const ERASURE_REQUIRES: Readonly<Record<string, string | null>> = {
  hard_delete: "DELETE",
  anonymize: "UPDATE",
  status_transition_then_purge: "UPDATE",
  // Neither writes anything, so neither needs a privilege.
  severed_with_subject_row: null,
  retain_under_obligation: null
};

/**
 * Replay every `GRANT`/`REVOKE` naming `awcms_app`, in migration order, to
 * learn what the runtime role may actually do to each table.
 *
 * ## Why this is worth a parser
 *
 * Found by RUNNING the erasure, not by reading it. Two descriptors declared
 * `hard_delete` on `awcms_identity_mfa_factors` and its recovery-code sibling —
 * tables ADR-0087 (`sql/114`) deliberately retired to read-only history,
 * revoking INSERT/UPDATE/DELETE from `awcms_app` and asserting it "in BOTH
 * directions". The descriptors looked perfectly reasonable, every pure gate was
 * green, and the failure would have been a `42501` in production, mid-erasure,
 * AFTER the request was claimed and its status already moved.
 *
 * The tempting fix — grant the privilege back — would have quietly undone the
 * control ADR-0087 exists to impose. So the schema is right and the descriptor
 * has to yield, which is only obvious once the two are compared. This compares
 * them.
 */
export function parseAppRolePrivileges(
  files: readonly { name: string; sql: string }[]
): Map<string, Set<string>> {
  const privileges = new Map<string, Set<string>>();
  const ALL = ["SELECT", "INSERT", "UPDATE", "DELETE"];

  const expand = (list: string): string[] => {
    const upper = list.toUpperCase();
    return /\bALL\b/.test(upper)
      ? ALL
      : ALL.filter((privilege) => upper.includes(privilege));
  };

  // Every table STARTS from the blanket grant, and that is the whole subtlety.
  // `sql/019` hands `awcms_app` all four privileges over the entire schema —
  // once via `ON ALL TABLES`, and thereafter via `ALTER DEFAULT PRIVILEGES` —
  // so a per-table `GRANT` that merely omits `DELETE` withholds NOTHING; it
  // re-grants what the table already had while reading like a control. Only an
  // explicit `REVOKE` takes a privilege away. Starting from the empty set would
  // model the opposite and make this gate answer backwards for every table.
  const effective = (table: string): Set<string> => {
    const existing = privileges.get(table);

    if (existing) {
      return existing;
    }

    const fresh = new Set(ALL);
    privileges.set(table, fresh);
    return fresh;
  };

  for (const file of files) {
    // `GRANT <privs> ON <table> TO <role>` / `REVOKE <privs> ON <table> FROM
    // <role>`. Only single-table statements naming the app role; anything else
    // (schema grants, other roles) is not this gate's business.
    for (const match of file.sql.matchAll(
      /\b(GRANT|REVOKE)\s+([A-Za-z, \n\r]+?)\s+ON\s+(awcms_[a-z0-9_]+)\s+(?:TO|FROM)\s+([a-z_][a-z0-9_]*)/gi
    )) {
      const [, verb, list, table, role] = match;

      if (role!.toLowerCase() !== APP_ROLE) {
        continue;
      }

      const key = table!.toLowerCase();
      const current = effective(key);

      for (const privilege of expand(list!)) {
        if (verb!.toUpperCase() === "GRANT") {
          current.add(privilege);
        } else {
          current.delete(privilege);
        }
      }

      privileges.set(key, current);
    }
  }

  return privileges;
}

export type SubjectRegistryProblem = { key: string; message: string };

export type SubjectRegistryInput = {
  /** Each module's own key paired with the descriptors it declares. */
  modules: readonly {
    key: string;
    subjectData: readonly SubjectDataDescriptor[];
  }[];
  columns: TableColumns;
  foreignKeys: ForeignKeyTargets;
  /** Net `awcms_app` privileges per table — see `parseAppRolePrivileges`. */
  appRolePrivileges: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * The one erasure that reaches rows through a parent (Issue #2402, ADR-0142
 * amendment of 27 December 2026): the module's own eraser deletes them, and the
 * generic engine writes nothing. Each table needs a decision of its own, so the
 * keys are listed.
 */
export const JOINED_ERASURE_KEYS: readonly string[] = [
  "hr_workforce.attendance_location_evidence"
];

/**
 * The redacted columns a row may release into an export (Issue #2407, ADR-0142
 * amendment). A release opens a column that was withheld for a reason, so each
 * one needs a decision of its own and is listed here as `<key>.<column>`.
 */
export const RELEASABLE_COLUMN_KEYS: readonly string[] = [
  "hr_workforce.attendance_corrections.reason"
];

function isDeletedByOwnEraser(descriptor: SubjectDataDescriptor): boolean {
  return (
    JOINED_ERASURE_KEYS.includes(descriptor.key) &&
    descriptor.subjectVia !== undefined &&
    descriptor.erasure === "hard_delete" &&
    descriptor.eraser !== undefined
  );
}

/** The whole check, as a function, so a test can run it against planted input. */
export function findSubjectRegistryProblems(
  input: SubjectRegistryInput
): SubjectRegistryProblem[] {
  const problems: SubjectRegistryProblem[] = [];
  const seenKeys = new Map<string, string>();
  const seenTables = new Map<string, string>();

  const all = input.modules.flatMap((module) =>
    module.subjectData.map((descriptor) => ({
      declaringModuleKey: module.key,
      descriptor
    }))
  );

  const severanceAnchor = all.find(
    (entry) => entry.descriptor.tableName === SEVERANCE_ANCHOR_TABLE
  );
  // ADR-0108 added the third clause, and it is the one that was false for
  // months: the anchor answered `anonymize` while naming only `password_hash`,
  // so an "anonymised" identity still held the address the person signs in
  // with — and the ~90 descriptors answering `severed_with_subject_row` all
  // rest on the premise that a stamp pointing at this row resolves to nobody.
  // An anchor that writes nothing personal makes every one of them a claim
  // about a severance that did not happen.
  const severanceHolds =
    severanceAnchor?.descriptor.erasure === "anonymize" &&
    severanceAnchor.descriptor.tenantColumn !== null &&
    (severanceAnchor.descriptor.anonymizedColumns ?? []).length > 0;

  for (const { declaringModuleKey, descriptor } of all) {
    const key = descriptor.key;
    const report = (message: string): void => {
      problems.push({ key, message });
    };

    const duplicateKeyOwner = seenKeys.get(key);
    if (duplicateKeyOwner) {
      report(
        `\`${key}\` dideklarasikan dua kali (\`${duplicateKeyOwner}\` dan \`${declaringModuleKey}\`). ` +
          "Kunci deskriptor harus unik di seluruh registry."
      );
    }
    seenKeys.set(key, declaringModuleKey);

    // ADR-0013 §6: one table, one owner. Two descriptors for one table is two
    // answers to a question whose whole design is that each table gives one.
    const duplicateTableOwner = seenTables.get(descriptor.tableName);
    if (duplicateTableOwner) {
      report(
        `\`${descriptor.tableName}\` punya deskriptor subjek dari DUA modul ` +
          `(\`${duplicateTableOwner}\` dan \`${declaringModuleKey}\`). Satu tabel menjawab sekali.`
      );
    }
    seenTables.set(descriptor.tableName, declaringModuleKey);

    if (descriptor.ownerModuleKey !== declaringModuleKey) {
      report(
        `\`${key}\` menyatakan \`ownerModuleKey: "${descriptor.ownerModuleKey}"\` tetapi ` +
          `dideklarasikan oleh modul \`${declaringModuleKey}\`.`
      );
    }

    if (!key.startsWith(`${descriptor.ownerModuleKey}.`)) {
      report(
        `\`${key}\` harus diawali \`${descriptor.ownerModuleKey}.\` — kunci deskriptor ` +
          "adalah `<ownerModuleKey>.<table_shortname>`."
      );
    }

    if (!/^awcms_[a-z0-9_]+$/.test(descriptor.tableName)) {
      report(
        `\`${key}\` menamai tabel \`${descriptor.tableName}\` yang bukan snake_case ber-awalan \`awcms_\`.`
      );
    }

    if (descriptor.rationale.trim().length < 40) {
      report(
        `\`${key}\` tidak beralasan sungguhan. \`rationale\` wajib di setiap arah — ` +
          "tabel yang tidak mengekspor apa pun butuh alasan sebanyak yang mengekspor semuanya."
      );
    }

    const columns = input.columns.get(descriptor.tableName);

    if (!columns) {
      report(
        `\`${key}\` menamai tabel \`${descriptor.tableName}\` yang tidak ada di \`sql/\`.`
      );
      continue;
    }

    // The pair is enforced in BOTH directions. One way round, an author who
    // could not find a subject column empties the array and the table goes
    // quiet with nothing recording it. The other way round, the flag becomes a
    // way to opt a perfectly reachable table out of every export.
    if (
      descriptor.subjectColumns.length === 0 &&
      descriptor.unreachableBySubject !== true &&
      !descriptor.subjectVia
    ) {
      report(
        `\`${key}\` tidak menamai satu pun kolom subjek. Deskriptor tanpa kolom subjek ` +
          "tidak terhubung ke siapa pun — perencana menjatuhkannya, jadi tabel ini akan " +
          "diam di setiap ekspor dan setiap penghapusan. Bila tabelnya memang memuat data " +
          "orang tetapi tak punya kolom yang bisa dicocokkan, tulis `unreachableBySubject: true` " +
          "dengan sengaja; bila ia tidak memuat apa pun tentang seseorang, tempatnya " +
          "`NO_SUBJECT_DATA`."
      );
    }

    // ADR-0142 - a table that reaches the subject through a parent row. Every
    // rule below exists because the failure is silent: a join on a column that
    // is not a foreign key to the parent reads zero rows (or, worse, matches
    // the wrong table's ids) and the report still signs as complete.
    if (descriptor.subjectVia) {
      const join = descriptor.subjectVia;
      const parent = all.find(
        (entry) => entry.descriptor.key === join.parentKey
      )?.descriptor;

      if (descriptor.subjectColumns.length > 0) {
        report(
          `\`${key}\` menyatakan \`subjectVia\` DAN \`subjectColumns\`. Keduanya ` +
            "tidak boleh bersama: menggabungkan keduanya dengan OR membuat cap pelaku " +
            "(`created_by`) menarik baris orang lain ke ekspor si pembuat (ADR-0142)."
        );
      }

      if (descriptor.unreachableBySubject === true) {
        report(
          `\`${key}\` menyatakan \`subjectVia\` TAPI \`unreachableBySubject\`. ` +
            "Jalur lewat induk membuktikan tabelnya terjangkau."
        );
      }

      if (descriptor.tenantColumn === null) {
        report(
          `\`${key}\` global TAPI memakai \`subjectVia\`. Join lintas-tenant adalah ` +
            "pembacaan yang ditolak FORCE RLS (ADR-0094 Keputusan 1)."
        );
      }

      if (
        descriptor.erasure !== "retain_under_obligation" &&
        !isDeletedByOwnEraser(descriptor)
      ) {
        report(
          `\`${key}\` memakai \`subjectVia\` TAPI menjawab \`erasure: "${descriptor.erasure}"\`. ` +
            "Penghapusan TIDAK mengikuti join (ADR-0142) - eksekutor tidak menulis ke baris " +
            "yang dicocokkan lewat induk. Jawabannya wajib `retain_under_obligation`, " +
            "or `hard_delete` with the module's own `eraser` for a key in `JOINED_ERASURE_KEYS` (#2402)."
        );
      }

      if (!columns.has(join.column)) {
        report(
          `\`${key}\` menamai kolom join \`${join.column}\` yang tidak ada di ` +
            `\`${descriptor.tableName}\`. Gagal DIAM-DIAM: nol baris, laporan sukses.`
        );
      }

      if (!parent) {
        report(
          `\`${key}\` menamai induk \`${join.parentKey}\` yang bukan deskriptor subjek ` +
            "terdaftar."
        );
      } else {
        if (parent.subjectVia) {
          report(
            `\`${key}\` bergabung ke \`${join.parentKey}\` yang sendiri memakai ` +
              "`subjectVia`. Jalur hanya satu lompatan (ADR-0142)."
          );
        }

        if (parent.tenantColumn === null || parent.unreachableBySubject) {
          report(
            `\`${key}\` bergabung ke \`${join.parentKey}\` yang global atau tak ` +
              "terjangkau - tidak ada yang bisa dicocokkan di induknya."
          );
        }

        const target = input.foreignKeys.get(
          `${descriptor.tableName}.${join.column}`
        );

        if (target !== parent.tableName) {
          report(
            `\`${key}\`.\`${join.column}\` harus berupa foreign key ke ` +
              `\`${parent.tableName}\` (induk \`${join.parentKey}\`), tetapi ` +
              (target
                ? `foreign key-nya menunjuk \`${target}\`.`
                : "tidak ada foreign key yang terdeteksi.") +
              " Tanpa itu join mencocokkan uuid yang tidak berhubungan."
          );
        }

        const parentColumnNames = new Set(
          parent.subjectColumns.map((column) => column.column)
        );

        if (join.parentColumns.length === 0) {
          report(
            `\`${key}\` tidak menamai \`parentColumns\`. Join tanpa kolom induk ` +
              "tidak mencocokkan siapa pun."
          );
        }

        for (const parentColumn of join.parentColumns) {
          if (!parentColumnNames.has(parentColumn)) {
            report(
              `\`${key}\` memakai kolom induk \`${parentColumn}\` yang tidak dideklarasikan ` +
                `sebagai kolom subjek oleh \`${join.parentKey}\`.`
            );
          }
        }
      }
    }

    if (
      descriptor.unreachableBySubject === true &&
      descriptor.subjectColumns.length > 0
    ) {
      report(
        `\`${key}\` menandai dirinya \`unreachableBySubject\` TAPI menamai ` +
          `${descriptor.subjectColumns.length} kolom subjek. Keduanya tidak bisa benar — ` +
          "kolom yang disebut membuktikan tabelnya terjangkau."
      );
    }

    if (
      descriptor.unreachableBySubject === true &&
      (descriptor.exportable ||
        descriptor.erasure !== "retain_under_obligation")
    ) {
      report(
        `\`${key}\` tak terjangkau subjek TAPI menjanjikan \`exportable: ${descriptor.exportable}\` ` +
          `/ \`erasure: "${descriptor.erasure}"\`. Tabel yang barisnya tak bisa ditemukan tidak ` +
          "bisa menepati janji apa pun — wajib `exportable: false` dan `retain_under_obligation`."
      );
    }

    for (const subjectColumn of descriptor.subjectColumns) {
      if (!columns.has(subjectColumn.column)) {
        report(
          `\`${key}\` menamai kolom subjek \`${subjectColumn.column}\` yang tidak ada di ` +
            `\`${descriptor.tableName}\`. Ini gagal DIAM-DIAM saat runtime: kuerinya membaca ` +
            "nol baris dan laporannya melapor sukses."
        );
        continue;
      }

      // ADR-0094 Decision 1, enforced rather than trusted: the global principal
      // may only be named by a table that is itself global. On a tenant-scoped
      // table it would be a subject the planner has no id for, and a plan that
      // reached for one would be the cross-tenant read FORCE RLS refuses.
      if (
        subjectColumn.references === "principal" &&
        descriptor.tenantColumn !== null
      ) {
        report(
          `\`${key}\` menamai kolom principal \`${subjectColumn.column}\` pada tabel ` +
            "ber-tenant. `principal` hanya boleh pada deskriptor global " +
            "(`tenantColumn: null`) — ADR-0094 Keputusan 1 menjawab subjek PER TENANT."
        );
      }

      const declaredTarget = REFERENCE_TARGET_TABLE[subjectColumn.references];
      const actualTarget = input.foreignKeys.get(
        `${descriptor.tableName}.${subjectColumn.column}`
      );

      // Only where an FK exists. Absence is not a finding — most stamp columns
      // in this schema are bare uuids — but a PRESENT FK that disagrees is.
      if (actualTarget && actualTarget !== declaredTarget) {
        report(
          `\`${key}\` menyatakan \`${subjectColumn.column}\` merujuk ` +
            `\`${subjectColumn.references}\` (\`${declaredTarget}\`), padahal foreign key-nya ` +
            `menunjuk \`${actualTarget}\`. Ini persis jebakan yang ADR-0094 namai: nilainya ` +
            "uuid yang sah, jadi tidak ada error — kuerinya hanya mengembalikan nol baris selamanya."
        );
      }
    }

    for (const redacted of descriptor.redactedColumns ?? []) {
      if (!columns.has(redacted)) {
        report(
          `\`${key}\` meredaksi kolom \`${redacted}\` yang tidak ada di ` +
            `\`${descriptor.tableName}\`. Redaksi yang salah nama TIDAK meredaksi apa pun, ` +
            "dan tampak persis seperti redaksi yang bekerja."
        );
      }
    }

    for (const release of descriptor.releasableColumns ?? []) {
      if (!RELEASABLE_COLUMN_KEYS.includes(`${key}.${release.column}`)) {
        report(
          `\`${key}\` releases \`${release.column}\`, which is not in \`RELEASABLE_COLUMN_KEYS\` (#2407).`
        );
      }

      const redacted = descriptor.redactedColumns ?? [];

      if (
        !redacted.includes(release.column) ||
        redacted.includes(release.releasedWhenSet) ||
        !columns.has(release.column) ||
        !columns.has(release.releasedWhenSet) ||
        !descriptor.exportable
      ) {
        report(
          `\`${key}\` has a \`releasableColumns\` entry for \`${release.column}\` that needs an exportable table, ` +
            `the column in \`redactedColumns\`, and an existing, unredacted \`releasedWhenSet\` column (\`${release.releasedWhenSet}\`).`
        );
      }
    }

    // ADR-0108. The same rule for the OTHER list, and it matters more here:
    // a misspelled redaction leaks a column into an export the operator can
    // see, while a misspelled anonymisation leaves personal data in the
    // database and reports the erasure as done.
    for (const anonymized of descriptor.anonymizedColumns ?? []) {
      if (!columns.has(anonymized)) {
        report(
          `\`${key}\` menganonimkan kolom \`${anonymized}\` yang tidak ada di ` +
            `\`${descriptor.tableName}\`. Penghapusan yang salah nama TIDAK menghapus apa pun, ` +
            "dan melaporkan dirinya berhasil."
        );
      }
    }

    // The rule that closes the class ADR-0108 was written for: an `anonymize`
    // that writes nothing. Three descriptors answered `anonymize` with no
    // column named — `awcms_profiles` (the person's name), `awcms_identities`
    // (before the login address was added) and `awcms_registration_requests`
    // (the name and address they supplied) — and the executor's UPDATE was
    // skipped entirely, so the erasure reported success and changed nothing.
    // A `jsonb_array_contains` subject column IS a write, so it counts.
    if (
      descriptor.erasure === "anonymize" &&
      (descriptor.anonymizedColumns ?? []).length === 0 &&
      !descriptor.subjectColumns.some(
        (column) => column.match === "jsonb_array_contains"
      )
    ) {
      report(
        `\`${key}\` menjawab \`erasure: "anonymize"\` tetapi tidak menamai satu pun ` +
          "`anonymizedColumns` dan tidak punya kolom subjek `jsonb_array_contains`. " +
          "Eksekutor tidak akan menulis apa pun, jadi penghapusannya melaporkan berhasil " +
          "sambil membiarkan datanya utuh. Bila memang tidak ada yang perlu ditulis di sini, " +
          "jawabannya `severed_with_subject_row`, bukan `anonymize`."
      );
    }

    // Issue #1834 (contract 4.22.0): a descriptor that WRITES must say which of
    // its columns make a row the PERSON's and which merely stamp them. The
    // executor used to OR every column, so erasing the person who last edited a
    // supplier overwrote the SUPPLIER's name, and erasing whoever invited a
    // colleague destroyed the colleague's login and token. An unclassified
    // column on a writing descriptor is therefore a failure (it would widen the
    // erasure silently), and so is a writing descriptor with no subject column
    // (nothing it may write through). A `via` descriptor never writes.
    if (
      ERASURE_WRITE_MODES.includes(descriptor.erasure) &&
      !descriptor.subjectVia
    ) {
      const unclassified = descriptor.subjectColumns.filter(
        (column) => column.kind === undefined
      );

      if (unclassified.length > 0) {
        report(
          `\`${key}\` menjawab \`erasure: "${descriptor.erasure}"\` (MENULIS) tetapi kolom ` +
            `${unclassified.map((column) => `\`${column.column}\``).join(", ")} tidak ` +
            'diklasifikasikan. Beri `kind: "subject"` (baris ITU subjeknya) atau ' +
            '`kind: "actor"` (hanya stempel: baris milik orang lain, tidak boleh ditulis).'
        );
      } else if (
        !descriptor.subjectColumns.some((column) => column.kind === "subject")
      ) {
        report(
          `\`${key}\` menjawab \`erasure: "${descriptor.erasure}"\` tetapi semua kolom subjeknya ` +
            "bertanda `actor`, jadi tidak ada kolom yang boleh dipakai eksekutor untuk menulis. " +
            "Baris yang hanya DISTEMPEL seseorang bukan miliknya; jawabannya `severed_with_subject_row`."
        );
      }
    }

    // Issue #1845 (contract 4.23.0): the EXPORT honours `kind` as well. A row
    // matching only through `actor` columns is returned as metadata, never
    // whole, so an exportable descriptor must say which of its columns are the
    // person's and which merely stamp them. (The executor also treats an
    // unclassified column as `actor`, so this gate is what keeps a forgotten
    // classification from silently shrinking a person's own data.) A `via`
    // descriptor reaches the person through its parent and has no column of
    // its own to classify.
    if (descriptor.exportable && !descriptor.subjectVia) {
      const unclassified = descriptor.subjectColumns.filter(
        (column) => column.kind === undefined
      );

      if (unclassified.length > 0) {
        report(
          `\`${key}\` \`exportable: true\` tetapi kolom ` +
            `${unclassified.map((column) => `\`${column.column}\``).join(", ")} tidak ` +
            'diklasifikasikan. Beri `kind: "subject"` (baris ITU tentang subjek atau catatan ' +
            'perbuatannya sendiri) atau `kind: "actor"` (hanya stempel: baris milik orang lain, ' +
            "diekspor sebagai metadata saja, Issue #1845)."
        );
      }
    }

    for (const extra of descriptor.actorRowColumns ?? []) {
      if (!columns.has(extra)) {
        report(
          `\`${key}\` menamai \`actorRowColumns\` \`${extra}\` yang tidak ada di ` +
            `\`${descriptor.tableName}\`. Kolom yang salah nama tidak membuka apa pun, ` +
            "dan tampak persis seperti daftar yang bekerja."
        );
      }

      if (
        (!ACTOR_ROW_COLUMN_ALLOWED.test(extra) ||
          ACTOR_ROW_COLUMN_PERSONAL.test(extra)) &&
        !ACTOR_ROW_COLUMN_EXCEPTIONS.has(`${key}.${extra}`)
      ) {
        report(
          `\`${key}\` menamai \`actorRowColumns\` \`${extra}\` yang bukan kolom jenis/kategori ` +
            "(`*_type`, `*_status`, `*_version`, `*_kind`, `*_category`, `*_module`, `aggregate_id`) atau " +
            "bernama data pribadi/teks bebas. Baris aktor adalah milik orang lain: hanya jenisnya yang boleh keluar."
        );
      }

      if ((descriptor.redactedColumns ?? []).includes(extra)) {
        report(
          `\`${key}\` menamai \`${extra}\` di \`actorRowColumns\` DAN \`redactedColumns\`. ` +
            "Kolom yang diredaksi tidak boleh diekspor untuk baris mana pun."
        );
      }
    }

    // The three-way `tenantColumn` contract, each branch proved against `sql/`
    // rather than taken on trust — see `SubjectDataDescriptor.tenantColumn`.
    if (descriptor.tenantColumn === null) {
      if (columns.has("tenant_id")) {
        report(
          `\`${key}\` menyatakan tabelnya GLOBAL (\`tenantColumn: null\`) padahal ` +
            `\`${descriptor.tableName}\` punya kolom \`tenant_id\`. Klaim global mengeluarkan ` +
            "tabel dari SETIAP jawaban per-tenant, dan operator membacanya sebagai " +
            '"di luar cakupan" alih-alih "hilang".'
        );
      }
    } else if (descriptor.tenantColumn === undefined) {
      if (!columns.has("tenant_id")) {
        report(
          `\`${key}\` memakai \`tenant_id\` bawaan tetapi \`${descriptor.tableName}\` tidak ` +
            "punya kolom itu. Bila tabelnya memang global, tulis `tenantColumn: null` dengan sengaja."
        );
      }
    } else if (!columns.has(descriptor.tenantColumn)) {
      report(
        `\`${key}\` menamai kolom tenant \`${descriptor.tenantColumn}\` yang tidak ada di ` +
          `\`${descriptor.tableName}\`.`
      );
    }

    // A global table cannot be answered per tenant, so promising to export or
    // erase it is a promise the executor structurally cannot keep.
    if (descriptor.tenantColumn === null && descriptor.exportable) {
      report(
        `\`${key}\` global TAPI \`exportable: true\`. Permintaan per-tenant tidak punya ` +
          "kedudukan untuk membacanya (ADR-0094 Keputusan 1) — janji yang tak bisa ditepati eksekutor."
      );
    }

    if (
      descriptor.tenantColumn === null &&
      descriptor.erasure !== "retain_under_obligation"
    ) {
      report(
        `\`${key}\` global TAPI menjanjikan \`erasure: "${descriptor.erasure}"\`. ` +
          "Satu tenant tidak boleh menghancurkan baris yang direntang tenant lain."
      );
    }

    // `status_transition_then_purge` is not free-form: the executor writes
    // exactly one column, `revoked_at`. Today one descriptor uses it
    // (`identity_access.machine_credentials`) and that table has the column, so
    // nothing is broken — but the coupling is invisible from either side, and
    // the next descriptor to pick this mode on a table without `revoked_at`
    // would fail at runtime, mid-erasure, with the request already claimed.
    // Checked here so that becomes a CI failure instead.
    if (
      descriptor.erasure === "status_transition_then_purge" &&
      !columns.has(STATUS_TRANSITION_REVOKER_COLUMN)
    ) {
      report(
        `\`${key}\` menjawab \`status_transition_then_purge\` tetapi ` +
          `\`${descriptor.tableName}\` tidak punya kolom \`${STATUS_TRANSITION_REVOKER_COLUMN}\`. ` +
          "Eksekutor penghapusan menulisnya BERSAMA `revoked_at` (baris yang dicabut menyebut pencabutnya), " +
          "jadi deskriptor ini akan gagal saat runtime di tengah penghapusan."
      );
    }

    if (
      descriptor.erasure === "status_transition_then_purge" &&
      !columns.has(STATUS_TRANSITION_COLUMN)
    ) {
      report(
        `\`${key}\` menjawab \`status_transition_then_purge\` tetapi ` +
          `\`${descriptor.tableName}\` tidak punya kolom \`${STATUS_TRANSITION_COLUMN}\`. ` +
          "Eksekutor penghapusan menulis TEPAT kolom itu, jadi deskriptor ini akan " +
          "gagal saat runtime di tengah penghapusan — setelah permintaannya diklaim."
      );
    }

    // The erasure mode must be within what the RUNTIME ROLE may do. Compared
    // against the migrations rather than trusted, because the failure is a
    // `42501` in production, mid-erasure, after the request has been claimed —
    // and because the tempting fix (grant the privilege) can silently undo a
    // control an ADR imposed on purpose.
    const required = ERASURE_REQUIRES[descriptor.erasure];
    // Absent means "no migration ever said anything about this table", which
    // under `sql/019`'s blanket grant means it has everything — NOT that the
    // check should be skipped.
    const granted =
      input.appRolePrivileges.get(descriptor.tableName) ??
      new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);

    // An eraser that is the whole deletion goes through a function of its own
    // module, which holds the privilege the runtime role lacks (#2402).
    if (
      required &&
      !granted.has(required) &&
      !isDeletedByOwnEraser(descriptor)
    ) {
      report(
        `\`${key}\` menjawab \`erasure: "${descriptor.erasure}"\`, yang menuntut ` +
          `${required} pada \`${descriptor.tableName}\` — tetapi migrasi MENCABUTNYA dari ` +
          `\`${APP_ROLE}\` (sisa: ${[...granted].sort().join(", ") || "tak ada"}). ` +
          "Penghapusan akan gagal 42501 di TENGAH transaksi, setelah permintaannya " +
          "diklaim. Perhatikan: memberikan kembali privilege-nya mungkin membatalkan " +
          "kontrol yang sengaja dipasang sebuah ADR — periksa migrasinya dulu, dan " +
          "biasanya deskriptor inilah yang harus mengalah."
      );
    }

    // Issue #2341: an eraser adds to `anonymize`, and only in its own module.
    // Issue #2402: for a table reached through a parent it is the deletion.
    if (descriptor.eraser) {
      if (
        descriptor.erasure !== "anonymize" &&
        !isDeletedByOwnEraser(descriptor)
      ) {
        report(
          `\`${key}\` declares an \`eraser\` but answers \`${descriptor.erasure}\`; only \`anonymize\` runs one, and \`hard_delete\` of a table reached through \`subjectVia\`.`
        );
      }

      for (const other of descriptor.eraser.alsoWrites) {
        const target = all.find(
          (candidate) => candidate.descriptor.key === other
        )?.descriptor;

        if (
          other === key ||
          !target ||
          target.ownerModuleKey !== descriptor.ownerModuleKey
        ) {
          report(
            `\`${key}\` has an \`eraser\` that writes \`${other}\`, which is not another descriptor of the same module.`
          );
        } else if (
          // Absent means `sql/019`'s blanket grant, which includes UPDATE.
          input.appRolePrivileges.get(target.tableName)?.has("UPDATE") === false
        ) {
          report(
            `\`${key}\` has an \`eraser\` that writes \`${target.tableName}\`, but \`${APP_ROLE}\` may not UPDATE it.`
          );
        }
      }
    }

    if (descriptor.erasure === "severed_with_subject_row" && !severanceHolds) {
      report(
        `\`${key}\` menjawab \`severed_with_subject_row\`, tetapi tidak ada deskriptor ` +
          `per-tenant yang meng-\`anonymize\` \`${SEVERANCE_ANCHOR_TABLE}\`. Rantai yang ` +
          "dirujuknya putus, jadi jawaban ini kini berarti tidak melakukan apa-apa."
      );
    }
  }

  return problems;
}

export function readMigrations(): { name: string; sql: string }[] {
  return loadMigrations();
}

function main(): void {
  const modules = listModules().map((module) => ({
    key: module.key,
    subjectData: module.subjectData ?? []
  }));
  const migrations = readMigrations();
  const problems = findSubjectRegistryProblems({
    modules,
    columns: parseTableColumns(migrations),
    foreignKeys: parseForeignKeyTargets(migrations),
    appRolePrivileges: parseAppRolePrivileges(migrations)
  });
  const total = modules.reduce(
    (sum, module) => sum + module.subjectData.length,
    0
  );

  if (problems.length === 0) {
    console.log(
      `subject-data:registry:check OK — ${total} deskriptor tervalidasi terhadap sql/.`
    );
    return;
  }

  console.error(
    `subject-data:registry:check GAGAL — ${problems.length} temuan:`
  );
  for (const problem of problems) {
    console.error(`  - ${problem.message}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) {
  main();
}
