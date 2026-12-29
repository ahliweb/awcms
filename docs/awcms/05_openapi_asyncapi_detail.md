🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](05_openapi_asyncapi_detail.id.md)

# Part 5 — OpenAPI and AsyncAPI Detail

> **Document status:** target/plan for the API and event contracts, not implementation status. No ERP module endpoint or event has been implemented in this repo yet — this document lays out the contract baseline that is **planned** to be built incrementally.

> **Domain example (illustrative).** This document uses the ERP domain (finance/accounting, inventory/warehouse, procurement, manufacturing, HR/payroll) as a running example. Its **patterns & standards** are reusable for the AWCMS base; the **entities, endpoints, and domain terms** are an initial illustration that will be refined as modules get built. See the [document package README](README.md) §Reusable vs ERP domain.

## Purpose

This document is the baseline for the AWCMS API and domain event contracts. Every new API must be updated in OpenAPI. Every new event must be updated in AsyncAPI.

## Contract version

The OpenAPI/AsyncAPI `info.version` is SemVer independent of the `package.json` release version — the full policy + bump rules will be recorded as a separate ADR in this repo (following the contract-versioning ADR pattern from the previous base). Validated automatically by `bun run api:spec:check` (must be shaped `X.Y.Z`).

## Standard API

Base path:

```text
/api/v1
```

Success response:

```json
{
  "success": true,
  "data": {},
  "meta": {
    "correlationId": "corr_...",
    "requestId": "req_..."
  }
}
```

Error response:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid data.",
    "details": [],
    "correlationId": "corr_..."
  }
}
```

## Standard headers

| Header                      |                    Required | Function                                                                            |
| --------------------------- | --------------------------: | ----------------------------------------------------------------------------------- |
| `Authorization`             |       Yes except for public | Bearer token                                                                        |
| `X-AWCMS-Tenant-ID`         |  Yes for tenant-scoped APIs | Active tenant                                                                       |
| `Idempotency-Key`           | Yes for high-risk mutations | Anti duplicate mutation; 1-255 visible ASCII (`IdempotencyKey` component, ADR-0129) |
| `X-Correlation-ID`          |                    Optional | Trace request                                                                       |
| `X-Request-ID`              |                    Optional | Trace client request                                                                |
| `Accept-Language`           |                    Optional | Locale                                                                              |
| `X-AWCMS-Node-ID`           |                Yes for sync | Sync node                                                                           |
| `X-AWCMS-Timestamp`         |         Yes for signed sync | Anti replay                                                                         |
| `X-AWCMS-Signature`         |                Yes for sync | HMAC signature                                                                      |
| `X-AWCMS-Signature-Version` |                Yes for sync | Send `2`; without it the request is v1, refused by default                          |

Sync signature: `X-AWCMS-Signature` is HMAC-SHA256 over `v2:<tenantId>:<nodeCode>:<timestamp>:<body>`. The v1 material `<timestamp>.<body>` is accepted only when the server sets `SYNC_HMAC_ALLOW_LEGACY=true`, and each node still using it is logged (`sync.legacy_signature_accepted`).

## Soft delete API standard

DELETE on a deletable tenant-scoped resource means **soft delete**, not physical delete. The endpoint must be documented in OpenAPI with the following behaviour:

| Pattern                                | Function                | Notes                                                                               |
| -------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `DELETE /<resources>/{id}`             | Soft delete resource    | Fill `deleted_at`, `deleted_by`, `delete_reason`; high-risk needs `Idempotency-Key` |
| `POST /<resources>/{id}/restore`       | Restore resource        | Validate unique key conflicts, lifecycle status, ABAC, and audit                    |
| `POST /<resources>/{id}/purge-request` | Request purge/anonymize | Retention/legal only; approval if the policy is active                              |
| `GET /<resources>?includeDeleted=true` | List including archive  | Permitted roles only; defaults to `false`                                           |

The default list/detail response does not show soft-deleted records. Detail of a soft-deleted record without permission returns `RESOURCE_NOT_FOUND`; with the archive permission it may return masked data with status `deleted`.

## Endpoints that require idempotency (planned)

- `POST /finance/journal-batches/{id}/post`
- `POST /finance/documents/{id}/cancel-request`
- `POST /profiles/resolve`
- `POST /profiles/{id}/links`
- `POST /profiles/merge-requests`
- `DELETE /profiles/{id}`
- `POST /profiles/{id}/restore`
- `DELETE /inventory/items/{id}`
- `POST /inventory/items/{id}/restore`
- `POST /warehouse-transfers`
- `POST /warehouse-transfers/{id}/approve`
- `POST /warehouse-transfers/{id}/ship`
- `POST /warehouse-transfers/{id}/receive`
- `POST /cycle-counts`
- `POST /stock-adjustment-requests`
- `POST /tax/vat-invoices/generate`
- `POST /tax/coretax/batches`
- `POST /procurement/purchase-orders`
- `POST /procurement/purchase-orders/{id}/approve`
- `POST /procurement/purchase-orders/{id}/receive`
- `POST /sync/push`
- `POST /workflow/tasks/{id}/decision`

## Error code standard

| Code                         | HTTP | Description                                                                                         |
| ---------------------------- | ---: | --------------------------------------------------------------------------------------------------- |
| `VALIDATION_ERROR`           |  400 | Invalid data                                                                                        |
| `AUTH_REQUIRED`              |  401 | Not logged in                                                                                       |
| `TOKEN_EXPIRED`              |  401 | Token expired                                                                                       |
| `ACCESS_DENIED`              |  403 | No access                                                                                           |
| `SCOPE_CONFINED`             |  403 | Caller is confined to a business scope and the view is tenant-wide only                             |
| `TENANT_REQUIRED`            |  400 | Tenant required                                                                                     |
| `RESOURCE_NOT_FOUND`         |  404 | Resource not found                                                                                  |
| `RESOURCE_DELETED`           |  410 | Resource is already soft-deleted and needs restore/archive permission                               |
| `IDEMPOTENCY_REQUIRED`       |  400 | Idempotency header required                                                                         |
| `IDEMPOTENCY_CONFLICT`       |  409 | Key used by a different request                                                                     |
| `WORKFLOW_APPROVAL_REQUIRED` |  409 | Approval needed                                                                                     |
| `STOCK_NOT_AVAILABLE`        |  409 | Not enough stock                                                                                    |
| `SYNC_CONFLICT`              |  409 | Sync conflict                                                                                       |
| `REQUEST_TIMEOUT`            |  408 | The request body did not arrive in time                                                             |
| `PAYLOAD_TOO_LARGE`          |  413 | Request body exceeds the size limit                                                                 |
| `DATABASE_BUSY`              |  503 | Pool/DB busy                                                                                        |
| `AUTH_BUSY`                  |  503 | Password-hashing gate full; answered before any password is checked (`Retry-After: 2`)              |
| `RATE_LIMITED`               |  429 | Too many requests; `Retry-After` gives the wait in seconds                                          |
| `RATE_LIMIT_UNAVAILABLE`     |  503 | The shared rate-limit counter is unavailable on a `costly_write` route (ADR-0193); `Retry-After: 5` |
| `PROVIDER_ERROR`             |  502 | External provider failed                                                                            |
| `INTERNAL_ERROR`             |  500 | Internal error                                                                                      |

A JSON body with the character U+0000 in a text or a key gets `400 VALIDATION_ERROR`, "The request holds a character that cannot be stored.", from every route that reads its body with `readJsonBody`: PostgreSQL has no text with it. Half of a surrogate pair (`\ud83d` without its second half) gets the same answer: `jsonb` refuses it, and a text column would store another character. A route that parses its body itself calls `refuseUnstorableText`. The Telegram webhooks do not refuse it (`allowUnstorableText`), because a provider sends a refused message again. The middleware gives the same answer for the path or the query of an API request with `%00`; a page still opens.

Audit event of the default route rate limit (ADR-0193): `security.route_rate_limited` (module `security`, action `route_rate_limited`) is written when `enforce` mode refuses a `sensitive_write` or `costly_write` request, once per principal per window. It never carries the token, a budget or a count.

Opting a route out of the default rate limit (ADR-0193 section 7): a route declares `rateLimit: { optOut: "<reason>" }`, or a budget override `rateLimit: { max, reason }`, with a reason of at least 40 characters that is not a deferral word (`TODO`, `temporary`, `legacy`, `later`, `for now`, `placeholder`). `bun run api:tenant-route:check` fails on a missing, empty, short or placeholder reason, and on a declaration that is not in the committed ledger `scripts/lib/route-rate-limit-ledger.ts` (key `<file>#<handler>`, the same reason text). A ledger entry whose route no longer declares it, or declares a different reason, fails with an instruction to delete or update it. A deferral is not an opt-out: it goes in the ADR-0193 migration table with an issue number. Today the ledger has four entries: `POST /api/v1/auth/session-handoff/redeem` (no authenticated principal to key a budget on; it owns its own per-IP limiter and its code is single-use) and the three self-service security-restoring routes under `/api/v1/auth/sessions` (end-everywhere, revoke-all, delete one session), which must work during an incident and whose identity key is shared with an attacker holding a stolen session. The gate reads every `.ts` file under `src/` and fails closed on a `rateLimit` it cannot parse (identifier, shorthand, ternary, spread).

Contract declaration of the default route rate limit (ADR-0193 step 3): every operation a limiter can refuse declares `429` through `components.responses.RateLimited` (code `RATE_LIMITED`, header `Retry-After`), and an operation on a `costly_write` route also declares `503` (`components.responses.RateLimitUnavailable`, code `RATE_LIMIT_UNAVAILABLE`, header `Retry-After`) because it fails closed. The set is derived from code (`FACTORY_RATE_LIMITED` in `scripts/lib/route-handler-graph.ts`), enforced by the whole-bundle sweep and `api:contract:policy:check`, and the committed `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` is `0`, which keeps the `ROUTE_RATE_LIMIT_MODE=enforce` fence open. Not declared per operation, like `503 DATABASE_BUSY`: the `429 RATE_LIMITED` (`Retry-After: 1`) that any authenticated operation may answer while its address keeps presenting unknown credentials (ADR-0066, update of 2026-12-26).

## API endpoint summary per module (planned)

### Foundation

| Method | Endpoint  | Function     |
| ------ | --------- | ------------ |
| GET    | `/health` | Health check |

### Tenant Admin

| Method   | Endpoint                      | Function                   |
| -------- | ----------------------------- | -------------------------- |
| GET      | `/setup/status`               | Setup status               |
| POST     | `/setup/initialize`           | Set up the first tenant    |
| GET      | `/tenants/current`            | Active tenant              |
| GET/POST | `/offices`                    | List/create office         |
| PATCH    | `/offices/{officeId}`         | Update office              |
| DELETE   | `/offices/{officeId}`         | Soft delete office if safe |
| POST     | `/offices/{officeId}/restore` | Restore office             |

### Identity & Access

| Method | Endpoint                | Function             |
| ------ | ----------------------- | -------------------- |
| POST   | `/auth/login`           | Login                |
| POST   | `/auth/logout`          | Logout               |
| GET    | `/auth/me`              | Active user          |
| GET    | `/access/modules`       | Module/activity list |
| POST   | `/access/evaluate`      | ABAC evaluation      |
| POST   | `/access/assignments`   | Assign access        |
| GET    | `/access/decision-logs` | Decision log         |

### Profile Identity

| Method   | Endpoint                        | Function                           |
| -------- | ------------------------------- | ---------------------------------- |
| GET/POST | `/profiles`                     | List/create profile                |
| GET      | `/profiles/{profileId}`         | Profile detail                     |
| POST     | `/profiles/resolve`             | Resolve/create profile             |
| POST     | `/profiles/{profileId}/links`   | Link entity                        |
| GET      | `/profiles/dedup-candidates`    | Duplicate candidates               |
| POST     | `/profiles/merge-requests`      | Request merge                      |
| DELETE   | `/profiles/{profileId}`         | Soft delete profile/contact master |
| POST     | `/profiles/{profileId}/restore` | Restore profile                    |

### Master Data & Inventory

| Method    | Endpoint                               | Function           |
| --------- | -------------------------------------- | ------------------ |
| GET/POST  | `/inventory/items`                     | List/create item   |
| GET/PATCH | `/inventory/items/{itemId}`            | Item detail/update |
| DELETE    | `/inventory/items/{itemId}`            | Soft delete item   |
| POST      | `/inventory/items/{itemId}/restore`    | Restore item       |
| GET       | `/inventory/stock-balances`            | Stock              |
| GET       | `/inventory/stock-movements`           | Stock movements    |
| POST      | `/inventory/stock-adjustment-requests` | Request adjustment |
| GET       | `/inventory/lots`                      | Lot/batch          |

### Finance & General Ledger

| Method | Endpoint                                       | Function                  |
| ------ | ---------------------------------------------- | ------------------------- |
| POST   | `/finance/journal-batches`                     | Create draft journal      |
| GET    | `/finance/journal-batches/{id}`                | Journal detail            |
| POST   | `/finance/journal-batches/{id}/lines`          | Add journal line          |
| PATCH  | `/finance/journal-batches/{id}/lines/{lineId}` | Update journal line       |
| DELETE | `/finance/journal-batches/{id}/lines/{lineId}` | Delete journal line       |
| POST   | `/finance/journal-batches/{id}/post`           | Post journal              |
| GET    | `/finance/documents/{id}`                      | Financial document detail |
| POST   | `/finance/documents/{id}/cancel-request`       | Request cancel            |

### Warehouse Management

| Method   | Endpoint                                         | Function                               |
| -------- | ------------------------------------------------ | -------------------------------------- |
| GET/POST | `/warehouses`                                    | List/create warehouse                  |
| GET      | `/warehouses/{warehouseId}/stock`                | Warehouse stock                        |
| GET/POST | `/warehouses/{warehouseId}/bins`                 | Bin list/create                        |
| DELETE   | `/warehouses/{warehouseId}/bins/{binId}`         | Soft delete bin if the balance is zero |
| POST     | `/warehouses/{warehouseId}/bins/{binId}/restore` | Restore bin                            |
| POST     | `/warehouse-transfers`                           | Create transfer                        |
| POST     | `/warehouse-transfers/{id}/approve`              | Approve                                |
| POST     | `/warehouse-transfers/{id}/ship`                 | Ship                                   |
| POST     | `/warehouse-transfers/{id}/receive`              | Receive                                |
| POST     | `/cycle-counts`                                  | Create cycle count                     |

### Accounting Tax/Coretax

| Method   | Endpoint                          | Function             |
| -------- | --------------------------------- | -------------------- |
| GET/POST | `/tax/profiles`                   | Tax profile          |
| GET/POST | `/tax/business-units`             | NITKU/ID TKU         |
| GET/POST | `/tax/party-profiles`             | Party tax profile    |
| POST     | `/tax/vat-invoices/generate`      | Generate VAT invoice |
| GET      | `/tax/vat-invoices`               | List invoice         |
| POST     | `/tax/vat-invoices/{id}/validate` | Validate             |
| POST     | `/tax/coretax/batches`            | Coretax batch export |

### Procurement & Vendor Management

| Method   | Endpoint                                      | Function                      |
| -------- | --------------------------------------------- | ----------------------------- |
| GET/POST | `/procurement/vendors`                        | Vendor master                 |
| GET/POST | `/procurement/purchase-requests`              | Purchase request              |
| POST     | `/procurement/purchase-requests/{id}/approve` | Approve PR                    |
| GET/POST | `/procurement/purchase-orders`                | Purchase order                |
| POST     | `/procurement/purchase-orders/{id}/approve`   | Approve PO                    |
| POST     | `/procurement/purchase-orders/{id}/receive`   | Receive goods (goods receipt) |
| GET      | `/procurement/vendors/{id}/invoices`          | Vendor invoices               |
| DELETE   | `/procurement/vendors/{id}`                   | Soft delete vendor            |
| POST     | `/procurement/vendors/{id}/restore`           | Restore vendor                |
| POST     | `/webhooks/procurement/vendor-portal`         | Vendor portal webhook         |

### Sync Storage

| Method | Endpoint                       | Function              |
| ------ | ------------------------------ | --------------------- |
| POST   | `/sync/push`                   | Push event            |
| POST   | `/sync/pull`                   | Pull event            |
| GET    | `/sync/status`                 | Sync status           |
| GET    | `/sync/conflicts`              | List conflict         |
| POST   | `/sync/conflicts/{id}/resolve` | Resolve conflict      |
| POST   | `/sync/objects/presign`        | Object upload/presign |

### Module Management

Database-backed, tenant-aware module registry — generic infrastructure for managing every other registered module, not a domain-specific feature.

| Method | Endpoint                               | Function                                                   |
| ------ | -------------------------------------- | ---------------------------------------------------------- |
| GET    | `/modules`                             | Module catalogue (code + DB registry)                      |
| GET    | `/modules/{moduleKey}`                 | Detail of one module                                       |
| POST   | `/modules/sync`                        | Sync descriptor code → DB registry                         |
| GET    | `/modules/{moduleKey}/permissions`     | Permission sync status (synced/missing/orphaned)           |
| GET    | `/modules/{moduleKey}/jobs`            | Operational command registry (documentation, no execution) |
| GET    | `/modules/{moduleKey}/health`          | Quick health/readiness, read-only                          |
| POST   | `/modules/{moduleKey}/health/check`    | Trigger an explicit health check (+ provider check if any) |
| GET    | `/tenant/modules`                      | Module enable/disable status for the calling tenant        |
| POST   | `/tenant/modules/{moduleKey}/enable`   | Enable the module for the tenant                           |
| POST   | `/tenant/modules/{moduleKey}/disable`  | Disable the module for the tenant (needs `reason`)         |
| GET    | `/tenant/modules/{moduleKey}/settings` | Effective settings (default + tenant override)             |
| PATCH  | `/tenant/modules/{moduleKey}/settings` | Update the tenant settings override                        |

There is no new AsyncAPI event for this module — module lifecycle/config changes are recorded through the generic `awcms_audit_events`, not a separate domain event.

### AI, Reports, Logs, Workflow, Security

| Module   | Main endpoints                                                   |
| -------- | ---------------------------------------------------------------- |
| AI       | `POST /ai/business-analyst/chat`                                 |
| Reports  | `GET /reports/finance/daily`, `GET /reports/warehouse/dashboard` |
| Logs     | `GET /logs/recent`, `GET /logs/audit`, `GET /logs/security`      |
| DB Pool  | `GET /database/pool/health`                                      |
| Workflow | `GET /workflow/tasks`, `POST /workflow/tasks/{id}/decision`      |
| Security | `POST /security/go-live-gates/evaluate`                          |

Later modules (Manufacturing, HR & Payroll, payment gateway/marketplace/logistics integrations) do not yet have a final endpoint list — it will be added when those modules are designed in detail, following the same `/api/v1/<module>` base path pattern.

## API request cycle

```mermaid
sequenceDiagram
  participant C as Client
  participant API as /api/v1
  participant MW as Middleware chain
  participant SVC as Service
  participant DB as PostgreSQL
  C->>API: HTTP + Authorization + X-AWCMS-Tenant-ID + Idempotency-Key
  API->>MW: Auth → Tenant/RLS → ABAC → Idempotency → Logging
  MW->>SVC: Validated context
  SVC->>DB: Transaction (if a mutation)
  DB-->>SVC: Result
  SVC-->>C: { success, data, meta } or { success:false, error }
```

## AsyncAPI event envelope

```json
{
  "eventId": "uuid",
  "eventType": "finance.journal.posted",
  "eventVersion": "1.0",
  "tenantId": "uuid",
  "nodeId": "uuid-node",
  "aggregateType": "journal_batch",
  "aggregateId": "uuid",
  "occurredAt": "2026-07-14T09:00:00+07:00",
  "actor": {
    "tenantUserId": "uuid",
    "profileId": "uuid"
  },
  "correlationId": "corr_001",
  "causationId": "event-before-id",
  "payload": {},
  "metadata": {
    "sourceModule": "finance_gl",
    "schemaVersion": "1.0"
  }
}
```

Soft delete events use the same envelope. Event naming pattern: `<module>.<resource>.soft_deleted`, `<module>.<resource>.restored`, and `<module>.<resource>.purge_requested` when the event needs to be synchronised or consumed by another module. The payload must not carry raw PII; use identifiers, status, and already-redacted audit metadata.

## Event fan-out — `finance.journal.posted`

```mermaid
flowchart LR
  FIN[Finance & GL<br/>atomic posting] -->|publish| EVT{{finance.journal.posted}}
  EVT --> INV[Inventory<br/>stock movement if related]
  EVT --> TAX[Accounting Tax<br/>VAT invoice staging]
  EVT --> PROC[Procurement<br/>vendor invoice matching]
  EVT --> SYNC[Sync Storage<br/>outbox event]
  EVT --> RPT[Reporting<br/>daily aggregate]
  EVT --> AUD[Audit event]
```

## Main events (planned)

| Event                                 | Producer        | Consumer                                     |
| ------------------------------------- | --------------- | -------------------------------------------- |
| `tenant.created`                      | Tenant Admin    | Audit, reporting                             |
| `identity.login.succeeded`            | Identity        | Audit/security                               |
| `profile.created`                     | Profile         | Procurement, reporting                       |
| `inventory.item.created`              | Master Data     | Reporting, sync                              |
| `inventory.item.soft_deleted`         | Master Data     | Reporting, sync                              |
| `inventory.item.restored`             | Master Data     | Reporting, sync                              |
| `finance.journal.posted`              | Finance & GL    | Inventory, Tax, Procurement, Sync, Reporting |
| `finance.document.generated`          | Finance & GL    | Reporting, sync                              |
| `warehouse.transfer.shipped`          | Warehouse       | Inventory, Sync, Reporting                   |
| `warehouse.transfer.received`         | Warehouse       | Inventory, Sync, Reporting                   |
| `tax.vat_invoice.generated`           | Tax             | Reporting, audit                             |
| `tax.coretax.batch_exported`          | Tax             | Sync, audit                                  |
| `procurement.purchase_order.approved` | Procurement     | Reporting, audit                             |
| `procurement.goods_receipt.posted`    | Procurement     | Inventory, Reporting                         |
| `sync.conflict.detected`              | Sync            | Workflow, audit                              |
| `workflow.task.approved`              | Workflow        | Requesting module                            |
| `database.pool.saturated`             | DB Connectivity | Observability, security                      |
| `database.pool.rejected`              | DB Connectivity | Observability, security                      |
| `security.golive.blocked`             | Security        | Owner/admin                                  |

## Contract testing requirement

- Every endpoint has a success/error response schema.
- Tenant-scoped APIs must have the tenant header.
- High-risk mutations must have idempotency.
- Sensitive fields are not shown in full.
- The event envelope is complete.
- The event payload matches the schema.
- Events do not carry raw sensitive data.

## Contract lint gate (`api:contract:lint`)

`bun run api:contract:lint` (Issue #1390, [ADR-0167](../adr/0167-contract-derived-fixtures-and-two-sided-conformance-checks-with-an-in-repo-generator-and-ajv.md)) is in the `check` chain right after `api:spec:check`. `api:spec:check` compares path templates and operation shape; it does not look inside a schema. This gate compiles, with `ajv` (draft 2020-12, `strict: true`, run by Bun), every schema of the bundle: all of `components.schemas`, every `requestBody`, and every response (success **and** error, inline or through `components.responses`). A failure prints the operation (`METHOD /path -> status`) and the JSON pointer of the schema, for example `/paths/~1x/post/responses/201/content/application~1json/schema`.

- **Strict, not lenient.** An unknown keyword, an unknown `format`, `properties: null`, a dangling `$ref`, a non-array `required` and 3.0-style `exclusiveMinimum: true` all fail. OpenAPI keywords that are not JSON Schema are registered one by one: `discriminator` (shape-checked), `xml`, `externalDocs`, `example`, the `x-*` extensions that occur, and the OpenAPI document's own top-level keys. `nullable` is handled by `ajv` itself, which refuses it without a `type`; it is a no-op in 3.1 and is retrofitted gradually (ADR-0167 §6).
- **Formats are known, not enforced.** Only the JSON Schema and OpenAPI formats are accepted, as names; instances are not validated here, so `ajv-formats` is not needed.
- **Out of scope.** A fixtures pack and validating real handler responses are separate issues (#1392 to #1395). Examples are validated here, see the next section.
- **Cost.** About 2.5 to 3 s for roughly 2,300 schema locations on one developer machine (Bun 1.4.4); a single run, not a benchmark.
- **Dependency.** `ajv` 8.20.0 is a dev dependency, exact-pinned (MIT; four direct dependencies of its own); it passes `deps:audit:check` and `deps:license:check`.

Tests: `tests/api-contract-lint.test.ts` (the real bundle must compile; deliberately broken contracts must fail).

### Examples are validated too (Issue #1391)

The same command also validates every example of the bundle with the same `ajv`: media-type `example` and `examples.<name>.value` (request and response, inline or through `components`), parameter examples, and schema-level `example`/`examples`. A failure prints the pointer of the example and the first violations, so an example that drifts from its schema (a field added to `required`, an enum value renamed) turns `check` red. `uuid`, `date`, `date-time`, `email` and `uri` are enforced for examples (small in-house checks, no `ajv-formats`); `nullable` is honoured.

- **Synthetic only.** Any e-mail address in an example must use a reserved domain (`example.test`, `example.com|org|net`, or a `.test`, `.example`, `.invalid`, `.localhost` host); a real domain fails the gate.
- **Where to write them.** `examples` (named) on the media type, in the operation's own fragment. Root `components.responses` (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`) are frozen by `tests/openapi-bundle.test.ts`, so an operation that wants a specific error example declares that response inline instead of `$ref`.
- **Conditional shapes.** The blog list is `oneOf [BlogPostSummary, BlogPostFeedItem]`; `BlogPostSummary` is `additionalProperties: false` so the `oneOf` stays exclusive and an example of `view=full` cannot pass as a summary. `BlogPostFeedItem` lists the feed fields the handler always returns (`BlogPost` cannot, because the lifecycle responses share it).
- **Covered so far.** `GET /api/v1/blog/posts` (`summary`, `stable_order`, `full`, plus 400/401/403), `POST /api/v1/newsletter/subscribe` (one neutral 200, which cannot tell a new address from a known one; 400; 429) and `PUT /api/v1/booking/policy` (200, 400 x2, 401, 403, 409, 422). Other operations are not required to carry an example yet (ADR-0167: the requirement applies to new operations).

Tests: `tests/api-contract-examples.test.ts` (the real bundle passes; corrupting one field of a real example, a malformed uuid or a real e-mail domain turns it red).

### Fixtures pack and freshness gate (`api:fixtures:*`, Issue #1392)

`bun run api:fixtures:generate` writes `fixtures/api-contract/contract-fixtures.json` from the bundle ([ADR-0167](../adr/0167-contract-derived-fixtures-and-two-sided-conformance-checks-with-an-in-repo-generator-and-ajv.md)); `bun run api:fixtures:check` (in the `check` chain, right after `api:contract:lint`) regenerates in memory and fails when the committed pack differs. The pack is data, not a service: a consumer pins it and never imports this repository's code. Generator: `scripts/api-contract-fixtures.ts`, on `yaml` and the existing `ajv` (no new dependency).

- **Content.** Per operation: a request-body example and one example per declared JSON response. A DECLARED example (#1391) is used as is (`source: "declared"`); otherwise a value is synthesised from the schema (`source: "generated"`): `$ref`, `allOf` (object merge), `oneOf`/`anyOf` (first branch that validates the whole node), `example`, `const`, `enum`, `format`, bounds, `minItems`, `minProperties`. A cycle is cut at the first repeated `$ref` (an optional property is omitted, an array becomes empty); a cycle through a REQUIRED property is reported. `components.responses` shared by many operations (`BadRequest`, `Unauthorized`, ...) are emitted once under `sharedResponses` and referenced by `{"$ref": "#/sharedResponses/Name"}`.
- **Every fixture is checked.** Each value is validated with the same `ajv` as the lint (formats enforced) and checked for reserved e-mail domains. A value that fails is NOT written; the operation is listed under `skipped` with the reason (today 4: three `text/event-stream` and one `text/plain` response). `summary.skipped` always equals the length of that list.
- **Deterministic.** Keys are in a fixed order and no value depends on a clock, randomness or the machine, so two runs are byte-identical. The pack carries `contractSha256` (the SHA-256 of the bundle), so ANY change of the bundle makes the committed pack stale: regenerate with `bun run api:fixtures:generate` and commit it with the contract change. The file is excluded from prettier (`.prettierignore`) because the gate compares bytes.
- **Synthetic only.** Generated strings are fixed placeholders (`example`, `user@example.test`, `00000000-0000-4000-8000-000000000000`, `2026-01-01T00:00:00Z`); no secret and no personal data.
- **Known limit (TV-2).** An instance proves only that a body fits the schema: a property renamed in a schema that declares no `required` still validates. The tests apply the vectors of report #1379 section 7 (TV-0 baseline, TV-1 additive passes, TV-2 renamed NOT caught, TV-3 retype, TV-4 new required, TV-5 `additionalProperties: false` caught) and assert TV-2 as the boundary; the contract policy (`required` on new operations, ADR-0167 section 5) is what narrows it.
- **Manifest and pinning (Issue #1394).** The pack opens with `packVersion` (format, `2`), `contractVersion` (`info.version`), `contractSha256` and `contentSha256`; `api:fixtures:check` also verifies the manifest against the content and the bundle, and scans the pack for secrets, personal data and repository names outside the family (`scripts/lib/contract-fixture-pack-hygiene.ts`). Consumers pin the file at a commit SHA and verify both hashes: [`contract-fixtures-pack-consumer-guide.md`](contract-fixtures-pack-consumer-guide.md) (channel decision, options assessment, freshness rule).
- **Out of scope here.** Conformance of real handler responses (#1393).

Tests: `tests/api-contract-fixtures.test.ts` (byte-identical regeneration, determinism, the declared examples are used, TV-0..TV-5, generator rules for `oneOf`/`allOf`/cycles/patterns, a mutated contract changes the pack).

### Policy gate for new operations (`api:contract:policy:check`, Issue #1395)

[ADR-0167](../adr/0167-contract-derived-fixtures-and-two-sided-conformance-checks-with-an-in-repo-generator-and-ajv.md) section 5 sets a contract policy for NEW operations; `bun run api:contract:policy:check` (in the `check` chain, right after `api:fixtures:check`) enforces it. Existing operations are not checked (ADR-0167 section 6, no mass retrofit). Gate: `scripts/api-contract-policy.ts`; data: `scripts/api-contract-policy-baseline.ts`.

| Rule               | An operation that is new must...                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `response-example` | carry a DECLARED example (`example` or `examples` on the media type; the one the fixtures pack uses as `source: "declared"`) on every 2xx response that has a body. A schema-level `example` does not count. |
| `required-list`    | have a `required` array on every object schema with `properties` reachable from a 2xx response (an explicit `required: []` is allowed; absence is not). Maps (`additionalProperties` only) need none.        |
| `no-nullable`      | use no `nullable` in the request (body, parameters) or a 2xx response; write `type: [X, "null"]` (OpenAPI 3.1).                                                                                              |
| `rate-limit-429`   | declare `429` when its handler is rate-limited.                                                                                                                                                              |

- **What is "new".** An operation whose `operationId` is not in `CONTRACT_POLICY_BASELINE`, the frozen list of the 742 operations the contract had when the gate landed. The baseline **only shrinks**: an entry naming an operation that no longer exists fails the gate (delete the line), `tests/api-contract-policy.test.ts` pins its exact length, a hash of each line with its `METHOD route` (so an id swapped onto another route cannot keep the exemption) and that it stays sorted and unique, and the file says never to add a line to turn the gate green. A missing or duplicated `operationId` fails (it cannot be told apart from the baseline). Shared components (`ApiMeta`, `Unauthorized`, ...) that a baseline operation also reaches are pre-existing and not held against a new operation that references them; components only new operations reach are checked in full.
- **Why a baseline and not a diff against the base branch.** `bun run check` runs in CI on a shallow checkout with no `origin/main`:

  | Criterion (of 11)             | A. Committed frozen baseline (chosen)                                    | B. `git merge-base` diff at check time                                      | C. CI fetches the base branch                           |
  | ----------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------- |
  | 1 Pros and cons               | + same answer everywhere; - a hand-kept list, one visible edit to cheat  | + no list; - needs history that CI does not have                            | + exact; - network step inside a local-first gate       |
  | 2 Security                    | fails closed: unknown id = new = checked                                 | degrades to "all new" or "none new" when history is missing (a silent hole) | a failed or stale fetch has the same silent degradation |
  | 3 Performance                 | one YAML parse, no git                                                   | git calls per run                                                           | network round trip per run                              |
  | 4 Maintenance                 | shrinks as operations are retrofitted; exact-pin test forces the edit    | none, but fragile on rebases and squash merges                              | workflow plumbing to keep in sync with local runs       |
  | 5 Scalability                 | O(operations)                                                            | grows with history depth                                                    | grows with repository size                              |
  | 6-8 Accessibility, SEO, UI/UX | not applicable (tooling only)                                            | not applicable                                                              | not applicable                                          |
  | 9 Compatibility               | identical locally, in CI, on a shallow clone and in a worktree           | differs between a clone, a shallow clone and a worktree                     | CI-only; local `bun run check` cannot reproduce it      |
  | 10 Operational complexity     | none                                                                     | needs `fetch-depth: 0` or a fetch step                                      | token, network and base-ref handling                    |
  | 11 Long-term                  | follows the repository's own one-way ledger pattern (`NOT_YET_SCREENED`) | tied to git hosting behaviour                                               | tied to the CI vendor                                   |

- **"Rate-limited" is derived, not searched.** Rate limiting is applied inside handlers by `checkRateLimit`, `checkSharedRateLimit` or `checkAuthRateLimit` (`src/middleware.ts` applies none). The gate asks whether the handler's call graph reaches one of them, using the walker that backs `tests/openapi-rate-limit-and-idempotency-declared.test.ts` (#1385), now shared in `scripts/lib/route-handler-graph.ts`. **Detection limits** (recorded in that file): a limiter outside the handler call graph (middleware, edge), reached through a path alias, bare specifier, `export *`, dynamic `import()`, a class or object-literal method, or under a helper name not in the pattern, is not seen. A test pins that the pattern names exactly the exported `check*RateLimit` helpers, so a new helper cannot slip by. When the route file of a new operation cannot be found under `src/pages/api/v1`, the rule FAILS (closed): "undetectable" is never read as "not limited".
- **Exceptions.** `CONTRACT_POLICY_EXCEPTIONS` waives one rule of one new operation and must carry a reason of at least 30 characters. An exception for a baseline or unknown operation or rule, a duplicate, or one waiving a rule the operation does not violate, fails: waivers are cleaned up, not accumulated. Today there are none.

Tests: `tests/api-contract-policy.test.ts` (each rule has a negative case; a pre-existing operation with the same defects is ignored; stale baseline, missing and duplicate `operationId`, exception bookkeeping; call-graph detection against synthetic route files; the real bundle is green; the baseline is pinned exactly; keyword-named properties, `$ref` siblings and path-item parameters cannot hide a `nullable`). Each control was broken in turn and its test turned red.
