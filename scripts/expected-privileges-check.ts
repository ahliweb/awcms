#!/usr/bin/env bun
/**
 * `bun run db:expected-privileges:check` — Issue #1471 (security-reviewed).
 * Validates, WITHOUT a database, the narrowed `awcms_app` privileges modules
 * declare on `ModuleDescriptor.expectedPrivileges` against the central ceiling in
 * `scripts/lib/module-expected-privileges.ts`. `security:readiness` merges the
 * same valid entries into its comparison against a migrated database and fails
 * closed on an invalid one. Nothing declared passes with 0.
 */
import { collectDescriptorPrivileges } from "./security-readiness";

function main(): void {
  const { narrowed, problems } = collectDescriptorPrivileges();

  if (problems.length > 0) {
    console.error(
      `db:expected-privileges:check GAGAL — ${problems.length} temuan:`
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log(
    `db:expected-privileges:check OK — ${Object.keys(narrowed).length} tabel dengan ekspektasi hak awcms_app yang dinyatakan deskriptor (matriks pusat tetap pemenang).`
  );
}

if (import.meta.main) {
  main();
}
