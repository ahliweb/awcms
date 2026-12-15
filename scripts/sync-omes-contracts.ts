#!/usr/bin/env bun
/**
 * Vendors the pinned OMES `contracts/control-center/v1/**` snapshot into
 * `src/modules/omes-control/contracts/v1/**` (Issue ahliweb/omes#197, parent
 * #195, ADR-0122).
 *
 * Why vendored, not fetched at runtime or test time: the consumer must not
 * depend on network access to validate a payload (issue #197 requirement),
 * and a pinned commit gives an explicit, auditable compatibility boundary
 * instead of silently tracking OMES `main`.
 *
 * Two modes:
 *
 *   bun run contracts:omes:sync -- --source <path-to-omes-checkout> --commit <sha>
 *     Copies every file under `<source>/contracts/control-center/v1/` into
 *     `src/modules/omes-control/contracts/v1/` and (re)writes the PIN
 *     manifest (`src/modules/omes-control/contracts/v1/PIN.json`) recording
 *     the source repository, contract version, source commit, sync
 *     timestamp, and a SHA-256 hash of every vendored file.
 *
 *   bun run contracts:omes:sync:check
 *     Read-only. Recomputes the SHA-256 of every file the PIN manifest
 *     lists, plus a directory walk of what is actually vendored, and fails
 *     with an actionable message if:
 *       - the PIN manifest is missing,
 *       - a manifest-listed file is missing or its hash no longer matches
 *         (drift — the vendored copy was hand-edited or corrupted), or
 *       - a vendored file exists that the manifest does not list (an
 *         un-pinned addition).
 *     This is what `bun run check` runs; it requires no OMES checkout and
 *     no network access.
 *
 * This script deliberately does not interpret contract *semantics* — it only
 * copies files and hashes bytes. Semantic validation (the fail-closed JSON
 * Schema keyword subset and the raw-secret scanner) lives in
 * `src/modules/omes-control/domain/contracts/schema.ts`, mirroring
 * `lib/omes/py/jobs/schema.py` from the OMES repository (issue #172).
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

export const OMES_CONTRACT_AREA = "control-center";
export const OMES_CONTRACT_VERSION = "v1";
export const OMES_SOURCE_REPO = "ahliweb/omes";

export const VENDORED_CONTRACTS_DIR = path.join(
  "src",
  "modules",
  "omes-control",
  "contracts",
  OMES_CONTRACT_VERSION
);

export const PIN_MANIFEST_FILENAME = "PIN.json";

export type PinManifest = {
  /** The upstream repository that owns the contracts (`owner/repo`). */
  sourceRepo: string;
  /** Bounded contract domain, matching OMES's `contracts/<area>/v<major>` layout. */
  area: string;
  /** Contract major version directory, e.g. `v1`. */
  version: string;
  /** The exact OMES commit SHA the vendored snapshot was copied from. */
  sourceCommit: string;
  /** ISO-8601 timestamp of when `contracts:omes:sync` last wrote this manifest. */
  syncedAt: string;
  /** relative path (posix, from this manifest's directory) -> lowercase hex sha256 */
  files: Record<string, string>;
  /**
   * Vendored files deliberately kept at an OLDER producer commit than
   * {@link PinManifest.sourceCommit}. `files` still records the hash of what is
   * on disk; this block records WHICH commit those bytes come from and why they
   * were not advanced. `contracts:omes:sync` preserves their on-disk content.
   */
  heldBack?: {
    /** Full 40-character producer commit the held-back bytes come from. */
    sourceCommit: string;
    reason: string;
    /** Relative paths (keys of `files`) that are held back. */
    files: string[];
  };
  /**
   * Producer files that exist at `sourceCommit` but are intentionally NOT
   * vendored. `contracts:omes:sync` removes them after copying and the drift
   * check refuses them on disk.
   */
  notVendored?: {
    reason: string;
    /** Relative paths under the producer's contracts directory. */
    files: string[];
  };
};

function sha256OfFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Recursively lists every regular file under `dir`, as POSIX paths relative to `dir`. */
function listFilesRelative(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name !== PIN_MANIFEST_FILENAME) {
        out.push(path.relative(dir, abs).split(path.sep).join("/"));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

export function hashVendoredFiles(vendoredDir: string): Record<string, string> {
  const files = listFilesRelative(vendoredDir);
  const hashes: Record<string, string> = {};
  for (const rel of files) {
    hashes[rel] = sha256OfFile(path.join(vendoredDir, rel));
  }
  return hashes;
}

function readExistingPin(targetDir: string): PinManifest | null {
  const manifestPath = path.join(targetDir, PIN_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8")) as PinManifest;
  } catch {
    throw new Error(
      `${manifestPath} is not valid JSON; refusing to sync over an unreadable PIN (it may record held-back files)`
    );
  }
}

/** `sync` mode: copy the source contracts directory and (re)write the PIN manifest. */
export function syncContracts(options: {
  rootDir: string;
  sourcePath: string;
  sourceCommit: string;
}): PinManifest {
  const { rootDir, sourcePath, sourceCommit } = options;
  if (!/^[0-9a-f]{40}$/i.test(sourceCommit)) {
    throw new Error(
      `--commit must be a full 40-character git SHA, got: ${JSON.stringify(sourceCommit)}`
    );
  }
  const sourceContractsDir = path.join(
    sourcePath,
    "contracts",
    OMES_CONTRACT_AREA,
    OMES_CONTRACT_VERSION
  );
  if (!existsSync(sourceContractsDir)) {
    throw new Error(
      `no contracts directory found at ${sourceContractsDir} — check --source points at an OMES checkout`
    );
  }

  const targetDir = path.join(rootDir, VENDORED_CONTRACTS_DIR);

  // Read the existing PIN first: a held-back file must survive a re-sync with
  // its content intact, or the sync must refuse. Never overwrite it silently.
  const previous = readExistingPin(targetDir);
  const heldBack = previous?.heldBack;
  const notVendored = previous?.notVendored;
  const preserved = new Map<string, Buffer>();
  for (const rel of heldBack?.files ?? []) {
    const abs = path.join(targetDir, rel);
    if (!existsSync(abs)) {
      throw new Error(
        `held-back file ${rel} listed in the PIN manifest is missing on disk; refusing to sync (restore it, or remove it from heldBack deliberately)`
      );
    }
    preserved.set(rel, readFileSync(abs));
  }

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(sourceContractsDir, targetDir, { recursive: true });
  for (const rel of notVendored?.files ?? []) {
    rmSync(path.join(targetDir, rel), { force: true });
  }
  for (const [rel, bytes] of preserved) {
    const abs = path.join(targetDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }

  const manifest: PinManifest = {
    sourceRepo: OMES_SOURCE_REPO,
    area: OMES_CONTRACT_AREA,
    version: OMES_CONTRACT_VERSION,
    sourceCommit: sourceCommit.toLowerCase(),
    syncedAt: new Date().toISOString(),
    files: hashVendoredFiles(targetDir),
    ...(heldBack ? { heldBack } : {}),
    ...(notVendored ? { notVendored } : {})
  };
  writeFileSync(
    path.join(targetDir, PIN_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  return manifest;
}

/** `--check` mode: recompute hashes of what is vendored and diff against the committed PIN manifest. */
export function checkContractsDrift(
  rootDir: string,
  targetDirOverride?: string
): string[] {
  const targetDir =
    targetDirOverride ?? path.join(rootDir, VENDORED_CONTRACTS_DIR);
  const displayName = targetDirOverride ?? VENDORED_CONTRACTS_DIR;
  const manifestPath = path.join(targetDir, PIN_MANIFEST_FILENAME);
  const failures: string[] = [];

  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return [
      `${displayName} is missing — run \`bun run contracts:omes:sync -- --source <omes-checkout> --commit <sha>\`.`
    ];
  }
  if (!existsSync(manifestPath)) {
    return [
      `${displayName}/${PIN_MANIFEST_FILENAME} is missing — the vendored contracts are not pinned. Run \`bun run contracts:omes:sync\`.`
    ];
  }

  let manifest: PinManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PinManifest;
  } catch (err) {
    return [
      `${displayName}/${PIN_MANIFEST_FILENAME} is not valid JSON: ${(err as Error).message}`
    ];
  }

  if (manifest.area !== OMES_CONTRACT_AREA) {
    failures.push(
      `pin manifest area is ${JSON.stringify(manifest.area)}, expected ${JSON.stringify(OMES_CONTRACT_AREA)}`
    );
  }
  if (manifest.version !== OMES_CONTRACT_VERSION) {
    failures.push(
      `pin manifest version is ${JSON.stringify(manifest.version)}, expected ${JSON.stringify(OMES_CONTRACT_VERSION)} — this module only supports v1`
    );
  }
  if (!/^[0-9a-f]{40}$/i.test(manifest.sourceCommit ?? "")) {
    failures.push(
      `pin manifest sourceCommit is missing or not a full 40-character git SHA: ${JSON.stringify(manifest.sourceCommit)}`
    );
  }

  const actual = hashVendoredFiles(targetDir);
  const manifestFiles = manifest.files ?? {};

  if (manifest.heldBack !== undefined) {
    const hb = manifest.heldBack;
    if (!/^[0-9a-f]{40}$/i.test(hb.sourceCommit ?? "")) {
      failures.push(
        `pin manifest heldBack.sourceCommit is missing or not a full 40-character git SHA: ${JSON.stringify(hb.sourceCommit)}`
      );
    } else if (hb.sourceCommit.toLowerCase() === manifest.sourceCommit) {
      failures.push(
        "pin manifest heldBack.sourceCommit equals sourceCommit; a held-back file must come from a different commit"
      );
    }
    if (typeof hb.reason !== "string" || hb.reason.trim() === "") {
      failures.push("pin manifest heldBack.reason must be a non-empty string");
    }
    if (!Array.isArray(hb.files) || hb.files.length === 0) {
      failures.push("pin manifest heldBack.files must be a non-empty array");
    } else {
      for (const f of hb.files) {
        if (!(f in manifestFiles)) {
          failures.push(
            `pin manifest heldBack lists ${f}, which is not in files`
          );
        }
      }
    }
  }
  if (manifest.notVendored !== undefined) {
    const nv = manifest.notVendored;
    if (typeof nv.reason !== "string" || nv.reason.trim() === "") {
      failures.push(
        "pin manifest notVendored.reason must be a non-empty string"
      );
    }
    if (!Array.isArray(nv.files) || nv.files.length === 0) {
      failures.push("pin manifest notVendored.files must be a non-empty array");
    } else {
      const held = new Set(manifest.heldBack?.files ?? []);
      for (const f of nv.files) {
        if (f in manifestFiles || f in actual) {
          failures.push(
            `pin manifest notVendored lists ${f}, but it is vendored (listed in files or present on disk)`
          );
        }
        if (held.has(f)) {
          failures.push(`${f} is listed in both heldBack and notVendored`);
        }
      }
    }
  }

  const missing = Object.keys(manifestFiles).filter((f) => !(f in actual));
  const unpinned = Object.keys(actual).filter((f) => !(f in manifestFiles));
  const tampered = Object.keys(manifestFiles).filter(
    (f) => f in actual && actual[f] !== manifestFiles[f]
  );

  for (const f of missing) {
    failures.push(
      `${displayName}/${f}: listed in the PIN manifest but missing on disk (drift) — re-run \`bun run contracts:omes:sync\``
    );
  }
  for (const f of unpinned) {
    failures.push(
      `${displayName}/${f}: present on disk but not in the PIN manifest — re-run \`bun run contracts:omes:sync\` from a matching OMES commit, or remove the stray file`
    );
  }
  for (const f of tampered) {
    failures.push(
      `${displayName}/${f}: SHA-256 does not match the PIN manifest (expected ${manifestFiles[f]}, got ${actual[f]}) — the vendored contract diverged from the pinned OMES commit ${manifest.sourceCommit}. Re-run \`bun run contracts:omes:sync\` if this drift is intentional, or restore the file if it was hand-edited.`
    );
  }

  return failures;
}

function parseArgs(argv: string[]) {
  const args: Record<string, string> = {};
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--check") {
      check = true;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`missing value for --${key}`);
      }
      args[key] = value;
      i++;
    }
  }
  return { check, args };
}

async function main() {
  const rootDir = process.cwd();
  const { check, args } = parseArgs(process.argv.slice(2));

  if (check) {
    const failures = checkContractsDrift(rootDir);
    if (failures.length > 0) {
      console.error(
        `contracts:omes:sync:check: ${failures.length} problem(s) found:`
      );
      for (const f of failures) console.error(`  - ${f}`);
      process.exit(1);
    }
    console.log(
      "contracts:omes:sync:check: OK — vendored OMES contracts match the PIN manifest."
    );
    return;
  }

  const sourcePath = args.source;
  const sourceCommit = args.commit;
  if (!sourcePath || !sourceCommit) {
    console.error(
      "usage: bun run contracts:omes:sync -- --source <path-to-omes-checkout> --commit <full-40-char-sha>"
    );
    process.exit(1);
  }

  const manifest = syncContracts({ rootDir, sourcePath, sourceCommit });
  console.log(
    `contracts:omes:sync: vendored ${Object.keys(manifest.files).length} file(s) from ${sourcePath} (commit ${manifest.sourceCommit}) into ${VENDORED_CONTRACTS_DIR}.`
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`contracts:omes:sync: ${(err as Error).message}`);
    process.exit(1);
  });
}
