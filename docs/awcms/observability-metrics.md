🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](observability-metrics.id.md)

# Observability: Metrics, SLOs, Job Health, and Provider Telemetry

> **Document status:** the core implementation is real, part of it is still a target. `src/lib/observability/` ALREADY exists and is in use — `metrics-port.ts`, `in-memory-metrics-port.ts`, and `adapters/prometheus-text-adapter.ts` are all real, and `recordCounter`/`recordGauge`/`recordHistogram` are already wired into `job-runner.ts` (`emitJobRunMetrics`), `work-class.ts` (`emitWorkClassGauges`), `circuit-breaker.ts` (`decorateWithMetrics`), `capacity-config.ts`, as well as into real domain application code (`workflow-approval`'s `workflow-escalation.ts`, `domain-event-runtime`'s `dispatch-domain-events.ts`, and several `src/pages/api/v1/workflows/**` routes). What is **still a target/does not exist yet**: the authorized dependency-health endpoint, the OpenTelemetry adapter, every observability test file referenced in §Testing, and of course the ERP-specific metrics (`transaction_posted_total`, etc.) because no ERP module calls them yet. This document still adapts the metric examples to the business transaction domain (finance, inventory, HR/payroll) as a target for once the ERP module is built.

A companion to [`deployment-profiles.md`](deployment-profiles.md) §Shared worker runner. This document covers the concepts: low-cardinality numeric metrics (counter/histogram/gauge), initial SLI/SLOs, and the authorized dependency-health endpoint.

**Metrics complement, they do not replace, logging or audit.** The structured logger and the audit trail (see `AGENTS.md` "Audit trail with redaction") record discrete, per-event, high-detail facts — e.g. "user X posted journal Y at time Z". Metrics record aggregates — "how many", "how fast", "how saturated" — meant to be scraped/pushed to a time-series backend at a small fixed cost regardless of traffic volume. Neither replaces the other, and metrics are **never** a source of authorization.

## Architecture

```mermaid
flowchart LR
  MW["middleware.ts onRequest"] -->|http_requests_total<br/>http_request_duration_ms| Port[MetricsPort]
  JR[job-runner.ts buildResult] -->|job_run_total<br/>job_run_duration_ms<br/>job_run_item_count| Port
  CB[circuit-breaker.ts decorateWithMetrics] -->|provider_call_total<br/>provider_call_duration_ms<br/>provider_circuit_state| Port
  WC[work-class.ts emitWorkClassGauges] -->|db_pool_work_class_active<br/>db_pool_work_class_queued| Port
  TX["posting/ledger service (planned — no ERP module yet)"] -->|transaction_posted_total<br/>transaction_posting_duration_ms| Port
  Port -->|default| Noop[No-op adapter<br/>zero I/O, zero cost]
  Port -->|setMetricsPort optional| Real[Prometheus text / OpenTelemetry / anything]
```

- **`src/lib/observability/metrics-port.ts`** (real implementation) — the port contract (`MetricsPort`: `incrementCounter`/`observeHistogram`/`setGauge`), the `METRIC_DEFINITIONS` registry (every metric name, the allowed label keys, the `approxCardinality` estimate, and the `privacyNote`), plus `recordCounter`/`recordHistogram`/`recordGauge` — the ONLY official way application code records a metric. All three functions drop label keys not declared for that metric (defense in depth) and never let an error from a registered adapter leak out.
- **`src/lib/observability/in-memory-metrics-port.ts`** (real implementation) — the test double / real minimal adapter, used by every unit test that asserts "a metric was recorded".
- **`src/lib/observability/adapters/prometheus-text-adapter.ts`** (real implementation) — a dependency-free, Bun-only Prometheus text-exposition adapter. It is not wired in automatically anywhere by default — a derived application adds `setMetricsPort(createPrometheusTextMetricsPort())` itself to use it; the OpenTelemetry adapter (planned, see §Optional Prometheus/OpenTelemetry integration below) follows an identical shape once it is written.
- **The default is always the no-op adapter.** Every offline/LAN deployment that never calls `setMetricsPort` pays zero I/O cost and needs no external collector whatsoever — this is the "offline/LAN operation runs without an external collector" prerequisite, satisfied by construction, not by a runtime check.

## Mandatory instrumentation points — a shared mechanism, not duplication per call site

The mandatory principle: provider/job/pool metrics must flow through the shared mechanism THAT ALREADY EXISTS, not be duplicated at every call site. Four of the five points below are ALREADY really wired; one is still a target:

- **Job run status/backlog (real implementation)** — a single function point (`buildResult` in `job-runner.ts`) that every `runJob` return path (lock acquire failed, skip-on-contention, success/partial, timeout/terminated, error) already passes through. `emitJobRunMetrics` is called once there — every job (audit purge, sync dispatcher, posting batch, payroll run) gets `job_run_total`/`job_run_duration_ms`/`job_run_item_count` for free.
- **Provider outcome/latency/circuit state (real implementation)** — a single function `getProviderCircuitBreaker()` that every provider call site (email, object storage, payment gateway, marketplace, Coretax, logistics, SSO) must go through — no call site calls `createCircuitBreaker` directly. The `decorateWithMetrics` wrapper in between is the single source of these metrics.
- **DB pool saturation (real implementation)** — a single place (`work-class.ts`'s `gates`) where `active`/`queue.length` ever changes (acquire, hand-off on release, decrement on release, timeout eviction). `emitWorkClassGauges(workClass)` is called at each of those points. `capacity-config.ts` also already calls `recordGauge` directly for the capacity metrics (`db_pool_capacity_*`).
- **HTTP request outcome/latency (real implementation, Issue #1287)** — a single function (`middleware.ts`'s `onRequest`) that every request passes through. The whole handler is wrapped in `instrumentHttpRequest` (`src/lib/observability/http-request-metrics.ts`), so every response-producing branch (rendered, redirect, early rejection) records `http_requests_total` and `http_request_duration_ms`, and an error thrown out of the handler is recorded as `500` and rethrown unchanged. Astro then renders `src/pages/500.ts` through the same middleware; that second pass is not recorded, so a failed request counts once (Issue #2283). Labels use Astro's static `routePattern` (e.g. `"/api/v1/finance/journals/[journalId]"` — a literal bracketed placeholder, never the concrete path); the helper additionally collapses anything that is not an absolute pattern, carries a query or fragment, or has a UUID or long digit run to `unmatched`, and unknown HTTP methods to `OTHER`. With the default no-op port the cost is two small label objects per request. **Not covered:** requests the adapter's static handler answers from `dist/client/` never reach the middleware, so static assets are not counted; and nothing registers a metrics adapter or exposes a scrape endpoint by default (`setMetricsPort(createPrometheusTextMetricsPort())` is the deployment's choice), so the series exist only in a deployment that does that.
- **ERP transaction posting/domain event (planned — new for this platform)** — a single chokepoint in the application/domain layer for every financial transaction posting, stock adjustment, or payroll run execution, following the same pattern: `transaction_posted_total`/`transaction_posting_duration_ms`, recorded from ONE wrapper/service, not scattered across every handler — waiting on the first finance/inventory/HR-payroll module. The same instrumentation pattern is ALREADY used outside ERP by existing domain code: `workflow-approval`'s `workflow-escalation.ts` (`workflow_escalation_total`), `domain-event-runtime`'s `dispatch-domain-events.ts` (`domain_event_dispatch_total`/`domain_event_delivery_backlog`), and several `src/pages/api/v1/workflows/**` routes (`workflow_recovery_action_total`).

## Cardinality and privacy (mandatory criteria)

Every metric the application emits must be declared in `METRIC_DEFINITIONS` with its complete label set, an `approxCardinality` estimate, and a `privacyNote`. A summary example of what is planned (the generic metric names are kept from the base; the ERP-specific rows are added as an illustration):

| Metric                                      | Type      | Labels                                                                | Approx. cardinality                     | Why it is bounded/private                                                                                                                                                                                                                                                |
| ------------------------------------------- | --------- | --------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `http_requests_total`                       | counter   | `method`, `routePattern`, `statusCode`                                | low thousands worst case                | `routePattern` is Astro's static route pattern (not a concrete id); `statusCode`/`method` are fixed enums.                                                                                                                                                               |
| `http_request_duration_ms`                  | histogram | `method`, `routePattern`                                              | ~1000 bound                             | Same as above.                                                                                                                                                                                                                                                           |
| `db_pool_work_class_active`                 | gauge     | `workClass`                                                           | fixed at 5                              | The `WorkClass` enum is fixed.                                                                                                                                                                                                                                           |
| `db_pool_work_class_queued`                 | gauge     | `workClass`                                                           | fixed at 5                              | The `WorkClass` enum is fixed.                                                                                                                                                                                                                                           |
| `job_run_total`                             | counter   | `jobName`, `status`                                                   | bounded                                 | `jobName` is a job-name literal hardcoded by the script; `status` is a fixed enum.                                                                                                                                                                                       |
| `job_run_duration_ms`                       | histogram | `jobName`                                                             | bounded                                 | Same.                                                                                                                                                                                                                                                                    |
| `provider_call_total`                       | counter   | `provider`, `outcome`                                                 | bounded                                 | `provider` is a bounded family prefix (see below), not the raw tenant-scoped registry key.                                                                                                                                                                               |
| `provider_call_http_class_total`            | counter   | `provider`, `statusClass` (`429`/`5xx`/`4xx`/`other`)                 | bounded (families x 4)                  | Closed four-value class, never the raw status; 2xx/3xx not emitted. Only call sites that see an HTTP status (telegram, cloudflare dns, object storage, SSO/OIDC, turnstile, email-mailketing, whatsapp-delivery, push-delivery, social_publishing, telegram-engagement). |
| `provider_circuit_state`                    | gauge     | `provider`                                                            | bounded                                 | Same. Encoded `0=closed, 1=half_open, 2=open`.                                                                                                                                                                                                                           |
| `channel_token_refresh_total`               | counter   | `provider`, `outcome`                                                 | at most 49 (7 providers x 7 outcomes)   | Closed provider list or `other`, closed outcome enum; never an id, token or code.                                                                                                                                                                                        |
| `channel_token_exchange_total`              | counter   | `provider`, `outcome`                                                 | at most 35 (7 providers x 5 outcomes)   | Same.                                                                                                                                                                                                                                                                    |
| `channel_token_connections`                 | gauge     | `provider`, `expiryBucket`                                            | exactly 30 (6 providers x 5 buckets)    | Closed buckets from `grant_state` and `expires_at`, never an instant.                                                                                                                                                                                                    |
| `channel_token_expiry_probe_failures_total` | counter   | none                                                                  | exactly 1                               | No label at all, not even the tenant.                                                                                                                                                                                                                                    |
| `transaction_posted_total`                  | counter   | `module` (`finance`/`inventory`/`hr_payroll`), `outcome`              | bounded (module count x fixed outcomes) | `module` is a fixed literal enum, not a transaction/tenant id; never a journal number/amount.                                                                                                                                                                            |
| `transaction_posting_duration_ms`           | histogram | `module`                                                              | bounded                                 | Same.                                                                                                                                                                                                                                                                    |
| `sync_backlog_size`                         | gauge     | `integration` (`payment_gateway`/`marketplace`/`coretax`/`logistics`) | bounded                                 | A fixed external-integration enum — the count of undelivered outbox items per integration, not the payload content.                                                                                                                                                      |

**Labels that need a dedicated bounding mechanism**: a provider circuit-breaker registry key can be tenant-scoped (e.g. `sso-oidc-discovery:<tenantId>:<providerKey>`, or for ERP: `payment-gateway:<tenantId>:<providerKey>`). Putting that raw string in a metric label would BE BOTH — a tenant-id leak and unbounded cardinality. The bounding function (`deriveProviderFamilyLabel`, kept from the base) keeps only the literal, code-hardcoded prefix before the first `:` — every provider call site in this repo follows the same "literal-category-prefix, optional dynamic `:`-suffix" convention, so one generic split rule is enough.

**No tenant id, unbounded id-bearing route, email/IP, object key, token, account/NPWP number, transaction amount, or conversation content may appear in any label** — every value must be a member of a fixed enum or a code literal string, never data originating from a request body, a tenant record, or financial/personal data.

## Processes per node (ADR-0172, Issue #1506)

Applies only when `APP_PROCESS_COUNT` is above 1 (the default 1 changes nothing).

- **Process label.** The primary gives each worker a stable slot number (1 to N, reused by the replacement after a restart) in `APP_WORKER_ID`. A worker's structured log lines carry `workerId` and `processRole: "worker"`; the primary's carry `processRole: "primary"` (its `workerId` field, where present, names the worker the line is about). Every metric series a worker records gains a `workerId` label, injected by `recordCounter`/`recordHistogram`/`recordGauge` and not declared per metric, so per-process gauges (work-class gates, pool capacity) from different processes no longer overwrite one another. The value is a small decimal accepted by one validator (`currentWorkerId`); it carries no personal data and multiplies each metric's cardinality by at most N (at most the node's vCPU count). A caller cannot override it.
- **Verification of the metrics adapter (required by the ADR).** At the time of this change **no adapter is registered anywhere in `src/` or `scripts/`** (`setMetricsPort` has no runtime call site) and **no scrape route exists**: the default is the no-op port, so nothing is aggregated and nothing is exposed. The optional Prometheus text adapter is in-memory and per process. The smallest correct option is therefore to label, not to aggregate: when an operator wires an adapter, each worker holds its own series, distinguished by `workerId`. A scrape route behind the shared port would reach an arbitrary worker, so wiring one for N > 1 needs either a per-process port or supervisor-side aggregation; that is a deployment decision deliberately not built here.
- **Health.** The primary broadcasts a snapshot (slot number and `starting`/`up`/`restarting`, nothing else) over the cluster IPC channel on every change and when a worker starts listening. `GET /api/v1/health` on a supervised worker returns `status: "degraded"` plus a `processes` object while any slot is not `up`, and also before the worker has been told anything (fail closed). The HTTP status stays 200 because this endpoint is liveness (see `Dockerfile.production`); the failure the orchestrator must see remains the primary exiting non-zero when the restart budget is spent. At the default count the body is unchanged.

## Delivery-queue health (Issue #1412)

`queue_pending_count`, `queue_oldest_due_age_seconds`, `queue_expired_lease_count` (gauges) and `queue_uncertain_outcome_total` (counter) carry a single `queue` label from a code-defined set (`email`, `whatsapp`, `telegram`, `push`, `object_sync`; plus `social_publishing` and `telegram_engagement` for the counter) — about 20 series, never a tenant id. The gauges are a per-run, per-process snapshot aggregated across the tenants one dispatch run visited, recorded from `src/lib/observability/queue-health.ts` inside the dispatchers that already iterate tenants (never on a request path). Because the dispatchers are short-lived cron jobs and no adapter is registered by default, each also prints a fixed job-log line, `<job> queue — pending=N oldestDueAgeSeconds=N expiredLeases=N`. The inventory of what exists versus what was added, the multi-process caveats (a circuit breaker is per process, not a global provider oracle), and the operator procedure are in [`provider-outage-runbook.md`](provider-outage-runbook.md).

## Social token ingress (ADR-0174 section 4, Issue #1473 slice S4)

Four series describe the exchange and refresh jobs of the social token ingress (`channel_accounts`, run as the role `awcms_social_token`): `channel_token_refresh_total{provider,outcome}` (counter; outcomes `refreshed`, `failed`, `reauthorisation_required`, `lease_contended`, `lease_lost`, `circuit_open`, `error`), `channel_token_exchange_total{provider,outcome}` (counter; `activated`, `derived`, `failed`, `orphan_failed`, `error`) and `channel_token_connections{provider,expiryBucket}` (gauge; `expired`, `within_7d`, `within_14d`, `later`, `no_expiry`). `provider` is one of the six social providers (`facebook`, `instagram`, `threads`, `tiktok`, `youtube`, `linkedin`) or `other`; every other label value is a closed enum. At most 49, 35 and 30 series, never a tenant, connection or account id, a scope, a token, an authorisation code or a failure code (the failure code stays in the audit row: it is a per-connector vocabulary this registry cannot bound).

- **`lease_contended` versus `lease_lost`.** `lease_contended` is a race lost BEFORE any provider call (another run held the lease); `lease_lost` is a swap refused AFTER the provider was called (the lease version or the grant changed under the attempt), which for a provider that rotates the refresh token is the more serious of the two.
- **The gauge is a per-run snapshot, not a fleet total.** The refresh job reads the live (`active` or `expired`) grants of each tenant it visits, sums them in process and sets EVERY provider and bucket, zeros included, so a bucket that emptied reads 0 instead of keeping its last value. `within_7d` is the visible warning of ADR-0174 (a long-lived token still unrenewed with a week left means the refresh is failing or not running) and `within_14d` is the refresh window; both are the ADR's long-lived values, and a short-lived provider's connector declares its own.
- **No adapter, so a log line.** The jobs are short-lived cron processes and no adapter is registered by default (see the verification under "Processes per node"), so the refresh job also prints `social-publishing:token-refresh health — expiry <provider>=<bucket>:<n> ...` (non-empty cells only, `expiry none` when nothing is live) beside its counts line. A probe that fails makes the snapshot UNKNOWN, not zero: the gauge is not set for that run, `channel_token_expiry_probe_failures_total` (no label, not even which tenant) counts the tenants not probed, the line reads `expiry unknown (N tenants not probed)` and the job exits non-zero; refreshing is unaffected.
- **Where it is recorded.** `src/modules/channel-accounts/application/token-metrics.ts`, from `token-refresh-run.ts` and `token-exchange-run.ts` after the deciding transaction committed (a rolled-back pass leaves no count). The operator status on `/admin/channel-accounts` is a separate, per-grant read (the `channel_accounts` README, "Operator status and outcome metrics").

## Passkey verification outcomes (ADR-0168 S3 prerequisite, Issue #1608)

`webauthn_verification_total{operation,outcome}` (counter) is incremented once per call of `verifyRegistration` or `verifyAssertion`. `operation` is `registration` or `assertion`; `outcome` is `ok` or one reason class of `WebAuthnRejectReason` (`malformed`, `client_data`, `challenge`, `origin`, `rp_id`, `flags`, `credential`, `algorithm`, `signature`, `counter_quarantine`, `counter_synced`, `internal`): at most 26 series per process (times at most N `workerId` values on a multi-process node: `recordCounter` injects that label, see "Processes per node"), never a credential id, challenge, origin, principal or tenant. `internal` means an exception that is not a consequence of the input (a programmer defect or a misconfigured caller); it is also logged once as `webauthn.verifier.internal_error` with the sanitised error. Alert on any non-zero `internal`; a spike of `malformed` is hostile or broken input. The reason class is internal-only and never reaches an HTTP response (ADR-0168 A9). The verifier is not called from any endpoint until S3, so the series are empty until then.

## Reading p95 from the HTTP histogram

`http_request_duration_ms` is a histogram in milliseconds with the adapter's bucket boundaries (`DEFAULT_HISTOGRAM_BUCKETS_MS` for the bundled Prometheus text adapter: 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000 ms), so p95 is read per route pattern from the cumulative buckets, never from a mean. With Prometheus:

```promql
histogram_quantile(
  0.95,
  sum by (le, routePattern) (rate(http_request_duration_ms_bucket[5m]))
)
```

Add `method` to the `by` clause to split reads from writes. The estimate is only as fine as the bucket boundaries around the target (a 500 ms target needs a boundary at or near 500), and a route class with very few requests in the window gives a noisy p95; judge a target over a long enough window or under a load test (#1283), not from a quiet minute.

## Initial SLI/SLOs and burn-rate guidance

These are INITIAL targets for a derived application/operations team to tune, not a contractual commitment. Every SLI is computable directly from the metrics above; a real alerting backend (Prometheus recording rules/alertmanager, or an OpenTelemetry equivalent) is where the actual burn-rate maths runs — this base does not ship it (avoiding coupling to one particular SaaS).

| SLO                                         | SLI (derived from)                                                       | Initial target                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| HTTP availability                           | `1 - (http_requests_total{statusCode=~"5.."} / http_requests_total)`     | 99.9% over rolling 28 days                                                    |
| HTTP latency                                | p95 `http_request_duration_ms` per `routePattern`                        | < 500ms for `interactive`-class routes                                        |
| DB pool headroom                            | `db_pool_work_class_active / max` per `workClass`                        | < 0.8 for 99% of 5-minute windows, `critical_transaction`/`interactive`       |
| Job success rate                            | `job_run_total{status="success"} / job_run_total` per `jobName`          | ≥ 99% over rolling 7 days                                                     |
| Provider circuit availability               | the fraction of time `provider_circuit_state != 2 (open)` per `provider` | ≥ 99.5% over rolling 7 days                                                   |
| **On-time transaction posting (ERP)**       | p95 `transaction_posting_duration_ms` per `module`                       | < 2 seconds for synchronous `finance`/`inventory` posting                     |
| **External integration sync backlog (ERP)** | `sync_backlog_size` per `integration`                                    | < 100 pending items within a 15-minute window for `payment_gateway`/`coretax` |

**Burn-rate guidance** (multi-window, multi-burn-rate — the same shape as the Google SRE workbook approach, adapter-agnostic):

- **Fast burn** (page immediately): the error budget is consumed at >14.4x the sustainable rate over a 5-minute AND a 1-hour window at once.
- **Slow burn** (ticket, not a page): the error budget is consumed at >1x up to >6x the sustainable rate over a 6-hour AND a 3-day window.
- Apply the same two-window pattern to EVERY SLO above, including the new ERP SLOs (e.g. "posting latency slow-burn" catches a gradual regression before the 7-day average crosses the threshold).

## Dashboard/runbook example (no SaaS coupling)

A minimal dashboard needs five panel groups (four generic + one ERP), one per connected source above:

1. **HTTP** — request rate per `statusCode` class, p50/p95/p99 latency per `routePattern`.
2. **Database pool** — the `db_pool_work_class_active`/`max` ratio and `db_pool_work_class_queued` per `workClass`, plus `provider_circuit_state{provider="database"}`.
3. **Jobs** — `job_run_total` per `status` per `jobName` (stacked bar), p95 `job_run_duration_ms` per `jobName`.
4. **Providers** — `provider_circuit_state` per `provider`, `provider_call_total` per `outcome`, p95 `provider_call_duration_ms`.
5. **ERP transactions** — `transaction_posted_total` per `module`+`outcome`, p95 `transaction_posting_duration_ms` per `module`, `sync_backlog_size` per `integration` as a backlog trend.

**Runbook — action steps per signal:**

| Signal appears                                                            | First check                                                                                                        | Likely fix                                                                                                                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `http_requests_total{statusCode=~"5.."}` spikes                           | Correlate `routePattern` + the time window against the structured log (`correlationId`)                            | Roll back the deploy that caused it, or fix the specific handler.                                                                               |
| `db_pool_work_class_*` saturated for `critical_transaction`/`interactive` | Check `provider_circuit_state{provider="database"}` — is the DB itself degraded, or is it a slow-query regression? | Scale `DATABASE_POOL_MAX`, or find/fix the slow query.                                                                                          |
| `job_run_total{status="failed"}` spikes for one `jobName`                 | Pull that job's structured logs for the sanitised `error`/`retryClassification`                                    | Fix the cause; a `retryable` classification means the next scheduled tick self-heals.                                                           |
| `provider_circuit_state{provider=X}` at `open` (2)                        | Check that provider's health-check endpoint if it has one, and its outage status page                              | Wait for the breaker's half-open trial, or escalate to the provider if the outage is externally confirmed.                                      |
| `sync_backlog_size{integration="coretax"}` keeps rising                   | Check `provider_circuit_state{provider="coretax"}` and the related dispatcher logs                                 | Wait for the breaker to recover, or investigate Coretax credentials/quota; do not raise dispatcher concurrency without checking the root cause. |

## Authorized dependency health endpoint (planned)

`GET /api/v1/logs/observability/dependency-health` — the AUTHORIZED counterpart of `/api/v1/health` (public liveness) and `/api/v1/database/pool/health` (local aggregate without authentication). Requires a valid session and the `logging.observability.read` permission. Response shape:

```json
{
  "data": {
    "generatedAt": "2026-07-14T04:00:00.000Z",
    "localDependencies": [
      {
        "name": "database",
        "status": "healthy",
        "circuitBreakerState": "closed",
        "workClasses": [
          {
            "workClass": "critical_transaction",
            "active": 0,
            "max": 10,
            "queued": 0
          }
        ]
      }
    ],
    "optionalProviders": [
      { "family": "email", "circuitBreakerState": "closed" },
      { "family": "payment-gateway", "circuitBreakerState": "open" }
    ]
  }
}
```

`optionalProviders` never exposes the raw circuit-breaker registry key — only the bounded `family` label (the same bounding function the metrics layer uses). A provider that has never been called simply has no entry. If more than one registered breaker maps to the same family (e.g. two tenants' payment-gateway breakers), the WORST state is reported for that family — one aggregate signal, never a per-tenant breakdown.

## Optional Prometheus/OpenTelemetry integration (not coupled to the core runtime)

```ts
// The derived application's own bootstrap — NOT part of this base's default
// runtime path.
import { setMetricsPort } from "src/lib/observability/metrics-port";
import { createPrometheusTextMetricsPort } from "src/lib/observability/adapters/prometheus-text-adapter";

const prometheus = createPrometheusTextMetricsPort();
setMetricsPort(prometheus);

// Expose it to the Prometheus scraper through a NEW route the derived
// application adds itself — deliberately not shipped here, because the
// scrape-endpoint exposure policy (network-restricted? admin-only? a separate
// port?) is a deployment decision, not something this base decides on the
// derived application's behalf:
// return new Response(prometheus.renderPrometheusText(), {
//   headers: { "content-type": "text/plain; version=0.0.4" }
// });
```

The OpenTelemetry adapter follows an identical shape: implement the three `MetricsPort` methods against `@opentelemetry/api`'s Counter/Histogram/Gauge instruments, rather than the in-memory map the Prometheus adapter uses. It is not included as real code in this base to avoid an unused dependency — `prometheus-text-adapter.ts` is the pattern to copy.

## Testing (planned)

- `tests/unit/observability-metrics-port.test.ts` — the default no-op never throws, label filtering (dropping undeclared keys), adapter error containment.
- `tests/unit/observability-in-memory-metrics-port.test.ts` — the in-memory adapter's counter/histogram/gauge accumulation semantics.
- `tests/unit/observability-prometheus-adapter.test.ts` — representative exposition-format rendering of the Prometheus adapter.
- `tests/unit/job-runner-metrics.test.ts`, `tests/unit/circuit-breaker-metrics.test.ts`, `tests/unit/work-class-metrics.test.ts` — each hook point, including the reduction of a tenant-scoped key to a bounded family label.
- `tests/unit/observability-metrics-performance.test.ts` — load/smoke evidence: tens of thousands of `recordCounter`/`recordHistogram`/`recordGauge` calls finish well under 1 second, both for the default no-op and for a real adapter — proving the label-filtering + error-containment wrapper adds no material per-request overhead.
- `tests/integration/observability-dependency-health.integration.test.ts` — the authorized endpoint against a real PostgreSQL: the tenant/auth requirements, the database dependency with a healthy closed circuit, and an open provider circuit reported under its bounded family label with the raw tenant-scoped key/tenant id proven absent from the response body.

## Related: performance suite

[`performance-suite.md`](performance-suite.md)'s `saturation-and-recovery` scenario reads back the REAL `db_pool_work_class_active`/`db_pool_work_class_queued`/`db_pool_work_class_rejected_total` signals this document describes (via `getWorkClassSaturation()` — with no second accounting mechanism) as its recovery evidence, and its report artifact also captures process CPU/memory plus connection/lock signals derived from `pg_stat_activity`/`pg_locks` — read-only samples, not new metrics-port entries.
