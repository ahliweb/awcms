/**
 * Path-parameter validation for the blog purge routes (Issue #2107): a post,
 * page or institution id is a uuid. A malformed id answers `400` before the
 * legal-hold guard runs, so an arbitrary string can neither reach the database
 * (`22P02` surfacing as a 500) nor produce a refusal audit row under a hold.
 * Same shape as `media-library/domain/media-object-id.ts`.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBlogResourceId(value: string | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}
