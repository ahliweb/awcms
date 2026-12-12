🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `procurement`

Generic **suppliers, receiving, supplier returns, requisitions and location
transfers** over the inventory ledger (Issue #888,
[ADR-0128](../../../docs/adr/0128-generic-procurement-supplier-receiving-transfer-module-admission.md)).
The full design pack (PRD-lite, state machine, ERD, permissions/RLS matrix,
ledger contract, reconciliation, rollback) is
[`docs/awcms/procurement.md`](../../../docs/awcms/procurement.md); this file is
the map of the code.

## The one rule

Procurement owns **documents**, never **stock**. Finalising a document posts
movements through `InventoryLedgerPort` (all lines or none, one savepoint) and
reversing posts compensating ones; there is no write to any `awcms_inventory_*`
table in this module. The state machine
(draft → submitted → finalised | cancelled, finalised → reversed) is a database
trigger, so a finalised document is immutable and nothing is ever deleted.

## Layout

| Path                                            | What it is                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `module.ts`                                     | Descriptor: 17 permissions, 2 events, 2 reporting projections, `dataLifecycle` + `subjectData` for 8 tables |
| `domain/procurement-types.ts`                   | Modes, statuses, the server-owned ledger source types — pure                                                |
| `domain/procurement-validation.ts`              | Strict request validators (exact decimals, no client-asserted state or totals) — pure                       |
| `domain/procurement-identifier.ts`              | Identifier normalisation and classification — pure                                                          |
| `domain/procurement-permissions.ts`             | Literal guard objects passed to `authorizeInTransaction`                                                    |
| `domain/procurement-events.ts`                  | Event type/version constants                                                                                |
| `application/procurement-posting.ts`            | Finalise and reverse: the only code that moves stock (through the port)                                     |
| `application/procurement-document-directory.ts` | Document CRUD, submit, cancel, approval threshold, optional `workflow_approval`                             |
| `application/procurement-supplier-directory.ts` | Suppliers, labels, identifiers, the audited reveal                                                          |
| `application/procurement-reporting.ts`          | Live reports and the document/ledger reconciliation                                                         |
| `application/procurement-route-support.ts`      | Idempotency, body validation and error mapping shared by the routes                                         |
| `src/pages/api/v1/procurement/**`               | 16 thin route files; each authorizes through `defineTenantRoute`                                            |

Status is `active`: `/admin/procurement` (Issue #905) is the admin screen ADR-0021
criterion 1 required, and it landed with its `navigation` entry (gated by
`procurement.documents.read`). It covers suppliers (masked identifiers, audited
reveal), documents of every mode with submit/finalise/cancel/reverse, the approval
threshold, the reports and the reconciliation. Editing a draft in place
(`documents.update`) is not on the screen: cancel and re-enter.

**Approval threshold:** cost-based; covers `receive` and `supplier_return` only (both require a `unitCost` per line). `requisition` and `transfer` are not cost-gated (mode/quantity gating is a recorded follow-up).

**Accepted precision boundary of the workflow fact (#1994).** The decision that a document needs approval is exact: the database sums `line_total` in `numeric(30,6)` and the code compares it with the threshold as `numeric` in SQL (`procurement-document-directory.ts`, `${total}::numeric >= ${threshold}::numeric`). Only the `totalCost` **fact** handed to the approval workflow is `Number(total)`, a float64, because the workflow condition engine evaluates `gt`, `gte`, `lt` and `lte` only when the fact and the graph literal are both numbers (a string fact makes every ordered comparison `false`). A float64 carries about 15 to 16 significant digits, so a total near 10^15 loses its micro-units (`Number("1000000000000000.000001") === 1e15`), while a total near 9x10^9 still keeps all six decimals. This is an **accepted risk with no behaviour change**: it can only affect routing between tiers inside an approval workflow for totals above roughly 10^9 that also carry fractions; it never decides whether approval is required. The exception to "money never goes through a float" is therefore this one fact. Fixing it means a registered decimal condition resolver and a `totalCost` string (workflow definitions, `facts_schema`, tests, Changeset); do that if a tenant routes on an amount that large. `tests/procurement-validation.test.ts` pins the shape (SQL `numeric` gate, the single `Number(total)` use) so a change is a conscious review point.

## Identifiers at rest (ADR-0182, Issue #1704, release N of 4)

**Every** supplier identifier type (`tax_id`, `business_id`, `payment_ref`, `contact_ref`, `other`) is **protected**, so the table has one storage shape and the audited reveal one read path (owner decision 1; wider than the NIK/NPWP wording the owner first used). Each row carries `value_encrypted` (AES-256-GCM `v2` envelope) and `value_hash_keyed` (`keyId:HMAC-SHA256`) beside the mask.

**Release N is expand + dual-write.** `sql/691` adds the two nullable columns, the format and pairing `CHECK`s and a partial unique index on `(tenant_id, supplier_id, identifier_type, value_hash_keyed)`. A new identifier is written to **both** shapes (the plaintext `normalized_value` and unkeyed `value_hash` as before, plus ciphertext and keyed hash); the list shows the mask and the reveal **still reads the legacy column** (the read switch is release N+2). No backfill, scrub or dropped column here: rows from before this release are protected by the backfill of release N+1.

- **Two rings, never one**, separate from `profile_identity`'s pair: `PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS` and `PROCUREMENT_IDENTIFIER_HASH_KEYS`, declared in the module's `environment.rules` as secrets, validated by `config:validate` (pair together, 32 bytes each, no key shared within the pair, with the other dataset's pair or with any other ring), web-only (no job receives them in release N). Code: `domain/procurement-identifier-protection.ts`, with the shared helper `src/lib/security/identifier-protection.ts`.
- **Binding.** AAD `{ purpose, tenantId, rowId }` with `purpose = procurement.supplier_identifier.<type>`; the keyed hash is over `{ purpose, tenantId }`. The row id is generated before the insert.
- **No ring, no add, no reveal.** Without both rings the add **and** the reveal answer `503 IDENTIFIER_PROTECTION_UNCONFIGURED`, uniform, decided before the supplier or identifier is read (no existence oracle) and with no plaintext fallback. The reveal's refusal in release N is stricter than strictly needed (it still reads plaintext); it is the posture the read switch needs, and an operator who has not provisioned the rings sees it as soon as release N is deployed (`config:validate` warns in production).
- **Upgrade note (provision the rings BEFORE deploying release N).** Provide **all four** rings (`PROFILE_IDENTIFIER_*` and `PROCUREMENT_IDENTIFIER_*`, see `.env.example`) before this release goes live. A deployment that skips them still starts, but a profile NIK/NPWP write and every supplier-identifier add or reveal answer `503 IDENTIFIER_PROTECTION_UNCONFIGURED` from that moment. `security:readiness` fails (critical, production only) while an active module of the two is missing a ring, a ring is half a pair or unparseable, or the two datasets share a key; `config:validate` warns in production. The shared-key refusal is enforced at runtime too, across the two datasets, not only in the validator.
- **Value length.** A value is capped before it is encrypted: at most 512 UTF-8 bytes for a profile (`MAX_IDENTIFIER_VALUE_BYTES`, `domain/identifier-validation.ts`; a longer one is `400 VALIDATION_ERROR`, never a database error), 200 characters for a supplier identifier (at most 600 bytes). The envelope is about 52 characters plus 4/3 of the bytes and the `CHECK` allows 4096, so the largest accepted value fits with a wide margin.
- **Duplicates across both hash forms**, as an advisory-lock-guarded check (`supplierIdentifierExists`: legacy hash **or** any keyed candidate, one statement) followed by an `INSERT` inside a savepoint that swallows a unique violation (23505) of the legacy or the keyed dedup index and of no other constraint (a primary-key collision surfaces), so a race on either index is the same quiet no-op. A duplicate is still the same uniform `201` acknowledgement with no second row and no audit row.
- **Subject data.** The supplier identifiers stay `exportable: false` and `retain_under_obligation`; both new columns join `redactedColumns`.
- **Never in a log, audit row, event or response**: audit attributes carry the identifier id, type and classification only.

Tests: `tests/identifier-protection.test.ts` and `tests/integration/identifier-protection.integration.test.ts`; the HTTP surface (`procurement-api.integration.test.ts`) runs with the rings installed.
