🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](01-prd.id.md)

# 01. PRD — file drive (`file_drive`), first slice

Flow steps 1-2. Index, owner decisions and open questions: [README](README.md).
Foundation: [ADR-0017](../../adr/0017-document-infrastructure-module-admission.md)
(Accepted, not implemented). **Design only; nothing here exists as code.**

## 1. Problem

Government agencies exchange documents by messaging apps, e-mail attachments and
consumer cloud drives. Files end up outside the agency's control, have no
version history, no clear owner, no audit trail and no controlled way to share
with another agency. AWCMS has `media_library`, but it holds public content
images only (four raster types, 2 MiB). It has no folders, no sharing, no
versions, no large or resumable upload and no scan.

The module `file_drive` is meant to give each tenant a self-hosted,
Google-Drive-like place to keep, organise, version and share files, under the
same tenant isolation, authorisation and audit that the rest of AWCMS uses.

**Evidence status (flow v2 asks for it).** No interview, observation or support
ticket backs this PRD. Every user need below is an **assumption** (`A-n`) taken
from the owner's brief of 2026-12-17 and from internal research 2026-12-17.
Each must be validated with a representative agency user at step 4 before it is
promoted to a requirement. No interview, quote, number or agency name is
invented here.

## 2. Users and jobs

| User                                           | Job                                                                                                                                       | Evidence |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **Agency staff (uploader)**                    | Put a file in a folder, find it again, replace it with a new version, recover a deleted one.                                              | A-1      |
| **Team lead (sharer)**                         | Share a folder or file with colleagues or a group as viewer or editor, and withdraw it.                                                   | A-2      |
| **Agency admin**                               | Create spaces, assign members, set quotas, see usage and audit for the agency.                                                            | A-3      |
| **Records (arsip) officer**                    | Classify files, apply retention and legal hold, find what must be kept.                                                                   | A-4      |
| **External recipient of a public link**        | Open or download one shared file without an account, until the link expires or is revoked.                                                | A-5      |
| **Platform operator**                          | Run the module, the storage backend and the scanner; keep capacity and backups healthy.                                                   | A-6      |
| **Auditor**                                    | Reconstruct who opened, shared, changed or deleted a file and why access was allowed.                                                     | A-7      |
| **Integrated application (machine principal)** | Create folders, upload, download, read versions and share files on behalf of its own service account, through the same API as the web UI. | A-8      |

Assumptions that most need validation: A-8 other applications need to store and read files through an API (which application comes first, and acting as itself or for a user: OQ-18, OQ-19); A-1 staff expect folder trees like a
consumer drive and will not accept a flat list; A-2 sharing is mostly inside one
agency, sometimes across agencies (OQ-7); A-4 the records officer needs
classification and retention in the first release, not later (OQ-3); A-5
external recipients exist and need a link, not an account.

## 3. Goals

1. **G1.** A user can organise files in spaces and folders, upload (including
   large files, resumable), download, rename, move and find files by name.
2. **G2.** Access is explicit and revocable: users and groups as viewer or
   editor, and public links with expiry, password and revoke.
3. **G3.** Nothing is lost by accident: trash with restore and a version
   history, independent of the storage backend.
4. **G4.** A file is never served before it is known safe: scan with fail-closed
   behaviour; personal-data class files get stronger protection (per-document
   encryption, one-time tickets).
5. **G5.** Everything that matters is audited and tenant-isolated, using the
   existing chokepoints.
6. **G6.** The module runs on **self-hosted object storage** with no dependency
   on Cloudflare R2, behind a storage-driver abstraction.
7. **G7.** One API-first surface serves both people (web UI) and other applications (machine to machine), with the same authorization, audit and limits.

## 4. Non-goals (first slice)

- Desktop or mobile sync clients, and WebDAV.
- Office editing in the browser (WOPI), comments, real-time co-editing.
- End-to-end encryption (excluded by owner decision 4: it would break
  scanning, previews and content search).
- OCR and full-content search; only name search in the first slice.
- Offline mode, DLP, retention and legal-hold **screens** (the retention data
  hooks are in scope; the records-officer UI follows).
- Replacing `media_library` for public content images.
- Cross-tenant sharing (OQ-7) unless the owner decides otherwise.
- Choosing the storage backend or the antivirus engine (OQ-5, OQ-6).
- Any live agency data and any production traffic.
- Native mobile and desktop clients (they would use ADR-0171, OAuth with PKCE, later); the API must not block them.
- Outbound webhooks to external applications (P1, see FR-33) and acting on behalf of a user (OQ-19).

## 5. Requirements

IDs are referenced by tests and later tickets. `MUST` items are acceptance
criteria of the slice. Identifiers use US English: module id `file_drive`,
permissions in the repo style `file_drive.<activity>.<action>` (for example
`file_drive.node.read`, `file_drive.node.write`, `file_drive.share.manage`,
`file_drive.node.download`), tables prefixed `awcms_file_drive_*`. All are
**proposed names**; step 5 and step 6 decide them.

### 5.1 Spaces and folder tree (P0)

| ID    | Requirement                                                                                                                                              |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-01 | A tenant has spaces (a personal space per user and shared team spaces). A space has an owner, a quota and a data class ceiling.                          |
| FR-02 | A space contains a tree of folders and files (nodes). Move, rename and create preserve the tree and reject cycles and duplicate names within one folder. |
| FR-03 | Listing a folder returns only nodes the caller may see; the check goes through `authorizeInTransaction()` and RLS, never only the client.                |

### 5.2 Upload and download (P0)

| ID    | Requirement                                                                                                                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-04 | Upload is a session: start, parts (resumable), finish. Non-personal classes upload parts directly to storage by presigned multipart; the server verifies size and SHA-256 at finish. A maximum size is set per tenant (OQ-4).               |
| FR-05 | A file's MIME type is decided by server-side content sniffing, not by the client name or header; an allow or deny list per tenant applies. The existing four-type image limit does not apply to `file_drive`.                               |
| FR-06 | A finished upload is `pending_scan` and **cannot be downloaded** until the scan result is clean. A scanner failure or timeout leaves the file `pending_scan` (fail-closed) and raises an operator signal; nothing is auto-released.         |
| FR-07 | Personal-data class files are encrypted per document with a wrapped data key, scanned **before** serving, and downloaded only through a **one-time, short-lived ticket** served by the app from a private bucket with separate credentials. |
| FR-08 | Other classes use storage-side encryption and a bounded presigned GET issued only after `file_drive.node.download` passes; the TTL has a ceiling.                                                                                           |
| FR-09 | Upload and download creation are rate limited per principal (ADR-0193) and every upload start carries an `Idempotency-Key` (ADR-0129).                                                                                                      |
| FR-10 | Downloads and ticket issuance are audited without placing the file name, the ticket or any link secret in a log.                                                                                                                            |

### 5.3 Sharing (P0)

| ID    | Requirement                                                                                                                                                                                                                                                                                                             |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-11 | A node can be shared with users and groups of the same tenant as `viewer` or `editor`; permissions inherit down a folder and can be narrowed, never silently widened.                                                                                                                                                   |
| FR-12 | A public link has an expiry (required), an optional password, a download limit and a revoke action. The link secret is stored only as a keyed hash and is never in a URL path. **Revised step 3 (F-2):** the carrier of the link secret is decided in OQ-23, and NFR-11 states what may appear in a URL.                |
| FR-13 | A public link cannot expose a node above the personal-data class, and a link to a file that is not `clean` returns the same answer as a missing one. **Revised step 3 (F-4):** the class ceiling and the `clean` status are checked at every use of the link, not only when it is created; version semantics are FR-41. |
| FR-14 | Granting access is an authorised, audited action that cannot exceed what the granter holds; sharing never bypasses ABAC.                                                                                                                                                                                                |

### 5.4 Versions and trash (P0)

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-15 | Uploading over an existing file, or replacing it, creates a **new version** (basis: ADR-0017). Versions are append-only rows in PostgreSQL pointing at **immutable object keys**, so history works on any backend. At most **10 versions per file** are kept: the active version plus nine earlier ones (owner decision 2026-12-17).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| FR-16 | A user with permission can list versions, download one, and restore an older one as the active version; a restore **creates a new version** (the new head) and never rewrites history, and it counts toward the limit of 10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| FR-17 | Delete moves a node to trash; restore returns it; purge happens only by a scheduled job after a tenant-set period, subject to legal hold (ADR-0037). No numbers are set here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| FR-26 | When an 11th version is created, the oldest version is **pruned automatically**: its row is tombstoned and its bytes are destroyed by a job that audits the action, following the existing reconcile and purge pattern (ADR-0037). A **legal hold** (ADR-0037) on the file or its folder blocks pruning; while held, the version count may exceed 10 and the new version is still accepted. **Revised step 3 (F-3):** the bytes of a pruned version are destroyed only after a **tenant-configurable delay** counted from the tombstone; during the delay the version can still be restored (FR-16 applies), its bytes still count toward the quota (FR-19), and the destruction job audits the end of the delay. The value of the delay, including whether zero is allowed, is open (OQ-26). No number beyond 10 is set here. |
| FR-18 | A scheduled reconciliation compares database rows with objects and reports orphans and missing objects; it never deletes without the purge rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 5.5 Quotas, search, previews, audit (P0)

| ID    | Requirement                                                                                                                                                                                                  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-19 | Each space has a quota; an upload that would exceed it is refused at start. Usage counts the size of **every stored version** plus trash (until purged).                                                     |
| FR-20 | Search by name within what the caller may see, using PostgreSQL (trigram or full text). No content search in the first slice.                                                                                |
| FR-21 | Thumbnails and previews are produced server-side for a small set of safe types, only after the scan is clean, and are themselves access-controlled.                                                          |
| FR-22 | Every mutation writes an audit event through `recordAuditEvent` and emits a domain event through the outbox (ADR-0077); provider calls (storage, scanner) are made by jobs outside any database transaction. |

### 5.6 Module behaviour

| ID    | Requirement                                                                                                                                                                                |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-23 | The module is **off** by default per tenant; public link routes answer 404 when it is off; tenants that do not enable it see no behaviour change.                                          |
| FR-24 | Access to storage goes through a **storage-driver port**; the first driver is S3-compatible. No code outside the driver names a vendor, and `media_library` is not changed by this module. |
| FR-25 | Every table is tenant scoped with FORCE RLS (ADR-0003) and classified; metadata that identifies people is classified as personal data.                                                     |

### 5.7 API-first surface and integrated applications (P0 unless noted)

The module has **one** API surface. The web UI calls the same public API as any
other application; there is no UI-only endpoint that skips authorization. The
contract is one OpenAPI fragment owned by the module (ADR-0007, under
`openapi/modules/`), under the repo's `/api/v1` versioning. Machine access builds
on ADR-0049 (a machine credential is bound to a service account, an
`awcms_tenant_users` row, and authorized through the same permission engine,
ABAC and decision log) and ADR-0092 (a machine write is the intersection of a
global action list and the credential's own list). The list of `file_drive`
actions a machine may write is **proposed here, not decided** (OQ-22).

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-27 | The web UI and other applications use the same public API; the contract is a single module-owned OpenAPI fragment (ADR-0007), and no endpoint exists only for the UI or bypasses `authorizeInTransaction()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| FR-28 | **Revised step 3 (F-1).** An integrated application, acting as its own service account, does only what the machine ceilings in ADR-0049 and ADR-0092 allow today (a machine credential may `read`; a write credential may only `create` and `update`, never high-risk actions): read metadata of spaces, folders, files and versions; create a space or folder under a space it is allowed in; and start an upload session (the same presigned multipart or tus session, finalize and scan as a user) to create a file or a new version. **Not in the first slice, and refused to machine principals until a new ADR widens the machine actions (OQ-22, section 8):** issuing a one-time download ticket or presigned download to a machine principal, and sharing (FR-11, FR-12) by a machine. |
| FR-29 | Every write operation requires an `Idempotency-Key` (ADR-0129, scoped per actor by ADR-0145), for people and machines alike.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| FR-30 | Rate limits are per principal (ADR-0193), and each application or service account has its **own quota**, separate from users and from other applications. Numbers are open (OQ-21).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| FR-31 | Every machine action is audited with the credential identity (service account and credential id), never only with a generic actor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| FR-32 | File changes (created, version added, shared, trashed, purged, scan result) are recorded as domain events through the outbox (ADR-0006, ADR-0077) and the channels are registered in AsyncAPI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| FR-33 | **P1.** Delivery to external applications (outbound webhook) follows ADR-0169: a domain-owned outbox and delivery, not a generic integration hub. Whether it enters the first slice is open (OQ-20).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| FR-34 | Sharing between agencies, when decided (OQ-7), uses the existing delegated-access mechanism of ADR-0090 (delegated access becomes a real tenant user); this PRD links it and does not decide it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### 5.8 Controls returned from the step 3 threat model (revised step 3)

Added after the threat model and DPIA draft ([05](05-threat-model.md) section 6,
findings F-3 to F-6). Each row names the threat it answers. **Proposed**; values
are open (OQ-37) and nothing here is decided.

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                     | Traces to        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| FR-35 | An upload session has a finite life. At expiry a job aborts its incomplete parts. The number of open sessions per principal is capped, and the scan queue is bounded. Values are open (OQ-37, OQ-4, OQ-21).                                                                                                                                                                                                                     | T-06, T-67 (F-6) |
| FR-36 | Reconciliation (FR-18) also covers derivatives (FR-21), ignores objects younger than the session life, and a periodic integrity read compares the stored SHA-256 with the object. It reports only; it never deletes outside the purge rules.                                                                                                                                                                                    | T-17, T-46 (F-6) |
| FR-37 | Unusual download volume per principal or application raises an operator signal. The threshold is open (OQ-37); whether the signal also blocks is not decided.                                                                                                                                                                                                                                                                   | T-21 (F-6)       |
| FR-38 | Stored files are re-scanned (frequency open, OQ-27). A file found infected after it was served or shared moves to a **quarantine** state: it cannot be downloaded, outstanding tickets and links stop working, and the owner and the holders of shares are notified. Handling beyond that is OQ-27.                                                                                                                             | T-49 (F-6)       |
| FR-39 | The idempotency store (FR-09, FR-29) has a bounded life and a bounded size. A replayed start returns the same scope and mints nothing broader. A key reused with a different body is refused.                                                                                                                                                                                                                                   | T-38 (F-6)       |
| FR-40 | Creating versions of one file is rate limited **per file**, in addition to the per-principal limits (FR-09, FR-30), so that a flood of junk versions cannot push the last good version out. The value is open (OQ-37).                                                                                                                                                                                                          | T-44 (F-3)       |
| FR-41 | **Public link semantics, two options, not decided (OQ-25).** _Option A, pin:_ a link serves one version, fixed at creation; a new version is not exposed by that link. _Option B, follow the head:_ a link serves the current head; a new version, or a reclassification, is served only after the owner re-approves the link (or without re-approval, if the owner so decides). In both options FR-13 is checked at every use. | T-31 (F-4)       |
| FR-42 | The design states, per data class, whether file bytes pass through the application or the browser reaches the storage endpoint directly. Direct reachability needs the answer to OQ-24 first; until then no requirement assumes the storage endpoint is reachable from the Internet.                                                                                                                                            | T-15, T-59 (F-5) |

## 6. Non-functional requirements

| ID     | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-01 | **Security.** Server-side encryption per data class as in FR-07 and FR-08; keys, ticket secrets and link secrets are never logged, never in an AI context, never in a URL path. Details are for the step 3 threat model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| NFR-02 | **Privacy.** File names and content may contain personal data; the DPIA draft (step 3) decides classification, retention and cross-agency sharing. Nothing here claims legal compliance (OQ-2, OQ-3, OQ-7).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| NFR-03 | **Availability without R2.** The module depends only on PostgreSQL and the configured self-hosted S3-compatible backend; losing the scanner stops serving new uploads but must not corrupt data. Availability targets are set after measurement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| NFR-04 | **Capacity.** The memory budget of the scanner and the disk of the object store on **dinkes-prod** are unknown (OQ-10); no sizing is asserted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| NFR-05 | **Performance.** Targets (listing latency, upload throughput, time to scan) are **assumptions to be measured** at a capacity baseline; none is asserted here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| NFR-06 | **Accessibility.** UI follows the repo's admin UX rules and WCAG 2.2 AA standards; drag and drop must have a keyboard-operable equivalent; step 4 validates with assistive technology.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| NFR-07 | **Isolation.** Object-store and scanner credentials are separate from other services on the same host and from the application's other secrets (OQ-11); staging and production never share buckets, credentials or data (OQ-13).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| NFR-08 | **Operability.** Backup and restore of database and objects have a named operator and a restore proof before go-live (OQ-14).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| NFR-09 | **Internationalisation.** UI strings go through the repo's i18n catalog (English source, Indonesian mirror).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| NFR-10 | **Credential kind.** The machine API surface rejects a user credential, and the user surface rejects a machine credential, with the same refusal shape.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-11 | **Secrets in transit.** _Revised step 3 (F-2)._ Long-lived and bearer secrets (access tokens, machine credentials, key material, and the secret of a public link or ticket) never appear in a URL path and are never logged; they travel in headers or the request body, or in the carrier chosen in OQ-23. A URL that carries a signature or one-time secret (a presigned storage URL, a one-time ticket URL) is allowed only if it is **short-lived** (a TTL ceiling), **single-purpose** (one object, one method, one use where the mechanism allows), **never logged** by the application, the reverse proxy or the audit trail, and served with `Referrer-Policy: no-referrer`. A presigned URL cannot be recalled before it expires (threat model T-20). |
| NFR-12 | **Errors.** Error responses never echo input (file names, paths, tokens) back to the caller or into logs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| NFR-13 | **Versioning.** API versioning follows the repo convention (`/api/v1`, contract-governed changes); no breaking change inside a version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| NFR-14 | **File byte delivery.** _Revised step 3 (F-5)._ The server fixes `Content-Disposition: attachment`, serves the content type from the sniffed allow list only, sets `X-Content-Type-Options: nosniff`, and applies a restrictive CSP and a sandbox to any inline preview. Whether bytes are served from a **separate origin** so that session cookies are never in scope is OQ-24. (T-15)                                                                                                                                                                                                                                                                                                                                                                       |
| NFR-15 | **Readiness checks.** _Revised step 3 (F-6)._ A readiness check refuses equal buckets or credentials across data classes and environments, refuses a presigned TTL above the ceiling, refuses a bucket with anonymous access or a published management interface, and warns when the key ring is absent while the module is enabled or the scanner signatures are stale. Proposed in the style of ADR-0186. (T-59)                                                                                                                                                                                                                                                                                                                                             |
| NFR-16 | **Logs of secret-bearing routes.** _Revised step 3 (F-2)._ The reverse proxy and the application do not log link routes, ticket routes or presigned query strings. (T-20; threat model section 5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## 7. Success measures (hypotheses, unmeasured)

- Zero downloads of a file that was not `clean` (mutation test: skip the scan
  gate and see the test fail).
- Zero access granted beyond the granter's own (test by mutation).
- No file ever holds more than 10 versions without a legal hold; the oldest is pruned with an audit event (mutation test: disable the prune and see the test fail).
- A deleted file is recoverable from trash and any earlier version is
  restorable, verified by a restore drill on the staging environment.
- Share links: zero accepted after expiry or revoke.
- Adoption and time-saving measures (files per agency, share count, time to
  find a file) are **proposals** to be set with the pilot agency (OQ-1);
  **no number is asserted here**.

## 8. Dependencies

- **ADR-0017 implementation** (`document_infrastructure`), or a decision to
  carry the version and classification primitives inside `file_drive`; the
  admission ADR decides.
- **Storage-driver abstraction** that lifts the `media_library`
  `storage_driver = 'cloudflare_r2'` assumption without breaking it (separate ADR).
- **Scanner service** (engine and memory budget: OQ-6, OQ-10) reachable only
  from the job runner.
- **Key management** for wrapped per-document keys (ADR-0137 as precedent).
- **Machine credentials** (ADR-0049, ADR-0092) with the proposed `file_drive` write-action list, and a scope naming format for machines (OQ-22).
- **New ADR widening machine actions** (revised step 3, F-1; OQ-22): required before machine download-ticket issuance and machine sharing (FR-28). Not decided here; until it exists those actions are refused to machines.
- **Native clients** later: ADR-0171 (OAuth PKCE), a non-goal now.
- **Host and environments**: dinkes-prod, domains `sskdata.dinkes.top` and
  `sskdata-staging.dinkes.top`; flow step 13 (staging) applies.

## 9. Risks

| ID   | Risk                                                                                                      | Direction of mitigation (not a decision)                                                             |
| ---- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| R-1  | A shared host with other agency services lets a fault or compromise elsewhere reach files or credentials. | Separate credentials and network; OQ-11.                                                             |
| R-2  | Disk or memory on the host is too small for objects plus scanner; the scanner starves other services.     | Measure first (OQ-10); cap scanner resources.                                                        |
| R-3  | Staging and production on one host blur data separation.                                                  | Separate buckets, credentials and databases; no prod data (OQ-13).                                   |
| R-4  | A candidate backend is single-node, lacks versioning or is young; data loss on failure.                   | Versions in PostgreSQL; backend choice and replication per OQ-5, OQ-14.                              |
| R-5  | AGPL licence of a candidate backend raises obligations for a deployed modification.                       | Counsel review before choosing.                                                                      |
| R-6  | Scanner failure blocks users or, worse, is bypassed.                                                      | Fail-closed, operator signal, no auto-release.                                                       |
| R-7  | Public links leak a sensitive file.                                                                       | Class ceiling, keyed hash secret, expiry required, audit.                                            |
| R-8  | Government retention duties are unknown, so purge could destroy records that must be kept.                | Legal hold and no purge defaults until OQ-3 is answered.                                             |
| R-9  | Scope creep toward a full Drive clone before a pilot proves the need.                                     | First slice only; every non-goal needs a new decision.                                               |
| R-10 | Needs are assumptions; the pilot may want different behaviour.                                            | Validate at step 4 before step 5.                                                                    |
| R-11 | A machine credential with broad write actions can fill quota or leak files.                               | Per-credential write list, per-application quota and rate limit, audit by credential (OQ-21, OQ-22). |
| R-12 | Version flooding pushes the last good version out and destroys it quickly (T-44).                         | A delay before byte destruction (FR-26, OQ-26) and a per-file version rate limit (FR-40).            |
| R-13 | The storage endpoint is reachable from the Internet because browsers upload and download directly (T-59). | Decide per class (FR-42, OQ-24); readiness checks (NFR-15).                                          |

## 10. First-slice proposal

Cut only after gate 9, as atomic tickets. Order (each slice its own PR, backend
behind the storage-driver port, frontend against mock from the contract):

1. **Spaces and folders** (FR-01 to FR-03, FR-23, FR-25).
2. **Upload, finalize and scan** (FR-04 to FR-06, FR-09, FR-22 partial).
3. **Download tickets** and the personal-data class path (FR-07, FR-08, FR-10).
4. **Machine API access and events** (FR-27 to FR-32, with FR-28 as revised in step 3; FR-33 only if OQ-20 says so).
5. **Sharing** (FR-11 to FR-14, FR-34 after OQ-7).
6. **Versions and trash** (FR-15 to FR-18, FR-26, FR-40).
7. **Quotas** (FR-19) and **name search** (FR-20).
8. **Previews** (FR-21).

The step 3 additions attach to these slices: FR-35 and FR-39 to slice 2, FR-37 and FR-42 with NFR-14 to NFR-16 to slice 3, FR-38 to slice 2 and slice 3, FR-36 to slice 6, FR-41 to slice 5.

Migration numbers are assigned by the orchestrator at that time; **this pack
reserves none**. Parallel with step 3-8 artifacts: the admission ADR and the
storage-driver ADR must be drafted before gate 9.

## 11. Revision log

| Date       | Revision                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-17 | Revised step 3: findings F-1 to F-6 of the [threat model](05-threat-model.md) section 6 returned to this PRD. **Changed** (IDs stable): FR-12, FR-13, FR-26, FR-28, NFR-11, sections 8, 9, 10. **New**: FR-35 to FR-42, NFR-14 to NFR-16, R-12, R-13, OQ-37. No requirement was renumbered or removed, and no open question was decided. Needs gate 9 again (flow rule: a revised specification passes the gate again). |
| 2026-12-17 | Steps 1-2: first draft, then versions per file (FR-15, FR-16, FR-26) and the API-first surface (section 5.7), owner decisions 2026-12-17.                                                                                                                                                                                                                                                                               |
