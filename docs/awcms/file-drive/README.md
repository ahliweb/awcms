🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# File drive — Master Blueprint, PRD, threat model and DPIA drafts (flow steps 1-3)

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
| 13   | Deploy staging                           | Applies (staging exists, see decision 5)                                                   |

## Owner decisions (recorded 2026-12-17)

These came through the standard owner choice dialog. Cite them as "owner
decision 2026-12-17".

1. **Proceed to steps 1-2.** First users are **government agencies** (instansi
   pemerintah), for example the staff of a district health office sharing
   documents internally and with other agencies.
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
5. **Deployment target (added 2026-12-17).** Host **dinkes-prod**, a server
   owned by the Dinkes agency that also runs other services. Production domain
   `sskdata.dinkes.top`; staging domain `sskdata-staging.dinkes.top`. The
   feature therefore **has a staging environment and flow step 13 applies**.
   This pack records the host name and the two domains only; the shape of the
   deployment is open (OQ-12) and the host's capacity and isolation are open
   questions, not facts.

   **Domains and DNS (owner instruction 2026-12-17, reinforces this decision).**
   Production is `https://sskdata.dinkes.top` and staging is
   `https://sskdata-staging.dinkes.top`. DNS status checked 2026-12-17 from a
   server with a public resolver: **neither name has a record yet**. The zone
   `dinkes.top` is on Cloudflare and its apex is proxied. The owner creates the
   records with a per-purpose Cloudflare token; agents do not change DNS. The
   records are a **deploy dependency, not something that exists**. Requirements:
   PRD section 5.9 (NFR-20 to NFR-25), risk R-15, open questions OQ-52 to OQ-55.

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
   links to ADR-0090 and stays an open question (OQ-7). See FR-27 to FR-34 and
   NFR-10 to NFR-13 in the PRD.

8. **Application name: "SSK Data"** (added 2026-12-17). Use it as the product
   name in UI text and document titles (for example "SSK Data — file
   management"). Code identifiers stay `file_drive`. The domain stays
   `sskdata.dinkes.top` and staging `sskdata-staging.dinkes.top`.

9. **Object storage uses the MaxIO instance already running on dinkes-prod**
   (added 2026-12-17). This replaces the research recommendation that MaxIO is
   only for development and CI (decision 3 lists it as a candidate; it is now
   chosen for this deployment). Read-only facts observed 2026-12-17: managed by
   Coolify (project `dinkes-kobar-1`, service `maxio`); image
   `ghcr.io/coollabsio/maxio:latest` (digest `sha256:2e7fc2a32d66...`, probably
   v0.4.2, **not confirmed**); data in a Docker volume on a disk of about 2.7 TB
   (about 2.3 TB free); its own Docker network, **port not published to the
   host**; host with 8 vCPU and 23 GiB RAM. Consequences, in the PRD: pin the
   image (NFR-17), separate buckets and IAM users with minimal policy (NFR-18),
   periodic backup of the data volume and the SSE key (NFR-19), versions and
   trash stay in PostgreSQL (FR-15, FR-26) and MaxIO bucket versioning is **not**
   relied on (its status is reported `Suspended`), and the v0.4.x limits are a
   risk (R-14: single node, no Object Lock, no replication, no notifications).
   New open questions: OQ-48 to OQ-51.

10. **Development repository for SSK Data: `ahliweb/awdata-dkdkobar`** (added
    2026-12-17). The owner created this repository for developing SSK Data (file
    management). The module design documents in `docs/awcms/file-drive/` stay
    the design reference. Status 2026-12-17: the agent account has no access to
    that repository, so its content and shape are **not verified**. This answers
    OQ-12 (deployment shape) **in part**: development happens in a separate
    repository. Its relationship with awcms is **not known and not decided**; the
    options follow the existing family patterns (embed awcms with `git subtree`
    as the `awcms-one` derivatives do, consume the awcms API, or build the module
    and upstream it into awcms). New open questions: OQ-56 to OQ-58.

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
| [06-dpia-draft.md](06-dpia-draft.md)     | 3         | DPIA draft: data and assumptions, purposes, retention, recipients, transfers, rights, risks. Unsigned, no law cited.  |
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

None of these is assumed. Answers are owner, agency or legal decisions.

| ID    | Question                                                                                                                                                                                                                                                                                                                                    | Needs                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| OQ-1  | Which agency (or agencies) pilot first, and which representative users will take part in step 4 validation?                                                                                                                                                                                                                                 | Owner                                 |
| OQ-2  | Which data classes does each agency actually store (which files are personal data, which are internal, which are public)?                                                                                                                                                                                                                   | Agency, privacy review                |
| OQ-3  | Retention and archive (arsip) rules for government records: what applies, for how long, and who may delete. No regulation is cited here until verified at an official source.                                                                                                                                                               | Legal review, records officer         |
| OQ-4  | Maximum file size and total size per upload session.                                                                                                                                                                                                                                                                                        | Owner, capacity baseline              |
| OQ-5  | Which storage backend (Garage, RustFS, Silo, MaxIO or other) and who operates it, including its upgrade and security-patch duty.                                                                                                                                                                                                            | Owner, ADR                            |
| OQ-6  | Which antivirus engine, its signature-update path and its memory budget on the host.                                                                                                                                                                                                                                                        | Owner, security review                |
| OQ-7  | Sharing across tenants or agencies: allowed at all? If yes, what is the consent and audit model, and who is the controller of a shared file?                                                                                                                                                                                                | Owner, counsel                        |
| OQ-8  | Office-document editing in the browser (WOPI): wanted, and which editor?                                                                                                                                                                                                                                                                    | Owner                                 |
| OQ-9  | Storage quota per agency and per user, and what happens at the limit.                                                                                                                                                                                                                                                                       | Owner, agency                         |
| OQ-10 | Capacity of **dinkes-prod**: disk and memory available for self-hosted object storage and the malware scanner.                                                                                                                                                                                                                              | Host operator, measurement            |
| OQ-11 | Isolation from the other services on the same host: storage, credentials and network (private bucket credentials must not be reachable from other services).                                                                                                                                                                                | Host operator, security review        |
| OQ-12 | Deployment shape: an awcms instance that includes the `file_drive` module, or a derived product repository. Owner decision at a later step. Answered in part by decision 10 (separate repository; relationship open, OQ-56).                                                                                                                | Owner                                 |
| OQ-13 | Are staging (`sskdata-staging.dinkes.top`) and production (`sskdata.dinkes.top`) on the same host, and what does that mean for data separation (separate buckets, credentials, databases, no production data in staging)?                                                                                                                   | Host operator, owner                  |
| OQ-14 | Who operates backup and replication of object storage and of the database, and what restore proof is required before go-live?                                                                                                                                                                                                               | Owner, host operator                  |
| OQ-15 | Does the limit of 10 versions apply equally to every file type and data class, or do some need more or fewer?                                                                                                                                                                                                                               | Owner, records officer                |
| OQ-16 | Can the limit be configured per agency (and within what bounds)?                                                                                                                                                                                                                                                                            | Owner                                 |
| OQ-17 | Is an age limit for versions needed in addition to the count limit?                                                                                                                                                                                                                                                                         | Owner, legal review                   |
| OQ-18 | Which application integrates first? (No application is named or assumed.)                                                                                                                                                                                                                                                                   | Owner                                 |
| OQ-19 | Does an application act as itself (service account) or on behalf of a user (delegation or token exchange)? Delegation on behalf of a user has no ADR yet.                                                                                                                                                                                   | Owner, ADR                            |
| OQ-20 | Do outbound webhooks enter the first slice or stay P1?                                                                                                                                                                                                                                                                                      | Owner                                 |
| OQ-21 | Quota and rate limit per application or service account: values and who sets them.                                                                                                                                                                                                                                                          | Owner, capacity baseline              |
| OQ-22 | Naming format of permission scopes for machines, and the proposed list of `file_drive` actions a machine may write (ADR-0092). **Revised step 3 (F-1):** also, whether a new ADR widens the machine ceilings so that a machine may be issued download tickets and may share (FR-28); until it exists those actions are refused to machines. | Owner, security review, ADR           |
| OQ-23 | Transport of bearer secrets: NFR-11 and FR-12 say secrets never appear in a URL, but a presigned GET carries its signature in the query. Which carrier do presigned URLs, one-time tickets and public-link secrets use (for example a fragment exchanged by POST, a header, or app-proxied transfer for every class)?                       | Owner, security review, step 7        |
| OQ-24 | Does the browser reach the storage endpoint directly (public exposure of the S3 endpoint on `dinkes-prod`), and are file bytes served from a separate origin so session cookies are never in scope?                                                                                                                                         | Host operator, owner, security review |
| OQ-25 | Does a public link pin one version or follow the head, and does a new version or a reclassification need re-approval before the link serves it?                                                                                                                                                                                             | Owner                                 |
| OQ-26 | Is a delay wanted between tombstone and byte destruction of a pruned or purged version (protects against version flooding and mistakes), and how long?                                                                                                                                                                                      | Owner, records officer                |
| OQ-27 | Re-scan policy: are stored files re-scanned when signatures update, and what happens to a file found infected after it was served or shared?                                                                                                                                                                                                | Owner, security review                |
| OQ-28 | Key custody: where the key ring lives on a self-hosted host, who holds it, how it is escrowed apart from data backups, and whether an external KMS or HSM is wanted.                                                                                                                                                                        | Owner, host operator, security review |
| OQ-29 | May administrators (space, agency, platform operator) read content, or only usage and audit with a break-glass path? Does a personal-data-class download need step-up authentication?                                                                                                                                                       | Owner, security review                |
| OQ-30 | Are file and folder names personal data to be protected by class (for example encrypted for the personal-data class)?                                                                                                                                                                                                                       | Owner, privacy review                 |
| OQ-31 | Will any backup or replica of objects or database leave `dinkes-prod` (an off-host copy is a transfer), and which organisation operates it?                                                                                                                                                                                                 | Owner, host operator                  |
| OQ-32 | Legal basis per purpose and the roles of the agency, the operator, the host owner and any storage-backend vendor, with the processing agreements; controller of a file shared across agencies.                                                                                                                                              | Counsel, agency                       |
| OQ-33 | Which rules apply to health data and to government records stored in the drive; to be identified at an official source (for example the JDIH portal), not cited until verified.                                                                                                                                                             | Counsel, records officer              |
| OQ-34 | Data subject requests: who receives them, how a person named inside a document is found, and how erasure meets retention, trash, versions, derivatives and backups.                                                                                                                                                                         | Counsel, agency, owner                |
| OQ-35 | Is a formal DPIA required for this deployment, who signs it, who is the DPO or responsible officer, and what is the breach notification route and deadline?                                                                                                                                                                                 | Counsel, agency                       |
| OQ-36 | Staff privacy: is auditing which staff opened which file acceptable, under which rules, and who may read those records?                                                                                                                                                                                                                     | Counsel, agency                       |
| OQ-37 | Values for the controls added in step 3: per-file version creation rate (FR-40), session life and open-session cap (FR-35), the unusual download volume threshold (FR-37).                                                                                                                                                                  | Owner, capacity baseline              |
| OQ-38 | May a user empty the trash or purge one item early (FR-17 allows purge only by job)? See [02](02-ux-flows.md) section 11.                                                                                                                                                                                                                   | Owner, records officer                |
| OQ-39 | Default when an uploaded name already exists: new version, keep both, or ask each time?                                                                                                                                                                                                                                                     | Owner, step 4 validation              |
| OQ-40 | Who chooses the data class of an upload: inherited ceiling, uploader, or the stricter of both?                                                                                                                                                                                                                                              | Owner, privacy review                 |
| OQ-41 | Channel and audience of scan failure, quarantine, quota and pruning notices (in-app or e-mail through the outbox).                                                                                                                                                                                                                          | Owner                                 |
| OQ-42 | May a viewer see who else has access, and how far may the people and group picker search?                                                                                                                                                                                                                                                   | Owner, privacy review                 |
| OQ-43 | Are multi-select actions and folder download as an archive in the first slice?                                                                                                                                                                                                                                                              | Owner, step 4 validation              |
| OQ-44 | Who may read the reason of a legal hold?                                                                                                                                                                                                                                                                                                    | Records officer, counsel              |
| OQ-45 | Who approves the consent text of the validation sessions, and how long may raw notes or recordings be kept?                                                                                                                                                                                                                                 | Owner, agency, counsel                |
| OQ-46 | What does a link recipient see before the password step (agency name, file name, size)?                                                                                                                                                                                                                                                     | Owner, privacy review                 |
| OQ-47 | Do design system rules 8 and 9 (mandatory reason, step-up) apply unchanged to file actions such as trash, revoke and sharing?                                                                                                                                                                                                               | Owner, security review                |
| OQ-48 | Who else already uses the MaxIO instance on dinkes-prod (applications, owners, buckets), so that credentials and capacity are not shared by accident?                                                                                                                                                                                       | Host operator, owner                  |
| OQ-49 | Exact MaxIO version running (the digest is known, the version is not confirmed) and the plan to move to a tagged 1.0.                                                                                                                                                                                                                       | Host operator, owner                  |
| OQ-50 | Does the browser reach the MaxIO endpoint for presigned upload (FR-42, OQ-24)? Today the port is not published, so the path would be through the application or a dedicated domain.                                                                                                                                                         | Host operator, owner, security review |
| OQ-51 | Where does the off-host backup of the MaxIO data volume and the SSE key live, and who operates it (see OQ-14, OQ-31)?                                                                                                                                                                                                                       | Owner, host operator                  |
| OQ-52 | Are the two names proxied by Cloudflare or DNS-only? (Proxying brings the request body limit of NFR-25; DNS-only does not.)                                                                                                                                                                                                                 | Owner, host operator                  |
| OQ-53 | Who creates the DNS records and the certificates, and with which per-purpose token?                                                                                                                                                                                                                                                         | Owner                                 |
| OQ-54 | Does staging need restricted access (for example Cloudflare Access or an allowlist of agency addresses)?                                                                                                                                                                                                                                    | Owner, security review                |
| OQ-55 | Which Cloudflare plan is the `dinkes.top` zone on? The plan sets the request body limit (NFR-25) and is not known.                                                                                                                                                                                                                          | Owner                                 |
| OQ-56 | What is the relationship between `awdata-dkdkobar` and awcms: embedded awcms by `git subtree` (as the `awcms-one` derivatives), a consumer of the awcms API, or a module upstreamed into awcms? Not decided.                                                                                                                                | Owner, ADR                            |
| OQ-57 | Is the `file_drive` module developed in awcms and then pulled into `awdata-dkdkobar`, or developed directly in that repository?                                                                                                                                                                                                             | Owner, ADR                            |
| OQ-58 | Where do the step 5 to 8 documents (ERD, RBAC and RLS matrix, OpenAPI and AsyncAPI) live: in awcms next to this design pack, or in `awdata-dkdkobar`?                                                                                                                                                                                       | Owner                                 |

## Follow-ups returned by decisions 8 and 9 (threat model not edited here)

The threat model ([05](05-threat-model.md), on another branch) was written
before decision 9 and is **not changed by this pack**. These threats need a
re-review against the actual MaxIO deployment (single node, young release,
shared host, internal Docker network, no published port) when file 05 is next
revised: T-58 (a co-tenant reaches buckets or credentials, now also any other
user of the same MaxIO), T-59 (exposed endpoint; the port is not published
today, which changes the premise), T-60 (staging and production separation,
parent-domain cookies under `dinkes.top`), T-61 (disk and memory on the shared
host), T-62 (immature backend), T-63 (backups and replicas), T-50 to T-52 (key
ring and wrapped keys, if SSE is used), T-19 and T-56 (storage-side encryption
is assumed, not verified).

## What is NOT done and must not be claimed

- No user interview or usability test has been run: every user need in the PRD
  is an assumption (`A-n`).
- No storage backend, scanner or key-wrapping design has been chosen or tested.
- The threat model and DPIA are drafts: nothing in them was measured, penetration tested, signed or reviewed by counsel, a DPO or a security reviewer; no law, article or retention period is cited (OQ-3, OQ-32 to OQ-35).
- No capacity, performance or availability number has been measured.
- Gate 9, the admission ADR, staging deployment, UAT, gate 15 and production
  are owner actions that this folder does not perform or imply.
