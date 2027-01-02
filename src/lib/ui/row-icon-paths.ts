/**
 * Glyphs of the icon row actions (ADR-0211): one action, one glyph.
 *
 * Kept apart from `ADMIN_ICON_PATHS` (ADR-0120), which is the navigation set:
 * a row glyph names a verb, a navigation glyph names a place. The strings are
 * build-time source and are never built from user input. 24x24 view box,
 * stroke only.
 */
export const ROW_ICON_PATHS = Object.freeze({
  edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  restore: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  history: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
  preview:
    "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6",
  submit: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
  publish: "M12 16V4M7 9l5-5 5 5M4 20h16",
  // Into a tray, so it is not only `publish` upside down.
  download: "M12 3v12M7 10l5 5 5-5M4 15v5h16v-5",
  schedule: "M4 5h16v16H4zM4 10h16M8 3v4M16 3v4",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  delete: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  purge: "M8 3h8l5 5v8l-5 5H8l-5-5V8zM9 9l6 6M15 9l-6 6"
});

export type RowIconName = keyof typeof ROW_ICON_PATHS;
