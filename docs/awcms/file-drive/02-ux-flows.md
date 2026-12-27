🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](02-ux-flows.id.md)

# 02. UX flows — File drive (`file_drive`), first slice

Flow step 4 (UX before the data model, ADR-0156). Rules and tokens:
[`../14_ui_ux_design_system.md`](../14_ui_ux_design_system.md) (six page
templates, fourteen screen rules, mandatory state pattern, WCAG 2.2 AA). A worked
example of the same format: [`../billing-payments/02-ux-flows.md`](../billing-payments/02-ux-flows.md).
Requirements: [01-prd.md](01-prd.md). Threats: [05-threat-model.md](05-threat-model.md).
Index: [README](README.md).

> **Validation status: NOT VALIDATED. No session has happened.** This is a
> **written sketch** (lowest fidelity). No clickable prototype exists, no
> usability test has been run, no participant has been recruited, and **no
> `UXT-*` finding exists** (the repo has no template or ID scheme for them yet,
> see `alur-pengembangan.md` step 4). Every user need behind these flows is an
> assumption (`A-n`, see the PRD and the DPIA draft). Under flow v2 an
> unvalidated step 4 is a gate 9 blocker; this file says so that nobody reads it
> as "validated UX". Section 10 is a **plan**, not a result: it contains no
> outcome, quote or number from any session. What a human must do: choose the
> pilot agency and participants (OQ-1), run the round, record findings by ID and
> severity, and revise this file before file 03 is frozen.

The product name shown in the UI and in document titles is chosen per
deployment (owner decision 8, 2026-12-17); this file uses the placeholder
`<application name>` (example heading "<application name> — manajemen berkas").
The code identifier stays `file_drive`. Environments and domains are
deployment-specific and kept in the deploying organization's private
documentation (PRD section 5.9), so no screen reachability is claimed here.

All identifiers (screen IDs, permission names, routes) are **proposed** and in
US English; steps 5, 6 and 8 decide them. UI copy is user-facing and Indonesian
first with an English mirror through the i18n catalogue (NFR-09); sample strings
in section 8 are guidance, not final text.

## 1. Surfaces and where they live

| Surface                       | Repo                                                                    | Technology                   | Authentication                             |
| ----------------------------- | ----------------------------------------------------------------------- | ---------------------------- | ------------------------------------------ |
| Drive screens (agency users)  | `awcms`, under `/admin/file-drive/*` (proposed route)                   | Astro SSR, `loadAdminScreen` | Session + permission + ABAC                |
| Machine-credential management | `awcms`, existing `/admin/machine-credentials`, plus one read-only view | Astro SSR                    | Session + permission (step-up for changes) |
| Public-link recipient page    | `awcms` (minimal page; route and secret carrier decided by OQ-23)       | Astro SSR                    | Link secret, optional password             |

Agency users are the **Operational admin** profile of the shared admin shell
(design system, _Two role profiles in one shell_): the drive entry sits in the
domain menu, never in the System menu, and appears only for a principal that
holds a `file_drive.*` permission and only while the module is enabled for the
tenant (FR-23). A navigation entry is added **in the same change as its page**,
never before (AGENTS.md). Hiding an entry is presentation only; authorisation is
enforced by the server (FR-03, FR-27).

```mermaid
flowchart TD
    Home[FD-01 Drive home] --> Browser[FD-02 Folder browser]
    Browser --> Upload[FD-03 Upload panel]
    Browser --> Detail[FD-04 File detail]
    Browser --> Share[FD-05 Share dialog]
    Browser --> Trash[FD-06 Trash]
    Home --> Search[FD-07 Search]
    Home --> Settings[FD-08 Space settings]
    Settings --> Apps[FD-09 Applications]
    Detail --> Versions[Versions tab]
    Share --> Links[Public links tab]
    Links -.-> Recipient[FP-01 Link page]
```

The diagram shows how the screens reach each other; the dotted edge is a
different surface used by someone outside the agency.

## 2. Screen inventory

Templates are the design system's T1 to T6. Components (`C-xx`) appear on several
screens.

| ID    | Screen                            | Template     | Primary job                                                                                         | Permission (proposed)                                         |
| ----- | --------------------------------- | ------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| FD-01 | Drive home and space list         | T1           | See the spaces I belong to, usage, and what needs attention (scan failed, quarantined).             | `file_drive.space.read`                                       |
| FD-02 | Folder browser                    | T1           | Breadcrumb, list of folders and files, create, rename, move, open, select.                          | `file_drive.node.read`, `.write`                              |
| FD-03 | Upload panel and dialog           | T4 (stepped) | Choose files, see class and conflicts, send resumably, see `pending_scan`, retry or cancel.         | `file_drive.node.write`                                       |
| FD-04 | File detail panel                 | T3           | Metadata, data class, status, tabs: Details, Versions (with restore), Sharing, Activity.            | `file_drive.node.read`, `file_drive.version.read`, `.restore` |
| FD-05 | Share dialog                      | T5           | Add users and groups as viewer or editor, change or remove; public links tab: create, copy, revoke. | `file_drive.share.manage`, `file_drive.link.manage`           |
| FD-06 | Trash                             | T1           | See deleted items, the date each will be permanently removed, restore.                              | `file_drive.trash.read`, `file_drive.trash.restore`           |
| FD-07 | Search results (by name)          | T1           | Find a file or folder by name inside what I may see.                                                | `file_drive.node.read`                                        |
| FD-08 | Space settings                    | T2 + T5      | Members, quota, data class ceiling, read-only retention and legal hold display, usage.              | `file_drive.space.manage`, `file_drive.retention.read`        |
| FD-09 | Applications (machine view)       | T1           | See which integrated applications may touch files, what they may do, their quota, last use.         | `file_drive.application.read`                                 |
| FD-10 | Activity view (per node or space) | T1           | Reconstruct who opened, shared, changed or deleted, and why access was allowed.                     | `file_drive.audit.read`                                       |
| FP-01 | Public link page (recipient)      | none (page)  | Enter the password if asked, download one file, or see a neutral "not available".                   | none (link secret)                                            |

| ID   | Component               | Used on                    | Notes                                                                                                                                             |
| ---- | ----------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-01 | Quota indicator         | FD-01, FD-02, FD-03, FD-08 | Text "used of quota" plus a bar with a text equivalent; counts every version and trash (FR-19).                                                   |
| C-02 | Status chip             | FD-02, FD-04, FD-06        | Icon plus text, never colour alone: Ready, Waiting for scan, Scan failed, Quarantined, Held.                                                      |
| C-03 | Confirm dialog          | all destructive actions    | `ConfirmDialog` (ADR-0125); names the item, states the consequence; see OQ-47 for the reason.                                                     |
| C-04 | Notice banner           | all                        | Banner for offline, quota, version limit, legal hold; `role="status"` or `role="alert"`.                                                          |
| C-05 | People and group picker | FD-05, FD-08               | Search by name; limited to what the caller may see (T-32); shows the full name to avoid look-alikes (T-34).                                       |
| C-06 | Environment marker      | all (shell header)         | On staging only: a permanent "STAGING" label with text, placed in the header on every screen and not dismissible (NFR-22). Production shows none. |

Deferred and **not** to be built in the first slice: retention and legal-hold
**management** screens (the display in FD-08 is read-only; PRD section 4),
content search, WOPI editing, desktop and mobile sync, WebDAV, cross-agency
sharing (OQ-7), outbound webhook management (OQ-20), and a machine-issued
download ticket or machine sharing (FR-28). Each stays absent, not
disabled-and-visible, until its flag and approval exist.

## 3. States every screen must design

The design system's four states (loading as a skeleton, empty, no results, error
with a retry and a correlation id) apply to every list. Drive adds the states
below. Each has an ID so flows can cite it.

| ID   | State                   | What the user sees                                                                                                                    | Rule                                                                                                       |
| ---- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| S-01 | Empty space or folder   | Explanation and one action ("Upload file", "New folder") if the user may write; otherwise only the explanation.                       | Never an empty grey area.                                                                                  |
| S-02 | No results              | The query is named; "Clear search"; distinct from S-01.                                                                               | Search never hints at nodes the user cannot see (T-32).                                                    |
| S-03 | Denied                  | One sentence naming the missing permission or "you do not have access"; no node name, owner or size of what was refused.              | Same answer for missing and forbidden where a name would leak (T-23). The server still refuses.            |
| S-04 | Offline                 | Banner; upload pauses and resumes by itself when the connection returns; other actions are unavailable, not queued.                   | Offline mode is a non-goal; the banner must not promise queueing.                                          |
| S-05 | Waiting for scan        | Chip "Waiting for scan"; open and download disabled with the reason; no preview.                                                      | Fail-closed (FR-06); never offered as downloadable.                                                        |
| S-06 | Scan failed or delayed  | Chip "Scan failed" or "Scan delayed"; the file stays unavailable; text says the operator was notified; "Try later" only, no override. | The user cannot release the file (FR-06, T-02); the operator signal is not a screen here.                  |
| S-07 | Quarantined             | Chip "Quarantined" and a notice: the file cannot be opened, links and tickets stopped; owner and share holders notified.              | FR-38, T-49. Handling beyond this is OQ-27.                                                                |
| S-08 | Quota exceeded          | Banner on FD-02 and FD-03 naming the space, what counts (versions and trash), and what can be done: free space, ask the space owner.  | The upload is refused at start (FR-19); no half-sent file.                                                 |
| S-09 | Version limit reached   | Notice before the 11th version is created: "this file has 10 versions; the oldest, v1, will be removed after the grace period".       | FR-15, FR-26; shows the grace period set by the tenant (OQ-26); with legal hold the notice changes (S-11). |
| S-10 | Pruned version in grace | The version row is shown as "Removed on <date>, can be restored until <date>"; restore works until the end of the grace period.       | FR-26 revised: restorable and still counted in the quota during the delay.                                 |
| S-11 | Legal hold              | Chip "On hold" with who may read the reason (OQ-44); notice that versions are not removed and the count may exceed 10.                | ADR-0037; display only, no hold management in the first slice.                                             |
| S-12 | Link unavailable        | Recipient sees one neutral message; identical for unknown, expired, revoked, trashed, not clean, above class ceiling.                 | FR-13, T-27, T-48; no enumeration.                                                                         |
| S-13 | Rate limited or busy    | "Too many requests, try again in a moment" with a retry action; no technical detail.                                                  | FR-09, FR-30, FR-40; the per-file version limit uses the same message with the file named.                 |

## 4. User flows (agency staff)

Each flow lists: **entry**, **steps**, **states** (from section 3 plus
flow-specific ones), **satisfies** (FR, NFR and the threats it must not worsen),
**permission** (proposed) and **accessibility**. Keyboard, focus and labels that
apply everywhere are in section 9; only flow-specific notes appear below.

### F-U1. Open the drive and find my place (FD-01, FD-02)

- **Entry:** the Drive entry in the domain menu.
- **Steps:** 1. FD-01 lists the spaces the user belongs to (a personal space and
  team spaces) with the quota indicator (C-01) and a short "needs attention" list
  (files with scan failed or quarantined that the user owns). 2. Choose a space to
  open FD-02. 3. The breadcrumb shows the path; each segment is a link.
- **States:** S-01 (no spaces: "You are not a member of any space yet. Ask your
  agency admin."), loading skeleton, error with retry, S-03.
- **Satisfies:** FR-01, FR-03, FR-23; NFR-06; T-23, T-32.
- **Permission:** `file_drive.space.read`, `file_drive.node.read`.
- **Accessibility:** the space list is a table with a caption; the breadcrumb is a
  `nav` with `aria-label` and `aria-current="page"` on the last segment.
- **Validates:** A-1.

### F-U2. Browse, create, rename, move (FD-02)

- **Entry:** FD-02.
- **Steps:** 1. List folders first, then files; sort by name, modified, size with
  `SortableHeader`; keyset paging 10/25/50 (ADR-0149). 2. "New folder" opens a
  small form; names that clash in this folder are refused with the clash named
  (FR-02). 3. Rename in place or from the row menu. 4. "Move to..." opens a
  folder picker (this is also the single-pointer alternative to drag and drop,
  WCAG 2.5.7); a move that would widen who can see the node shows what changes
  before it is confirmed (T-25). 5. A move into itself or a child is refused
  with a plain sentence (FR-02).
- **States:** S-01, S-02, S-03, S-04, S-13; name rejected (unsafe characters, too
  long): the field error names the rule, not the raw input (NFR-12, T-07).
- **Satisfies:** FR-02, FR-03, FR-11 (inheritance preview); NFR-12, NFR-06;
  T-07, T-25, T-69.
- **Permission:** `file_drive.node.read`, `file_drive.node.write`.
- **Accessibility:** row actions follow rule 8 (one secondary verb, the rest
  under "More"); selection by checkbox with a visible count announced politely.
- **Validates:** A-1 (folder trees), A-13 (names carry personal names).

### F-U3. Upload, resumable (FD-03)

- **Entry:** "Upload" in FD-02, drop onto the list (optional), or "Upload new
  version" in FD-04.
- **Steps:** 1. Choose files with the button (keyboard operable) or drop them. 2. The panel lists each file with size, the data class that will apply (the
  space ceiling and who chooses it: OQ-40), and conflicts: a name that already
  exists offers "Add as a new version" or "Keep both with a new name" or
  "Cancel" (OQ-39; nothing is replaced silently). 3. Upload starts; each row shows
  a progress bar with a text percentage, a pause and a cancel. 4. After finish the
  row shows **Waiting for scan** (S-05) and later **Ready**, **Scan failed** (S-06)
  or **Quarantined** (S-07). 5. If the connection drops, the row says "Paused,
  will continue when you are back online" (S-04) and resumes; closing the page
  keeps the session until it expires (FR-35), then the row says the upload expired
  and must be started again.
- **States:** S-04, S-05, S-06, S-07, S-08 (refused at start, nothing sent),
  S-09 (new version on a file that has 10), S-13; file too large (the maximum is
  shown, value from OQ-4); type not allowed (the allowed list is shown); size or
  checksum mismatch at finish: "The file could not be verified, try again", with
  no technical detail.
- **Satisfies:** FR-04, FR-05, FR-06, FR-09, FR-19, FR-35, FR-39; NFR-06,
  NFR-12; T-01, T-02, T-04, T-06, T-09, T-11, T-68.
- **Permission:** `file_drive.node.write`.
- **Accessibility:** each progress bar has an accessible name with the file name
  and a value; completion and failure are announced once through a polite region
  (not for every percent); the drop zone is never the only way (WCAG 2.5.7).
- **Validates:** A-1; also whether staff understand the scan wait (VT-02).

### F-U4. Replace a file and see versions (FD-04, Versions tab)

- **Entry:** the Versions tab of FD-04, or the conflict choice in F-U3.
- **Steps:** 1. The tab lists versions newest first: number, who, when, size,
  status, with the active one marked. 2. When the list holds 10, a notice (S-09)
  explains the rule before the user adds another: the oldest is removed after the
  grace period, the exact date is shown, and a file under legal hold says nothing
  is removed (S-11). 3. A removed version stays listed as S-10 until the end of the
  grace period, with a restore action, then disappears from the list.
- **States:** S-03, S-09, S-10, S-11, S-13 (per-file version limit reached: "too
  many versions were added in a short time, try again later").
- **Satisfies:** FR-15, FR-26, FR-40; T-43, T-44, T-47.
- **Permission:** `file_drive.version.read`.
- **Accessibility:** the table has a caption; the removal date is text, not an
  icon; "Active" is a word, not only a badge colour.
- **Validates:** A-1, and the policy questions OQ-15, OQ-16, OQ-17, OQ-26.

### F-U5. Restore an older version (FD-04, Versions tab)

- **Entry:** "Restore this version" in a version row (including S-10 rows).
- **Steps:** 1. The confirm dialog (C-03) names the file and the version ("Restore
  version 4 of `<file name>`?") and says what happens: a **new version** is created
  from it, history is not rewritten, the count rises and the oldest version may be
  scheduled for removal (S-09). 2. After confirmation the active version changes
  and the list refreshes with a polite announcement. 3. A version that is
  `Waiting for scan` or `Quarantined` cannot be restored and says why.
- **States:** S-03, S-05, S-07, S-09, S-13, restore refused because the parent
  folder was deleted or is no longer permitted (T-47): the dialog explains and
  offers "Choose another folder" only if the user may write there.
- **Satisfies:** FR-16, FR-26; T-47, T-48.
- **Permission:** `file_drive.version.restore`.
- **Accessibility:** focus returns to the row's action after the dialog closes.
- **Validates:** A-1.

### F-U6. Share with users and groups (FD-05)

- **Entry:** "Share" in FD-02 or FD-04.
- **Steps:** 1. The dialog lists who already has access and from where
  (direct, or inherited from a folder, with a link to that folder). 2. Add a
  person or group through the picker (C-05); the default role is **Viewer**; no
  group or "everyone" is preselected. 3. The role choices are Viewer and Editor
  with one sentence each; a role above the granter's own is not offered (FR-14). 4. Changing or removing a share asks for confirmation naming the person or group
  and the item. 5. A change that affects an entire folder tree says how many
  items are covered when that count is exact and cheap.
- **States:** S-03, S-13, share to a group with many members (the member count is
  shown before adding, T-34), share refused because it would exceed the granter's
  right (plain sentence, no detail).
- **Satisfies:** FR-11, FR-14; T-23, T-25, T-26, T-32, T-34, T-72.
- **Permission:** `file_drive.share.manage` (plus holding at least the role being
  granted).
- **Accessibility:** the picker is an accessible combobox; each result reads
  "full name, group or person"; the share list is a table with row actions per
  rule 8.
- **Validates:** A-2 (inside one agency, sometimes across: OQ-7).

### F-U7. Create and revoke a public link (FD-05, Public links tab)

- **Entry:** "Public links" tab of the share dialog; the tab is absent for files
  above the class ceiling and shows why in one sentence (FR-13).
- **Steps:** 1. "Create link" form: **expiry is required** and has no preselected
  value (the user picks a date; the allowed range comes from the tenant, OQ-4 style
  open value); optional password (a check row, off, stating the consequence);
  optional download limit. 2. The link is shown **once** with a copy action and the
  sentence "Anyone with this link can download this file until <date>." The secret
  is never shown again; a lost link is revoked and recreated. 3. The tab lists
  active links: created by, expiry, uses, status; revoke asks for confirmation
  naming the file and the link. 4. **Link semantics are not decided (OQ-25).**
  Option A (pin): the screen says "This link gives version `<n>`. New versions
  are not shared by it." Option B (follow the head): the screen says "This link
  gives the latest version. When a new version or a new classification appears,
  the link pauses until you approve it again." The prototype shows both, and the
  validation round asks which one people expect (VT-05).
- **States:** S-03, S-05 (a link on a file that is not clean is not created),
  S-07 (existing links stop; the tab says they stopped and why), S-13; link
  expired or revoked: row shows the state as text.
- **Satisfies:** FR-12, FR-13, FR-41; NFR-11, NFR-16; T-27, T-28, T-29, T-30,
  T-31, T-34.
- **Permission:** `file_drive.link.manage`.
- **Accessibility:** the copy action announces "Link copied" through a polite
  region; the password field keeps paste and the show/hide toggle (WCAG 3.3.8);
  the expiry uses a labelled date field, not a placeholder.
- **Validates:** A-5; A-14 (recipients are anonymous).

### F-U8. Delete, find in trash, restore (FD-02, FD-06)

- **Entry:** "Move to trash" in a row menu or the selection bar; the Trash entry in
  FD-01 or FD-02.
- **Steps:** 1. Confirmation names the item ("Move `<file name>` to trash?") and
  says it can be restored and that links and shares stop working while it is in
  trash (T-48). 2. FD-06 lists items with who deleted, when, and **the date each
  will be permanently removed** according to the tenant's period (FR-17; a value
  is shown only if the tenant has set one, otherwise the text says "no date set
  yet"). Items under legal hold show S-11 and no date. 3. "Restore" returns the
  item to its place; if the folder no longer exists, the user chooses another
  folder or restores to the space root (T-47). 4. **There is no "empty trash" or
  "delete forever" in the first slice**: purge happens by policy only (FR-17);
  whether users may purge early is OQ-38.
- **States:** S-01 ("Trash is empty"), S-02, S-03, S-13, restore into a name clash
  (the dialog offers a new name, no silent overwrite).
- **Satisfies:** FR-17, FR-18; T-47, T-48, T-17.
- **Permission:** `file_drive.node.delete`, `file_drive.trash.read`,
  `file_drive.trash.restore`.
- **Accessibility:** the removal date is text with a machine-readable `<time>`.
- **Validates:** A-1.

### F-U9. Download or open a file (FD-02, FD-04)

- **Entry:** "Download" in the row or detail.
- **Steps:** 1. A file that is not `clean` offers no download (S-05 to S-07). 2. For
  the personal-data class the app issues a one-time, short-lived ticket on click;
  the user sees "Preparing your download" and then the browser download starts;
  a second use of the same ticket fails with "This download link was already used,
  start again" (FR-07, T-14). 3. If the personal-data class needs a fresh
  authentication before download, a step-up dialog appears (OQ-29). 4. Other classes
  use a short presigned request issued after permission passes (FR-08). 5. Preview
  appears only for the safe types after a clean scan, in a sandboxed frame; if no
  preview exists the panel says so (FR-21, NFR-14).
- **States:** S-03, S-04, S-05, S-06, S-07, S-13.
- **Satisfies:** FR-07, FR-08, FR-10, FR-21; NFR-11, NFR-14; T-13, T-14, T-15, T-21.
- **Permission:** `file_drive.node.download`.
- **Accessibility:** "Preparing" is announced; the download action never opens a
  new window without saying so.
- **Validates:** A-9, A-10 (sensitive documents are expected).

### F-U10. Search by name (FD-07)

- **Entry:** the search field on FD-01 and FD-02 (`role="search"` GET form).
- **Steps:** 1. Type a name; results list the file name, its folder path (only
  segments the user may see) and the status. 2. Filters: space, type, modified. 3.
  Empty and no-result states are distinct (S-01, S-02).
- **States:** S-02, S-03, S-13; very large result sets use keyset paging; no total
  count unless exact and cheap.
- **Satisfies:** FR-20; T-32, T-69.
- **Permission:** `file_drive.node.read`.
- **Accessibility:** the result summary is a polite region; focus stays in the
  field after a search.
- **Validates:** A-1 (VT-01).

### F-U11. See activity on a file (FD-10, FD-04 Activity tab)

- **Entry:** Activity tab of FD-04, or FD-10 for a space (auditor).
- **Steps:** 1. A list of events: opened, downloaded, shared, version added,
  restored, trashed, scan result, with actor and time. 2. Each row says whether
  access came from a direct share, a group, a link or an application, so the reader
  sees why access was allowed (A-7). 3. Machine events show the application name
  and credential id, never "system".
- **States:** S-01, S-02, S-03, S-13.
- **Satisfies:** FR-10, FR-22, FR-31; NFR-12; T-71, T-72.
- **Permission:** `file_drive.audit.read`; staff privacy rules (OQ-36) decide who
  may read these records.
- **Accessibility:** the table is read in a logical order with a caption.
- **Validates:** A-7, A-15.

## 5. Admin and application flows

### F-A1. Create a space, set members and quota (FD-08)

- **Entry:** FD-01 "New space" (agency admin) or FD-08 for an existing space.
- **Steps:** 1. Form card: name, data class ceiling (a choice list, never a
  `select multiple`), quota. Values for quota come from the agency (OQ-9); the
  form shows the unit and the current usage when editing. 2. Members: add people
  and groups with a role through the picker (C-05). 3. Lowering the quota below
  current usage is refused with the numbers shown; raising a data class ceiling is
  a risky-zone action with step-up (rule 9). 4. Retention and legal hold appear as
  **read-only** lines: "Retention period: <value or not set>", "Items on hold:
  <count>", with the sentence "Retention and holds are managed by the records
  officer elsewhere" only if that is true at release; otherwise "not managed in this
  version".
- **States:** S-03 (read-only fieldset with the missing permission named, rule 10),
  S-08 view of usage, S-13, error with correlation id; save bar per ADR-0125.
- **Satisfies:** FR-01, FR-19, FR-25; T-23, T-26, T-65.
- **Permission:** `file_drive.space.manage`, `file_drive.retention.read`.
- **Accessibility:** one form card, hints tied to fields, `SettingsSaveBar`.
- **Validates:** A-3, A-4 (VT-08).

### F-A2. Read retention and legal hold status (FD-08, FD-04)

- **Entry:** the retention block of FD-08; the "On hold" chip in FD-02 and FD-04.
- **Steps:** 1. A table of what is on hold in this space (name, since, who may
  read the reason: OQ-44). 2. No action to place or lift a hold exists in this
  slice (non-goal). 3. A file on hold shows S-11 in its Versions tab.
- **States:** S-01 ("Nothing is on hold"), S-03.
- **Satisfies:** FR-17, FR-26 (hold blocks pruning); T-43.
- **Permission:** `file_drive.retention.read`.
- **Accessibility:** the chip carries text, not only colour.
- **Validates:** A-4, A-10.

### F-A3. See which applications use the drive (FD-09)

- **Entry:** FD-08 "Applications" link, or the menu entry beside machine credentials.
- **Steps:** 1. A table lists each integrated application (service account name),
  the credential id (last characters only), the `file_drive` actions it holds, its
  own quota and rate limit, last use and status. 2. A fixed line states what an
  application can do in this version: read metadata, create a space or folder where
  allowed, start an upload; and what it **cannot** do: receive download tickets,
  share (FR-28). 3. Creating, rotating or revoking a credential is **not** done
  here; the link goes to the existing `/admin/machine-credentials` screen, which
  already requires the rules of ADR-0049 (secrets write-only, shown once, step-up).
- **States:** S-01 ("No application is connected"), S-03, S-13.
- **Satisfies:** FR-27 to FR-31; NFR-10; T-35, T-36, T-39, T-40.
- **Permission:** `file_drive.application.read`.
- **Accessibility:** the "cannot do" list is plain text, not only an icon.
- **Validates:** A-8 (VT-11). Whether the existing screen can host the action list
  is a step 8 question and is not assumed.

## 6. Recipient flow (public link, FP-01)

| Step | State                  | What the recipient sees                                                                                  | Rule                                                                |
| ---- | ---------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| P1   | Link opened, valid     | Page title, agency name only if OQ-46 allows, file name and size only after any password step.           | No other metadata; no personal data in the URL or title.            |
| P2   | Password required      | A password field with a label, a show/hide toggle, a submit; a wrong password shows one neutral message. | Paste allowed; attempts are limited (T-28); no hint about the file. |
| P3   | Download               | One "Download" action; a short note "This link works until <date>".                                      | No account prompt, no tracking script, no third-party content.      |
| P4   | Download limit reached | The neutral "not available" message (S-12).                                                              | Same as unknown, to avoid enumeration (T-27).                       |
| P5   | Unavailable            | "This link is not available." One sentence, no reason.                                                   | Identical for unknown, expired, revoked, trashed, not clean, class. |
| P6   | Rate limited           | "Too many attempts, try again later."                                                                    | Answered before any database work (NT-05).                          |

The page works with keyboard only and a screen reader, has a language attribute,
and its heading and error messages are announced; it carries `no-referrer` and
`no-store` behaviour (NFR-11, NFR-14, NFR-16). The page is minimal: no admin
shell and no sidebar. **Satisfies:** FR-12, FR-13, FR-41, NFR-11, NFR-16; T-13,
T-27, T-28, T-29, T-30. **Permission:** none (link secret). **Validates:** A-5,
A-14.

## 7. Per-screen data inventory

The repo has no template for this (a known gap, step 4). The table is the direct
input to file 03 and file 04: what is displayed (D), entered (I), filtered (F) or
sorted (S). Any column not here needs a reason before it appears on a screen (it
also needs a classification in file 03).

| Screen | Data                                                                                                                                                                                   |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FD-01  | D space name, role, usage and quota, attention count; F none; S name.                                                                                                                  |
| FD-02  | D node name, kind, type, size, modified, modified by, status, class chip; I folder name, new name, move target; F type, status; S name, modified, size.                                |
| FD-03  | D file name, size, class, progress, status, conflict choice; I files, conflict choice.                                                                                                 |
| FD-04  | D name, type, size, class, status, owner, created, modified; versions (number, actor, time, size, status); shares; activity; I rename.                                                 |
| FD-05  | D grantees (person or group, role, inherited or direct, source folder), links (created by, expiry, uses, status); I grantee, role, expiry, optional password, optional download limit. |
| FD-06  | D name, original place, deleted by, deleted on, removal date, hold; F who deleted, period; S deleted on.                                                                               |
| FD-07  | D name, folder path (visible segments), status, modified; I query; F space, type, modified; S relevance, name.                                                                         |
| FD-08  | D members, role, quota, usage, class ceiling, retention display, hold count; I name, class ceiling, quota, members.                                                                    |
| FD-09  | D application name, credential id (last characters), actions held, quota, rate limit, last use, status.                                                                                |
| FD-10  | D event, actor, time, access basis, node name; F event type, actor, date; S time.                                                                                                      |
| FP-01  | D agency name (OQ-46), file name and size (after any password step), expiry; I password.                                                                                               |

## 8. Copy guidelines (Indonesian, user-facing)

Rules for every string; wording is validated in the sessions (VT-01 to VT-12).

- **Plain words, task first.** Say what happens and what the user can do next. One
  idea per sentence. Avoid system terms ("tombstone", "presigned", "fail-closed").
- **No dark patterns.** Nothing is preselected that widens access (no public link,
  no group, no Editor role). No countdown pressure, no guilt text on refusals,
  no hidden costs of a choice. The safer choice is never visually weaker.
- **Destructive actions confirm with the item name** and state the consequence and
  whether it can be undone. The primary button repeats the verb ("Pindahkan ke
  tempat sampah"), not "OK".
- **Errors say what to do**, never echo file names, paths or tokens beyond the
  name the user is acting on (NFR-12); a correlation id is shown for support.
- **Status is a word.** "Menunggu pemindaian", "Pemindaian gagal", "Dikarantina",
  "Ditahan" are the words; colour and icons only support them.
- **Terms to verify with users** (proposed, may change): _ruang_ (space),
  _versi_, _tempat sampah_ (trash), _tautan publik_, _karantina_, _penahanan
  hukum_ (legal hold; the records officer confirms the working term).

| Situation                     | Sample Indonesian text (guidance, not final)                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty folder                  | "Folder ini masih kosong. Unggah berkas atau buat folder baru."                                                                              |
| Waiting for scan              | "Berkas sedang diperiksa keamanannya. Anda bisa mengunduhnya setelah pemeriksaan selesai."                                                   |
| Scan failed                   | "Pemeriksaan belum berhasil. Berkas belum bisa dibuka. Operator sudah diberi tahu; coba lagi nanti."                                         |
| Quarantined                   | "Berkas ini dikarantina karena terdeteksi berbahaya. Berkas dan tautannya tidak dapat dibuka."                                               |
| Quota exceeded                | "Ruang \"<nama ruang>\" penuh. Hapus berkas atau minta pemilik ruang menambah kuota. Versi lama dan tempat sampah ikut dihitung."            |
| Version limit (before upload) | "Berkas ini sudah punya 10 versi. Jika Anda mengunggah versi baru, versi tertua (v<n>) akan dihapus setelah masa tenggang sampai <tanggal>." |
| Pruned version in grace       | "Versi <n> dihapus pada <tanggal>. Masih dapat dipulihkan sampai <tanggal>."                                                                 |
| Legal hold                    | "Berkas ini sedang ditahan. Versi lama tidak dihapus dan jumlah versi bisa lebih dari 10."                                                   |
| Move to trash (confirm)       | "Pindahkan \"<nama berkas>\" ke tempat sampah? Berkas bisa dipulihkan. Selama di sana, tautan dan akses berbagi berhenti."                   |
| Restore version (confirm)     | "Pulihkan versi <n> dari \"<nama berkas>\"? Versi baru akan dibuat dari versi ini. Riwayat tidak diubah."                                    |
| Public link created           | "Siapa pun yang memegang tautan ini dapat mengunduh berkas ini sampai <tanggal>. Tautan hanya ditampilkan sekali."                           |
| Revoke link (confirm)         | "Cabut tautan untuk \"<nama berkas>\"? Orang yang memegang tautan tidak bisa mengunduh lagi."                                                |
| Link unavailable (recipient)  | "Tautan ini tidak tersedia."                                                                                                                 |
| Staging marker (C-06)         | "STAGING — lingkungan uji. Jangan unggah data sungguhan."                                                                                    |
| Offline                       | "Koneksi terputus. Unggahan dijeda dan dilanjutkan otomatis saat koneksi kembali."                                                           |
| Denied                        | "Anda tidak memiliki izin untuk melakukan ini."                                                                                              |
| Download ticket used          | "Tautan unduhan ini sudah dipakai. Mulai unduhan lagi."                                                                                      |

## 9. Accessibility and privacy in design

- **WCAG 2.2 AA** from the start (design target, not a conformance claim): every
  status has text as well as colour; chips have accessible names; targets are at
  least 24 by 24 CSS px (admin controls 38 px); focus is visible and never hidden
  by the sticky save bar or topbar (2.4.11); contrast uses tokens and
  `bun run design:token-contrast:check`; the axe E2E in
  `tests/e2e/a11y-axe.e2e.ts` applies once screens are built.
- **Drag and drop always has an equivalent** (2.5.7): Upload button and "Move
  to..." dialog; reordering is not a feature.
- **Keyboard map.** Tab reaches the toolbar, then the list; Space toggles a
  selection; Enter opens an item; the row menu opens with Enter and closes with
  Escape returning focus to its trigger; dialogs use native `<dialog>` with focus
  trap and return. The exact key map is validated in VT-13.
- **Screen reader.** The list is a real table with a caption and column headers;
  progress and results are announced through polite regions at meaningful points
  (start, pause, done, failed), not on every percent; status words are in the
  accessible name of the row.
- **Mobile.** 360 px without horizontal scroll: tables stack with `data-label`,
  the end-of-flow action sits in a bottom bar (rule 12); a phone upload uses the
  system file picker.
- **Masking and labels.** File and folder names may contain personal data (A-13);
  the data class is shown as a label on the node, and the share dialog and
  recipient page do not repeat a name beyond what the user needs. Names are never
  placed in the page title of the recipient page or in analytics.
- **No third-party scripts, fonts or trackers** on any drive screen or on FP-01
  (CSP `default-src 'self'`, NFR-16).
- **Environment marker.** The staging label (C-06) is text in the header and in
  the page title ("STAGING"), so a person who switches between environments
  cannot mistake one for the other and a screen reader announces it first. The
  prototype shows both environments so participants are not confused (VT-01).
- **Consent and purpose.** The recipient page and the notices that leave the
  system (quarantine notice) state their purpose; marketing is not a purpose of
  this module (file 06).

## 10. Prototype validation plan (step 4, with real agency users)

**Status: nothing below has happened.** No participant has been recruited, no
session has been scheduled and no prototype exists. This section says what will be
tested so the round can be set up without guessing; it records no outcome, quote
or number.

### 10.1 Prototype and fixtures

- **Fidelity:** a clickable prototype of FD-01 to FD-10 and FP-01 following the
  design system, with scripted states for section 3. How it is built (design tool
  or mock pages against the contract mock) is open and is chosen when OQ-1 is
  answered; this plan does not depend on the tool.
- **Synthetic data only.** All files, folder names, people, groups, agencies and
  numbers in the prototype are invented fixtures (obviously fake names and
  `example.test` addresses). No real document, real name or real agency data is
  shown, uploaded or typed by participants, and no file leaves the session
  machine. Participants are asked not to bring or type real data; if they do, the
  facilitator stops that part and the material is discarded.
- **Not a test of security controls.** Scanning, tickets and encryption are not
  exercised; the prototype scripts their visible outcomes only.

### 10.2 Participants (roles, not names)

| Role code | Profile                                                                                  | Why            |
| --------- | ---------------------------------------------------------------------------------------- | -------------- |
| R-STAFF   | Agency staff who exchange documents today (uploader and downloader)                      | A-1, A-13      |
| R-LEAD    | Team lead who decides who sees a folder                                                  | A-2, A-5       |
| R-ADMIN   | Agency admin or operator of the agency's systems                                         | A-3, A-8       |
| R-RECORDS | Records (arsip) officer                                                                  | A-4, A-9, A-10 |
| R-AUDIT   | Someone who reconstructs who did what with documents (auditor or inspector role)         | A-7, A-15      |
| R-EXT     | Person outside the agency who receives documents by link                                 | A-5, A-14      |
| R-INT     | Developer or integrator of an application that stores files                              | A-8            |
| R-AT      | At least one person who uses a screen reader or keyboard only, in any of the roles above | NFR-06         |

The number of participants per role and the pilot agencies are set with the owner
(OQ-1); no number is asserted here. Participants are identified by role code and
a sequence (for example `R-STAFF-1`), never by name.

### 10.3 Tasks, assumptions and success criteria

Each task is written as a goal, not as steps, and the facilitator does not help
unless the participant is stuck. **Success criteria** are observable outcomes; any
threshold (for example how many participants must succeed) is set with the owner
before the round and recorded in the findings, not here.

| Task  | Goal given to the participant                                                                                                         | Roles              | Assumptions    | Success is observed when                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VT-01 | Find a named document in a nested set of folders, first by browsing, then by searching.                                               | R-STAFF, R-AT      | A-1, A-13      | The participant reaches the file; says whether the folder tree matches how they think; does not ask for a flat list unprompted.                          |
| VT-02 | Upload a large file; the connection drops midway; continue; then say whether the file can be opened now.                              | R-STAFF, R-AT      | A-1            | The participant resumes without starting over; correctly says it cannot be opened until the scan finishes and understands why.                           |
| VT-03 | Replace a file with a corrected one, then bring back the previous one; explain what happens when a file has 10 versions.              | R-STAFF, R-RECORDS | A-1, A-4       | The participant restores the right version; paraphrases the 10-version rule and the grace period correctly (S-09, S-10).                                 |
| VT-04 | Share a folder with one colleague as viewer and with a group as editor; later withdraw one; say who can see the folder.               | R-LEAD, R-AT       | A-2            | The participant completes both and reads the access list correctly, including inherited access; does not choose a wider role than intended.              |
| VT-05 | Create a link for an outside person that stops working next week and needs a password; then withdraw it; say what a new version does. | R-LEAD, R-EXT      | A-5, A-14      | The participant sets expiry and password, understands the link is shown once, revokes it; their stated expectation of option A or B (OQ-25) is recorded. |
| VT-06 | Delete a file by mistake, get it back, and say when a deleted file is gone for good.                                                  | R-STAFF            | A-1            | The participant restores it; reads the removal date correctly; says whether they expected an "empty trash" action (OQ-38).                               |
| VT-07 | Upload when the space is full; free space or decide whom to ask.                                                                      | R-STAFF, R-ADMIN   | A-3            | The participant understands that versions and trash count and takes a sensible next step (S-08).                                                         |
| VT-08 | Create a team space, add members, set a quota and say whether any file is on hold.                                                    | R-ADMIN, R-RECORDS | A-3, A-4       | The participant completes setup; finds the retention and hold display; says whether read-only is enough for the first release.                           |
| VT-09 | From a space, name the files that carry the strictest class or are on hold, and say what that means for sharing.                      | R-RECORDS          | A-4, A-9, A-10 | The participant reads the class and hold labels correctly and says what they expected to be able to do next.                                             |
| VT-10 | Open a link received from an agency; enter the password; download; then open an expired link and say what happened.                   | R-EXT, R-AT        | A-5, A-14      | The participant downloads without help; reads the neutral message for the unavailable link without concluding the agency is blocking them.               |
| VT-11 | Find which applications can use the drive and say whether one of them can share a file or hand out a download.                        | R-ADMIN, R-INT     | A-8            | The participant reads the "can and cannot do" list correctly; says what else they would need (OQ-18, OQ-19, OQ-22).                                      |
| VT-12 | Find out who opened and changed a file last month and why one person could see it.                                                    | R-AUDIT            | A-7, A-15      | The participant reaches the answer; says whether the access basis is understandable; says how they feel about staff access being recorded (OQ-36).       |
| VT-13 | Repeat VT-02 and VT-04 with keyboard only or a screen reader.                                                                         | R-AT               | none (NFR-06)  | The participant completes the tasks without a mouse; every state in section 3 is announced; focus never gets lost after a dialog.                        |

### 10.4 Consent and data handling for the sessions

- **Informed, written consent** before any session: purpose, what is observed,
  that it tests the design and not the person, that participation is voluntary and
  can stop at any time without consequence, and who will read the notes. The
  controller of the session approves the text (OQ-45, decided). This follows the project's reading of the law, not
  legal advice ([README](README.md)).
- **Minimal data.** Notes use the role code and sequence only; no names, no job
  titles that identify a person, no agency name in findings that leave the
  pilot agency. **No screen or audio recording** (OQ-45).
- **Where data lives.** Raw notes stay outside this repository
  and outside any AI context; the repository receives only anonymised, aggregated
  findings (`UXT-*`, when the ID scheme exists). Raw notes are erased within 30 days after the
  report (OQ-45).
- **No pressure.** A participant may decline a task, skip a question or leave;
  nothing is reported to a superior; the facilitator does not reveal who took part.
- **Accessibility of the session itself.** The room, tool and materials are usable
  with assistive technology, and sessions are scheduled so that R-AT participants
  are not rushed.

### 10.5 What the round must produce

1. A list of findings with an ID (`UXT-*`, scheme to be created), severity, the
   task, the screen and the assumption it supports or contradicts. High-severity
   items are closed or accepted by a named person before gate 9.
2. For each assumption A-1 to A-5, A-7 to A-10 and A-13 to A-15 touched by a task:
   **supported, contradicted, or unclear**, with the reason. An assumption that is
   contradicted returns to the PRD (step 2) and the requirements that depend on it
   are revised before file 03 is frozen.
3. The answers needed for OQ-15 to OQ-17 (version limit), OQ-25 (link semantics),
   OQ-26 (grace period), OQ-38 to OQ-44 and OQ-46, as user input to an owner
   decision, not as the decision.
4. A revised version of this file (flows, copy, states) and a note of which screens
   changed.

No result of this plan may be written into this file until a session has taken
place and its findings exist.

## 11. New open questions raised by step 4

These continue the register in the [README](README.md) after OQ-37. None is
assumed or decided here. OQ-48 to OQ-55 come from owner decisions 8 and 9 and the
domain instruction (storage and domains), are recorded in the README, and are not
repeated here.

| ID    | Question                                                                                                                                                                                          | Needs                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| OQ-38 | May a user empty the trash or purge one item early? FR-17 allows purge only by a scheduled job, so the first-slice UI has no such action.                                                         | Owner, records officer                          |
| OQ-39 | When an uploaded name already exists in the folder, what is the default: add as a new version, keep both, or ask every time? FR-02 rejects duplicate names and FR-15 makes a re-upload a version. | Owner, step 4 validation                        |
| OQ-40 | Who chooses the data class of an uploaded file: inherited from the space or folder ceiling, chosen by the uploader, or both with the stricter winning? (T-11)                                     | Owner, privacy review                           |
| OQ-41 | Through which channel and to whom are scan failure, quarantine, quota and pruning notices sent (in the app only, or e-mail through the outbox)? FR-38 names the owner and share holders.          | Owner                                           |
| OQ-42 | May a viewer see who else has access, and how far may the people and group picker search (the whole tenant or only the space)? (T-32, T-34)                                                       | Owner, privacy review                           |
| OQ-43 | Are multi-select actions (move, delete, share) and folder download as an archive in the first slice? The PRD does not require them.                                                               | Owner, step 4 validation                        |
| OQ-44 | Who may read the reason of a legal hold? **Decided:** its owner, the records officer and the auditor; everybody else sees only "held".                                                            | None                                            |
| OQ-45 | Validation sessions. **Decided:** written consent, no recording, notes without names, erased within 30 days after the report.                                                                     | The controller of the session approves the text |
| OQ-46 | What does a link recipient see before the password step (agency name, file name, size), given that names may be personal data (A-13)?                                                             | Owner, privacy review                           |
| OQ-47 | Do design system rules 8 and 9 apply unchanged to file actions: a mandatory reason on a reversible "move to trash" and on revoking a link, and step-up for sharing and public links?              | Owner, security review                          |

## 12. What this file does not do

- It does not validate anything; the plan in section 10 is unexecuted.
- It does not choose the scanner, link semantics (OQ-25), grace period (OQ-26),
  upload part size (NFR-25 limits it behind a proxy), quotas or any number. The
  storage backend is chosen per deployment (README decision 9) and is not a UX matter.
- It does not define the data model, permissions, API or events; the proposed
  names are inputs to files 03, 04 and the access matrix.
- It adds no navigation entry, route, screen, string or test to the code.
