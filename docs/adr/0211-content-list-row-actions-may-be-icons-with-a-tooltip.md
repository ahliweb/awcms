🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0211-content-list-row-actions-may-be-icons-with-a-tooltip.id.md)

# ADR-0211 — Content-list row actions may be always-visible icons with a tooltip

- **Status:** Accepted
- **Date:** 2027-01-02
- **Decision maker:** the repository owner, 2027-01-02, by a choice dialog in the orchestrator session: this record is accepted. The same day, by a dialog recorded on issue #2208, the owner put #2208 before #2207.
- **Related:** Issue #2208; [ADR-0198](0198-adopt-the-family-editor-and-row-action-standards-as-target-standards-with-the-current-gap-recorded.md), [ADR-0120](0120-the-admin-redesign-splits-one-hue-into-three-roles.md), [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md), [`14_ui_ux_design_system.md`](../awcms/14_ui_ux_design_system.md) rule 8.

## Context

ADR-0198 adopted the row-action standard of the internal cross-portfolio standard
as a target only. UX rule 8 ("one secondary verb, the rest under More") opposes
it, and ADR-0198 requires an ADR amending rule 8 before any icon row appears.

## Decision

1. **Rule 8 is amended.** A content list that is annotated draws every row action
   as an always-visible icon button with one shared tooltip. A list that is not
   annotated yet keeps the old rule. In both, destructive actions are last and
   keep their confirmation, and no button in a row is solid red.
2. **All or nothing.** A row is drawn as icons only when every action in it has a
   glyph. A row that holds another control (an input, a panel) keeps the menu.
3. **One action, one glyph**, in `src/lib/ui/row-icon-paths.ts`, separate from
   the navigation glyphs of ADR-0120. No icon package and no icon font.
4. **Names.** The words of the action stay in the button and are hidden from
   sight; the glyph is `aria-hidden`. No `title` and no `aria-label` on top of
   them. The button is described (`aria-describedby`) by the cell that names the
   row. Putting the row's name into the accessible name is a proposal of the
   standard that is not adopted upstream and is not adopted here.
5. **Tooltip.** One element, `position: fixed` through the CSSOM, on hover and on
   keyboard focus; the pointer can move onto it, across the gap, and Escape
   closes it. When the pointer leaves another action, the tooltip of the focused
   one comes back. No CSS
   `::after` tooltip and no `style` attribute (CSP `style-src 'self'`).
6. **Targets** are 36 px square, and 44 px below 768 px.
7. **Without JavaScript** the row is text buttons and links that wrap. The client
   turns it into icons, so there is no menu and no menu trigger in such a row.
8. **Busy state** writes into the words, never over the button's children, so
   the glyph stays. A sighted user sees the button disabled and dimmed.

## Alternatives

- Keep the menu and add tooltips only: every action but one stays hidden, which
  is what the target standard removes.
- Draw the glyphs from the client: the words and glyphs would live in two places.
- A CSS-only tooltip: clipped by the scrolling table and not closable by Escape.

## Consequences

- The post list (`/admin/blog`) was annotated first, then the page and
  institution lists (`/admin/blog-pages`, `/admin/blog-institutions`, slice S3,
  2027-01-02), then the ad, homepage, taxonomy and presentation (templates,
  menus, widgets) lists (slice S4), then the media library (`/admin/media`,
  slice S5), which adds the `download` glyph; its "Edit rights" uses the `edit`
  glyph with its own words. The other lists move one screen at a time, each with
  its tests (slices S6 and S7 of #2208). This is **not** a claim of conformance with
  the standard.
- **One deviation from decision 4**, decided by the repository owner on
  2027-01-02 (choice dialog in the orchestrator session): the Download button of
  `/admin/media` keeps its `aria-label` "Download {file name}", so its
  accessible name is what it was before the icons. The label starts with the
  visible word. The button is described by the name cell as well, and the
  tooltip reads "Download". No other action may copy this without a decision.
- A row of a draft post shows seven glyphs. A sighted user who does not know a
  glyph has to hover or focus it. A touch screen has neither, so there the glyph
  alone carries the meaning. Delete, Purge, Publish and Archive then ask before
  they act, and Schedule asks for a time. **Submit for review and Restore have no
  confirmation**: a tap on them acts at once. This is left open. Touch has not
  been tried on a device.
- Restore, Purge and View where no endpoint or route exists stay product
  decisions (ADR-0198).

## Verification

`tests/admin-row-actions-contract.test.ts` (glyph per action, destructive last,
busy label, tooltip placement) and `tests/e2e/admin-row-icon-actions.e2e.ts`
(Chromium on the real stylesheet: names, keyboard, tooltip, contrast in both
themes, target size, 360 px, CSP, no JavaScript).
