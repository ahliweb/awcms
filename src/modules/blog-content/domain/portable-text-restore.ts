import {
  createKeyMinter,
  repairPortableTextKeys
} from "./portable-text-key-repair";
import {
  validatePortableTextDocument,
  type ValidationError
} from "./portable-text-validation";

/**
 * What revision restore does with an old revision's body (ADR-0100), as a pure
 * function so it is testable without a database.
 *
 * - Duplicate `_key`s (written by editors before the uniqueness rule) are
 *   REPAIRED, because the keys carry no meaning to an author and refusing
 *   would lock a legitimate restore behind a defect the author cannot see.
 * - Anything else the validator refuses (invisible or control characters, an
 *   unknown node type, ...) is REJECTED with the validator's block-numbered
 *   messages: removing characters from an old article silently is what the
 *   input validation standard (section 3.6) forbids.
 */
export function prepareRestoredBody<T>(
  raw: T
): { ok: true; body: T } | { ok: false; errors: ValidationError[] } {
  const body = repairPortableTextKeys(raw, createKeyMinter()).document as T;
  const validation = validatePortableTextDocument(body);

  return validation.valid
    ? { ok: true, body }
    : { ok: false, errors: validation.errors };
}
