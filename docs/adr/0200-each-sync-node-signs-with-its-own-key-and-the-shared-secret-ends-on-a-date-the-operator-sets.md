🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0200-each-sync-node-signs-with-its-own-key-and-the-shared-secret-ends-on-a-date-the-operator-sets.id.md)

# ADR-0200 — Each sync node signs with its own key, and the shared secret ends on a date the operator sets

- **Status:** Accepted
- **Date:** 2026-12-27
- **Decision maker:** ahliweb (owner), decided on 2026-12-27 in the standard choice dialog: the recommended option on all six points. The numbers the owner saw are named under "Decisions of the owner". Earlier that day the owner fixed two points: the ADR comes before the code, and existing nodes stay connected during the transition.
- **Related:** [ADR-0006](0006-offline-first-sync-outbox.md) (offline-first and sync HMAC), [ADR-0049](0049-machine-credentials-and-session-introspection.md) (a credential shown once), [ADR-0077](0077-one-outbox-sync-pull-reads-domain-events.md) (what a pull may return), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.md) (the key ring), [ADR-0141](0141-permissions-may-require-an-enrolled-mfa-factor.md) (permissions that need a second factor), [ADR-0177](0177-omes-worker-request-signature-format-is-reconciled-with-the-control-center-envelope.md) (a signature scheme pinned per caller), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.md) §9 (re-encryption under its own role), [ADR-0193](0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.md) (rate limits), [`sync-storage` README](../../src/modules/sync-storage/README.md)

This is hardening. The ADR adds no code, no migration and no setting; the slices at the end build it.

## Context

Read at `baccea925` on 2026-12-27.

- Sync requests are signed with HMAC-SHA256 and one secret per deployment, `AWCMS_SYNC_HMAC_SECRET`. The current signature is v2; v1 is refused unless `SYNC_HMAC_ALLOW_LEGACY=true`. The [`sync-storage` README](../../src/modules/sync-storage/README.md) describes both.
- Five routes use it: `POST /sync/push`, `POST /sync/pull`, `GET /sync/status`, `POST /sync/objects` and `GET /sync/objects/status`.
- A new node starts as `inactive` and an administrator activates it. `PATCH /api/v1/sync/nodes/{id}` turns a single node off from its next request on, and is audited.
- Changing the secret is one step for the whole deployment: the server and all nodes change together.

The goal is that each node has a key of its own, which can be issued, replaced and revoked without touching another node.

This repository contains no node program, and since ADR-0055 no other repository of the family does. Whether nodes run in real deployments today is not known. The transition therefore assumes that they do.

## Decision

### 1. The key: random, one per node, encrypted at rest

The server needs the key itself to check an HMAC. A hash of the key, as used for passwords and machine credentials, cannot do that. Three forms are possible:

|                                  | A. Random key, stored encrypted (chosen)                       | B. Key derived from a master key      | C. Asymmetric (Ed25519)                           |
| -------------------------------- | -------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------- |
| In the database                  | Ciphertext (AES-256-GCM)                                       | A generation number                   | A public key                                      |
| In the server settings           | A key ring                                                     | The master key                        | Nothing                                           |
| Needed to sign as a node         | The database and the ring                                      | The master key alone                  | The private key, which only the node has          |
| Replacing the server-side key    | Re-encrypt the rows; nodes notice nothing                      | Every node needs a new key            | Not applicable                                    |
| Losing the server-side key       | Every node needs a new key                                     | Every node needs a new key            | Not applicable                                    |
| Work on the node for a first key | Replace one configuration value; v2 keeps working              | The same as A                         | New signing code, and a key pair made on the node |
| Extra parts on the server        | Ring, narrow reader function, re-encryption job, one-time view | Master key and a rule for changing it | None of these                                     |

The owner chose **A**. The transition ends only when every node has left the shared secret, and in A the first step for a node is one new configuration value: a node that sends v2 today puts its own key where the shared secret was. The price is a key ring and a re-encryption job.

With **C** the server holds nothing that can sign, but every node needs new software first. With **B** one value stands for all nodes.

The column that names the scheme (section 5) leaves room to add C later.

**Format.** `awcmsn_<32 hex digits of the key id>_<32 random bytes, base64url>`. The whole text is the HMAC key. The prefix makes the value easy to recognise for people and for secret scanners. The key id is not a secret.

**Creation.** `POST /api/v1/sync/nodes/{id}/keys` makes the key on the server with `crypto.randomBytes`. The response carries it once, with `Cache-Control: private, no-store`. No endpoint returns it again. The request takes no `Idempotency-Key`: a stored replay would have to store the key. A repeated request makes another key, up to the limit of two, as for machine credentials. A deployment on a local network without TLS sends the key once in clear text; there the administrator issues it from the server itself.

**New nodes.** An administrator creates a node with `POST /api/v1/sync/nodes` and issues its key. The node starts active on scheme `node-v2` (section 5) and never uses the shared secret. Self-registration keeps working while the shared secret is accepted, with a limit of 50 waiting nodes per tenant, and a node registered that way after this change can be activated only once it has its own key. Nodes that are active today are not affected.

### 2. Where it is stored, and who may read it

Table `awcms_sync_node_keys`, one row per key:

| Column                                                      | Meaning                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`, `tenant_id`, `node_id`                                | The key id is chosen before encrypting. Composite foreign key to `(tenant_id, id)` of the node   |
| `slot`                                                      | 1 or 2, unique per node among keys that are not revoked: at most two live keys                   |
| `ciphertext`, `ring_key_id`                                 | `src/lib/security/field-encryption.ts`, bound to purpose, tenant and key id. `NULL` once revoked |
| `overlap_days`                                              | How long the previous key stays valid (section 4)                                                |
| `created_at`, `created_by`, `first_used_at`, `last_used_at` | `last_used_at` is written at most once an hour                                                   |
| `retire_at`, `revoked_at`, `revoked_by`, `revoke_reason`    | The end of the key                                                                               |

- `ENABLE` and `FORCE` row level security, with the tenant policy in the form of migration rule 15.
- **`awcms_app` cannot `SELECT` `ciphertext`.** It reads the live keys of one node through one `SECURITY DEFINER` function, bound to the tenant of the transaction and to one node code. This is the direction that #2352 takes for channel credentials. The table is new, so the narrow right applies from the first day.
- `awcms_app` may `INSERT` and may `UPDATE` only the columns that record use and end. It has no `DELETE`.
- `awcms_worker` gets nothing on this table.
- A trigger refuses a change of tenant, node, key id or creation, refuses to bring a revoked key back or to move `retire_at` later, and lets `awcms_app` change `ciphertext` only to `NULL`.
- **Limit:** the web process checks signatures, so it can decrypt the keys. Its settings and the ring need the same care as the other key rings.

The ring is `AWCMS_SYNC_NODE_ENCRYPTION_KEYS`, in the format of the other rings: `keyId:base64`, the first key writes, all keys read, 32 random bytes each, no default. It must differ from every other ring. It is given to the web process and to the re-encryption job, to no other job. Without a ring no key is issued and no node key is accepted, and the shared secret works as today.

### 3. The request: which node, which key, what is signed

A new signature version, v3. The headers of v2 stay, and two are added:

| Header                      | v3                                                                          |
| --------------------------- | --------------------------------------------------------------------------- |
| `X-AWCMS-Tenant-ID`         | As today                                                                    |
| `X-AWCMS-Node-ID`           | As today, the node code                                                     |
| `X-AWCMS-Key-ID`            | New: the key id. The server uses that key and tries no other                |
| `X-AWCMS-Timestamp`         | `YYYY-MM-DDTHH:MM:SSZ` only                                                 |
| `X-AWCMS-Nonce`             | New: 16 to 128 characters of `A-Z a-z 0-9 _ . : -`, a fresh one per attempt |
| `X-AWCMS-Signature-Version` | `3`                                                                         |
| `X-AWCMS-Signature`         | HMAC-SHA256 in hex over the lines below                                     |

Nine lines, joined with a line feed, no line feed at the end:

```text
AWCMS-SYNC-V3
<METHOD>
<path>
<tenantId>
<nodeCode>
<keyId>
<timestamp>
<nonce>
<SHA-256 of the received body bytes, lower-case hex>
```

- **Method and path are bound.** The path is the constant of the route, such as `/api/v1/sync/push`, the rule of ADR-0177. A proxy must pass it on unchanged. No sync route reads a query string, so a v3 request with one is refused.
- **The body is hashed as received**, before it is decoded.
- A header value cannot contain a line feed, so the lines cannot shift. The first line separates this use from any other HMAC.

v2 with the node's own key stays possible during the transition (decision 3). It has no key id, so the server tries the live keys of that node, two at most.

**Order of the checks:** switch and header shape, time window, limit on failing sources, then one transaction: read the keys, compare in constant time, store the nonce, check the node status, do the work. An unknown node, a missing key, a revoked key and a wrong signature get the same `401`. The reason goes to the server log. A valid signature of an inactive node keeps its `403`.

Checking a signature needs one indexed read. The limit on failing sources in section 7 bounds it.

### 4. Rotation, revocation and reconnection

**Rotation with overlap.** The administrator issues a second key while the first still works. The overlap starts **when the new key is first used**, not when it is issued. From then on the old key works for `overlap_days`: 7 by default, 0 to 30. A node that is offline for months keeps its old key, because it never used the new one. The screen marks a key that is unused 30 days after it was issued.

**Revocation of one node.** Two actions:

| Action              | Effect                                                                        | Reversible          |
| ------------------- | ----------------------------------------------------------------------------- | ------------------- |
| Deactivate (exists) | The node gets `403` from the next request on; its key stays                   | Yes                 |
| Revoke a key (new)  | The key gets `401` from the next request on; its ciphertext is erased at once | No, issue a new one |

No other node notices either of them. A request that is already running finishes.

**A node that comes back late.** Nothing it holds is lost: it keeps its batches and sends them again with the same `batchId`.

| The node returns with                                              | Answer                                                                                                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| The shared secret, before the end date                             | Accepted                                                                                                  |
| The shared secret, after the end date or after this node has moved | `401 SYNC_NODE_KEY_REQUIRED`, only when the signature is right. The screen shows the attempt (decision 4) |
| Its old key, new key never used                                    | Accepted                                                                                                  |
| A key that is revoked or past its overlap                          | `401`. The administrator issues a new key                                                                 |
| A wrong clock                                                      | `401` as today. The node corrects its clock from the `Date` header of the response and tries again        |

### 5. The transition

**Each node has a scheme**, stored on `awcms_sync_nodes.auth_scheme`:

| Scheme    | Accepted from this node                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `shared`  | The shared secret, or the node's own key. v1 only while `SYNC_HMAC_ALLOW_LEGACY=true`. The value of every existing node |
| `node-v2` | Only the node's own key, with v2 or v3                                                                                  |
| `node-v3` | Only the node's own key, with v3                                                                                        |

- **The switch is per node and goes up by itself.** The first verified request with the own key moves the node to `node-v2` or `node-v3`. From then on the shared secret no longer works for that node code. The change is audited.
- **It never goes down because of a request.** An administrator can set a node back to `shared` while the transition is open, with a reason, audited.
- If two installations use the same node code, the second one stops when the first gets its key. The operator should give each its own code first.

**The end date** is a deployment setting, `AWCMS_SYNC_TRANSITION_UNTIL` (a date, end of day in UTC). After it only `node-v3` is accepted, `SYNC_HMAC_ALLOW_LEGACY` has no effect, and self-registration stops. The operator owns the date. No tenant can change it. Without a date the old schemes stay accepted and readiness warns (decision 2). When the date has passed and the report is empty, the operator removes `AWCMS_SYNC_HMAC_SECRET`. From this change on its absence is no longer an error while a ring is set.

**The report** answers "who is not done yet?": per tenant the active nodes on `shared` and on `node-v2`, each with its last contact. For that, `awcms_sync_nodes` gets `last_contact_at`, written at most once an hour by all five routes, and `old_scheme_refused_at`. The report is a filter on `/admin/sync` for the administrator of a tenant, and `bun run sync:nodes:key-report` over all tenants for the operator. Nodes without contact for 30 days are listed separately, because they decide whether the date is safe.

**Steps for the operator:** set the ring; issue a key per node; replace the secret in the node's configuration; watch the report; update the node programs to v3; set the date; remove the shared secret.

### 6. Replay

v3 stores each nonce in `awcms_sync_node_nonces`, unique per tenant, node and nonce, in the same transaction as the work. If the work rolls back, the nonce does too. A second request with the same nonce gets `401`. A row expires after 30 minutes, more than twice the largest time window, because a timestamp may lie ahead by that much. The existing generic purge removes old rows, as it does for the OMES nonces (`sql/159`).

A retry after a lost answer uses a new nonce and timestamp and the same `batchId`, so idempotency works as today. v2 does not change.

### 7. Limits

- **Failing sources.** The rule of `src/lib/auth/presented-credential.ts`: after 30 failed checks in a minute, further unverified requests from that address are handled one at a time, before they take a connection. Several nodes behind one address do not lock each other out.
- **Per node, after the check.** A budget per tenant and node, `429` with `Retry-After`, the in-process counter when Redis fails. It starts as report-only, because a node that catches up is legitimately fast. The number is set from measured traffic, as ADR-0193 requires.
- **Waiting nodes.** 50 per tenant (section 1).

### 8. Permissions, screen and audit

- New permissions `sync_storage.node_management.create`, `sync_storage.node_keys.create` and `sync_storage.node_keys.revoke` (decision 6). `node_keys.create` declares `requiresMfaEnrolment`, and the route asks for a step-up when the person has a factor. Revoking asks for neither, so it is not slowed down in an incident. The metadata of a key is part of `node_management.read`.
- **Screen.** The node table on `/admin/sync` gains the scheme, the age of the key, the last contact and the report filter. Issuing opens a dialog that shows the key once, with a copy button and a sentence that it cannot be shown again. Revoking names the node and says what stops. Texts in both languages; keyboard and narrow screens are part of the acceptance.
- **Audit.** Node created, key issued, key revoked, overlap started, scheme changed by a request (system actor), scheme set back. The attributes hold the node id, key id and reason, never the key. Single requests are not audited. A failed check is logged with the node code and the reason, at most once an hour per node.

### 9. Retention, backups and checks

- **Keys.** The ciphertext is erased on revocation. The row stays as the record of who had which key and when; there are few. The table is declared bounded by design, and `created_by` and `revoked_by` go to the data-subject registry.
- **Nonces.** The daily purge deletes a row one day after it expires.
- **Backups.** They hold ciphertext, never the ring. The ring needs its own backup; without it every node needs a new key. **A restore brings back keys that were revoked after the backup was made.** The restore runbook therefore gets a step: compare with the audit trail or the operator's record, and revoke again before sync is switched on.
- **Re-encryption.** `bun run sync:node-keys:rekey` moves every live key to the first ring key, under its own database role, counts only (ADR-0182 §9). The nodes notice nothing.

`security:readiness` gains:

| Check                                                                           | Result                             |
| ------------------------------------------------------------------------------- | ---------------------------------- |
| Nodes have own keys and the ring is missing, invalid or shared with another use | Fails                              |
| A live key does not decrypt with the ring                                       | Fails                              |
| Rights, policies, function and trigger of the two tables                        | Pinned; fails on a difference      |
| Active nodes on `shared` or `node-v2`                                           | Warning, with the count per tenant |
| Transition open without a date                                                  | Warning (decision 2)               |
| Date passed and `AWCMS_SYNC_HMAC_SECRET` still set                              | Warning: remove it                 |
| A key older than 365 days                                                       | Warning (decision 5)               |

`config:validate` accepts sync with a ring, with a shared secret, or with both, and refuses it with neither.

### 10. Rollback

The migrations only add. The previous release ignores the new tables and columns.

- **Before a node has its own key:** redeploy the previous release. Nothing else.
- **One node has a problem with its key:** set it back to `shared` and restore the old value on the node, while the transition is open.
- **The whole release goes back after nodes have moved:** the previous release knows only the shared secret, so a moved node is refused until its old value is restored. Keep the shared secret on the server and at hand for each node until the end date.
- **After the end date:** move the date, as long as the shared secret still exists. Once it is removed there is no way back except a new shared secret on every node.
- **`security:readiness` after `sql/1560`:** the previous release does not know the narrowed rights of `awcms_sync_node_keys`, so its check of the runtime role grants fails and names the table. That is expected on a rollback; the running application does not read the table. Do not widen the grants to make the old check pass.

## Consequences

- **Positive:** each node is identified by its own key, which is issued, replaced and revoked for that node alone. v3 binds method, path, key and nonce. The operator sees which nodes still have to move.
- **Negative / trade-off:** a new ring to keep and back up, a re-encryption job, two tables, one database read and one write more per request, and an update of every node program before the end date.
- **Neutral:** the protocol for push, pull, conflicts and objects does not change. No event is added. ADR-0006 stays in force; its "sync HMAC" gets a key per node.

## Alternatives considered

- **Derived keys (B) and asymmetric keys (C)** — see section 1.
- **Store a hash of the key** — the server could not check an HMAC with it. Sending the key itself in each request would allow a hash, but then every request carries the key and the body is no longer protected by it.
- **One secret per tenant** — still one value for several nodes.
- **Mutual TLS** — moves the identity to the proxy, needs a certificate authority, and does not fit deployments where TLS ends at a proxy, or a local network without TLS.
- **Use machine credentials (ADR-0049)** — a bearer value is sent with each request and does not bind the body, and it ends after at most 365 days, which does not fit a node that can be offline.
- **Accept shared and own key side by side without a switch per node** — a node with its own key would gain nothing until the last node has moved.
- **One switch date for all nodes, no transition** — against the decision of the owner of 2026-12-27.
- **Let a request choose the scheme** — a request could then ask for the weaker one. ADR-0177 rejected the same.

## Decisions of the owner

Decided on 2026-12-27. The options that were not chosen are listed with the reason.

1. **Kind of key: a random HMAC key per node, stored encrypted.**
   - Ed25519 key pair: every node program would need new signing code before it could leave the shared secret. It would be the better choice only if no node runs today, which is not known.
   - Key derived from one master key: one value would stand for all nodes, and changing it would mean new keys for all of them.
2. **No end date set yet: the old schemes stay accepted, and `security:readiness` warns.**
   - `config:validate` asks for a date: an upgrade would stop until the operator has chosen one.
   - A date set by the release: a node could be cut off without a decision in that deployment.
3. **Own key with a v2 signature: allowed until the end date.**
   - Allowed without an end: v3 would never be required.
   - Not allowed: no node could leave the shared secret before its program is updated.
4. **A node that returns with an old scheme after the end date: refused with a clear code; an administrator issues a key.**
   - Up to 30 more days for that one node: the shared secret would have to stay configured for it.
5. **Age of a key: no automatic end; the screen and `security:readiness` warn after 365 days.**
   - End after 365 days: a node that is offline on that day would need help on site.
   - Optional end date per key: mixed rules inside one tenant.
6. **Who issues and revokes: new, separate permissions; issuing needs an enrolled second factor.** Owner roles of existing tenants get them with `identity-access:permissions:backfill`.
   - `node_management.update`: everyone who may rename a node could also issue a key.
   - Only the platform operator: every tenant would depend on the operator, also for a revocation.

Three numbers were part of the dialog: 7 days of overlap, at most 30, and a warning after 365 days. The others are proposals of this ADR and were not put to the owner: 30 days without contact, 50 waiting nodes per tenant, 30 failed checks per minute, 30 minutes for a nonce. The slice that builds each of them may change it with a reason. The budget per node starts as report-only and gets its number from measured traffic.

## Slices

Each slice is one pull request with its own security review. Migration numbers start at 1120; all migrations share one number space, so check them again when a slice starts.

| Slice | Content                                                                                                                                                                        | Migrations                                  | Size |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ---- |
| 1     | Table, node columns, trigger, reader function, ring setting, v3 signing functions with fixed test vectors, readiness pins. No route changes                                    | `1120_awcms_sync_node_keys_schema.sql`      | M    |
| 2     | One check for the five routes: own key with v2 and v3, nonce, scheme switch, last contact, limits, OpenAPI. No node has a key yet, so nothing changes for a running deployment | `1121_awcms_sync_node_nonces.sql`           | L    |
| 3     | Create a node, issue, list and revoke keys, set a node back; permissions, audit, OpenAPI                                                                                       | `1122_awcms_sync_node_keys_permissions.sql` | M    |
| 4     | `/admin/sync`: columns, report filter, both dialogs                                                                                                                            | None                                        | M    |
| 5     | End date, report command, readiness warnings, operator and restore runbook, a reference signer for node authors                                                                | None                                        | S    |
| 6     | Re-encryption job with its own role.                                                                                                                                           | `1123_awcms_sync_node_keys_rekey_role.sql`  | M    |
| 7     | A later release, after its own approval: the old schemes are refused by default, v1 is removed                                                                                 | None                                        | S    |

Slices 1 to 3 come in this order. Slice 5 must ship before any operator is asked to set a date, and slice 6 before the first rotation of the ring. The tests of slice 2 pin what the new check requires: the key belongs to the node, method and path are the signed ones, the nonce is new, the key is neither revoked nor past its overlap, and a node that has moved uses its own key. They also pin that a node on the shared secret notices nothing.

## Slice 1 as built (Issue #2569)

The decision above is unchanged. What the first slice fixed or moved:

- **Migration** `1560_awcms_sync_node_keys_schema.sql`; 1120 had been used. The numbers named for the later slices are taken too, so each takes the next free one.
- **`INSERT` waits for slice 3** (section 2 lists it). Nothing issues a key yet, so `awcms_app` does not get it. Slice 3 grants it in its migration as a column-level `INSERT` on the columns a new key needs, not on the table, together with the code that writes and the `boundedByDesign` declaration of section 9 in the module descriptor (a descriptor may declare only a table its code writes).
- **Key id on the wire and in the signed lines:** the 32 lower-case hex digits that the key text carries, without hyphens. A node reads them from its own key.
- **Reader function:** `awcms_sync_node_keys_live(tenant, node_code)`, owned by the NOLOGIN role `awcms_sync_node_key_reader`.
- **`config:validate`** checks a present ring. Accepting a ring without the shared secret (section 9) moves to slice 2, the first slice in which a route accepts a node key; before that, such a deployment could not sync.
- **`security:readiness`** pins the rights, the function, the trigger and the owner role, and the exact columns `awcms_app` may update. The two checks that need live keys (ring missing or shared, a key that does not decrypt) move to slice 3, which is the first to issue a key.
- **Stored form:** the database accepts only the envelope of `field-encryption.ts` (`v2:…`, at most 1024 characters) for a key that is not revoked, so a key that was never encrypted cannot be stored. A later envelope version needs a migration of the check.
- **Bound to the node too:** the associated data is purpose `sync_storage.node_key`, the tenant, and `<node id>:<key id>` as the row id (`syncNodeKeyFieldContext`), not the key id alone as section 2 says. A ciphertext or a row moved to another node does not decrypt.
- **Actors and end:** `created_by` and `revoked_by` are tenant users of the same tenant (composite foreign keys), and a revocation needs a reason. A revoked row is final in every column, `first_used_at` is written once and `overlap_days` does not change after creation.
- **Accepted by the v3 functions:** a node code of printable ASCII only (a node with another character in its code has to be renamed before it can sign version 3), a key text of exactly `awcmsn_<key id>_<43 base64url characters>` with the key id of the signed lines, and a signature of 64 lower-case hex digits.

## Slice 2 as built (Issue #2568)

The five routes now share one check (`application/sync-request.ts`). No node has a key yet, so a running deployment notices nothing.

- **Migration** `1710_awcms_sync_node_nonces_schema.sql`.
- **Nonces** are stored for version 3 only, because version 2 carries none.
- **A lower version after `node-v3`:** version 2 with the node's own key, and a correct signature, answers `401 SYNC_NODE_KEY_REQUIRED` and sets `old_scheme_refused_at`. So does the shared secret after a node has moved.
- **The budget per node** is report-only and starts at 600 requests a minute, the `machine_bulk` number of ADR-0193. It logs and never refuses. A failing signature counts against its source.
- **A waiting node** is inactive, has never pushed, pulled or contacted, and was not changed since it registered (`updated_at = created_at`). A tenant has at most 50. Forged first contacts can fill the list and nothing clears it by itself; an administrator frees a place by saving a node with `PATCH /api/v1/sync/nodes/{id}` (for example `{"status":"inactive"}`).
- **Upgrade:** a self-registered node that was never changed or served counts against the 50 from the upgrade on, however old it is. A tenant with 50 or more of them refuses new registrations until an administrator saves some of them.
- **A ring without the shared secret** is accepted by `config:validate` and `security:readiness`.

### Moved to slice 3: activation only with an own key

**Owner decision, 2027-01-02** (choice dialog in the coordinating session). The rule of section 1, "a node registered this way after this change can be activated only once it has its own key", is not part of slice 2. Nothing can issue a key before slice 3, so applying it now would lock out every new node.

**Obligation of slice 3:** enforce the rule in the same change that can issue a key, with a negative test. Until then an administrator can still activate a newly registered node that has no key, and it uses the shared secret.

**Done in slice 3** (see below).

## Slice 3 as built (Issue #2568)

- **Migrations** `1800_awcms_sync_node_keys_issue.sql` (column `awcms_sync_nodes.registration`, column-level `INSERT` on the key table) and `1801_awcms_sync_node_keys_permissions.sql`.
- **Routes:** `POST /api/v1/sync/nodes` (`node_management.create`), `GET` and `POST /api/v1/sync/nodes/{id}/keys` (`node_management.read`, `node_keys.create`), `POST .../keys/{keyId}/revoke` (`node_keys.revoke`), `POST /api/v1/sync/nodes/{id}/shared-scheme` (`node_keys.create`).
- **Issue** needs MFA enrolment and a step-up for a person with a factor, takes no `Idempotency-Key` and answers the key once. **Revoke** needs neither factor nor step-up, and takes an `Idempotency-Key`.
- **Activation rule:** `registration` is `legacy` for rows that existed before, `self` for a node registered by a request, `admin` for a created one. A `self` node that is not active is activated only with a key that is neither revoked nor past its overlap (`409 SYNC_NODE_HAS_NO_KEY`). A database check keeps an `admin` node off `shared`, and readiness pins the `self` default.
- **Activation ends the shared secret** (owner decision, 2027-01-02, choice dialog): activating a `self` node that is on `shared` sets `node-v2` in the same update and is audited. Without this, anyone who holds the shared secret, including a party of another tenant of the deployment, could speak for the node until its key was first used. Revoking the unused key therefore does not give the shared secret back.
- **Prerequisites** (accepted by the owner, 2027-01-02): activating a newly registered node needs the key ring, `AUTH_MFA_ENABLED=true`, an enrolled MFA factor for the person who issues the key, and the permissions backfill. A deployment without them cannot activate a new node.
- **Set a node back:** this ADR names no permission for it. The slice uses the strictest one, `node_keys.create` with the step-up, and a reason (accepted by the owner, 2027-01-02). A created node is refused (`409 SYNC_NODE_NEVER_SHARED`). Deactivating a set-back `self` node and activating it again moves it to `node-v2` again.
- **A node code that cannot sign version 3** (outside printable ASCII) can be renamed once to one that can, with `PATCH` and `nodeCode`. Other codes are immutable. A new node takes printable ASCII only.
- **Expired keys** are revoked and erased when the next key is issued, which frees their place among the two.
- **A registration that loses the race** to a created node is checked against that node's scheme, not as a shared-secret node.
- **Readiness** checks that live keys have a ring and decrypt with it.
- **Left:** setting a node back does not check that a shared secret exists; slice 5 must also refuse it after the end date.
