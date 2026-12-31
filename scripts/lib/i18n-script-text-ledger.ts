/**
 * Reader text still written inside a browser script, counted per file
 * (Issue #2223). `bun run i18n:screens:check` compares it with the tree.
 *
 * Every one of these is English for every reader, whatever language they chose:
 * a script cannot translate. Most are the sentence shown when saving fails, the
 * question before a delete, and the label of a button while it works.
 *
 * **The numbers may only SHRINK.** More text in a file than its number fails the
 * gate, and so does less: a number that is not lowered with the work would let
 * new text take the place of the old. A file that is not listed may write none.
 *
 * To take text off this list, render it with `t()` into a `data-msg-*` attribute
 * and read it in the script (`/admin/users` and `/admin/media` show how).
 */
export const SCRIPT_TEXT_AWAITING_TRANSLATION: Readonly<
  Record<string, number>
> = {
  "src/pages/admin/blog-ads.astro": 11,
  "src/pages/admin/blog-homepage.astro": 10,
  "src/pages/admin/blog-institutions.astro": 19,
  "src/pages/admin/blog-pages.astro": 27,
  "src/pages/admin/blog-presentation.astro": 13,
  "src/pages/admin/blog-settings.astro": 3,
  "src/pages/admin/blog-taxonomy.astro": 10,
  "src/pages/admin/blog.astro": 41
};
