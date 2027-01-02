/**
 * Metrics port (Issue #698, epic #679 platform-hardening — "operational
 * proof" wave). Complements, does NOT replace, the structured logger
 * (`src/lib/logging/logger.ts`, Issue #447) or the audit trail
 * (`src/modules/logging/application/audit-log.ts`, doc 10): those two record
 * discrete, per-event, high-detail facts (what happened, to whom, when, with
 * what free-text detail). This module records low-cardinality numeric
 * AGGREGATES (how many, how fast, how saturated) meant to be scraped/pushed
 * to a time-series backend at a fixed, small cost regardless of traffic
 * volume — a different concept, not a rename of logging.
 *
 * Same extension-point shape as `setLogSink`/`getLogSink`
 * (`src/lib/logging/logger.ts`): the default adapter is a total no-op (zero
 * I/O, zero allocation beyond a couple of object literals), so every
 * offline/LAN deployment that never calls `setMetricsPort` pays no runtime
 * cost and needs no external collector — satisfying the issue's "Offline/LAN
 * operation works with no external collector" guardrail by construction. A
 * deployment registers its own adapter (Prometheus text exposition,
 * OpenTelemetry, anything else) via `setMetricsPort`; see
 * `./adapters/prometheus-text-adapter.ts` for a worked, dependency-free
 * example.
 *
 * Guardrails (Issue #698 issue body, non-negotiable):
 * - No tenant IDs, unbounded-ID routes, email/IP, object keys, tokens,
 *   prompts, or conversation content in ANY label, ever.
 * - Every metric this codebase emits is declared in `METRIC_DEFINITIONS`
 *   below with its full label set, an `approxCardinality` estimate, and a
 *   `privacyNote` — this is the "documented cardinality and privacy review"
 *   the issue's first acceptance criterion asks for. `MetricName` is a
 *   compile-time union derived from this registry's keys, so a call site
 *   CANNOT emit an undeclared metric name — adding one always means adding a
 *   reviewed `METRIC_DEFINITIONS` entry first, never an ad hoc string at a
 *   call site.
 * - `recordCounter`/`recordHistogram`/`recordGauge` are the ONLY way
 *   application code emits metrics — never call a registered `MetricsPort`
 *   adapter directly. They silently DROP any label key not declared in that
 *   metric's `allowedLabelKeys` (defense in depth: even a future call-site
 *   bug that tries to pass, say, a raw path or an id can never actually
 *   reach an adapter) and never let an adapter's own thrown error escape —
 *   mirroring `log()`'s sink-error containment in `logger.ts` — so a broken
 *   or slow third-party adapter can never break request/job processing.
 * - Metrics are NEVER an authorization source — nothing in this module (or
 *   anything that calls it) may read a metric value to make an ABAC/RLS/
 *   authentication decision.
 */
import { safeErrorDetail } from "../logging/error-sanitizer";
import { currentWorkerId } from "../server/supervisor-status";

export type MetricLabels = Record<string, string>;

/** The full contract every metrics adapter (no-op, in-memory, Prometheus, OpenTelemetry, ...) implements. Deliberately tiny — three methods, no adapter lifecycle/flush/close, matching `LogSink`'s minimalism. */
export type MetricsPort = {
  incrementCounter(name: string, labels: MetricLabels, value: number): void;
  observeHistogram(name: string, valueMs: number, labels: MetricLabels): void;
  setGauge(name: string, value: number, labels: MetricLabels): void;
};

export type MetricType = "counter" | "histogram" | "gauge";

export type MetricDefinition = {
  /** Same string as this entry's key — kept as a field too so an adapter rendering exposition text (e.g. Prometheus `# HELP`/`# TYPE`) can iterate `Object.values(METRIC_DEFINITIONS)` without re-deriving it. */
  name: string;
  type: MetricType;
  description: string;
  /** The ONLY label keys `recordCounter`/`recordHistogram`/`recordGauge` will ever forward to an adapter for this metric — anything else passed in is silently dropped before the adapter ever sees it. */
  allowedLabelKeys: readonly string[];
  /** Human-readable upper bound on distinct label-value combinations, given every `allowedLabelKeys` value comes from a fixed, code-defined enum (never tenant/user/request-supplied free text) — see each entry's own note for why its inputs are bounded. */
  approxCardinality: string;
  /** Why this metric's labels cannot leak a tenant id, unbounded route id, email/IP, object key, token, prompt, or conversation content (Issue #698 guardrail). */
  privacyNote: string;
};

const PRIVACY_NOTE_CODE_DEFINED_ENUM =
  "All label values are drawn from a fixed, code-defined enum/allow-list (HTTP method, Astro's static route pattern, HTTP status code, work-class name, job name, job status, provider family, circuit-breaker state) — never a tenant id, raw request path with an id in it, email, IP, object key, token, or free text.";

/**
 * Every metric this codebase is allowed to emit. Adding a metric or a label
 * key means adding/extending an entry HERE first (compile-time enforced via
 * `MetricName` below) — never inventing a name inline at a call site.
 */
export const METRIC_DEFINITIONS = {
  http_requests_total: {
    name: "http_requests_total",
    type: "counter",
    description:
      "Count of completed HTTP responses, by method/route-pattern/status code.",
    allowedLabelKeys: ["method", "routePattern", "statusCode"],
    approxCardinality:
      "~7 HTTP methods x ~150 Astro route patterns (file-based, static — never a concrete id) x ~20 realistically-used status codes ≈ low thousands worst case, far fewer in practice.",
    privacyNote:
      'routePattern is Astro\'s own static route-matching pattern (e.g. "/api/v1/modules/[moduleKey]/health"), the bracketed placeholder literal — NEVER the concrete id from the actual request. ' +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  http_request_duration_ms: {
    name: "http_request_duration_ms",
    type: "histogram",
    description: "Request handling latency in milliseconds.",
    allowedLabelKeys: ["method", "routePattern"],
    approxCardinality: "~7 methods x ~150 route patterns ≈ ~1000 series bound.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_work_class_active: {
    name: "db_pool_work_class_active",
    type: "gauge",
    description:
      "Current in-flight request count per database work class (src/lib/database/work-class.ts).",
    allowedLabelKeys: ["workClass"],
    approxCardinality:
      "Exactly 6 — the fixed WorkClass enum (critical_transaction, interactive, reporting, background_sync, maintenance, realtime_stream).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_work_class_queued: {
    name: "db_pool_work_class_queued",
    type: "gauge",
    description:
      "Current FIFO-queued waiter count per database work class (backpressure signal).",
    allowedLabelKeys: ["workClass"],
    approxCardinality: "Exactly 6 — same fixed WorkClass enum.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_work_class_rejected_total: {
    name: "db_pool_work_class_rejected_total",
    type: "counter",
    description:
      "Count of database work-class acquisitions rejected immediately (Issue #743) because the bounded FIFO queue for that class was already full — distinct from a queued caller that later timed out (see db_pool_work_class_wait_ms's outcome label).",
    allowedLabelKeys: ["workClass"],
    approxCardinality: "Exactly 6 — same fixed WorkClass enum.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  auth_password_hash_active: {
    name: "auth_password_hash_active",
    type: "gauge",
    description:
      "Argon2id hash/verify operations currently running under the auth_hash gate (src/lib/auth/password-hash-gate.ts, Issue #1962).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 series (no labels).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  auth_password_hash_queued: {
    name: "auth_password_hash_queued",
    type: "gauge",
    description:
      "Callers waiting in the bounded FIFO queue of the auth_hash gate (Issue #1962).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 series (no labels).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  auth_password_hash_rejected_total: {
    name: "auth_password_hash_rejected_total",
    type: "counter",
    description:
      "Argon2id operations the auth_hash gate refused (answered 503 AUTH_BUSY), by reason: queue_full (refused at once), timeout (waited the queue timeout), aborted (the client went away while queued).",
    allowedLabelKeys: ["reason"],
    approxCardinality: "Exactly 3 — queue_full, timeout, aborted.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_work_class_wait_ms: {
    name: "db_pool_work_class_wait_ms",
    type: "histogram",
    description:
      "How long a caller that had to queue for a database work-class slot (Issue #743) waited, in milliseconds — the 'saturation duration' operational signal. Only recorded for callers that actually queued (immediate, non-saturated acquisitions are not observed here); outcome distinguishes eventually acquiring a slot from timing out.",
    allowedLabelKeys: ["workClass", "outcome"],
    approxCardinality:
      "5 work classes x 2 outcomes (acquired, timeout) = 10 series bound.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_capacity_configured_connections: {
    name: "db_pool_capacity_configured_connections",
    type: "gauge",
    description:
      "This process's configured Bun.SQL pool max, per database process class (Issue #743, src/lib/database/capacity-config.ts) — a per-process, per-class signal, refreshed whenever GET /api/v1/database/pool/health is called.",
    allowedLabelKeys: ["processClass"],
    approxCardinality:
      "Exactly 3 — the fixed ProcessClass enum (app, worker, setup).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_capacity_estimated_total_connections: {
    name: "db_pool_capacity_estimated_total_connections",
    type: "gauge",
    description:
      "sum(instance_count[class] x pool_max[class]) across every process class, as estimated from THIS process's own capacity configuration (Issue #743) — reported for both the 'expected' and worst-case 'max' configured instance-count scenarios.",
    allowedLabelKeys: ["scenario"],
    approxCardinality: "Exactly 2 — scenario is 'expected' or 'max'.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  db_pool_capacity_approved_budget: {
    name: "db_pool_capacity_approved_budget",
    type: "gauge",
    description:
      "The configured approved PostgreSQL/PgBouncer connection budget (DATABASE_CAPACITY_APPROVED_CONNECTIONS, Issue #743) this process is validating itself against — a single number, no labels.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  job_run_total: {
    name: "job_run_total",
    type: "counter",
    description:
      "Count of shared worker-runner (src/lib/jobs/job-runner.ts) job runs, by job name and outcome status.",
    allowedLabelKeys: ["jobName", "status"],
    approxCardinality:
      "~20 known job names (one per `bun run <script>` job definition, a fixed set declared in package.json/module descriptors, never tenant input) x 6 JobStatus values ≈ ~120 series bound.",
    privacyNote:
      'jobName is the literal `JobDefinition.name` a script hardcodes at its own call site (e.g. "logs:audit:purge") — never a tenant id or per-run identifier. ' +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  job_run_duration_ms: {
    name: "job_run_duration_ms",
    type: "histogram",
    description: "Shared worker-runner job run duration in milliseconds.",
    allowedLabelKeys: ["jobName"],
    approxCardinality: "~20 known job names.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  job_run_item_count: {
    name: "job_run_item_count",
    type: "gauge",
    description:
      "Latest per-run named item count reported by a job handler's JobHandlerResult.itemCounts (e.g. { purged: 120 }) — a backlog/throughput signal, not a cumulative total.",
    allowedLabelKeys: ["jobName", "itemName"],
    approxCardinality:
      '~20 known job names x a handful of code-defined counter names per job (e.g. "purged", "tenantsChecked") ≈ low hundreds bound — itemName is always a literal object key a job handler writes in its own source, never request/tenant-supplied.',
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  provider_call_total: {
    name: "provider_call_total",
    type: "counter",
    description:
      "Count of outbound provider/database calls observed through a circuit breaker (src/lib/database/circuit-breaker.ts), by provider family and outcome.",
    allowedLabelKeys: ["provider", "outcome"],
    approxCardinality:
      "~10 known provider families (database, email, object-storage, turnstile, tenant-domain-cloudflare-dns, sso-oidc-discovery, sso-oidc-jwks, sso-oidc-token, google-oauth-token, google-oauth-jwks) x 2 outcomes ≈ ~20 series bound.",
    privacyNote:
      '`provider` is derived by `deriveProviderFamilyLabel` (circuit-breaker.ts), which keeps only the literal, code-hardcoded prefix before the first ":" of a breaker\'s registry key — e.g. "sso-oidc-discovery:<tenantId>:<providerKey>" becomes just "sso-oidc-discovery". This is the specific mechanism that keeps a per-tenant-scoped breaker key (Issue #610) from ever reaching a metric label. ' +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  provider_call_duration_ms: {
    name: "provider_call_duration_ms",
    type: "histogram",
    description: "Outbound provider/database call latency in milliseconds.",
    allowedLabelKeys: ["provider"],
    approxCardinality: "~10 known provider families.",
    privacyNote:
      "Same `deriveProviderFamilyLabel` bounding as provider_call_total. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  provider_call_http_class_total: {
    name: "provider_call_http_class_total",
    type: "counter",
    description:
      "Count of provider HTTP responses by provider family and a closed status class (Issue #1412): 429 (rate limited), 5xx (provider fault), 4xx (other client error), other. Complements provider_call_total, which only knows success/failure; this is the provider-outage versus our-own-fault signal. Only emitted by call sites that actually see an HTTP status (telegram delivery, cloudflare dns, object storage, SSO/OIDC, turnstile, email-mailketing, whatsapp-delivery, push-delivery, social_publishing, telegram-engagement).",
    allowedLabelKeys: ["provider", "statusClass"],
    approxCardinality:
      "At most ~15 provider families (the ~10 breaker families plus the family literals email-mailketing, whatsapp-delivery, push-delivery, social_publishing, telegram-engagement; each a code-hardcoded prefix) x 4 code-defined status classes (429, 5xx, 4xx, other) = ~60 series bound; 2xx/3xx are deliberately NOT emitted (provider_call_total covers success).",
    privacyNote:
      "`statusClass` is produced by `classifyProviderHttpStatus` and can only be one of four literals — never the raw status, a body, a header or a provider retry hint. `provider` follows the same `deriveProviderFamilyLabel` bounding as provider_call_total. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #1473 (ADR-0174 section 4, slice S4) — the social token ingress.
  // `provider` is one of the six code-defined social providers whose tokens
  // `awcms_social_token` manages (`SOCIAL_TOKEN_PROVIDERS`), anything else
  // collapses to `other`; `outcome` and `expiryBucket` are closed enums. Never
  // a tenant, connection or account id, a token, a code or a failure code (the
  // failure code is the audit row's, a per-connector vocabulary this registry
  // cannot bound).
  channel_token_refresh_total: {
    name: "channel_token_refresh_total",
    type: "counter",
    description:
      "Count of token-refresh attempts of the social token ingress by provider and outcome (refreshed, failed, reauthorisation_required, lease_contended, lease_lost, circuit_open, error). lease_contended is a race lost BEFORE any provider call; lease_lost is a swap refused AFTER one. Per run and per process.",
    allowedLabelKeys: ["provider", "outcome"],
    approxCardinality:
      "6 social providers (+ other) x 7 outcomes = 49 series bound.",
    privacyNote:
      "`provider` is the closed social-provider list or `other`; `outcome` is a closed seven-value enum. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  channel_token_exchange_total: {
    name: "channel_token_exchange_total",
    type: "counter",
    description:
      "Count of authorisation-code exchanges of the social token ingress by provider and outcome (activated, derived, failed, orphan_failed, error). Per run and per process.",
    allowedLabelKeys: ["provider", "outcome"],
    approxCardinality:
      "6 social providers (+ other) x 5 outcomes = 35 series bound.",
    privacyNote:
      "`provider` is the closed social-provider list or `other`; `outcome` is a closed five-value enum. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  channel_token_connections: {
    name: "channel_token_connections",
    type: "gauge",
    description:
      "Live (active or expired) social provider authorisations by provider and days-to-expiry bucket (expired, within_7d, within_14d, later, no_expiry): the population the refresh job works on and the 7-day warning of ADR-0174. A per-run snapshot aggregated across the tenants one refresh run visited, not a fleet total; every cell is set on each run, zeros included.",
    allowedLabelKeys: ["provider", "expiryBucket"],
    approxCardinality:
      "Exactly 6 social providers x 5 buckets = 30 series (plus the injected workerId when APP_PROCESS_COUNT > 1).",
    privacyNote:
      "`provider` is the closed social-provider list; `expiryBucket` is a closed five-value enum computed from `grant_state` and `expires_at`, never an expiry instant. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  channel_token_expiry_probe_failures_total: {
    name: "channel_token_expiry_probe_failures_total",
    type: "counter",
    description:
      "Count of tenants whose days-to-expiry probe failed in a token-refresh run (Issue #1473 slice S4). When any probe failed the channel_token_connections gauge is NOT set for that run (a partial snapshot would read as an all-clear), so this counter is what makes the blindness visible. Per run and per process.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 series: unlabeled.",
    privacyNote:
      "No label at all: not even which tenant failed (a tenant id is never a label). " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  provider_circuit_state: {
    name: "provider_circuit_state",
    type: "gauge",
    description:
      "Current circuit-breaker state per provider family, encoded 0=closed, 1=half_open, 2=open.",
    allowedLabelKeys: ["provider"],
    approxCardinality: "~10 known provider families.",
    privacyNote:
      "Same `deriveProviderFamilyLabel` bounding as provider_call_total. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #742 (epic #738 platform-evolution) — domain-event-runtime
  // outbox/dispatcher observability. `consumerName` is always one of the
  // small, fixed, code-defined `DOMAIN_EVENT_CONSUMERS` registry entries
  // (`src/modules/domain-event-runtime/infrastructure/consumer-registry.ts`)
  // — never tenant/request input, same bounding rationale as `jobName`
  // above.
  domain_event_dispatch_total: {
    name: "domain_event_dispatch_total",
    type: "counter",
    description:
      "Count of domain-event delivery dispatch attempts, by consumer and outcome (delivered/retried/dead_letter/skipped) — also the source for retry-rate (retried / total).",
    allowedLabelKeys: ["consumerName", "outcome"],
    approxCardinality:
      "A handful of registered consumer names (2 today) x 4 outcome values ≈ low tens of series.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  domain_event_delivery_backlog: {
    name: "domain_event_delivery_backlog",
    type: "gauge",
    description:
      "Current count of domain-event deliveries per consumer in a non-terminal-success state — status=pending is consumer lag/checkpoint distance, status=dead_letter is the DLQ count.",
    allowedLabelKeys: ["consumerName", "status"],
    approxCardinality:
      "A handful of registered consumer names (2 today) x 2 status values (pending, dead_letter) ≈ low tens of series.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  domain_event_delivery_oldest_pending_seconds: {
    name: "domain_event_delivery_oldest_pending_seconds",
    type: "gauge",
    description:
      "Age in seconds of the oldest still-pending domain-event delivery per consumer — outbox lag signal.",
    allowedLabelKeys: ["consumerName"],
    approxCardinality: "A handful of registered consumer names (2 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #1412 — provider-outage observability for the lease-based delivery
  // queues. `queue` is one of the fixed `DELIVERY_QUEUES` literals declared in
  // `queue-health.ts` (never a tenant id, table row, or provider response):
  // the series are AGGREGATED across tenants in-process before they are
  // recorded, so a gauge is never overwritten by whichever tenant ran last.
  queue_pending_count: {
    name: "queue_pending_count",
    type: "gauge",
    description:
      "Rows waiting to be delivered (queued/retry_wait/pending) in a delivery queue, summed across the tenants one dispatch run visited — a per-process, per-run snapshot, not a global total.",
    allowedLabelKeys: ["queue"],
    approxCardinality: "One series per delivery queue (5 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  queue_oldest_due_age_seconds: {
    name: "queue_oldest_due_age_seconds",
    type: "gauge",
    description:
      "Age in seconds of the longest-overdue waiting row in a delivery queue (now minus its due time), the maximum across the tenants one dispatch run visited. 0 when nothing is overdue. A provider outage shows up here long before it shows up as failed rows.",
    allowedLabelKeys: ["queue"],
    approxCardinality: "One series per delivery queue (5 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  queue_expired_lease_count: {
    name: "queue_expired_lease_count",
    type: "gauge",
    description:
      "Rows still in the transient claim status whose lease has already expired — a worker died or hung mid-send. The next pass re-claims them as an uncertain redelivery; a number that does not fall means no dispatcher is running.",
    allowedLabelKeys: ["queue"],
    approxCardinality: "One series per delivery queue (5 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  queue_uncertain_outcome_total: {
    name: "queue_uncertain_outcome_total",
    type: "counter",
    description:
      "Deliveries whose outcome the dispatcher could not establish (provider may have accepted: expired-lease redelivery, timeout after the request left, needs_reconciliation) — each one needs the operator runbook, not a blind retry.",
    allowedLabelKeys: ["queue"],
    approxCardinality:
      "One series per delivery queue that reports an uncertain outcome (3 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #746 (epic #738 platform-evolution Wave 2) — business-scope
  // assignments/SoD observability. `scopeType` is a small, code-defined
  // set today (only "office" resolves) but is technically operator/
  // deployment-declared (a future organization module could register more)
  // — bounded by convention (short lowercase snake_case identifiers,
  // never a UUID/tenant id), same class of bound `provider`/`jobName`
  // already rely on.
  business_scope_assignments_active: {
    name: "business_scope_assignments_active",
    type: "gauge",
    description:
      "Current count of active business-scope assignments, by scopeType.",
    allowedLabelKeys: ["scopeType"],
    approxCardinality:
      'A handful of scope types in practice (1 today: "office").',
    privacyNote:
      'scopeType is a short, code-defined identifier (e.g. "office") declared by the owning capability — never a scopeId, tenant id, or subject id. ' +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  business_scope_assignments_temporary: {
    name: "business_scope_assignments_temporary",
    type: "gauge",
    description:
      "Current count of active, temporary (isTemporary=true) business-scope assignments, by scopeType.",
    allowedLabelKeys: ["scopeType"],
    approxCardinality: "Same bound as business_scope_assignments_active.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  business_scope_expirations_total: {
    name: "business_scope_expirations_total",
    type: "counter",
    description:
      "Count of business-scope assignments/exceptions transitioned to expired by the scheduled expiry job, by itemType.",
    allowedLabelKeys: ["itemType"],
    approxCardinality: 'Exactly 2 — itemType is "assignment" or "exception".',
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  delegated_access_grants_expired_total: {
    name: "delegated_access_grants_expired_total",
    type: "counter",
    description:
      "Count of delegated-access grants swept by the scheduled expiry job (ADR-0090) — their membership ended and their sessions revoked. Not a measure of when access STOPPED: an expired grant is refused at the chokepoint from the instant on its row, so a jump here says a backlog was tidied, never that a partner kept reaching in until now.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  business_scope_cross_tenant_denied_total: {
    name: "business_scope_cross_tenant_denied_total",
    type: "counter",
    description:
      "Count of cross-tenant business-scope/hierarchy resolution attempts denied by RLS/ABAC tenant isolation.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  sod_conflicts_detected_total: {
    name: "sod_conflicts_detected_total",
    type: "counter",
    description:
      "Count of segregation-of-duties conflict evaluations that detected a conflict, by ruleKey and resolvedVia.",
    allowedLabelKeys: ["ruleKey", "resolvedVia"],
    approxCardinality:
      "A handful of registered SoD rule keys (3 today) x 3 resolvedVia values (none, exception, denied) ≈ low tens of series.",
    privacyNote:
      'ruleKey is the literal, code-declared SoDRuleDescriptor.ruleKey (e.g. "data_lifecycle.legal_hold_maker_checker") — never a tenant/subject id. ' +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  sod_exceptions_granted_total: {
    name: "sod_exceptions_granted_total",
    type: "counter",
    description: "Count of SoD conflict exceptions approved, by ruleKey.",
    allowedLabelKeys: ["ruleKey"],
    approxCardinality: "A handful of registered SoD rule keys (3 today).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #1608 (ADR-0168 S3 prerequisite) — one counter per passkey
  // verification outcome class, so a spike of `internal` (a defect in our own
  // code) is told apart from a spike of `malformed` (hostile or broken input).
  webauthn_verification_total: {
    name: "webauthn_verification_total",
    type: "counter",
    description:
      "Count of passkey (WebAuthn) ceremony verifications, by operation and outcome class (ok, or the rejection reason class; `internal` is an unforeseen exception in our own code, never hostile input). Internal-only: the reason class never reaches an HTTP response (ADR-0168 A9).",
    allowedLabelKeys: ["operation", "outcome"],
    approxCardinality:
      "2 operations (registration, assertion) x 13 outcomes (ok plus the 12 reason classes of WebAuthnRejectReason) = 26 series bound per process, times at most N `workerId` values when `APP_PROCESS_COUNT` is above 1 (injected by `recordCounter`, not declared per metric; N is at most the vCPU count).",
    privacyNote:
      "operation and outcome are both closed, code-defined enums; the metric never carries a credential id, challenge, origin, principal or tenant. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #747 (epic #738 platform-evolution) — workflow-approval managed
  // definitions/escalation observability.
  workflow_instances_active_total: {
    name: "workflow_instances_active_total",
    type: "gauge",
    description:
      "Current count of `pending` workflow instances for a tenant, sampled by the escalation/timeout job's own pass.",
    allowedLabelKeys: [],
    approxCardinality:
      "Exactly 1 — unlabeled (one value per emitting process per tenant iteration, not itself a label).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  workflow_tasks_overdue_total: {
    name: "workflow_tasks_overdue_total",
    type: "gauge",
    description:
      "Current count of `pending` workflow tasks past their `due_at`, sampled by the escalation/timeout job's own pass.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  workflow_task_decision_duration_ms: {
    name: "workflow_task_decision_duration_ms",
    type: "histogram",
    description:
      "Wall-clock duration of recording a workflow task decision (POST /api/v1/workflows/tasks/{id}/decisions), by outcome.",
    allowedLabelKeys: ["outcome"],
    approxCardinality: "Exactly 2 — outcome is 'approved' or 'rejected'.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  workflow_escalation_total: {
    name: "workflow_escalation_total",
    type: "counter",
    description:
      "Count of workflow tasks escalated by the scheduled escalation/timeout job (`bun run workflow:escalations:dispatch`).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  workflow_recovery_action_total: {
    name: "workflow_recovery_action_total",
    type: "counter",
    description:
      "Count of administrative recovery actions (reassign/cancel/force-decision) recorded against workflow tasks/instances.",
    allowedLabelKeys: ["action"],
    approxCardinality:
      "Exactly 3 — action is 'reassign', 'cancel', or 'force_decide'.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #748 (epic #738 platform-evolution) — profile_identity party
  // lifecycle/duplicate/merge privacy-safe operational counters. Every
  // label is a small, fixed, code-defined enum — never a profile id,
  // tenant id, display name, or identifier value.
  profile_identity_party_lifecycle_total: {
    name: "profile_identity_party_lifecycle_total",
    type: "counter",
    description:
      "Count of party (person/organization) lifecycle transitions, by action.",
    allowedLabelKeys: ["action"],
    approxCardinality:
      "Exactly 4 — the fixed action enum (create, update, archive, restore).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  profile_identity_duplicate_candidate_total: {
    name: "profile_identity_duplicate_candidate_total",
    type: "counter",
    description:
      "Count of duplicate-candidate rows generated or reviewed, by match basis and resulting status.",
    allowedLabelKeys: ["matchBasis", "status"],
    approxCardinality:
      "3 match-basis values x 3 status values = 9 series bound.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  profile_identity_merge_total: {
    name: "profile_identity_merge_total",
    type: "counter",
    description:
      "Count of profile merge workflow transitions, by outcome (requested, approved, rejected, executed, cross_tenant_rejected).",
    allowedLabelKeys: ["outcome"],
    approxCardinality: "Exactly 5 — the fixed outcome enum.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Issue #749 (epic #738 platform-evolution Wave 2) — organization_
  // structure active-units/hierarchy-depth/invalid-attempt/expiring-
  // assignment observability. Every label is a small, fixed, code-defined
  // enum — never a tenant id, unit id, or legal entity id.
  organization_structure_active_units_total: {
    name: "organization_structure_active_units_total",
    type: "gauge",
    description:
      "Current count of active (not soft-deleted, status=active, within effective dates) organization units for a tenant, sampled by the metrics-snapshot job's own pass.",
    allowedLabelKeys: [],
    approxCardinality:
      "Exactly 1 — unlabeled (one value per emitting process per tenant iteration, not itself a label).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  organization_structure_hierarchy_max_depth: {
    name: "organization_structure_hierarchy_max_depth",
    type: "gauge",
    description:
      "Deepest current organization-unit hierarchy chain for a tenant (root = depth 0), sampled by the metrics-snapshot job's own pass.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  organization_structure_hierarchy_invalid_attempts_total: {
    name: "organization_structure_hierarchy_invalid_attempts_total",
    type: "counter",
    description:
      "Count of rejected organization-unit hierarchy write attempts, by reason (self_parent, cycle, invalid_period, cross_tenant, max_depth_exceeded) — incremented on EVERY validator rejection, not just accepted writes.",
    allowedLabelKeys: ["reason"],
    approxCardinality:
      "Exactly 5 — the fixed HierarchyValidationError reason enum.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  organization_structure_assignments_expiring_total: {
    name: "organization_structure_assignments_expiring_total",
    type: "gauge",
    description:
      "Current count of active organization-unit assignments whose effectiveTo falls within the near-term expiring-soon window, sampled by the metrics-snapshot job's own pass.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // site_search (ADR-0040, ported from awcms-micro Issue #270). Deliberately
  // NO query/tenant/host label anywhere: the search TERM is user-supplied free
  // text and would be both unbounded cardinality and a privacy leak — the
  // opt-in, hashed query log is the only place a query is ever recorded.
  site_search_queries_total: {
    name: "site_search_queries_total",
    type: "counter",
    description:
      "Count of public search/suggest requests by surface and outcome — the anonymous-abuse and empty-result signal for the public search endpoints.",
    allowedLabelKeys: ["surface", "outcome"],
    approxCardinality:
      "At most 12 — 2 surfaces (search, suggest) x 6 code-defined outcomes (ok, empty, disabled, rate_limited, too_short, too_long).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  site_search_query_duration_ms: {
    name: "site_search_query_duration_ms",
    type: "histogram",
    description:
      "Wall-clock duration of a public search/suggest request, including tenant resolution — the latency signal for the FTS query path.",
    allowedLabelKeys: ["surface"],
    approxCardinality: "Exactly 2 — the search/suggest surfaces.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  site_search_index_operations_total: {
    name: "site_search_index_operations_total",
    type: "counter",
    description:
      "Count of search index operations by run type (rebuild, reconcile, reindex) and status — the indexing-health signal for the scheduled reconcile backbone.",
    allowedLabelKeys: ["runType", "status"],
    approxCardinality:
      "At most 6 — 3 code-defined run types x 2 statuses (succeeded, failed).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  site_search_index_failures_total: {
    name: "site_search_index_failures_total",
    type: "counter",
    description:
      "Count of per-item search index failures by error class — the failed-item diagnostics counterpart of awcms_site_search_index_failures.",
    allowedLabelKeys: ["errorClass"],
    approxCardinality:
      "Exactly 2 — the code-defined extract_error/upsert_error classes.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_submissions_total: {
    name: "comments_submissions_total",
    type: "counter",
    description:
      "Count of public comment submissions by outcome and the thread's policy mode — the moderation-load and rejection-rate signal for the public comment surface.",
    allowedLabelKeys: ["outcome", "policyMode"],
    approxCardinality:
      "At most 8 — 2 code-defined outcomes (accepted, rejected) x 4 code-defined policy modes.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  newsletter_subscribe_total: {
    name: "newsletter_subscribe_total",
    type: "counter",
    description:
      "Count of public newsletter subscription attempts by outcome — the abuse-pressure signal for an anonymous endpoint that sends mail on somebody else's behalf. `accepted` deliberately covers a new subscription, a re-subscription, an already-active address and a suppressed one alike: the endpoint answers the same body for all four (ADR-0103), and a metric that separated them would rebuild the enumeration oracle the response refuses to be.",
    allowedLabelKeys: ["outcome"],
    approxCardinality:
      "3 — code-defined outcomes (accepted, invalid, rate_limited).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  website_engagement_submission_total: {
    name: "website_engagement_submission_total",
    type: "counter",
    description:
      "Count of public website-engagement submission attempts by outcome — the abuse-pressure signal for an anonymous write endpoint (ADR-0155). `refused` deliberately covers an unparseable token, an unknown tenant or source, a wrong secret, a paused or revoked source, a disabled module and an unregistered Origin alike: the endpoint answers one body for all of them, and a metric that separated them would rebuild the oracle the response refuses to be. `accepted` covers a new submission, a duplicate and a honeypot catch alike for the same reason.",
    allowedLabelKeys: ["outcome"],
    approxCardinality:
      "At most 7 — code-defined outcomes (accepted, invalid, refused, rate_limited, rule_refused, challenge_failed, unavailable).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_confirmation_mail_refusals_total: {
    name: "comments_confirmation_mail_refusals_total",
    type: "counter",
    description:
      "Count of reply-subscription confirmation mails refused by a limit (src/modules/comments/application/confirmation-mail-budget.ts, Issue #2592). A rising tenant or deployment count means real confirmations are being held back.",
    allowedLabelKeys: ["limit", "cause"],
    approxCardinality:
      "Exactly 8 — limit (source, tenant, deployment, mailbox) x cause (exhausted, unavailable).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_abuse_blocks_total: {
    name: "comments_abuse_blocks_total",
    type: "counter",
    description:
      "Count of comment submissions stopped by an anti-abuse signal, by reason — the bot-pressure signal for a public, unauthenticated write endpoint.",
    allowedLabelKeys: ["reason"],
    approxCardinality:
      "Exactly 5 — the code-defined honeypot/too_fast/blocked_term/duplicate/rate_limited reasons.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_moderation_actions_total: {
    name: "comments_moderation_actions_total",
    type: "counter",
    description:
      "Count of moderator decisions by action and result — the moderation-throughput and illegal-transition signal for the admin queue.",
    allowedLabelKeys: ["action", "result"],
    approxCardinality:
      "At most 18 — 6 code-defined actions x 3 results (applied, not_found, illegal_transition).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_reports_total: {
    name: "comments_reports_total",
    type: "counter",
    description:
      "Count of abuse reports filed against comments by reason code — the community-flagging signal that drives moderation-queue priority.",
    allowedLabelKeys: ["reason"],
    approxCardinality:
      "Exactly 4 — the code-defined spam/abuse/offensive/other reason codes.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  comments_retention_anonymized_total: {
    name: "comments_retention_anonymized_total",
    type: "counter",
    description:
      "Count of comments whose author identity was anonymized by the scheduled retention sweep — evidence the privacy-minimization job is actually running.",
    allowedLabelKeys: ["outcome"],
    approxCardinality:
      "Exactly 2 — the code-defined anonymized/skipped_legal_hold outcomes.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  crm_lead_contact_reveal_refused_total: {
    name: "crm_lead_contact_reveal_refused_total",
    type: "counter",
    description:
      "Count of contact reveals refused because one person reached the hourly limit (Issue #2336). The audit trail holds only the first refusal per person per hour; this counts all of them.",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Realtime progress streams (Issue #1171, ADR-0154 section 8): tenant-
  // AGGREGATE only. `topic` is a code-defined constant of an admitted topic
  // (`src/modules/_shared/realtime-topics.ts`), never a resource id; no tenant,
  // actor or resource id is ever a label.
  realtime_stream_open: {
    name: "realtime_stream_open",
    type: "gauge",
    description:
      "Progress streams currently open on this instance (all topics, all tenants).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled, per instance.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_opened_total: {
    name: "realtime_stream_opened_total",
    type: "counter",
    description: "Progress streams opened, by topic.",
    allowedLabelKeys: ["topic"],
    approxCardinality:
      "One series per admitted topic (a handful; the registry is code-defined).",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_refused_total: {
    name: "realtime_stream_refused_total",
    type: "counter",
    description:
      "Progress stream requests refused before a stream opened, by topic and reason (origin, auth_denied, not_found, capped_actor, capped_tenant, capped_instance, unavailable).",
    allowedLabelKeys: ["topic", "reason"],
    approxCardinality: "Topics x 7 code-defined reasons.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_closed_total: {
    name: "realtime_stream_closed_total",
    type: "counter",
    description:
      "Progress streams closed, by topic and reason (revoked, expired, slow_consumer, error, client).",
    allowedLabelKeys: ["topic", "reason"],
    approxCardinality: "Topics x 5 code-defined reasons.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_frames_total: {
    name: "realtime_stream_frames_total",
    type: "counter",
    description:
      "Frames written by progress streams, by topic and kind (progress, snapshot_required, heartbeat, skipped_pressure).",
    allowedLabelKeys: ["topic", "kind"],
    approxCardinality: "Topics x 4 code-defined kinds.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_tick_duration_ms: {
    name: "realtime_stream_tick_duration_ms",
    type: "histogram",
    description:
      "Duration of one progress-stream tick (one transaction: authorize, re-check the resource, read).",
    allowedLabelKeys: ["topic"],
    approxCardinality: "One series per admitted topic.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_stream_frame_lag_ms: {
    name: "realtime_stream_frame_lag_ms",
    type: "histogram",
    description:
      "Time between the newest committed change a frame reports (its cursor timestamp) and the frame being written.",
    allowedLabelKeys: ["topic"],
    approxCardinality: "One series per admitted topic.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  // Wake-up hints (ADR-0154 section 2 and 7): the cross-instance LISTEN/NOTIFY
  // freshness hint. A hint is a tenant id and a topic; neither is ever a label.
  realtime_wake_hints_total: {
    name: "realtime_wake_hints_total",
    type: "counter",
    description:
      "NOTIFY payloads received by this instance's wake listener, by result (delivered, no_subscriber, malformed).",
    allowedLabelKeys: ["result"],
    approxCardinality: "Exactly 3 code-defined results.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_wake_listener_up: {
    name: "realtime_wake_listener_up",
    type: "gauge",
    description:
      "1 while this instance's LISTEN connection is established, else 0 (streams then poll on their tick).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled, per instance.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_wake_queue_usage: {
    name: "realtime_wake_queue_usage",
    type: "gauge",
    description:
      "Fraction (0 to 1) of PostgreSQL's NOTIFY queue in use, sampled by the wake listener with each liveness ping. A FULL queue makes writers' commits fail; alert early (0.1).",
    allowedLabelKeys: [],
    approxCardinality: "Exactly 1 — unlabeled, per instance.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  realtime_wake_listener_events_total: {
    name: "realtime_wake_listener_events_total",
    type: "counter",
    description:
      "Wake listener state changes away from listening, by state (connecting, down, refused).",
    allowedLabelKeys: ["state"],
    approxCardinality: "Exactly 3 code-defined states.",
    privacyNote: PRIVACY_NOTE_CODE_DEFINED_ENUM
  },
  route_rate_limit_decisions_total: {
    name: "route_rate_limit_decisions_total",
    type: "counter",
    description:
      "Decisions of the default per-principal route rate limit that the route factories apply (ADR-0193), by route class and outcome: allowed_report_only (over budget, but the mode is report so the request was served), refused (429), degraded_local (the shared counter failed and the in-process one decided), closed_unavailable (503, costly_write only).",
    allowedLabelKeys: ["class", "outcome"],
    approxCardinality:
      "5 route classes (write, sensitive_write, costly_write, heavy_read, machine_bulk) x 4 outcomes = 20 series bound, times at most N `workerId` values when `APP_PROCESS_COUNT` is above 1.",
    privacyNote:
      "Both label values come from fixed, code-defined enums (the route class and the decision outcome). There is deliberately no tenant, principal, route or address label: a per-principal label is unbounded and identifies a person, and the per-route breakdown lives in the sampled log line instead. " +
      PRIVACY_NOTE_CODE_DEFINED_ENUM
  }
} as const satisfies Record<string, MetricDefinition>;

export type MetricName = keyof typeof METRIC_DEFINITIONS;

/** Shared latency bucket boundaries (milliseconds) — adapters that render a real histogram (e.g. Prometheus `_bucket` series) should use these so every deployment's dashboards/alerts agree on bucket edges. Purely a convention for adapters; `observeHistogram` itself takes the raw value. */
export const DEFAULT_HISTOGRAM_BUCKETS_MS: readonly number[] = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000
];

/** Total no-op adapter — the default, and what `setMetricsPort(null)` restores. Every offline/LAN deployment that never registers a real adapter runs this and only this: no I/O, no external collector, no behavior change. */
export function createNoopMetricsPort(): MetricsPort {
  return {
    incrementCounter() {},
    observeHistogram() {},
    setGauge() {}
  };
}

let registeredPort: MetricsPort = createNoopMetricsPort();

/** Registers a real adapter (Prometheus, OpenTelemetry, anything implementing `MetricsPort`). Pass `null` to restore the no-op default. Mirrors `setLogSink`/`getLogSink`. */
export function setMetricsPort(port: MetricsPort | null): void {
  registeredPort = port ?? createNoopMetricsPort();
}

export function getMetricsPort(): MetricsPort {
  return registeredPort;
}

/** Test-only reset so adapter registration from one test case never leaks into the next. */
export function resetMetricsPortForTests(): void {
  registeredPort = createNoopMetricsPort();
}

/** Drops any label key not declared in `allowedLabelKeys` for `name` — defense in depth, so a call-site bug can never let an unreviewed (and possibly high-cardinality or privacy-sensitive) label key reach an adapter. */
function filterLabels(name: MetricName, labels: MetricLabels): MetricLabels {
  const allowed = METRIC_DEFINITIONS[name].allowedLabelKeys;
  const filtered: MetricLabels = {};

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(labels, key)) {
      filtered[key] = labels[key]!;
    }
  }

  // Issue #1506 (ADR-0172): every series a supervised worker records carries
  // the worker slot, so per-process gauges (pool, work-class gates) from
  // different processes are distinguishable instead of overwriting one
  // another. Injected HERE, not declared per metric: it is process identity,
  // never call-site data, and it overrides a same-named key a caller might
  // pass. A small decimal (at most the node's vCPU count distinct values), so
  // it multiplies each metric's cardinality by at most N. Absent on the
  // default one-process boot: label sets are unchanged there.
  const workerId = currentWorkerId();

  if (workerId !== undefined) {
    filtered.workerId = workerId;
  }

  return filtered;
}

/**
 * Reports an adapter's own thrown error the same safe way `logger.ts`
 * reports a broken `LogSink` — sanitized, never re-thrown. A metrics
 * adapter must never be able to break the request/job it is observing.
 */
function reportAdapterError(operation: string, error: unknown): void {
  console.error(
    `Metrics adapter threw on ${operation} — ignoring (Issue #698 extension point):`,
    safeErrorDetail(error)
  );
}

/** The only sanctioned way to emit a counter increment. */
export function recordCounter(
  name: MetricName,
  labels: MetricLabels = {},
  value = 1
): void {
  try {
    registeredPort.incrementCounter(name, filterLabels(name, labels), value);
  } catch (error) {
    reportAdapterError("incrementCounter", error);
  }
}

/** The only sanctioned way to emit a histogram observation (a duration in milliseconds, by convention). */
export function recordHistogram(
  name: MetricName,
  valueMs: number,
  labels: MetricLabels = {}
): void {
  try {
    registeredPort.observeHistogram(name, valueMs, filterLabels(name, labels));
  } catch (error) {
    reportAdapterError("observeHistogram", error);
  }
}

/** The only sanctioned way to set a gauge's current value. */
export function recordGauge(
  name: MetricName,
  value: number,
  labels: MetricLabels = {}
): void {
  try {
    registeredPort.setGauge(name, value, filterLabels(name, labels));
  } catch (error) {
    reportAdapterError("setGauge", error);
  }
}
