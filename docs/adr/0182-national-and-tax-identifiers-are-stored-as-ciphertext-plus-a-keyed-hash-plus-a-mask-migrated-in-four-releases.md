🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.id.md)

# ADR-0182 — National and tax identifiers are stored as ciphertext plus a keyed hash plus a mask, migrated in four releases

- **Status:** Accepted
- **Date:** 2026-12-06
- **Decision maker:** ahliweb (owner). The **direction** was decided by the owner on 2026-12-06 and recorded on Issue #1704: store NIK/NPWP as AES-GCM ciphertext from a key ring, a keyed hash (lookup and uniqueness) and a masked form (display), following the two-ring `crm_leads` pattern; the original value stays recoverable for the data-subject export (ADR-0094) and for legitimate display. The proposals under that direction (scope of types, columns, rings, phases, the backfill role) were **accepted by the owner on 2026-12-07** (Owner decisions section; recorded on Issue #1704). No code and no migration in this change.
- **Amends:** [ADR-0179](0179-stored-contact-identifier-hashes-use-a-keyed-hash-ring-where-the-table-holds-no-raw-value.md) §1 for rows 1 and 2 of its inventory (the two tables it left on an unkeyed hash "until the raw column is encrypted"). This is that decision.
- **Related:** Issue [#1704](https://github.com/ahliweb/awcms/issues/1704), Issue #1663 (ADR-0179), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.md) §2-§4 (ring format, rotation, audited reveal), [ADR-0128](0128-generic-procurement-supplier-receiving-transfer-module-admission.md) (the supplier-identifier design this replaces), [ADR-0133](0133-generic-delivery-capability-whatsapp-promotion.md) §5.6 (keyed recipient ring), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (export and erasure), [ADR-0108](0108-what-an-export-withholds-and-what-an-erasure-destroys-are-different-questions.md) (`anonymizedColumns`), [ADR-0123](0123-backup-encryption-manifest-authentication.md) (backup artefacts).

## Context

Two tables hold a national identifier (NIK) or a tax identifier (NPWP) as plaintext, next to an **unkeyed** SHA-256 of the same value. AGENTS.md classes NIK/NPWP as sensitive. A NIK is 16 digits with a guessable structure (region code, birth date, serial) and an NPWP is 15 or 16 digits, so the unkeyed hash is a brute-force oracle on its own, and the plaintext beside it makes the hash decorative. Anyone who can read the table, a replica or a backup reads the identifiers. This is hardening of data at rest: the tables are tenant-scoped under `FORCE` RLS and ABAC, and nothing here is exploitable through the API.

### Inventory (origin/main at `bfa1443d`, verified, not assumed)

Method: `git grep -niE "\bnik\b|\bnpwp\b|national_id|tax_id|nationalId|taxId|business_id"` over `sql`, `src`, `scripts`, `openapi`, `asyncapi`, `tests`, then each hit read. Word boundaries matter: a bare `nik` matches `unik` in four unrelated migrations.

**Tables and columns that store a NIK or NPWP: exactly two.**

_Columns:_ # — Table — Columns holding the value — Which types are protected — Unique rule — RLS and roles

- **1**
  - Table: `awcms_profile_identifiers` (`sql/003`)
  - Columns holding the value: `normalized_value text NOT NULL` (plaintext, **all** types), `value_hash text NOT NULL` (unkeyed SHA-256 hex), `masked_value text NOT NULL` (last four characters). `identifier_type` is `national_id` (NIK) or `tax_id` (NPWP) for the sensitive rows; the same table also holds `email`, `phone`, `whatsapp`, `external_code`, `other`
  - Which types are protected: `national_id`, `tax_id`. The other types need plaintext (WhatsApp enqueue reads it)
  - Unique rule: partial unique `(tenant_id, identifier_type, value_hash) WHERE deleted_at IS NULL`
  - RLS and roles: `FORCE` since `sql/017`; `awcms_app` only (no worker grant, no lifecycle count grant); `value_hash` is on the security-readiness credential-like list, so a worker may never read it
- **2**
  - Table: `awcms_procurement_supplier_identifiers` (`sql/174`)
  - Columns holding the value: `normalized_value text NOT NULL` (plaintext), `value_hash text NOT NULL` (unkeyed), `masked_value text NOT NULL`, `classification` (`sensitive` forced by `CHECK` for `tax_id` and `business_id`). Types: `tax_id` (NPWP), `business_id`, `payment_ref`, `contact_ref`, `other`
  - Which types are protected: `tax_id`, `business_id` at minimum (all five types, Owner decision 1)
  - Unique rule: `UNIQUE (tenant_id, supplier_id, identifier_type, value_hash)`; insert is `ON CONFLICT DO NOTHING`
  - RLS and roles: `FORCE`; `awcms_app`; the lifecycle count role reads `tenant_id, created_at` only (`sql/303`)

Checked and **not** holding a NIK or NPWP: the HR tables (`sql/176` states in its header that no NIK, NPWP, name or contact column exists, owner decision O6); `omes-control` `billing-profile.schema.json` has a `tax_id` field but it is a contract schema with synthetic fixtures and no table; `awcms_partners`, tenant selection and delegated-access migrations (the only hits were `unik`). Free-text columns (`display_name`, `legal_name`, `external_code`, `other`) can contain a NIK if a person types one; that is a residual, not an inventory item (see Risks).

**Every reader and writer of the value, per table.**

Table 1, `awcms_profile_identifiers`:

| Access                                               | Where                                                                                                                                                                                                                                                                                             | What it touches                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Write (the only writer)                              | `addIdentifierToProfile` (`profile-identity/application/identifier-directory.ts`), `POST /api/v1/profiles/{id}/identifiers`, guard `profile_identity.profiles.create`; duplicate maps to `409` via the `23505` savepoint path                                                                     | writes `normalized_value`, `value_hash`, `masked_value`; returns the masked form; audit carries `identifierType` only |
| Lookup by value                                      | `resolveProfileByIdentifier`, `GET /api/v1/profiles/resolve?type=&value=`                                                                                                                                                                                                                         | computes `hashIdentifierValue` and reads `profile_id` by `value_hash`; never reads `normalized_value`                 |
| Dedupe                                               | the partial unique index above                                                                                                                                                                                                                                                                    | `value_hash`                                                                                                          |
| **Reads of `normalized_value` for a protected type** | **none in application code.** There is no list, read or reveal endpoint for profile identifiers                                                                                                                                                                                                   | the clear NIK/NPWP is write-only today                                                                                |
| Reads of `normalized_value` for other types          | `whatsapp-delivery/application/whatsapp-enqueue.ts` (types `whatsapp`, `phone` only)                                                                                                                                                                                                              | stays plaintext by design                                                                                             |
| Subject export and erasure (ADR-0094, ADR-0108)      | descriptor `profile_identity.profile_identifiers`: `exportable`, `erasure: anonymize`, `redactedColumns [normalized_value, value_hash]`, `anonymizedColumns [normalized_value, value_hash, masked_value]`; the executor selects every column **not** in `redactedColumns` and has no decrypt step | today the export carries **no clear value at all**                                                                    |
| Lifecycle and readiness                              | `data-lifecycle-table-coverage-check.ts` (listed), tenant-scoped FK ledger, `security-readiness.ts` credential-like list (`value_hash`)                                                                                                                                                           | declarations that must follow any column change                                                                       |

Table 2, `awcms_procurement_supplier_identifiers`:

| Access          | Where                                                                                                                                                                     | What it touches                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Write           | `addIdentifier` (`procurement-supplier-directory.ts`), `POST /api/v1/procurement/suppliers/{id}/identifiers`; `prepareIdentifier` computes value, hash, mask              | `INSERT … ON CONFLICT (tenant_id, supplier_id, identifier_type, value_hash) DO NOTHING`; a duplicate is the **same acknowledgement** and is not audited |
| Remove          | `removeIdentifier`, `DELETE …/identifiers/{identifierId}`                                                                                                                 | hard `DELETE` (audited)                                                                                                                                 |
| List            | `listIdentifiers`, `GET …/identifiers` and `/admin/procurement`                                                                                                           | masked form only                                                                                                                                        |
| **Reveal**      | `revealIdentifier`, `POST …/identifiers/{identifierId}/reveal`, HIGH-RISK action, `no-store`, audit at `warning` recording that a disclosure happened and never the value | **the only reader of `normalized_value`** (all types)                                                                                                   |
| Subject export  | descriptor `exportable: false`, `erasure: retain_under_obligation`, `redactedColumns [normalized_value, value_hash, masked_value]`                                        | nothing leaves; the identifiers belong to the supplier                                                                                                  |
| Lifecycle count | `awcms_procurement_lifecycle_count` role, `SELECT (tenant_id, created_at)`                                                                                                | does not see the value                                                                                                                                  |

**Copies elsewhere, checked.** Audit rows and logs: the audit writer and logger redact the keys `nik` and `npwp` (`_shared/redaction.ts`) and the two writers above put only the type in the attributes. Domain events: no producer carries an identifier value, but the envelope validator **does not reject NIK/NPWP-shaped data** (its own comment says ordinary PII is not rejected), so the absence rests on convention. Sync replication masks `nik`/`npwp` keys. Backups and replicas: plaintext until the backup artefacts that contain it expire (ADR-0123); nothing in this ADR can reach them. No other module reads or copies either table.

## Decision

### 1. Which types are protected

- **`awcms_profile_identifiers`:** `national_id` and `tax_id`. `email`, `phone`, `whatsapp` stay as they are (ADR-0179 covers delivery recipients; WhatsApp enqueue needs the plaintext phone). `external_code` and `other` stay plaintext, with the residual risk named below.
- **`awcms_procurement_supplier_identifiers`:** `tax_id` and `business_id` (the types the schema already forces to `sensitive`) **plus** `payment_ref` and `contact_ref` and `other`, i.e. **every type**, so the table has one storage shape and `reveal` one read path, instead of a type-conditional column. This goes beyond the owner's NIK/NPWP wording; the owner accepted it (Owner decision 1).

### 2. Storage shape: three columns per value, no plaintext, no unkeyed hash

For a protected row, after the migration completes:

| Column                                  | Content                                                                                                                                                                                                                                                       | Purpose                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `value_encrypted`                       | `encryptField` envelope (AES-256-GCM, `v2:<keyId>:<iv>:<tag>:<ciphertext>`, key id inside the value) of the **normalized value exactly as stored today**                                                                                                      | the only recoverable copy; read by subject export, reveal, rekey |
| `value_hash_keyed`                      | `keyedHashPrimary` = `keyId:HMAC-SHA256(key, purpose, tenantId, value)`; `CHECK (~ '^[a-z0-9]{1,8}:[0-9a-f]{64}$')` as `crm_leads` does                                                                                                                       | equality lookup and uniqueness only                              |
| `masked_value` (exists)                 | unchanged: last four characters, nothing for a value that short                                                                                                                                                                                               | the only form any list or normal read returns                    |
| `normalized_value`, legacy `value_hash` | **NULL** for protected rows; both relax from `NOT NULL`. Table 2: `normalized_value` is dropped outright (every type protected); `value_hash` stays as the keyed column's old name only if renaming is cheaper than adding a column, an implementation choice | gone, which is the point                                         |

- **Binding.** The ciphertext's authenticated data is the `FieldContext` `{ purpose, tenantId, rowId }` with `purpose = "profile_identity.identifier.<type>"` (table 1) or `"procurement.supplier_identifier.<type>"` (table 2). A ciphertext copied to another row, tenant or type fails to authenticate. The row id is generated in the application before the insert, so it is known at encryption time (ADR-0137).
- **Hash domain.** `HashDomain { purpose, tenantId }` with the same purpose strings, so the same NIK in two tenants, or as `national_id` and `tax_id`, gives unrelated hashes.
- **Uniqueness moves, it is not lost.** New partial unique indexes on the keyed column carry the same predicates as today: `(tenant_id, identifier_type, value_hash_keyed) WHERE deleted_at IS NULL AND value_hash_keyed IS NOT NULL`, and `(tenant_id, supplier_id, identifier_type, value_hash_keyed)`. The old unique indexes stay until the contract phase and, because NULL is never equal, stop constraining protected rows automatically once their legacy hash is nulled.
- **Normalization does not change in this ADR.** `national_id`/`tax_id` are only trimmed today. Stripping dots and dashes from an NPWP would make two rows that are distinct today collide during backfill. Stricter normalization is a separate decision with its own collision report.
- **Erasure** (`anonymizedColumns`) overwrites `value_encrypted`, `value_hash_keyed`, `masked_value` and any remaining plaintext. The executor gives a row its own sentinel under a unique index; the sentinel must satisfy the new format `CHECK`, or the `CHECK` must admit an explicit erased state (the `erased_at` pattern of `awcms_crm_lead_contact_points`). Choosing between the two is an implementation detail the slice must test.

### 3. Key management: two rings per dataset, never one

Following `crm_leads` (`crm-leads-config.ts`) and ADR-0137 §3, per dataset an **encryption ring** and a **hash ring** that share no key, enforced at runtime and by `config:validate`:

| Dataset            | Encryption ring                          | Hash ring                          |
| ------------------ | ---------------------------------------- | ---------------------------------- |
| `profile_identity` | `PROFILE_IDENTIFIER_ENCRYPTION_KEYS`     | `PROFILE_IDENTIFIER_HASH_KEYS`     |
| `procurement`      | `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS` | `PROCUREMENT_IDENTIFIER_HASH_KEYS` |

Format `keyId:base64` pairs, comma separated, **first writes, all read**, each exactly 32 random bytes (`parseKeyRing` with `STRICT_KEY_RING_OPTIONS`), `secret: true` in `scripts/validate-env.ts`, no default, no plaintext fallback, placeholders refused. Separate rings per dataset keep one leaked key to one dataset (the reason every existing ring is separate); they also mean a deployment that never stores a NIK in procurement need not hold the procurement rings.

- **Required only when needed.** `profile_identity` is a foundation module and offline/LAN installs must not be forced to carry secrets for data they never store. The rings are required **when a protected-type identifier is written or revealed**. Without them that write is refused (`503 IDENTIFIER_PROTECTION_UNCONFIGURED`, uniform, no data in the body) and the module reports the gap in `security:readiness`. Email, phone and WhatsApp identifiers are unaffected. There is **no plaintext fallback**.
- **Who holds them.** `awcms_app` only. `awcms_worker` and the generic job allow-list stay key-free (`scripts/jobs-env-allowlist.ts` is not widened). The backfill and rekey jobs run as a dedicated role (section 8).
- **Rotation.** (1) generate `k2`, put it first in both rings, deploy: new writes use `k2`, old rows still read under `k1` (a lookup computes one candidate per ring key, `keyedHashCandidates`); (2) the **rekey job** decrypts each protected row and re-encrypts and re-hashes it under the active keys, writing `value_encrypted`, `value_hash_keyed` together, bounded batches, idempotent, resumable; (3) `k1` is dropped from a ring only when a read-only count over the stored key-id prefix (`split_part(value_hash_keyed, ':', 1)` and `envelopeKeyId(value_encrypted)`) is zero in the database **and** in every retained backup. Unlike ADR-0179's rows without a raw value, **these rows can be rekeyed**, because the ciphertext is recoverable. A key id is never deleted while any row or backup carries it.
- **Not in this decision:** an external KMS or envelope encryption by a data key (rejected below as a later step). The ring resolution stays behind `resolveKeyRing` so a KMS-backed provider can replace the env source without changing the stored format.

### 4. Write path

`addIdentifierToProfile` and `addIdentifier` build, for a protected type: the normalized value (unchanged), `value_encrypted`, `value_hash_keyed`, `masked_value`; for an unprotected type nothing changes. The duplicate rules are unchanged: profile table `409`, supplier table the same acknowledgement without audit. Response bodies, audit attributes, logs and events carry the type and the mask at most, never the value, the ciphertext or the hash. A guard test asserts those keys never appear in an audit or log capture of these two writers.

### 5. Read and search path

- **Lookup by value** (`resolveProfileByIdentifier`, the supplier duplicate probe): compute `keyedHashCandidates(value, domain, ring)` (always one per ring key, so timing does not show which key wrote the row) and match `value_hash_keyed IN (candidates)`. During the transition the same function also computes the legacy SHA-256 and matches `value_hash` for rows not yet protected (section 6). **Equality only.** No prefix, suffix or partial search; a search by the last four digits would use the stored mask or is not offered. The impact on today's features is none: today's lookup is already exact-equality on a hash.
- **Reveal** (procurement, unchanged contract: HIGH-RISK, `no-store`, `warning` audit recording that a disclosure happened): decrypts `value_encrypted` with the row's `FieldContext`. A decryption failure answers a uniform error and writes an audit row; it never falls back to a plaintext column. The same pattern is **not added** to profiles in this change (no reveal exists there); adding one is a separate decision with its own permission, step-up and audit (ADR-0137 §4 is the template).

### 6. Subject export and erasure (ADR-0094)

The owner decision says the original value stays recoverable for the data-subject export. Today the executor can only drop columns (`redactedColumns`); it cannot decrypt, and `crm_leads` contact points are exported **masked-and-ciphertext-redacted**, so no precedent exists. Proposal:

- `value_encrypted`, `value_hash_keyed` and `masked_value` are declared in `redactedColumns` like every existing sensitive column: the generic export never decrypts.
- A new optional descriptor field, an **export projection** owned by the module (a registry-checked function from the stored row and the rings to the subject-facing values), runs only inside the existing export authority, which ADR-0094 §3 already separates from every other permission and audits as a disclosure. It is a MINOR bump of the module contract, with a registry gate (`subject-data:registry:check`) that refuses a descriptor naming a projection that does not exist, and a test that the projection's output for a protected type is the clear value while the **raw table read** still returns none.
- **Table 1 only.** Supplier identifiers stay `exportable: false` (they belong to the supplier organisation).
- The owner chose the clear value (Owner decision 2); the mechanism makes it a descriptor choice.
- Erasure: `anonymizedColumns` as in section 2.

### 7. Masking everywhere else

The mask (`masked_value`) is the only display form in lists, `POST` responses, admin screens and exports of other tables. The clear value is reachable by exactly two paths: the audited procurement reveal and the subject-export projection. No log, audit row, event payload, error body, query-budget fixture or support export carries the value, the ciphertext or either hash. Two guards are added: a test that a captured audit/log stream from both writers contains no 13-to-16-digit run from the test NIK/NPWP, and a domain-event envelope check refusing a NIK/NPWP-shaped payload (the envelope's present silence on ordinary PII is the gap named in the inventory).

### 8. Migration: four releases, expand, dual-write, backfill, switch, contract

Each phase is its own PR, its own migration number from the range assigned at implementation time, and each is reversible until the last.

_Columns:_ Release — Change — Reads — Writes — Exit gate

- **N**
  - Change: **Expand.** Migration adds nullable `value_encrypted` and `value_hash_keyed` with their format `CHECK`s, the new partial unique indexes (`WHERE value_hash_keyed IS NOT NULL`), the dedicated role and its column grants. Code adds the rings, validators, readiness declarations. Existing rows untouched.
  - Reads: plaintext (unchanged)
  - Writes: **dual-write** for protected types: plaintext and legacy hash as before, plus ciphertext and keyed hash. The insert path checks **both** hash forms before inserting, under a per-tenant advisory lock, because the old unique index cannot see a keyed duplicate and the new one cannot see a legacy duplicate
  - Exit gate: new rows carry ciphertext and keyed hash (test); readiness counts rows still without them
- **N+1**
  - Change: **Backfill.** The job `profile-identity:identifiers:protect` and `procurement:identifiers:protect` (dry-run by default, `--commit` writes) encrypts and keyed-hashes every protected row that lacks them, **verifying a decrypt round trip and the hash recomputation before it records the row as done**, one tenant at a time, bounded keyset batches, a failing row never stops the others, a count above the batch size is tested. It does **not** null plaintext yet.
  - Reads: plaintext
  - Writes: dual-write
  - Exit gate: `security:readiness` reports **zero protected rows without ciphertext** in every environment
- **N+2**
  - Change: **Switch reads.** Lookup, dedupe and reveal read the ciphertext and keyed hash; legacy-hash matching is removed; plaintext writing stops (writes still fill the old `NOT NULL` columns with a fixed non-secret marker until the contract, or the columns are relaxed in this release, an implementation choice). A rollback switch is **not** offered: it would be a plaintext fallback.
  - Reads: ciphertext / keyed hash
  - Writes: ciphertext + keyed hash only
  - Exit gate: one full release cycle with the switch live and no `IDENTIFIER_DECRYPT_FAILED` audit rows
- **N+3**
  - Change: **Contract.** The job scrubs `normalized_value` and legacy `value_hash` of every protected row (a **job under the dedicated role**, not DML in a migration: a migration doing DML meets `FORCE` RLS and can pass in an empty CI database and fail in production); then a migration adds the `CHECK`s that make plaintext unrepresentable and drops the old unique indexes: profile `(identifier_type IN ('national_id','tax_id')) = (normalized_value IS NULL AND value_hash IS NULL AND value_encrypted IS NOT NULL AND value_hash_keyed IS NOT NULL)`; table 2 drops `normalized_value` and the legacy hash.
  - Reads: ciphertext / keyed hash
  - Writes: ciphertext + keyed hash only
  - Exit gate: the **database** refuses a new plaintext NIK/NPWP (test below)

The acceptance item "a test that fails if a new NIK/NPWP is stored as plaintext" has two honest forms: from release N+2 a behavioural test on both writers, and from N+3 a database-level test that an `INSERT` of a protected row with a plaintext column is rejected **as the application role**.

**What the migration cannot reach.** Plaintext already in backup artefacts, WAL archives and replicas stays there until those expire or are rotated (ADR-0123). The ADR does not claim retroactive erasure; the runbook must state the backup window and the owner decides whether to shorten it.

### 9. The backfill and rekey jobs run as a dedicated role

A job that reads plaintext and holds ring keys is "a job that decrypts credentials" under the programme's audit rules, so it does **not** run as `awcms_app` and does **not** inherit `DATABASE_URL`/`WORKER_DATABASE_URL`:

- a dedicated login role (name indicative: `awcms_identifier_protect`) with column-level `SELECT` of the identifying columns and `UPDATE` of **only** the protection columns (and, in N+3 only, the plaintext scrub), plus `RESTRICTIVE` policies on read **and** write so the role cannot widen its own view by an UPDATE;
- a "dedicated-role job" class in `scripts/jobs-env-allowlist.ts` (the `telegram-engagement:dispatch` and `awcms_social_dispatch` pattern), a `current_user` check at start, and the jobs withheld from the generic runner;
- a trigger that limits **values**, not only columns: the role may set a protection column once from NULL, may set `normalized_value`/legacy `value_hash` to NULL only when the keyed copy exists and the key id is in the ring, and may never write a non-NULL plaintext (a grant says which columns, not which values);
- a `security:readiness` pin on the role and policies that matches the canonical expression exactly (`pg_get_expr`, normalised) **plus** a behavioural probe in a rolled-back transaction; a substring pin is not accepted;
- the same role later serves the rekey job.

### 10. Test plan (what must redden when a control is broken)

| Mutation (temporary)                                                          | Must redden                                                                              |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| writer stores plaintext for a protected type (N+2 on)                         | behavioural writer tests, both tables                                                    |
| drop a `CHECK` of N+3                                                         | the database-level insert-rejection test, as `awcms_app`                                 |
| lookup hashes with the wrong purpose or tenant                                | cross-tenant and cross-type "unrelated hash" test                                        |
| ciphertext moved to another row, tenant or type                               | AAD failure test                                                                         |
| duplicate check consults only one hash form during N/N+1                      | duplicate-in-transition test (legacy row, then keyed insert of the same NIK)             |
| rekey leaves a row on `k1`                                                    | prefix-count test and the rekey idempotence test                                         |
| ring pair shares a key / ring missing                                         | validator and runtime refusal; the uniform `503`, nothing stored                         |
| backfill batch without ordering or filtering in SQL                           | a run over more rows than the batch must finish and a failing row must not stop the rest |
| the dedicated role writes a plaintext value or widens its view by UPDATE      | login-as-the-role abuse tests (not `SET ROLE` from a superuser)                          |
| export projection missing or returns the clear value for a non-protected type | subject-export test and the registry gate                                                |
| log or audit capture contains the test NIK/NPWP                               | the redaction test                                                                       |

Plus: a query-budget test that lookup stays one statement regardless of ring size, an independent security review (this touches `profile-identity`, a sensitive module), and the shared lifecycle/readiness declarations updated in the same migration.

## Rejected options

**A. Keep the plaintext and only key the hash.** The owner already chose against it, and ADR-0179 recorded why a keyed hash beside the raw value protects nothing.

**B. Hash only (keyed) plus mask, no ciphertext.** Smallest change and no recoverable secret. Rejected by the owner's requirement that the value stay recoverable for the subject export and legitimate display, and it would remove the procurement reveal that exists today.

**C. Deterministic or searchable encryption (the ciphertext is the index).** Equality over ciphertext without a separate hash. Rejected: the same value gives the same ciphertext, so frequency and equality leak to anyone with the table, nonce reuse is a standing risk, and it ties lookup to the encryption key so a single leaked key also defeats the index. Two rings is the repo's existing answer.

**D. One shared ring for both tables, or reuse of the `crm_leads`/ADR-0179 rings.** One leaked key would expose three datasets, and ADR-0137 §3 forbids a hash key that is also an encryption key. Per-dataset ring pairs are one more environment variable each and bound the blast radius.

**E. Tokenisation with a vault table or an external service.** Adds a second store and a dependency every install must run, including offline/LAN, for a data class where the application never needs the clear value outside two audited paths.

**F. External KMS or per-row data keys now.** The better long-term shape (cheap rotation without a re-encrypt) but a new dependency and an operational model offline installs cannot satisfy. Kept as a later step behind `resolveKeyRing`, with the stored format already carrying a key id.

**G. Encrypt every identifier type in `awcms_profile_identifiers`.** Would force secrets onto every install, break WhatsApp enqueue (which reads the plaintext phone) and widen scope to data the owner did not name. Email and phone recipients are ADR-0179's subject.

**H. Do the plaintext scrub in a migration.** DML under `FORCE` RLS is the trap this repository already fell into (green in an empty CI database, failing on real data). The scrub is a job under the dedicated role, gated by readiness.

**I. Offer a rollback switch back to plaintext after N+2.** It is a fail-open knob that reintroduces the exposure the ADR removes. Rollback before N+3 is "redeploy N+1", because the plaintext is still there.

## Consequences

- Positive: NIK/NPWP are no longer readable from a table, replica or new backup; the offline guessing oracle on the hash is gone; uniqueness and lookup keep working; reveal and subject export keep access to the original value through two audited paths.
- Cost: four secrets to provision (two per dataset), two jobs and one dedicated role to operate, two migrations plus a contract migration, a MINOR bump of the module contract for the export projection, and a four-release path.
- Negative: a deployment without the rings cannot store a NIK/NPWP until it provisions them (intended, uniform `503`); old plaintext survives in retained backups; supplier `payment_ref`/`contact_ref` protection (if accepted) widens the work.

## Risks

- **Dedupe hole in the transition.** Between N and N+2 a legacy hash and a keyed hash for one value do not collide on either index. The mitigation (check both forms under an advisory lock) is part of the exit gate of N and has its own mutation test.
- **Backfill finding duplicates.** Normalization is unchanged precisely so the backfill creates no new collision; a collision that appears anyway is a data defect the job reports and skips, never resolves silently.
- **Free-text leakage.** A NIK typed into `external_code`, `other`, or a name field stays plaintext. A shape check refusing a NIK- or NPWP-shaped value outside the protected types is a follow-up validation the owner accepted (Owner decision 3); it changes accepted input.
- **Key loss is data loss.** Losing every key that wrote a row makes its ciphertext unrecoverable (the hash too). The runbook must say that the rings are backed up with the same discipline as `BACKUP_ENCRYPTION_KEY_FILE`, separately from the database.
- **Plaintext in backups** outlives the migration by the retention window.
- **Decrypt cost on a hot path.** The only readers of the clear value are reveal and the subject export, both rare; lookup uses the hash and never decrypts.

## Owner decisions (2026-12-07)

The owner answered the five open questions on 2026-12-07 (recorded in Issue #1704) and chose:

1. **Procurement scope**: protect all five supplier identifier types, under one shape and one reveal path.
2. **Subject export content**: the data-subject export carries the **clear** NIK/NPWP, through an export projection owned by the module, with a MINOR bump of the module contract.
3. **Free-text guard**: a follow-up validation refuses NIK- or NPWP-shaped values in `external_code` and `other`, which changes the accepted input.
4. **Reveal for profiles**: kept out of this slice; no reader exists.
5. **Release cadence**: four separate releases; the gates are data-dependent.
