/**
 * The two static catalogues of the workflow retention purge (Issue #1818,
 * ADR-0185 sections 5 and 6). Pure analysis over text: no database, no network.
 *
 * ## Why they exist
 *
 * 1. **Referencers.** `awcms_workflow_instance_referenced` (`sql/759`) is the ONLY
 *    place that knows which tables point at a workflow instance. Nothing in the
 *    schema forces a new consumer to be named there: a plain uuid column
 *    (`awcms_procurement_documents.approval_instance_id`) has no foreign key at
 *    all, and an `ON DELETE SET NULL` key would null "which approval decided
 *    this" with no error. So {@link findInstanceReferencers} reads every
 *    migration and {@link checkReferencerCatalogue} turns RED when a table holds
 *    an instance id and the function neither reads it nor is excused here.
 *
 * 2. **Resource floors.** A module that starts an approval for a regulated
 *    resource must say how long the evidence is kept. {@link
 *    findStartedResourceTypes} finds every `startWorkflowInstance(` call in
 *    `src/` and {@link checkResourceRegistry} fails when its `resourceType` has
 *    no row in `awcms_workflow_resource_retention`.
 *
 * Both are name/shape scanners, which is a stated limit: a column that stores an
 * instance id under another name, or inside a jsonb document, walks past
 * {@link findInstanceReferencers}. The second control is the purge itself: it
 * deletes an instance only when the eligibility function says so, and a
 * `NO ACTION` foreign key refuses the delete of anything still referenced.
 */
import { stripComments } from "./source-text";

export type SqlFile = { name: string; sql: string };
export type SourceFile = { path: string; text: string };

/** Blank SQL comments (`-- ...` and block comments) but keep every newline. */
export function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, (match) => " ".repeat(match.length));
}

export type InstanceReferencer = {
  table: string;
  columns: Set<string>;
  viaForeignKey: boolean;
  files: Set<string>;
};

/**
 * Every table that stores an instance id: a uuid column named
 * `*workflow_instance_id` / `*approval_instance_id`, or any column or constraint
 * that REFERENCES `awcms_workflow_instances`. Folded over every migration.
 */
export function findInstanceReferencers(
  files: readonly SqlFile[]
): Map<string, InstanceReferencer> {
  const found = new Map<string, InstanceReferencer>();

  const entry = (table: string): InstanceReferencer => {
    let row = found.get(table);

    if (!row) {
      row = {
        table,
        columns: new Set(),
        viaForeignKey: false,
        files: new Set()
      };
      found.set(table, row);
    }

    return row;
  };

  for (const file of files) {
    const text = stripSqlComments(file.sql);
    const tables: { index: number; table: string }[] = [];
    const tableRe =
      /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?(?:\s+ONLY)?)\s+(?:public\.)?"?(awcms_\w+)"?/gi;

    for (const match of text.matchAll(tableRe)) {
      tables.push({ index: match.index ?? 0, table: match[1]!.toLowerCase() });
    }

    const tableAt = (index: number): string | null => {
      let current: string | null = null;

      for (const candidate of tables) {
        if (candidate.index > index) break;
        current = candidate.table;
      }

      return current;
    };

    for (const match of text.matchAll(
      /\b(\w*(?:workflow|approval)_instance_id)\b\s+uuid\b/gi
    )) {
      const table = tableAt(match.index ?? 0);

      if (table && table !== "awcms_workflow_instances") {
        const row = entry(table);

        row.columns.add(match[1]!.toLowerCase());
        row.files.add(file.name);
      }
    }

    for (const match of text.matchAll(
      /REFERENCES\s+(?:public\.)?"?awcms_workflow_instances"?\b/gi
    )) {
      const table = tableAt(match.index ?? 0);

      if (table && table !== "awcms_workflow_instances") {
        const row = entry(table);

        row.viaForeignKey = true;
        row.files.add(file.name);
      }
    }
  }

  return found;
}

/** The body of the LAST definition of a function across the migrations, or null. */
export function lastFunctionBody(
  files: readonly SqlFile[],
  name: string
): { file: string; body: string } | null {
  let last: { file: string; body: string } | null = null;

  for (const file of files) {
    const text = stripSqlComments(file.sql);
    const start = new RegExp(
      `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${name}\\s*\\(`,
      "gi"
    );

    for (const match of text.matchAll(start)) {
      const open = text.indexOf("$function$", match.index ?? 0);

      if (open === -1) continue;

      const close = text.indexOf("$function$", open + "$function$".length);

      if (close === -1) continue;

      last = { file: file.name, body: text.slice(open, close) };
    }
  }

  return last;
}

export type ReferencerCatalogueResult = {
  /** Tables that hold an instance id, are not read by the function and are not excused. */
  unregistered: string[];
  /** Tables the function reads whose named column is not compared with the instance id. */
  columnNotRead: string[];
  /** Tables the function reads that no migration creates (a rename or a drop). */
  functionReadsMissingTable: string[];
  /** Exemptions for a table that no longer holds an instance id, or that the function now reads, or with no reason. */
  staleExemptions: string[];
  /** The function could not be found in any migration. */
  functionMissing: boolean;
};

/**
 * Compare what the schema says with what `awcms_workflow_instance_referenced`
 * reads. `exempt` maps a table to the reason it need not be read (a child of the
 * instance that the purge itself removes).
 */
export function checkReferencerCatalogue(
  files: readonly SqlFile[],
  exempt: Readonly<Record<string, string>>
): ReferencerCatalogueResult {
  const referencers = findInstanceReferencers(files);
  const fn = lastFunctionBody(files, "awcms_workflow_instance_referenced");
  const result: ReferencerCatalogueResult = {
    unregistered: [],
    columnNotRead: [],
    functionReadsMissingTable: [],
    staleExemptions: [],
    functionMissing: fn === null
  };

  if (!fn) return result;

  const readTables = new Map<string, string>();

  for (const match of fn.body.matchAll(
    /\bFROM\s+public\.(awcms_\w+)\s+(\w+)\b/gi
  )) {
    readTables.set(match[1]!.toLowerCase(), match[2]!);
  }

  const created = new Set<string>();

  for (const file of files) {
    for (const match of stripSqlComments(file.sql).matchAll(
      /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:public\.)?"?(awcms_\w+)"?/gi
    )) {
      created.add(match[1]!.toLowerCase());
    }
  }

  for (const table of readTables.keys()) {
    if (!created.has(table)) result.functionReadsMissingTable.push(table);
  }

  for (const [table, row] of [...referencers].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    const alias = readTables.get(table);

    if (alias !== undefined) {
      for (const column of row.columns) {
        const compared = new RegExp(
          `\\b${alias}\\.${column}\\s*=\\s*p_instance_id\\b`
        );

        if (!compared.test(fn.body)) {
          result.columnNotRead.push(`${table}.${column}`);
        }
      }

      if (row.columns.size === 0) {
        // A foreign key with no matching column name: the function must still
        // compare SOME column of this table with the instance id.
        if (
          !new RegExp(`\\b${alias}\\.\\w+\\s*=\\s*p_instance_id\\b`).test(
            fn.body
          )
        ) {
          result.columnNotRead.push(`${table}.(foreign key)`);
        }
      }

      continue;
    }

    if (exempt[table] === undefined) result.unregistered.push(table);
  }

  for (const [table, reason] of Object.entries(exempt)) {
    if (reason.trim().length === 0) {
      result.staleExemptions.push(`${table} (no reason)`);
    } else if (!referencers.has(table)) {
      result.staleExemptions.push(`${table} (no longer holds an instance id)`);
    } else if (readTables.has(table)) {
      result.staleExemptions.push(`${table} (the function reads it now)`);
    }
  }

  return result;
}

export type StartedResourceType = {
  file: string;
  line: number;
  expression: string;
  value: string | null;
};

function lineOf(text: string, index: number): number {
  let line = 1;

  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }

  return line;
}

/**
 * The `resourceType` of every `startWorkflowInstance(` call in `sources`,
 * resolved through `const NAME = "literal"` declarations anywhere in `sources`.
 * `value` is null when the argument is neither a literal nor a resolvable
 * constant, which the registry check treats as a failure (fail closed).
 */
export function findStartedResourceTypes(
  sources: readonly SourceFile[]
): StartedResourceType[] {
  const constants = new Map<string, string>();

  for (const source of sources) {
    const text = stripComments(source.text);

    for (const match of text.matchAll(
      /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*(["'`])([^"'`\n]*)\2\s*;/g
    )) {
      constants.set(match[1]!, match[3]!);
    }
  }

  const calls: StartedResourceType[] = [];

  for (const source of sources) {
    const text = stripComments(source.text);

    for (const match of text.matchAll(/\bstartWorkflowInstance\s*\(/g)) {
      const index = match.index ?? 0;
      const before = text.slice(Math.max(0, index - 20), index);

      // The definition itself, and a bare mention in a type or import.
      if (/function\s*$/.test(before)) continue;

      const window = text.slice(index, index + 1500);
      const field = /\bresourceType\s*:\s*([^,\n}]+)/.exec(window);
      const expression = field ? field[1]!.trim() : "";
      const literal = /^(["'`])([^"'`\n]*)\1$/.exec(expression);

      calls.push({
        file: source.path,
        line: lineOf(text, index),
        expression,
        value: literal ? literal[2]! : (constants.get(expression) ?? null)
      });
    }
  }

  return calls;
}

/**
 * `resource_type` values registered in `awcms_workflow_resource_retention`,
 * folded over every migration (the table is written only by migrations).
 */
export function registeredResourceTypes(
  files: readonly SqlFile[]
): Set<string> {
  const registered = new Set<string>();

  for (const file of files) {
    const text = stripSqlComments(file.sql);

    for (const insert of text.matchAll(
      /INSERT\s+INTO\s+(?:public\.)?awcms_workflow_resource_retention\b/gi
    )) {
      const from = (insert.index ?? 0) + insert[0].length;
      const statement = text.slice(from, statementEnd(text, from));

      for (const tuple of statement.matchAll(
        /\(\s*'([a-z][a-z0-9_]*)'\s*,\s*\d+\s*,/g
      )) {
        registered.add(tuple[1]!);
      }
    }
  }

  return registered;
}

/** Index of the `;` that ends the statement starting at `from`, skipping quoted strings. */
function statementEnd(text: string, from: number): number {
  let inString = false;

  for (let index = from; index < text.length; index += 1) {
    const char = text[index];

    if (char === "'") {
      inString = !inString;
    } else if (char === ";" && !inString) {
      return index;
    }
  }

  return text.length;
}

export type ResourceRegistryResult = {
  /** `file:line` of a call whose resourceType is registered nowhere. */
  unregistered: string[];
  /** `file:line` of a call whose resourceType could not be read. */
  unresolved: string[];
  /** No `startWorkflowInstance(` call was found at all (the scan is blind). */
  noCalls: boolean;
};

export function checkResourceRegistry(
  sources: readonly SourceFile[],
  files: readonly SqlFile[]
): ResourceRegistryResult {
  const registered = registeredResourceTypes(files);
  const calls = findStartedResourceTypes(sources);
  const result: ResourceRegistryResult = {
    unregistered: [],
    unresolved: [],
    noCalls: calls.length === 0
  };

  for (const call of calls) {
    const where = `${call.file}:${call.line}`;

    if (call.value === null) {
      result.unresolved.push(
        `${where} (${call.expression || "no resourceType"})`
      );
    } else if (!registered.has(call.value)) {
      result.unregistered.push(`${where} (${call.value})`);
    }
  }

  return result;
}
