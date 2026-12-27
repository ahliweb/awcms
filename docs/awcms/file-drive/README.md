🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# File drive — Master Blueprint, PRD, threat model, DPIA and UX flow drafts (flow steps 1-4)

> **Status: A DESIGN DRAFT, not a description of code.** There is no
> `file_drive` module, no `awcms_file_drive_*` table, no migration, no
> permission, no endpoint, no OpenAPI or AsyncAPI entry, no storage adapter and
> no scanner integration in this repo as of this document. The source of truth
> for what exists remains `src/modules/index.ts`, `sql/`, `openapi/`,
> `asyncapi/` and `bun run check`; if this folder disagrees with the code,
> **the code is right**.
>
> **Accepted is not permission to build.** [ADR-0017](../../adr/0017-document-infrastructure-module-admission.md)
> is Accepted but **not implemented**. The admission ADR for `file_drive` is
> **to be drafted** (ADR-0012, ADR-0055); nothing in this folder is that ADR,
> accepts it, or passes **gate 9**. Gate 9 and gate 15 stay separate owner
> actions.

## Scope of this folder

This folder is the **generic design of the `file_drive` module**. It holds no
environment, host, domain, network, credential or infrastructure detail of any
deployment. Each organization that deploys the module keeps its environment,
infrastructure, DPIA instance and deployment threat review in its own private
documentation. Where an ID below says "moved", the content lives there and the
ID is kept so references stay stable.

Flow: [`../alur-pengembangan.md`](../alur-pengembangan.md) (v2, ADR-0156).
This folder is the **step 1 (Master Blueprint), step 2 (PRD) and step 3 (threat
model and DPIA draft)** for a self-hosted, Google-Drive-like file management
module named `file_drive`. File numbers follow the billing pack: 05 and 06 exist,
while 02 to 04 (UX flows, ERD and data dictionary, API and events) come at flow
steps 4 to 8.

## Purpose

Give tenants (first users: government agencies) a place to keep, organise,
version and share files inside AWCMS, on storage the operator or the agency
runs, without handing the files to a third-party cloud. The design is cut so
that the first slice is small and every later feature (sync clients, office
editing, content search) is additive.

## Flow position

| Step | Artifact                                 | Status                                                                                     |
| ---- | ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1    | Master Blueprint (this README)           | **Draft (this PR)**                                                                        |
| 2    | PRD ([01-prd.md](01-prd.md))             | **Draft (this PR)**, needs user evidence; **revised step 3 (findings F-1 to F-6)**         |
| 3    | Threat model and privacy analysis (DPIA) | **Draft in review** ([05](05-threat-model.md), [06](06-dpia-draft.md)), unsigned           |
| 4    | UX/UI visualisation and validated flows  | **Flows drafted** ([02](02-ux-flows.md)); prototype validation **pending**, no session yet |
| 5    | ERD and data dictionary                  | Not started                                                                                |
| 6    | RBAC + ABAC + RLS matrix                 | Not started                                                                                |
| 7    | Domain and verification algorithm spec   | Not started                                                                                |
| 8    | API contract (OpenAPI + AsyncAPI) + mock | Not started                                                                                |
| 9    | Cross-spec review / Definition of Ready  | **Not passed**, owner decision                                                             |
| 13   | Deploy staging                           | Applies to a deployment that has a staging environment (decision 5)                        |

## Owner decisions (recorded 2026-12-17)

These came through the standard owner choice dialog. Cite them as "owner
decision 2026-12-17".

1. **Proceed to steps 1-2.** First users are **government agencies** (instansi
   pemerintah), for example the staff of a government office sharing documents
   internally and with other agencies.
2. **Placement.** A **new module `file_drive`**. It uses ADR-0017
   `document_infrastructure` (Accepted, not yet implemented) as the foundation
   for versions and classification. `media_library` stays for public content
   images. An admission ADR in this repo is required later (ADR-0012,
   ADR-0055); it is "to be drafted" and is not part of this PR.
3. **Storage is self-hosted only (no Cloudflare R2).** An S3-compatible backend
   run on the agency's or our own servers. Candidates to evaluate later (not
   chosen): Garage (AGPL-3.0, multi-node, no object versioning), RustFS
   (Apache-2.0, 1.0.7), Silo (AGPL-3.0, a MinIO fork), MaxIO (Apache-2.0,
   v0.4.2, single-node only; development and CI until a tagged 1.0 with
   replication). Versions and trash therefore live in **PostgreSQL with
   immutable object keys**, independent of the backend. This is in tension with
   the existing `media_library` constraint `storage_driver = 'cloudflare_r2'`
   (`sql/041`) and means a **storage-driver abstraction** is a prerequisite.
4. **Encryption is server-side, per data class.** Personal-data class files
   (S3 in the internal data-classification standard) get per-document
   encryption with a wrapped data key, a malware scan before serving with
   **fail-closed**, one-time short-lived download tickets served by the app, a
   private bucket with separate credentials, and scheduled DB-to-object
   reconciliation. Other classes use storage-side encryption, direct presigned
   multipart upload, and scan-after-upload with `pending_scan` fail-closed. It
   is **not** end-to-end: E2E would make scanning, previews and content search
   impossible.
5. **Environments (generalized 2026-12-17).** Every deployment has a
   production and a staging environment, fully separated (PRD section 5.9,
   NFR-20 to NFR-25), and flow step 13 applies to a deployment that has staging.
   Host names, domains, DNS state and other infrastructure facts of a deployment
   are kept in the deploying organization's private documentation, not in this
   folder.

6. **Version history keeps the last 10 versions per file** (added 2026-12-17).
   Every re-upload or replacement creates an append-only version (ADR-0017
   basis); at most 10 versions per file (the active one plus nine earlier). The
   11th version prunes the oldest automatically, with a tombstone, an audit
   event and byte destruction by a job; legal hold (ADR-0037) blocks pruning;
   restoring an older version creates a new version; quota counts every stored
   version. See FR-15, FR-16, FR-19, FR-26 in the PRD.

7. **Direct users and other applications through one API** (added
   2026-12-17). `file_drive` serves people (web UI for agency staff) and other
   applications (machine to machine) through the same API-first surface and a
   single module-owned OpenAPI fragment (ADR-0007); machine access builds on
   ADR-0049 and ADR-0092, file events go through the outbox and AsyncAPI, and
   outbound webhooks follow ADR-0169. Native clients later use ADR-0171 (not in
   the first slice, but the API must not block them). Agency-to-agency sharing
   links to ADR-0090 and is not in the first slice (OQ-7). See FR-27 to FR-34 and
   NFR-10 to NFR-13 in the PRD.

8. **Product name (generalized 2026-12-17).** The module identifier is
   `file_drive`. The product name shown in UI text and document titles is
   chosen per deployment; this folder uses the placeholder "<application name>"
   in sample copy (for example "<application name> — file management").

9. **Self-hosted S3-compatible object storage; the backend is chosen per
   deployment** (generalized 2026-12-17). Decision 3 lists the candidates
   (Garage, RustFS, Silo, MaxIO); the choice and its operation are evaluated
   per deployment and recorded in that deployment's private documentation.
   Generic consequences, in the PRD: pin the storage image or version
   (NFR-17), separate buckets and IAM users with a minimal policy (NFR-18),
   periodic backup of the data volume and of any server-side-encryption key
   (NFR-19), versions and trash stay in PostgreSQL (FR-15, FR-26) and backend
   bucket versioning is **not** relied on, and the limits of a young
   single-node backend are a risk (R-14).

10. **Moved to the deployment's private documentation** (owner decision
    2026-12-17). The development repository of a deployment and its
    relationship with awcms are deployment-specific. This folder stays the
    generic module design reference. The ID is kept so references do not
    dangle; OQ-56 to OQ-58 and the deployment part of OQ-12 moved with it.

## Related ADRs

| ADR                                                                                                                                                                              | Why it matters here                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [0003](../../adr/0003-postgresql-rls-multi-tenant.md)                                                                                                                            | Tenant RLS (`withTenant`, FORCE RLS) for every file table                     |
| [0004](../../adr/0004-rbac-abac-default-deny.md)                                                                                                                                 | RBAC + ABAC default deny; sharing must go through the chokepoint              |
| [0006](../../adr/0006-offline-first-sync-outbox.md)                                                                                                                              | Outbox pattern; providers (storage, scanner) are called outside a transaction |
| [0012](../../adr/0012-module-admission-and-trusted-registry-boundary.md)                                                                                                         | Module admission process for `file_drive`                                     |
| [0017](../../adr/0017-document-infrastructure-module-admission.md)                                                                                                               | Versions and classification foundation (not implemented)                      |
| [0036](../../adr/0036-media-library-module-admission-ownership-inversion.md)                                                                                                     | `media_library` ownership; public images stay there                           |
| [0037](../../adr/0037-data-lifecycle-module-admission.md)                                                                                                                        | Retention, legal hold                                                         |
| [0055](../../adr/0055-development-confined-to-awcms-and-awcms-astro.md)                                                                                                          | New capability is built here, with its own admission ADR                      |
| [0137](../../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.md)                                                                                                    | Field encryption and keyed hashing precedent                                  |
| [0186](../../adr/0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.md)               | Private objects, separate download permission, bounded presigned GET          |
| [0193](../../adr/0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.md)                             | Per-principal rate limits for write and heavy routes                          |
| [0007](../../adr/0007-openapi-asyncapi-contracts.md)                                                                                                                             | One OpenAPI fragment per module; AsyncAPI channels                            |
| [0049](../../adr/0049-machine-credentials-and-session-introspection.md)                                                                                                          | Machine credentials bound to a service account                                |
| [0090](../../adr/0090-delegated-access-prints-a-real-tenant-user.md)                                                                                                             | Delegated access as a real tenant user (cross-agency sharing, open)           |
| [0092](../../adr/0092-machine-credentials-may-write.md)                                                                                                                          | Machine writes are an intersection of action lists                            |
| [0129](../../adr/0129-idempotency-key-is-a-shared-openapi-parameter-component.md), [0145](../../adr/0145-idempotency-keys-are-scoped-per-actor-and-the-request-hash-is-keyed.md) | `Idempotency-Key` for writes, scoped per actor                                |
| [0169](../../adr/0169-integration-hub-admission-is-unimplemented-and-the-provider-boundary-already-lives-in-domain-owned-ports-and-outboxes.md)                                  | Outbound delivery is a domain-owned outbox, not an integration hub            |
| [0171](../../adr/0171-native-clients-authenticate-with-authorization-code-pkce-app-links-rotating-refresh-tokens-and-dpop-bound-device-sessions.md)                              | Native clients (later): OAuth PKCE                                            |

Also reused (no new decision needed): ADR-0033 (ABAC decision log), ADR-0077
(domain-event outbox), ADR-0094 (data subject per tenant), ADR-0129
(`Idempotency-Key`), `recordAuditEvent`, the job runner.

## What exists today (internal research 2026-12-17)

- No file module. `media_library` is images only: four raster MIME types, a
  2 MiB cap, presigned PUT to R2 then a finalize step with magic-byte sniffing
  and SHA-256 verification; a private class exists through ADR-0186 with a
  bounded presigned GET under `media_library.media.download`.
- Missing for a drive: folder tree, sharing ACL, versions, multipart or
  resumable upload, quotas, server-side previews, non-image MIME types, file
  search, WebDAV, a storage-driver abstraction, per-file encryption, malware
  scan and one-time tickets.
- Reusable: tenant RLS, `authorizeInTransaction()` with the ABAC decision log,
  `recordAuditEvent`, the domain-event outbox, jobs, idempotency, per-principal
  rate limits, data lifecycle with legal hold, field encryption.
- Reference products were studied for ideas, not adoption (Internxt;
  Nextcloud, Seafile, oCIS, Pydio). Ideas kept: separate metadata from objects,
  presigned multipart start-parts-finish with server verification, tus
  resumable upload, spaces, WOPI for later office editing. Ideas avoided:
  account keys derived from a mnemonic, unauthenticated AES-CTR, share secrets
  in a URL path, plaintext file names while claiming zero knowledge.

## Document map

| File                                     | Flow step | Contents                                                                                                              |
| ---------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| [01-prd.md](01-prd.md)                   | 1, 2      | Problem, evidence status, users and jobs, goals, non-goals, requirements, risks, slice plan.                          |
| [05-threat-model.md](05-threat-model.md) | 3         | STRIDE threat model: 72 threats in eight areas, mitigations mapped to FR and NFR, residual risk, tests, PRD findings. |
| [06-dpia-draft.md](06-dpia-draft.md)     | 3         | DPIA draft: data and assumptions, purposes, retention, recipients, transfers, rights, risks. Unsigned.                |
| [02-ux-flows.md](02-ux-flows.md)         | 4         | UX flows, screen inventory (FD-xx, FP-01), states, copy guidelines, prototype validation plan (no session yet).       |

Files 03 and 04 (ERD and data dictionary, API and events) and the
remaining artifacts of steps 5 to 8 do not exist yet (see the checklist below).

## Artifact checklist for steps 3-8

| Artifact                                                      | Step  | Status                                                                 |
| ------------------------------------------------------------- | ----- | ---------------------------------------------------------------------- |
| Threat model (uploads, sharing links, tickets, scanner, keys) | 3     | **Draft in review** ([05](05-threat-model.md)), unsigned               |
| DPIA draft (personal data in files, retention, sharing)       | 3     | **Draft in review** ([06](06-dpia-draft.md)), unsigned                 |
| UX flows and validated prototype                              | 4     | **Flows drafted** ([02](02-ux-flows.md)); prototype validation pending |
| ERD and data dictionary (`awcms_file_drive_*`)                | 5     | Not started                                                            |
| Permission, ABAC and RLS matrix (`file_drive.*`)              | 6     | Not started                                                            |
| Domain spec (state machines, scan, ticket, reconcile)         | 7     | Not started                                                            |
| API (OpenAPI) and events (AsyncAPI) plus mock                 | 8     | Not started                                                            |
| Admission ADR for `file_drive`                                | pre-9 | To be drafted                                                          |
| Storage-driver abstraction ADR                                | pre-9 | To be drafted                                                          |

## Open questions register (needs human confirmation)

None of these is assumed. The legal questions (OQ-3, OQ-7, OQ-15, OQ-17, OQ-32 to
OQ-36, OQ-44, OQ-45) got an answer on 27 December 2026. **That is the project's reading
of the law, not legal advice**; articles and quotes are in
[`legal-basis-and-retention.md`](../legal-basis-and-retention.md), section 5.5. "Decided"
means that the owner chose it; nothing of it is built.

| ID    | Question                                                                                                                                                                                                                                                                                                                                    | Needs                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| OQ-1  | Which agency (or agencies) pilot first, and which representative users will take part in step 4 validation?                                                                                                                                                                                                                                 | Owner                                           |
| OQ-2  | Which data classes does each agency actually store (which files are personal data, which are internal, which are public)?                                                                                                                                                                                                                   | Agency, privacy review                          |
| OQ-3  | Retention and archive (arsip) rules for government records. **Answered:** the period comes from the agency's own retention schedule (JRA, UU 43/2009 Pasal 48), never from the product. Automatic purge stays off until the class has a JRA code; each purge needs an approver and a record of destruction.                                 | Agency: its JRA and the approver                |
| OQ-4  | Maximum file size and total size per upload session.                                                                                                                                                                                                                                                                                        | Owner, capacity baseline                        |
| OQ-5  | Which storage backend (Garage, RustFS, Silo, MaxIO or other) and who operates it, including its upgrade and security-patch duty.                                                                                                                                                                                                            | Owner, ADR                                      |
| OQ-6  | Which antivirus engine, its signature-update path and its memory budget on the host.                                                                                                                                                                                                                                                        | Owner, security review                          |
| OQ-7  | Sharing across tenants or agencies. **Decided:** not in the first slice. A later slice needs a recorded legal basis and an agreement per pair of agencies; the receiver becomes controller of its copy.                                                                                                                                     | None for the first slice                        |
| OQ-8  | Office-document editing in the browser (WOPI): wanted, and which editor?                                                                                                                                                                                                                                                                    | Owner                                           |
| OQ-9  | Storage quota per agency and per user, and what happens at the limit.                                                                                                                                                                                                                                                                       | Owner, agency                                   |
| OQ-10 | Capacity of the deployment host: disk and memory available for self-hosted object storage and the malware scanner. Measured per deployment (OQ-59).                                                                                                                                                                                         | Deployment operator, measurement                |
| OQ-11 | Isolation from the other services on the same host: storage, credentials and network (private bucket credentials must not be reachable from other services). Verified per deployment (OQ-59).                                                                                                                                               | Deployment operator, security review            |
| OQ-12 | Deployment shape: an awcms instance that includes the `file_drive` module, or a derived product repository. Decided per deployment (OQ-59).                                                                                                                                                                                                 | Owner                                           |
| OQ-13 | Are staging and production on the same host, and what does that mean for data separation (separate buckets, credentials, databases, no production data in staging)?                                                                                                                                                                         | Deployment operator, owner                      |
| OQ-14 | Who operates backup and replication of object storage and of the database, and what restore proof is required before go-live?                                                                                                                                                                                                               | Owner, deployment operator                      |
| OQ-15 | Does the limit of 10 versions apply equally to every file type and data class, or do some need more or fewer? **Decided:** the limit applies to drafts and ordinary files; versions of a record follow the JRA class of the record.                                                                                                         | Records officer: which files are records        |
| OQ-16 | Can the limit be configured per agency (and within what bounds)?                                                                                                                                                                                                                                                                            | Owner                                           |
| OQ-17 | Is an age limit for versions needed in addition to the count limit? **Decided:** yes for drafts, with an age that the tenant sets.                                                                                                                                                                                                          | Tenant: the age                                 |
| OQ-18 | Which application integrates first? (No application is named or assumed.)                                                                                                                                                                                                                                                                   | Owner                                           |
| OQ-19 | Does an application act as itself (service account) or on behalf of a user (delegation or token exchange)? Delegation on behalf of a user has no ADR yet.                                                                                                                                                                                   | Owner, ADR                                      |
| OQ-20 | Do outbound webhooks enter the first slice or stay P1?                                                                                                                                                                                                                                                                                      | Owner                                           |
| OQ-21 | Quota and rate limit per application or service account: values and who sets them.                                                                                                                                                                                                                                                          | Owner, capacity baseline                        |
| OQ-22 | Naming format of permission scopes for machines, and the proposed list of `file_drive` actions a machine may write (ADR-0092). **Revised step 3 (F-1):** also, whether a new ADR widens the machine ceilings so that a machine may be issued download tickets and may share (FR-28); until it exists those actions are refused to machines. | Owner, security review, ADR                     |
| OQ-23 | Transport of bearer secrets: NFR-11 and FR-12 say secrets never appear in a URL, but a presigned GET carries its signature in the query. Which carrier do presigned URLs, one-time tickets and public-link secrets use (for example a fragment exchanged by POST, a header, or app-proxied transfer for every class)?                       | Owner, security review, step 7                  |
| OQ-24 | Does the browser reach the storage endpoint directly (public exposure of the S3 endpoint), and are file bytes served from a separate origin so session cookies are never in scope?                                                                                                                                                          | Host operator, owner, security review           |
| OQ-25 | Does a public link pin one version or follow the head, and does a new version or a reclassification need re-approval before the link serves it?                                                                                                                                                                                             | Owner                                           |
| OQ-26 | Is a delay wanted between tombstone and byte destruction of a pruned or purged version (protects against version flooding and mistakes), and how long?                                                                                                                                                                                      | Owner, records officer                          |
| OQ-27 | Re-scan policy: are stored files re-scanned when signatures update, and what happens to a file found infected after it was served or shared?                                                                                                                                                                                                | Owner, security review                          |
| OQ-28 | Key custody: where the key ring lives on a self-hosted host, who holds it, how it is escrowed apart from data backups, and whether an external KMS or HSM is wanted.                                                                                                                                                                        | Owner, host operator, security review           |
| OQ-29 | May administrators (space, agency, platform operator) read content, or only usage and audit with a break-glass path? Does a personal-data-class download need step-up authentication?                                                                                                                                                       | Owner, security review                          |
| OQ-30 | Are file and folder names personal data to be protected by class (for example encrypted for the personal-data class)?                                                                                                                                                                                                                       | Owner, privacy review                           |
| OQ-31 | Will any backup or replica of objects or database leave the deployment host (an off-host copy is a transfer), and which organisation operates it?                                                                                                                                                                                           | Owner, host operator                            |
| OQ-32 | Legal basis and roles. **Answered:** public task or legal duty (UU PDP Pasal 20(2)(e), (c)); the agency is the controller; whoever runs the application or the host for it is a processor with a written agreement; a vendor without access has no role (inference).                                                                        | Agency and operator: sign the agreement         |
| OQ-33 | Rules for health data and government records. **Answered:** health data is specific data. The drive is **not** a store for medical records; a copy of one is kept 25 years after the last visit (Permenkes 24/2022 Pasal 39). A public body stores its data in Indonesia. Records: OQ-3.                                                    | Records officer: the classes                    |
| OQ-34 | Data subject requests. **Answered:** the agency acts on a request or answers it within 72 hours. An authorized officer searches by name; the right also covers data inside documents. Erasure gives way to the JRA and a legal hold, with the reason told to the person.                                                                    | Agency: the officer                             |
| OQ-35 | DPIA, officer, breach. **Answered:** a DPIA is required and the agency adopts it. An officer (PPDP) is mandatory when the drive serves a public service. Breach notice within 72 hours, and a public notice if a public service is disrupted.                                                                                               | Agency: adoption, name of the officer           |
| OQ-36 | Auditing which staff opened which file. **Answered:** required (PP 71/2019 Pasal 22). Tell the staff, limit the readers, and do not reuse the records to score performance without a new assessment.                                                                                                                                        | Agency: the staff notice                        |
| OQ-37 | Values for the controls added in step 3: per-file version creation rate (FR-40), session life and open-session cap (FR-35), the unusual download volume threshold (FR-37).                                                                                                                                                                  | Owner, capacity baseline                        |
| OQ-38 | May a user empty the trash or purge one item early (FR-17 allows purge only by job)? See [02](02-ux-flows.md) section 11.                                                                                                                                                                                                                   | Owner, records officer                          |
| OQ-39 | Default when an uploaded name already exists: new version, keep both, or ask each time?                                                                                                                                                                                                                                                     | Owner, step 4 validation                        |
| OQ-40 | Who chooses the data class of an upload: inherited ceiling, uploader, or the stricter of both?                                                                                                                                                                                                                                              | Owner, privacy review                           |
| OQ-41 | Channel and audience of scan failure, quarantine, quota and pruning notices (in-app or e-mail through the outbox).                                                                                                                                                                                                                          | Owner                                           |
| OQ-42 | May a viewer see who else has access, and how far may the people and group picker search?                                                                                                                                                                                                                                                   | Owner, privacy review                           |
| OQ-43 | Are multi-select actions and folder download as an archive in the first slice?                                                                                                                                                                                                                                                              | Owner, step 4 validation                        |
| OQ-44 | Who may read the reason of a legal hold? **Decided:** the owner of the hold, the records officer and the auditor. Everybody else sees only "held".                                                                                                                                                                                          | None                                            |
| OQ-45 | Validation sessions. **Decided:** written consent, no recording, notes without names, raw notes erased within 30 days after the report.                                                                                                                                                                                                     | The controller of the session approves the text |
| OQ-46 | What does a link recipient see before the password step (agency name, file name, size)?                                                                                                                                                                                                                                                     | Owner, privacy review                           |
| OQ-47 | Do design system rules 8 and 9 (mandatory reason, step-up) apply unchanged to file actions such as trash, revoke and sharing?                                                                                                                                                                                                               | Owner, security review                          |
| OQ-48 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-49 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-50 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-51 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-52 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-53 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-54 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-55 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-56 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-57 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-58 | Moved to the deployment's private documentation (see OQ-59).                                                                                                                                                                                                                                                                                | --                                              |
| OQ-59 | Deployment-specific questions (hosts, domains, DNS, capacity, isolation, backups, the storage instance, the development repository and its relationship with awcms) are tracked in the deploying organization's private repository.                                                                                                         | Deploying organization                          |

## Threat-model follow-ups

Threats T-19, T-50 to T-52, T-56 and T-58 to T-63 are written generically in
[05](05-threat-model.md). Each deployment reviews them against its actual
storage backend, host and environments in its own private documentation.

## What is NOT done and must not be claimed

- No user interview or usability test has been run: every user need in the PRD
  is an assumption (`A-n`).
- No storage backend, scanner or key-wrapping design has been chosen or tested.
- The threat model and DPIA are drafts: nothing in them was measured, penetration tested, signed, or reviewed by a lawyer, a DPO or a security reviewer. The legal answers are the project's own reading.
- No capacity, performance or availability number has been measured.
- Gate 9, the admission ADR, staging deployment, UAT, gate 15 and production
  are owner actions that this folder does not perform or imply.
