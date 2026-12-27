🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](06-dpia-draft.id.md)

# 06. DPIA draft — file drive (`file_drive`), first slice

> **Status: DRAFT, unsigned.** It follows
> [`../templates/privacy-analysis-template.md`](../templates/privacy-analysis-template.md)
> and the repo-wide [`../privacy-analysis.md`](../privacy-analysis.md). It answers
> what the **design** would hold and where the repo enforces limits. > **The legal answers are the project's reading of the law, not legal advice**
> (27 December 2026; articles and quotes in
> [`legal-basis-and-retention.md`](../legal-basis-and-retention.md), section 5.5).
> No controller, DPO or lawyer has approved anything here. There is no `file_drive` code or data today; every
> statement describes a design intent.

- **Issue:** none yet (PR #2179 carries steps 1 and 2) · **Date:** 2026-12-17 ·
  **Author:** engineering agent
- **Change class:** new module (full flow 1 to 12, owner decisions 1 to 7 of
  2026-12-17).
- Index: [README](README.md). Requirements: [01-prd.md](01-prd.md). Technical
  controls: [file 05](05-threat-model.md). Files 02 to 04 of this pack come at
  flow steps 4 to 8.
- **Evidence status.** No agency has been interviewed and no file inventory
  exists. Every statement about what agencies store is an **assumption** (`A-n`,
  numbered on from the PRD's A-1 to A-8) to validate with each agency (OQ-2). No
  statistic, agency name, interview or quotation is invented here.

The DPIA instance of a specific deployment (the named agency, its hosts and its
concrete data holdings) is kept in the deploying organization's private
documentation. This file is the generic draft for the module.

## 1. What personal data would be in the system?

The module stores **agency files**, which the module cannot inspect for meaning.
Whether a given file holds personal data is a fact about the agency's documents
(OQ-2), not about the code.

| Assumption | Statement to validate                                                                                                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-9        | Agency documents may name or describe people: staff, citizens, patients, applicants (names, addresses, identity numbers, contact details, photographs, signatures).                |
| A-10       | Some documents may contain **health data** (a first user may be a health-related government office), a special category that needs the strictest class and handling (OQ-2, OQ-33). |
| A-11       | Staff administration documents may be stored, so staff are also data subjects.                                                                                                     |
| A-12       | Some documents may concern minors.                                                                                                                                                 |
| A-13       | File and folder names often contain personal names (common practice, not measured).                                                                                                |
| A-14       | Recipients of a public link are anonymous; only an address and a link id are known to the system.                                                                                  |
| A-15       | Agencies accept that staff access to files is audited (a staff-privacy question, OQ-36).                                                                                           |
| A-16       | No AI feature touches files in this slice; personal data never enters an AI context.                                                                                               |

| Data                                                                | Where (proposed)                                 | From whom                              | Seen by whom                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------- |
| **File content** (any class, possibly special-category data)        | object storage (personal-data class encrypted)   | uploaders (agency staff, applications) | those granted access; **not** administrators by default (proposed, OQ-29)               |
| File and folder names, tree, types, sizes, hashes, timestamps       | `awcms_file_drive_*` tables (names are proposed) | uploaders                              | those who may see the node; names classified as personal data when they identify people |
| Who owns, shared, opened, changed, deleted a node                   | sharing and audit tables, `recordAuditEvent`     | derived                                | auditors and agency administrators, with access rules to be set at step 6               |
| Tenant user identity (name, login address) as owner or actor        | existing `identity_access` rows, referenced      | already in the base                    | already governed by `../privacy-analysis.md` section 2.1                                |
| Service-account and credential identity for integrated applications | existing machine-credential rows, referenced     | agency administrators                  | administrators; credential secret hash only                                             |
| Public-link records (secret hash, expiry, optional password hash)   | link table (proposed)                            | the sharer                             | the system; the sharer sees the link, never the secret again                            |
| Network address of a caller or link visitor                         | rate-limit state and logs only                   | the network                            | rate limiter and operators; **not stored on business rows** (proposed)                  |
| Scanner verdicts                                                    | file version row                                 | the scanner                            | the system and administrators                                                           |
| Derived thumbnails and previews                                     | object storage                                   | derived from content                   | same audience as the source node                                                        |
| Domain events and outbox rows (identifiers and minimum state)       | outbox                                           | derived                                | consumers registered in AsyncAPI; no names (file 05, T-41)                              |

**Not collected, by design:** nothing about the content is extracted, indexed or
analysed in the first slice (name search only, FR-20; no OCR, no content search).
No end-to-end encryption exists, so the operator's application can read content
(owner decision 4); see file 05, T-50 and T-64.

## 2. Data subjects, purposes and necessity

**Data subjects (assumed):** agency staff who upload and share; people named in
documents (citizens, patients, applicants, staff, minors); external recipients of
public links; staff of integrated applications acting through a service account.
The people named inside documents will not know the system exists, which is why
the controller (the agency) carries the notice and the rights handling (section 6).

| Purpose                                                             | Data needed                      | Not a purpose                                    |
| ------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------ |
| Keep, organise and find agency files under the agency's own control | content, names, tree             | analytics on staff or on the people in documents |
| Share files inside an agency and, if allowed, with another (OQ-7)   | share records, identities        | sharing outside a decided path                   |
| Recover from mistakes (trash, 10 versions)                          | versions, tombstones             | indefinite archiving of every draft              |
| Protect against harm (malware scan, audit, rate limits)             | verdicts, audit, network address | profiling users; monitoring staff beyond audit   |
| Let other applications store and read files through one API         | service-account identity, audit  | collecting data about those applications' users  |

Proportionality notes:

- The module needs to hold the content to do its job; it does **not** need to read
  it, and the design avoids reading it (no content index, no previews of
  non-safe types, administrators without implicit read, proposed in OQ-29).
- Self-hosted storage on the agency's own host, with no third-party storage, is
  the main privacy choice already made by the owner (decision 3): it removes a
  recipient (a cloud provider) and a transfer. It does not remove the operator.
- A **public link** is the widest recipient class. It is bounded by an expiry, an
  optional password, a download limit, a class ceiling and revoke (FR-12,
  FR-13), and it is never offered for the personal-data class.
- Whether an agency should keep the files at all, and in which class, is the
  agency's decision (OQ-2).

## 3. For how long, and what deletes it?

Each new table needs a `dataLifecycle` descriptor in the same migration, gated by
`data-lifecycle:table-coverage:check` (ADR-0037, `../data-lifecycle.md`). This
draft **does not copy retention numbers**; none is set in the PRD either. The
period of a government record comes from the agency's own retention schedule (JRA,
UU 43/2009 Pasal 48; OQ-3). Destroying a record outside that procedure is not allowed.

| Data                               | What the design says                                                                                                                                                                                                                                                      | Requirement  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Live file and its active version   | Kept while the node exists and the space is active.                                                                                                                                                                                                                       | FR-15        |
| Earlier versions                   | At most 10 per file (the active one plus nine); the 11th prunes the oldest by tombstone, audit and a byte-destruction job; a legal hold blocks pruning. Versions of a record follow its class instead; drafts also have an age limit that the tenant sets (OQ-15, OQ-17). | FR-15, FR-26 |
| Trash                              | Delete moves to trash; purge only by a scheduled job after a tenant-set period, subject to legal hold. For a public tenant only with a JRA code, a named approver and a record of destruction. Counts toward quota until purged.                                          | FR-17, FR-19 |
| Delay before bytes are destroyed   | Not set. A delay protects against mistakes and version flooding and conflicts with a person's request to erase; the owner decides (OQ-26).                                                                                                                                | FR-26        |
| Derivatives (previews, thumbnails) | Follow the source node and are removed with it.                                                                                                                                                                                                                           | FR-21        |
| Public-link records                | Expiry is required; expired and revoked records follow a lifecycle descriptor (value open).                                                                                                                                                                               | FR-12        |
| Audit events and outbox rows       | Retention per the existing lifecycle of those tables and the audit rules; staff-access audit is itself personal data (OQ-36).                                                                                                                                             | FR-22, FR-31 |
| Idempotency records                | Short, bounded, per actor (file 05, T-38).                                                                                                                                                                                                                                | FR-29        |
| **Backups** (database and objects) | **Hold deleted data until they expire.** Who operates them, how long they are kept and whether any leaves the host are open (OQ-14, OQ-31). Backups of the personal-data class stay ciphertext and the key ring is escrowed separately (file 05, T-51).                   | NFR-08       |
| Legal hold                         | Overrides retention and blocks prune and purge; release needs a second person (ADR-0037).                                                                                                                                                                                 | FR-17, FR-26 |

- "Forever" is not a retention class here; a table without a decided class blocks
  its migration through the gate.
- A purge that destroys bytes is not reversible on a backend without object
  versioning; recovery then depends on backups (file 05, T-45).

## 4. Who can see it, and where does it go?

- **Inside the tenant:** RLS `FORCE`, ABAC default-deny, object-level checks on
  every route (file 05, T-23). The permission and visibility rules are the step 6
  matrix; none exists yet. Whether administrators may read content is open
  (OQ-29).
- **Between agencies:** not in the first slice (OQ-7, decided). A later slice needs a
  recorded legal basis and an agreement per pair of agencies. The owning agency stays the
  controller; the receiver becomes the controller of its own copy. The mechanism would be
  ADR-0090 (a real tenant user with an expiry in the target tenant).
- **Integrated applications:** act as their own service account only (OQ-19); the
  file and its metadata reach the application's own systems, where the agency's
  control ends. The agency decides which applications to enable (OQ-18).
- **Public links:** an anonymous recipient receives one `clean` file below the
  class ceiling until the link expires or is revoked; nothing prevents that person
  from copying it.
- **Operator and host:** whoever has root on the deployment host and holds the key ring
  can read content; the design does not hide content from the operator (file 05,
  T-50, T-64). Who these people are is not known (OQ-11).
- **Storage backend and scanner:** both run on the agency's host and receive file
  bytes; neither is a separate organisation in the design. The backend's
  software provider receives nothing unless telemetry or updates are enabled; this
  was not verified for any candidate (OQ-5).
- **Events and webhooks:** domain events carry identifiers, not names; outbound
  webhooks are P1 and undecided (OQ-20). A webhook destination is a recipient.
- **AI features:** none. File content, names and metadata never enter an AI
  context (A-16).

## 5. Transfers

By design the module sends nothing to a third party: storage is self-hosted on
the agency's host, there is no Cloudflare R2 and no third-party object store
(owner decision 3). That is a **design statement, not a measured fact**: the
physical location of the deployment host, the staging environment's placement (OQ-13) and
any off-host backup or replica (OQ-14, OQ-31) are deployment facts that only the
host operator can state. An off-host replica, a cloud backup, an outbound webhook
or an integrated application's own storage would each be a transfer that this
draft does not clear.

## 6. Redaction, logs and data subject rights

**Redaction.** New key names must be covered by the repo's redaction list
(`src/modules/_shared/redaction.ts`); a name that matches no pattern is not
redacted. The implementing slice must add at least file and folder name, path,
ticket, link secret, presigned URL, wrapped key, scanner detail and share target.
Audit rows carry identifiers and masked values; the audit reason is recorded, not
the content. The reverse proxy must not log link, ticket or presigned query
strings (file 05, T-71).

**Data subject rights.** The repo answers a data subject **per tenant**, and the
subject is the tenant user (ADR-0094); erasure anonymises by default, and
`retain_under_obligation` exists for rows that must not go (ADR-0094, ADR-0108).
For this module that leaves four honest gaps, none solved here:

1. **People named inside documents are not tenant users.** The subject registry
   (`subject-data:registry:check`) covers tenant-user data. A citizen or patient
   named in a file's content cannot be found through it; locating them means
   searching the agency's own files by name within what the requester's role may
   see. The law gives that person the same rights and the agency
   72 hours; it names an officer who does the search (OQ-34).
2. **Erasing file content is not a column anonymisation.** Destroying bytes runs
   through the prune and purge jobs, with their hold checks, and cannot reach
   other versions, derivatives and backups without a stated policy (OQ-34).
3. **Erasure conflicts with record retention and legal hold.** The product must
   say that a held or legally retained file is not erased on request rather than
   pretend otherwise (OQ-3).
4. **File names may be personal data** in the database and its backups, outside the
   content encryption (OQ-30).

Every new table also needs entries in the subject-data registry and coverage gate
in the implementing slice, answering both ADR-0108 questions (may the subject be
handed this; must erasure destroy this).

## 7. Legal answers, and what the agency and the operator still do

The [README](README.md) register holds the answers of OQ-32 to OQ-36 in full.

| Topic                              | Answer                                                                                   | Still needs a person                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------ |
| Is a DPIA required?                | Yes: health data is possible and the scale may be large (UU PDP Pasal 34)                | The agency adopts it before the first file |
| Legal basis                        | Public task or legal duty (Pasal 20(2)(e), (c)); no consent of the people in the files   | The agency names its duty                  |
| Roles (OQ-32)                      | Agency = controller. Operator and host = processor with a written agreement              | Signatures                                 |
| Health data, records (OQ-33, OQ-3) | Specific data; not a store for medical records; JRA decides the period                   | Records officer                            |
| Requests (OQ-34)                   | The agency acts or answers within 72 hours; JRA and holds go before erasure              | The officer who searches                   |
| Officer (OQ-35)                    | Mandatory for a public service (Pasal 53(1)(a))                                          | The name                                   |
| Breach (OQ-35)                     | 72 hours to the people and the authority; public notice if a public service is disrupted | Channel to the authority                   |
| Staff audit (OQ-36)                | Required (PP 71/2019 Pasal 22); not for scoring performance                              | The staff notice                           |
| Location (OQ-14, OQ-31)            | A public body keeps data and backups in Indonesia (PP 71/2019 Pasal 20(2))               | The real locations                         |

## 8. Security measures

The technical controls are in [file 05](05-threat-model.md); this table points at
them and does not repeat them.

| Measure (design intent)                                                  | Where                                |
| ------------------------------------------------------------------------ | ------------------------------------ |
| Tenant isolation, default-deny authorization, object-level checks        | FR-03, FR-25; file 05 T-23           |
| Malware scan before serving, fail-closed                                 | FR-06; file 05 T-01, T-02            |
| Per-document encryption and one-time tickets for the personal-data class | FR-07; file 05 T-14, T-50 to T-55    |
| Public-link limits and class ceiling                                     | FR-12, FR-13; file 05 T-27 to T-31   |
| Machine access limited by service account, CIDR and ceiling              | FR-27 to FR-31; file 05 T-35 to T-40 |
| Audit without secrets or names; redaction                                | FR-10, NFR-12; file 05 T-71, T-72    |
| Storage and staging separation; backup and restore proof                 | NFR-07, NFR-08; file 05 T-58 to T-63 |

## 9. Risk register

Likelihood is a draft judgement without evidence, to be revisited at the second
step-3 pass in gate 9.

| Risk                                                                                  | Likelihood (draft) | Impact | Mitigation                                                                                         | Residual                                         |
| ------------------------------------------------------------------------------------- | ------------------ | ------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Special-category (health) data stored in a lower-class space or by mistake            | medium             | high   | class from the space ceiling, per-agency class mapping, training; cannot be detected automatically | high (OQ-2, OQ-33)                               |
| Disclosure through compromise of the host that holds the key ring, or by its operator | low to medium      | high   | ring custody, isolation, no implicit admin read, audit; server-side encryption cannot remove it    | high (OQ-11, OQ-28)                              |
| Cross-agency or cross-tenant exposure through a sharing or authorization defect       | low                | high   | RLS FORCE, chokepoint, mutation and role-bound tests                                               | low                                              |
| Public link forwarded or leaked                                                       | medium             | medium | expiry, optional password, class ceiling, limit, revoke, never for the personal-data class         | medium (OQ-25)                                   |
| Over-retention (versions, trash, backups hold more than needed)                       | medium             | medium | descriptors per table; 10-version cap; purge job; backup policy                                    | open: backup policy (OQ-14)                      |
| Under-retention: pruning or purging records that law requires                         | low to medium      | high   | JRA code before any purge, approver, record of destruction, legal hold; versions follow the class  | open until built and the agency supplies its JRA |
| Erasure request cannot be honoured for versions, derivatives or backups               | medium             | medium | stated policy (OQ-34), purge path, backup expiry, replay of erasures after a restore               | open until built                                 |
| File names expose personal data in lists, logs, events or backups                     | medium             | medium | names out of logs and events, personal-data classification, encrypted names if decided             | open (OQ-30)                                     |
| Staff access records used for monitoring beyond the audit purpose                     | low                | medium | audit access limited, purpose stated, staff notice, no scoring (OQ-36)                             | low once the notice exists                       |
| Data lost with no recovery (backend failure, lost key ring, purge bug)                | low to medium      | high   | versions and hashes in PostgreSQL, escrowed ring, backup operator, restore proof                   | high (OQ-14)                                     |
| Integrated application over-collects or leaks files it can read                       | medium             | high   | per-credential scope and ceiling, own quota, audit by credential, agency chooses the applications  | open (OQ-19, OQ-22)                              |

## 10. Consultation needed

Not done; the draft names who must be asked. The agency's DPO or responsible
officer and records officer (retention classes, health data, adoption); a lawyer if the
agency wants one (optional); the host operator (isolation,
capacity, backup, who has root); a security reviewer (key custody, scanner);
representative agency users at step 4 (classes, sharing habits). Data subjects
named inside documents cannot be consulted individually; the agency speaks for
them.

## 11. Sign-off

This section stays empty until a human fills it: name of the agency's representative,
date, advice of the officer, decision (approved, approved with conditions, rejected),
conditions. **An empty sign-off is the correct state of this draft.** A
per-deployment addendum for the agency in the style of the payroll gate
(`../dpia-addenda/`) is a separate owner decision and is not made here.
