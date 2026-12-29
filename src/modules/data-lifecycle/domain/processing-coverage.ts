/**
 * The list of what stops by itself lives in `_shared/processing-coverage.ts`,
 * because `module_management` reads it too (Issue #2462).
 */
export {
  CONTINUABLE_PROCESSING,
  PROCESSING_COVERAGE,
  type ProcessingCoverageEntry
} from "../../_shared/processing-coverage";
