/**
 * Tenant foreign-key catalogue gate (Issue #1747, G1 of the #1544 research).
 *
 * The catalogue is READ from `pg_class` and `pg_constraint` of a migrated
 * database, never parsed from migration text (owner decision, 2026-12-06): the
 * catalog is what PostgreSQL enforces, so a key added by `ALTER TABLE`, by a
 * dynamic `DO` block or by a later migration that drops and re-adds it cannot
 * hide from it. Precedent: `tenant-scoped-fk-ledger.ts`.
 *
 * `tests/integration/tenant-fk-catalogue.integration.test.ts` feeds
 * `findCatalogueProblems` with the live catalog; `tests/tenant-fk-catalogue.test.ts`
 * feeds it planted input (no database) and proves each rule by mutation.
 *
 * ## What the gate fails on
 *
 * 1. OWNERSHIP. A table with no module owner in `TABLE_OWNERSHIP_REGISTRY`; a
 *    registry entry for a table that no longer exists (the registry only
 *    tracks reality); an owner that is neither a registered module key nor one
 *    of the two named non-module owners; a table listed under two owners; a
 *    registry owner that contradicts the module that writes the table
 *    literally (`modules:table-writes:check` evidence).
 * 2. KEY SHAPE. A foreign key between two tenant-scoped tables (neither is
 *    `awcms_tenants`) is classified from the catalog as "composite
 *    tenant-safe" (the key carries `tenant_id` on both sides, so the reference
 *    cannot cross a tenant) or it must be in the shrink-only single-column
 *    ledger (`TENANT_SCOPED_FOREIGN_KEY_LEDGER`, #1640). A new one that is
 *    neither fails. A single-column key that has a VALIDATED composite twin
 *    (same child column, same parent, `(tenant_id, col) -> parent
 *    (tenant_id, refcol)`, see `hasValidatedCompositeTwin`) is tenant-safe
 *    already, because the twin refuses what the single-column key would accept:
 *    it needs no ledger entry, and keeping one is a finding (the ledger only
 *    shrinks). Dropping or un-validating the twin makes the single-column key
 *    unsafe again and the gate red, which a ledger entry alone never did.
 * 3. CROSS-OWNER EDGES. A foreign key from a table of one owner to a table of
 *    another (the parent is not `awcms_tenants`) must have its owner PAIR in
 *    `CROSS_OWNER_FK_PAIRS`. The pair, not the constraint, is the unit: it is
 *    the module-to-module coupling ADR-0013 section 6 cares about. A new edge
 *    between owners already coupled needs no entry; a NEW pair is a reviewed
 *    decision.
 * 4. CASCADE. `ON DELETE CASCADE` is allowed inside one owner (an aggregate
 *    and its children) and, across owners, only as a reasoned entry in
 *    `CASCADE_EXCEPTIONS`. Every exception must still exist.
 *
 * Root keys (`tenant_id` to `awcms_tenants`) need no catalogue entry by
 * themselves: they are the tenancy mechanism, 264 of them, and a table that
 * has `tenant_id` without that key is a different gate's finding (RLS and
 * `security:readiness`). Only their delete action is judged (rule 4).
 */
import { TENANT_SCOPED_FOREIGN_KEY_LEDGER } from "./tenant-scoped-fk-ledger";

export type CatalogueTable = { name: string; tenantScoped: boolean };

export type CatalogueFk = {
  name: string;
  child: string;
  parent: string;
  /** Child key columns, in constraint order. */
  cols: readonly string[];
  /** Parent key columns, in constraint order (same positions as `cols`). */
  refCols: readonly string[];
  /** `pg_constraint.confdeltype`: a no action, r restrict, c cascade, n set null, d set default. */
  deleteAction: string;
  childTenantScoped: boolean;
  parentTenantScoped: boolean;
  /** `pg_constraint.convalidated`: false while the key is `NOT VALID` (old rows unchecked). */
  validated: boolean;
};

export type FkClass =
  "tenant-root" | "global-side" | "composite-tenant-safe" | "unsafe-key";

export const TENANTS_TABLE = "awcms_tenants";

/** Every base table of `public` (partitions excluded) and whether it carries `tenant_id`. */
export const CATALOGUE_TABLES_SQL = `
  SELECT c.relname AS name,
         EXISTS (SELECT 1 FROM pg_attribute x
                 WHERE x.attrelid = c.oid AND x.attname = 'tenant_id'
                   AND NOT x.attisdropped) AS "tenantScoped"
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND NOT c.relispartition
  ORDER BY 1
`;

/** Every foreign key of `public`, columns in constraint order. */
export const CATALOGUE_FKS_SQL = `
  SELECT c.conname AS name,
         c.conrelid::regclass::text AS child,
         c.confrelid::regclass::text AS parent,
         (SELECT array_agg(a.attname ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY k(n, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS cols,
         (SELECT array_agg(a.attname ORDER BY k.ord)
            FROM unnest(c.confkey) WITH ORDINALITY k(n, ord)
            JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n) AS "refCols",
         c.confdeltype::text AS "deleteAction",
         c.convalidated AS validated,
         EXISTS (SELECT 1 FROM pg_attribute x
                 WHERE x.attrelid = c.conrelid AND x.attname = 'tenant_id'
                   AND NOT x.attisdropped) AS "childTenantScoped",
         EXISTS (SELECT 1 FROM pg_attribute x
                 WHERE x.attrelid = c.confrelid AND x.attname = 'tenant_id'
                   AND NOT x.attisdropped) AS "parentTenantScoped"
  FROM pg_constraint c
  JOIN pg_namespace n ON n.oid = c.connamespace
  WHERE c.contype = 'f' AND n.nspname = 'public'
  ORDER BY 2, 1
`;

/** `child.col[,col] -> parent(refcol[,refcol])`, the format of the #1640 ledger. */
export function fkKey(fk: CatalogueFk): string {
  return `${fk.child}.${fk.cols.join(",")} -> ${fk.parent}(${fk.refCols.join(",")})`;
}

export function classifyFk(fk: CatalogueFk): FkClass {
  if (fk.parent === TENANTS_TABLE) {
    return "tenant-root";
  }

  if (!fk.childTenantScoped || !fk.parentTenantScoped) {
    return "global-side";
  }

  // A key of two or more columns that pairs `tenant_id` with `tenant_id`
  // cannot point at another tenant's row. A single column never qualifies,
  // even if it happens to be named `tenant_id`: the ledger of #1640 is
  // defined that way and this gate agrees with it.
  const pairsTenant =
    fk.cols.length >= 2 &&
    fk.cols.some(
      (col, index) => col === "tenant_id" && fk.refCols[index] === "tenant_id"
    );

  return pairsTenant ? "composite-tenant-safe" : "unsafe-key";
}

/**
 * True when `fk` is a single-column key `child(col) -> parent(refcol)` and the
 * catalog also holds a VALIDATED composite key on the same child and parent that
 * pairs `tenant_id` with `tenant_id` and `col` with `refcol` (a key of exactly
 * those two columns, in either order). Such a twin refuses every row the
 * single-column key would accept and that names another tenant's parent, so the
 * single-column key no longer needs a ledger entry (#1640).
 *
 * A twin that is still `NOT VALID` does not count: it checks new and updated
 * rows only, so rows written before it could still cross a tenant.
 */
export function hasValidatedCompositeTwin(
  fk: CatalogueFk,
  all: readonly CatalogueFk[]
): boolean {
  if (fk.cols.length !== 1 || fk.refCols.length !== 1) {
    return false;
  }

  const col = fk.cols[0]!;
  const refCol = fk.refCols[0]!;

  return all.some((twin) => {
    if (
      twin === fk ||
      !twin.validated ||
      twin.child !== fk.child ||
      twin.parent !== fk.parent ||
      twin.cols.length !== 2 ||
      twin.refCols.length !== 2
    ) {
      return false;
    }

    const pairs = twin.cols.map((c, i) => `${c}>${twin.refCols[i]}`).sort();

    return (
      pairs.join(",") ===
      [`${col}>${refCol}`, "tenant_id>tenant_id"].sort().join(",")
    );
  });
}

/**
 * Owner pairs `child owner -> parent owner` that already have a foreign key
 * between them (parent is not `awcms_tenants`, owners differ). Measured on the
 * migrated schema when this gate landed. Adding a pair is a reviewed decision
 * about module coupling; a pair with no foreign key left is removed in the
 * change that removes the last key (the list only tracks reality).
 */
export const CROSS_OWNER_FK_PAIRS: readonly string[] = [
  "blog_content -> media_library",
  "booking -> identity_access",
  "channel_accounts -> identity_access",
  "crm_follow_up -> identity_access",
  "crm_leads -> identity_access",
  "data_lifecycle -> identity_access",
  // sql/1233 (Issue #2403, ADR-0203 section 1): a restriction belongs to a person.
  "data_lifecycle -> profile_identity",
  "email -> channel_accounts",
  "email -> identity_access",
  "hr_commission -> hr_workforce",
  "hr_commission -> identity_access",
  "hr_payroll -> hr_workforce",
  "hr_payroll -> identity_access",
  "hr_workforce -> identity_access",
  "hr_workforce -> profile_identity",
  "hr_workforce -> tenant_admin",
  "hr_workforce -> workflow",
  "identity_access -> profile_identity",
  "inventory -> identity_access",
  "inventory -> tenant_admin",
  "logging -> identity_access",
  "omes_control -> identity_access",
  "omes_control -> workflow",
  "omnichannel_inbox -> channel_accounts",
  "omnichannel_inbox -> identity_access",
  "procurement -> identity_access",
  "procurement -> inventory",
  "procurement -> profile_identity",
  "push_delivery -> identity_access",
  "social_publishing -> channel_accounts",
  "social_publishing -> identity_access",
  // sql/1560 (Issue #2569, ADR-0200): who issued and revoked a node key.
  "sync_storage -> identity_access",
  "telegram_delivery -> identity_access",
  "telegram_engagement -> channel_accounts",
  "telegram_engagement -> identity_access",
  "visitor_analytics -> identity_access",
  "website_engagement -> identity_access",
  "website_engagement -> tenant_domain",
  "whatsapp_delivery -> channel_accounts",
  "whatsapp_delivery -> identity_access",
  "whatsapp_delivery -> profile_identity"
];

/**
 * `ON DELETE CASCADE` keys that cross an owner boundary on purpose.
 *
 * The 16 `omes_control` keys to `awcms_tenants` are DELIBERATE (owner decision
 * 2026-12-06, #1747 and #1544 research G7): an OMES control-plane row has no
 * meaning without its tenant, so removing the tenant removes the control
 * plane's rows with it. No runtime role can delete a tenant
 * (`awcms_tenants: ["DELETE"]` is forbidden in `security:readiness`), so the
 * cascade is reachable only by a privileged operator. The offboarding
 * sequence itself is still undecided (G7, deferred).
 */
export type CascadeException = { key: string; reason: string };

const OMES_TENANT_CASCADE_REASON =
  "OMES control-plane rows have no meaning without their tenant, so the cascade to awcms_tenants is deliberate (owner decision 2026-12-06, #1747 and #1544 research G7). No runtime role can delete a tenant; only a privileged operator reaches it. The tenant offboarding sequence is still open (G7, deferred).";

export const CASCADE_EXCEPTIONS: readonly CascadeException[] = [
  ...[
    "awcms_omes_ai_egress_approvals",
    "awcms_omes_ai_privacy_posture",
    "awcms_omes_audit_projections",
    "awcms_omes_backup_snapshots",
    "awcms_omes_deployments",
    "awcms_omes_enrollments",
    "awcms_omes_health_snapshots",
    "awcms_omes_hermes_orchestration_events",
    "awcms_omes_hermes_orchestration_trees",
    "awcms_omes_jobs",
    "awcms_omes_operation_requests",
    "awcms_omes_repository_progress",
    "awcms_omes_repository_progress_config",
    "awcms_omes_servers",
    "awcms_omes_worker_nonces",
    "awcms_omes_worker_results"
  ].map((table) => ({
    key: `${table}.tenant_id -> ${TENANTS_TABLE}(id)`,
    reason: OMES_TENANT_CASCADE_REASON
  })),
  {
    key: `awcms_abac_policy_versions.tenant_id -> ${TENANTS_TABLE}(id)`,
    reason:
      "A per-tenant version counter row (sql/432) is bookkeeping about the tenant's own policy set and has no meaning without it. Not an OMES key and not covered by the 2026-12-06 decision text: recorded as an open point for the owner in #1747."
  }
];

export type CatalogueInput = {
  tables: readonly CatalogueTable[];
  fks: readonly CatalogueFk[];
  /** table to owner (the registry). */
  owners: ReadonlyMap<string, string>;
  /** Registry as owner to tables, to catch a table listed twice. */
  registry: Readonly<Record<string, readonly string[]>>;
  /** Registered module keys. */
  moduleKeys: ReadonlySet<string>;
  /** Owners that are not modules (infrastructure, tooling). */
  nonModuleOwners: ReadonlySet<string>;
  /** table to MODULE owners that write it with a literal statement. */
  literalWriters: ReadonlyMap<string, readonly string[]>;
  singleColumnLedger: ReadonlySet<string>;
  crossOwnerPairs: ReadonlySet<string>;
  cascadeExceptions: readonly CascadeException[];
};

export function findCatalogueProblems(input: CatalogueInput): string[] {
  const problems: string[] = [];
  const tableNames = new Set(input.tables.map((table) => table.name));

  // 1. Ownership.
  const seenInRegistry = new Map<string, string>();

  for (const [owner, tables] of Object.entries(input.registry)) {
    if (!input.moduleKeys.has(owner) && !input.nonModuleOwners.has(owner)) {
      problems.push(
        `owner "${owner}" is not a registered module key nor a named non-module owner (${tables.length} table(s))`
      );
    }

    for (const table of tables) {
      const first = seenInRegistry.get(table);

      if (first !== undefined) {
        problems.push(
          `table ${table} is listed under two owners: ${first} and ${owner}`
        );
      }

      seenInRegistry.set(table, owner);

      if (!tableNames.has(table)) {
        problems.push(
          `registry names ${table} under ${owner}, but no such table exists (the registry only tracks reality)`
        );
      }
    }
  }

  for (const table of input.tables) {
    if (!input.owners.has(table.name)) {
      problems.push(
        `table ${table.name}${table.tenantScoped ? " (tenant-scoped)" : ""} has no module owner in scripts/lib/table-ownership-registry.ts`
      );
    }
  }

  for (const [table, writers] of input.literalWriters) {
    const owner = input.owners.get(table);

    if (owner !== undefined && writers.length > 0 && !writers.includes(owner)) {
      problems.push(
        `table ${table} is registered to ${owner} but the module that writes it literally is ${writers.join(" + ")}`
      );
    }
  }

  // 2 to 4. Foreign keys.
  const exceptions = new Map(
    input.cascadeExceptions.map((entry) => [entry.key, entry.reason])
  );
  const usedPairs = new Set<string>();
  const usedExceptions = new Set<string>();
  const unsafeKeys = new Set<string>();
  const twinnedKeys = new Set<string>();

  for (const fk of input.fks) {
    const key = fkKey(fk);
    const kind = classifyFk(fk);
    const childOwner = input.owners.get(fk.child);
    const parentOwner = input.owners.get(fk.parent);

    if (kind === "unsafe-key" && hasValidatedCompositeTwin(fk, input.fks)) {
      // Protected by its composite twin: not ledgered, and a ledger entry for
      // it is stale (checked below), so the ledger shrinks as twins land.
      twinnedKeys.add(key);
    } else if (kind === "unsafe-key") {
      unsafeKeys.add(key);

      if (!input.singleColumnLedger.has(key)) {
        problems.push(
          `foreign key ${key} joins two tenant-scoped tables without pairing tenant_id on both sides and is not in the ledger: make it composite (tenant_id, id), guard it with a same-tenant trigger, or record it with a reason`
        );
      }
    }

    if (
      fk.parent !== TENANTS_TABLE &&
      childOwner !== undefined &&
      parentOwner !== undefined &&
      childOwner !== parentOwner
    ) {
      const pair = `${childOwner} -> ${parentOwner}`;

      usedPairs.add(pair);

      if (!input.crossOwnerPairs.has(pair)) {
        problems.push(
          `foreign key ${key} couples owner ${pair}, a pair not in CROSS_OWNER_FK_PAIRS (a new module-to-module reference is a reviewed decision)`
        );
      }
    }

    if (fk.deleteAction === "c") {
      usedExceptions.add(key);

      const sameOwner = childOwner !== undefined && childOwner === parentOwner;

      if (!sameOwner && !exceptions.has(key)) {
        problems.push(
          `foreign key ${key} is ON DELETE CASCADE across owners (${childOwner ?? "?"} -> ${parentOwner ?? "?"}) and has no reasoned entry in CASCADE_EXCEPTIONS`
        );
      }
    }
  }

  for (const pair of input.crossOwnerPairs) {
    if (!usedPairs.has(pair)) {
      problems.push(
        `CROSS_OWNER_FK_PAIRS lists "${pair}" but no foreign key couples those owners any more (remove it)`
      );
    }
  }

  for (const entry of input.cascadeExceptions) {
    if (!usedExceptions.has(entry.key)) {
      problems.push(
        `CASCADE_EXCEPTIONS lists ${entry.key} but that key is not an ON DELETE CASCADE key of the catalog any more (remove it)`
      );
    }

    if (entry.reason.trim().length === 0) {
      problems.push(`CASCADE_EXCEPTIONS entry ${entry.key} has no reason`);
    }
  }

  for (const key of input.singleColumnLedger) {
    if (twinnedKeys.has(key)) {
      problems.push(
        `the single-column ledger lists ${key} but a validated composite (tenant_id, id) twin now protects it (the ledger only shrinks: delete the entry)`
      );
    } else if (!unsafeKeys.has(key)) {
      problems.push(
        `the single-column ledger lists ${key} but the catalog no longer classifies it as an unsafe key (the ledger only shrinks: delete the entry)`
      );
    }
  }

  return problems;
}

export const SINGLE_COLUMN_LEDGER_KEYS: ReadonlySet<string> = new Set(
  TENANT_SCOPED_FOREIGN_KEY_LEDGER.map((entry) => entry.key)
);
