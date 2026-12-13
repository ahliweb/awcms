/**
 * Registry of COMMITTED, BUILT client bundles (Issue #1853).
 *
 * One entry per file that a `build:*` script generates from a source under
 * `src/` and commits to `public/`. It is the single source of truth for two
 * consumers, so there is no second list that can go stale:
 *
 *   - `scripts/build-preview-overlay.ts` derives its ENTRYPOINT/OUTPUT from it;
 *   - `tools/ci/sast/opengrep-scan.ts` derives the OpenGrep exclusions from it
 *     (a minified bundle puts every bundled module on a few giant lines, so any
 *     change to ANY bundled module shifted every baseline fingerprint in the
 *     file; the SOURCE is scanned instead, and the SAST gate refuses to run
 *     unless it can prove that).
 *
 * Explicit per file, never a glob or a directory: `public/js/` also holds
 * hand-written scripts that MUST stay scanned.
 *
 * Adding a bundle means adding it here; the SAST tool then verifies the bundle
 * carries the GENERATED banner naming this exact source.
 */
export interface GeneratedBundle {
  /** Repo-relative path of the TypeScript source that is bundled (stays scanned). */
  readonly source: string;
  /** Repo-relative path of the committed built output (excluded from OpenGrep). */
  readonly output: string;
  /** `package.json` script that rebuilds it. */
  readonly buildScript: string;
}

export const GENERATED_BUNDLES: readonly GeneratedBundle[] = [
  {
    source: "src/lib/ui/blog-preview-overlay.ts",
    output: "public/js/blog-preview-overlay.js",
    buildScript: "build:preview-overlay"
  }
];
