/**
 * Classification of every process-wide mutable singleton under `src/`
 * (Issue #1507, ADR-0172 Decision 4). `bun run runtime:singletons:check` keeps
 * this table two-way in sync with a scan of the source: a new singleton with no
 * row fails, and so does a row whose singleton is gone.
 *
 * ## Why it exists
 *
 * With `APP_PROCESS_COUNT` above 1 each process has its OWN copy of every
 * module-level `Map`, `Set` and `let`. For most of them that is harmless; for a
 * few it is a correctness or security effect. The three classes say which:
 *
 * - `pure_or_derived` — a pure or derived value (formatters, catalogues, a
 *   registry filled at boot from code, a warn-once flag, per-request memo,
 *   browser-side state, per-process capacity by design). Copies cannot
 *   disagree in a way that matters; the cost is memory times N.
 * - `bounded_staleness` — a cache or per-process estimate that can differ
 *   between processes for a BOUNDED time (a TTL, a failure window).
 * - `needs_coordination` — copies that can let a request through that another
 *   process would have refused (replay, rate limit, stale-allow) or that make
 *   a value meaningless across processes. Each carries its `followUp`.
 *
 * Tenant keys stay on every cache regardless of class (ADR-0172 Decision 6).
 *
 * The audit behind ADR-0172 §Context 4 counted "33 module-level `Map`s found
 * by grep". The gate's scanner (definition in
 * `scripts/lib/process-singleton-scan.ts`) recounted on 1 December 2026 and
 * found 89: 44 collections (Map, Set, WeakMap, WeakSet that are mutated or
 * exported mutable) and 45 reassignable `let`s. The difference is the wider
 * definition, not growth: it adds `Set`s, `WeakMap`s and `let` state, which a
 * grep for `new Map` does not see. Reasons are written in en and id. See
 * `docs/awcms/process-singletons.md`.
 */
import type { SingletonRegistryEntry } from "../../../scripts/lib/process-singleton-scan";

const pure = (en: string, id: string): SingletonRegistryEntry => ({
  class: "pure_or_derived",
  reason: { en, id }
});
const bounded = (en: string, id: string): SingletonRegistryEntry => ({
  class: "bounded_staleness",
  reason: { en, id }
});
const coord = (
  en: string,
  id: string,
  followUp: string
): SingletonRegistryEntry => ({
  class: "needs_coordination",
  reason: { en, id },
  followUp
});

export const PROCESS_SINGLETONS: Record<string, SingletonRegistryEntry> = {
  "src/lib/database/outbound-hold.ts#reported": pure(
    "A warn-once flag for the log line that says the outbound hold is active.",
    "Flag peringatan sekali untuk baris log bahwa penahanan pesan keluar aktif."
  ),
  "src/modules/hr-workforce/domain/hr-geolocation-availability.ts#erasureLinked":
    pure(
      "A constant of the build (Issue #2401): the same value in every process. Only tests reassign it, and a test refuses any caller under src/ or scripts/.",
      "Konstanta build (Issue #2401): nilainya sama di setiap proses. Hanya uji yang mengubahnya, dan sebuah uji menolak pemanggil di bawah src/ atau scripts/."
    ),
  "src/lib/auth/generic-oidc-client.ts#discoveryCache": bounded(
    "Read-through cache of a remote OIDC document with a TTL; another process refetches within the TTL.",
    "Cache baca-tembus dokumen OIDC jarak jauh dengan TTL; proses lain mengambil ulang dalam TTL."
  ),
  "src/lib/auth/generic-oidc-client.ts#jwksCache": bounded(
    "Read-through cache of a remote OIDC document with a TTL; another process refetches within the TTL.",
    "Cache baca-tembus dokumen OIDC jarak jauh dengan TTL; proses lain mengambil ulang dalam TTL."
  ),
  "src/lib/auth/generic-oidc-client.ts#discoveryFailureCache": bounded(
    "Short negative cache of a failed OIDC fetch; each process retries on its own clock, bounded by the TTL.",
    "Cache negatif singkat untuk pengambilan OIDC yang gagal; tiap proses mencoba ulang dengan jamnya sendiri, dibatasi TTL."
  ),
  "src/lib/auth/generic-oidc-client.ts#jwksFailureCache": bounded(
    "Short negative cache of a failed OIDC fetch; each process retries on its own clock, bounded by the TTL.",
    "Cache negatif singkat untuk pengambilan OIDC yang gagal; tiap proses mencoba ulang dengan jamnya sendiri, dibatasi TTL."
  ),
  "src/lib/auth/password-hash-gate.ts#gate": pure(
    "The auth_hash gate caps THIS process's concurrent argon2id work; its size is the node's vCPUs divided by APP_PROCESS_COUNT, so the processes on a node together run at most one hash per vCPU (Issue #1962).",
    "Gerbang auth_hash membatasi kerja argon2id serentak di proses INI; ukurannya jumlah vCPU node dibagi APP_PROCESS_COUNT, sehingga proses-proses di satu node bersama-sama menjalankan paling banyak satu hash per vCPU (Issue #1962)."
  ),
  "src/lib/auth/presented-credential.ts#verified": bounded(
    "Hashes of credentials this process verified in the last 15 minutes, at most 10,000. An entry only skips the wait of a slowed source; the database lookup still decides, so a revoked credential is refused in every process.",
    "Hash kredensial yang diverifikasi proses ini dalam 15 menit terakhir, paling banyak 10.000. Sebuah entri hanya melewati antrean sumber yang diperlambat; pembacaan basis data tetap yang memutuskan, sehingga kredensial yang dicabut ditolak di setiap proses."
  ),
  "src/lib/auth/presented-credential.ts#slowed": bounded(
    "Sources this process slows for the rest of a one-minute window. It protects this process's own connection pool, so another process that has not seen the failures yet starts slowing on its own count.",
    "Sumber yang diperlambat proses ini selama sisa jendela satu menit. Yang dilindungi adalah pool koneksi proses ini sendiri, sehingga proses lain yang belum melihat kegagalannya mulai memperlambat menurut hitungannya sendiri."
  ),
  "src/lib/auth/presented-credential.ts#lanes": pure(
    "One request at a time per slowed source in THIS process; a capacity gate of this process's pool, like the work-class gates.",
    "Satu permintaan pada satu waktu per sumber yang diperlambat di proses INI; gerbang kapasitas pool proses ini, seperti gerbang work-class."
  ),
  "src/lib/database/circuit-breaker.ts#providerCircuitBreakers": bounded(
    "One breaker per provider per process; each opens on its own failure sample and half-open lets one probe per process. Accepted by design in ADR-0172; processes may disagree for seconds.",
    "Satu breaker per provider per proses; masing-masing membuka dari sampel kegagalannya sendiri dan half-open meloloskan satu probe per proses. Diterima oleh desain di ADR-0172; proses dapat berbeda pendapat beberapa detik."
  ),
  "src/lib/database/circuit-breaker.ts#sharedDatabaseCircuitBreaker": bounded(
    "The database breaker of this process, driven by its own failures; processes can disagree for a few seconds. Accepted by design in ADR-0172.",
    "Breaker database proses ini, digerakkan kegagalannya sendiri; proses dapat berbeda pendapat beberapa detik. Diterima oleh desain di ADR-0172."
  ),
  "src/lib/database/client.ts#sharedClients": pure(
    "Connection pools are per process by design; the node-wide total is processes x pool max and is checked by database:capacity:check (ADR-0172 Decision 3.3).",
    "Pool koneksi per proses menurut desain; total seluruh node adalah proses x pool max dan diperiksa database:capacity:check (ADR-0172 Keputusan 3.3)."
  ),
  "src/lib/database/client.ts#directAppClient": pure(
    "Memoized direct (non-PgBouncer) app-role pool used only by scheduled runJob jobs; the web process never opens it, and a pool is per process by design (ADR-0172 Decision 3.3).",
    "Pool role app langsung (tanpa PgBouncer) yang dimemoisasi dan hanya dipakai job runJob terjadwal; proses web tidak pernah membukanya, dan pool per proses menurut desain (ADR-0172 Keputusan 3.3)."
  ),
  "src/lib/database/email-senders-verify-client.ts#client": pure(
    "Memoized dedicated-role pool used only by the email:senders:verify job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai job email:senders:verify (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/payroll-catalog-audit-client.ts#client": pure(
    "Memoized dedicated-role pool used only by a job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai satu job (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/social-publishing-dispatch-client.ts#client": pure(
    "Memoized dedicated-role pool used only by a job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai satu job (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/social-token-client.ts#client": pure(
    "Memoized dedicated-role pool used only by a job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai satu job (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/telegram-engagement-dispatch-client.ts#client": pure(
    "Memoized dedicated-role pool used only by a job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai satu job (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/channel-secrets-rekey-client.ts#client": pure(
    "Memoized dedicated-role pool used only by the channel-accounts:secrets:rekey job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai job channel-accounts:secrets:rekey (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/crm-leads-rekey-client.ts#client": pure(
    "Memoized dedicated-role pool used only by the crm-leads:contacts:rekey job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai job crm-leads:contacts:rekey (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/workflow-purge-client.ts#client": pure(
    "Memoized dedicated-role pool used only by the workflow:purge job (a separate container, never the app process); per process by design.",
    "Pool peran khusus yang dimemo dan hanya dipakai job workflow:purge (container terpisah, bukan proses aplikasi); per proses menurut desain."
  ),
  "src/lib/database/tenant-context.ts#rolledBackResponses": pure(
    "WeakSet keyed by Response: marks one answer until it is sent, never across requests or processes.",
    "WeakSet berkunci Response: menandai satu jawaban sampai terkirim, tak pernah lintas request atau proses."
  ),
  "src/lib/database/work-class.ts#gates": pure(
    "Work-class gates cap THIS process's concurrency; sizes stay per process and non-tunable (ADR-0172 Decision 6).",
    "Gerbang work-class membatasi konkurensi proses INI; ukuran tetap per proses dan tak dapat disetel (ADR-0172 Keputusan 6)."
  ),
  "src/lib/edge-cache/runtime.ts#cachedConfig": pure(
    "Config derived from env at first use; identical in every process.",
    "Konfigurasi turunan env pada pemakaian pertama; sama di setiap proses."
  ),
  "src/lib/edge-cache/runtime.ts#cachedTracker": bounded(
    "Pressure tracker is process-local by design (ADR-0042); each process samples about 1/N of the traffic, so its TTL ramp can lag another's. Only ever changes a TTL, never cacheability.",
    "Pelacak tekanan sengaja lokal-proses (ADR-0042); tiap proses mensampel sekitar 1/N lalu lintas, sehingga kenaikan TTL-nya bisa tertinggal dari proses lain. Hanya mengubah TTL, tak pernah kelayakan cache."
  ),
  "src/lib/i18n/format.ts#dateFormatters": pure(
    "Memoized Intl formatters, a pure function of locale and options.",
    "Formatter Intl yang dimemo, fungsi murni dari locale dan opsi."
  ),
  "src/lib/i18n/format.ts#numberFormatters": pure(
    "Memoized Intl formatters, a pure function of locale and options.",
    "Formatter Intl yang dimemo, fungsi murni dari locale dan opsi."
  ),
  "src/lib/i18n/index.ts#translators": pure(
    "Translators built from the catalogues shipped in the image; identical in every process.",
    "Penerjemah dibangun dari katalog yang dikirim dalam image; sama di setiap proses."
  ),
  "src/lib/time/zoned-formatter.ts#cache": pure(
    "Memoized Intl formatters, a pure function of time zone and options.",
    "Formatter Intl yang dimemo, fungsi murni dari zona waktu dan opsi."
  ),
  "src/lib/logging/logger.ts#registeredSink": pure(
    "Optional sink registered once by the composition root; the same in every process.",
    "Sink opsional yang didaftarkan sekali oleh composition root; sama di setiap proses."
  ),
  "src/lib/logging/logger.ts#warnedAboutAlias": pure(
    "Warn-once flag; the only effect is one notice per process instead of one per node.",
    "Penanda peringatan-sekali; satu-satunya efek adalah satu pemberitahuan per proses, bukan per node."
  ),
  "src/lib/observability/metrics-port.ts#registeredPort": pure(
    "Metrics adapter registered once by the composition root; series carry the worker label (#1506).",
    "Adapter metrik yang didaftarkan sekali oleh composition root; seri membawa label worker (#1506)."
  ),
  "src/lib/redis/client.ts#singleton": pure(
    "One Redis connection per process, the same endpoint everywhere.",
    "Satu koneksi Redis per proses, endpoint yang sama di mana-mana."
  ),
  "src/lib/redis/client.ts#singletonConfig": pure(
    "Config the connection was built from; derived from env.",
    "Konfigurasi pembangun koneksi; turunan env."
  ),
  "src/lib/security/client-fingerprint.ts#ephemeralIpHashKey": coord(
    "Without AUTH_IP_HASH_SECRET each process generates its own random key, so the same address hashes differently per process and ipHash values are not comparable across processes.",
    "Tanpa AUTH_IP_HASH_SECRET tiap proses membuat kunci acak sendiri, sehingga alamat yang sama di-hash berbeda per proses dan nilai ipHash tidak dapat dibandingkan antarproses.",
    "#1577 (require the secret when APP_PROCESS_COUNT > 1)"
  ),
  "src/lib/security/env-thresholds.ts#warnedValues": pure(
    "Warn-once memo of bad env values; the effect is one notice per process.",
    "Memo peringatan-sekali nilai env yang buruk; efeknya satu pemberitahuan per proses."
  ),
  "src/lib/security/idempotency-hmac.ts#ephemeralKey": pure(
    "Used only outside production; production refuses to start without the configured secret (ADR-0145), so no process ever disagrees there.",
    "Hanya dipakai di luar produksi; produksi menolak mulai tanpa secret terkonfigurasi (ADR-0145), jadi tak ada proses yang berbeda di sana."
  ),
  "src/lib/security/public-form-challenge-ledger.ts#defaultLedger": pure(
    "Memoized adapter over the pooled database client; the burns themselves live in the shared table (sql/470), so every process sees the same ledger.",
    "Adapter yang dimemo di atas klien database pool; burn-nya sendiri ada di tabel bersama (sql/470), sehingga setiap proses melihat ledger yang sama."
  ),
  "src/lib/security/public-form-challenge-ledger.ts#pendingSweeps": pure(
    "Promises of this process's own fire-and-forget expiry sweeps, kept only so tests can await them; no correctness effect.",
    "Promise dari sapuan kedaluwarsa fire-and-forget milik proses ini, disimpan hanya agar tes dapat menunggunya; tanpa efek kebenaran."
  ),
  "src/lib/security/public-form-challenge.ts#burned": coord(
    "Replay set of redeemed challenge tokens is per process, so one token can be redeemed once per process (N times) inside its TTL.",
    "Himpunan replay token tantangan yang ditebus bersifat per proses, sehingga satu token dapat ditebus sekali per proses (N kali) dalam TTL-nya.",
    "#1524 (shared DB-backed burn ledger)"
  ),
  "src/lib/security/public-form-challenge.ts#testSolvers": pure(
    "Test seam for a provider solver; empty in production.",
    "Seam uji untuk solver provider; kosong di produksi."
  ),
  "src/lib/security/rate-limit.ts#buckets": coord(
    "Without Redis every limit is multiplied by the number of processes. Redis is the shared store (ADR-0066); config:validate refuses more than one instance without it (#1503).",
    "Tanpa Redis setiap batas dilipatkan sebanyak proses. Redis adalah penyimpanan bersama (ADR-0066); config:validate menolak lebih dari satu instance tanpanya (#1503).",
    "ADR-0066 and #1503 (PR #1567): Redis is required above one process"
  ),
  "src/lib/security/rate-limit.ts#lastSweepAt": pure(
    "Timestamp of this process's own bucket sweep; no correctness effect.",
    "Cap waktu sapuan bucket proses ini sendiri; tanpa efek kebenaran."
  ),
  "src/lib/security/rate-limit.ts#warnedAboutCap": pure(
    "Warn-once flag; one notice per process.",
    "Penanda peringatan-sekali; satu pemberitahuan per proses."
  ),
  "src/lib/security/rate-limit.ts#warnedMultiInstanceWithoutRedis": pure(
    "Warn-once flag; one notice per process.",
    "Penanda peringatan-sekali; satu pemberitahuan per proses."
  ),
  "src/lib/server/supervisor-status.ts#latest": bounded(
    "Each worker's copy of the supervisor snapshot the primary broadcasts on every state change; it may trail the primary by one message and only feeds the health response, never a decision (ADR-0172, #1506).",
    "Salinan snapshot supervisor milik tiap worker yang disiarkan primary pada setiap perubahan state; dapat tertinggal satu pesan dari primary dan hanya mengisi respons health, tidak pernah keputusan (ADR-0172, #1506)."
  ),
  "src/lib/ui/admin-form-client.ts#controlLocks": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/admin-form-client.ts#navigating": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/admin-form-client.ts#navTimer": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/admin-form-client.ts#pageShowWindow": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/confirm-dialog-client.ts#cachedConfirmer": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/enrolment-qr.ts#pending": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/portable-text-editor.ts#keyCounter": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/row-actions-client.ts#ready": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/row-icon-actions-client.ts#owner": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/row-icon-actions-client.ts#ready": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/row-icon-actions-client.ts#timer": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/lib/ui/row-icon-actions-client.ts#tip": pure(
    "Runs in the browser, not in a server process; one copy per page view by nature.",
    "Berjalan di peramban, bukan di proses server; satu salinan per tampilan halaman menurut sifatnya."
  ),
  "src/modules/sync-storage/application/sync-auth.ts#legacyWarnedAt": pure(
    "Throttle of the v1-signature warning, at most one line per node per hour in each process; holds no decision.",
    "Pembatas peringatan tanda tangan v1, paling banyak satu baris per node per jam di tiap proses; tidak menyimpan keputusan apa pun."
  ),
  "src/modules/sync-storage/application/sync-request.ts#loggedAt": pure(
    "Throttle of the refusal and budget log lines, at most one line per key per hour in each process; holds no decision.",
    "Pembatas baris log penolakan dan anggaran, paling banyak satu baris per kunci per jam di tiap proses; tidak menyimpan keputusan apa pun."
  ),
  "src/modules/email/domain/email-recipient-ring-source.ts#source": pure(
    "Ring source installed once by the composition root at startup; it resolves the same environment ring in every process.",
    "Sumber cincin yang dipasang sekali oleh composition root saat start; ia me-resolve cincin lingkungan yang sama di setiap proses."
  ),
  "src/modules/_shared/extension-point-source.ts#source": pure(
    "Build-time extension source set once at startup; identical in every process.",
    "Sumber ekstensi waktu-build yang diset sekali saat start; sama di setiap proses."
  ),
  "src/modules/_shared/public-form-challenge-verifier-slot.ts#bindings": pure(
    "Verifier bindings registered once at boot by the composition root; identical in every process.",
    "Binding verifier yang didaftarkan sekali saat boot oleh composition root; sama di setiap proses."
  ),
  "src/modules/_shared/realtime-wake.ts#lastQueueWarnAt": pure(
    "Rate limit of an operator warning, per process; no correctness effect.",
    "Pembatas laju peringatan operator, per proses; tanpa efek kebenaran."
  ),
  "src/modules/_shared/realtime-wake.ts#listener": pure(
    "Each process holds its own wake listener (one extra connection each); streams resume by cursor on any process (ADR-0154).",
    "Tiap proses memegang listener wake-nya sendiri (satu koneksi tambahan masing-masing); stream dilanjutkan lewat cursor di proses mana pun (ADR-0154)."
  ),
  "src/modules/_shared/route-rate-limit-contract-gap.ts#gapOverrideForTests":
    pure(
      "Test seam for the 429 contract gap the enforce fence sees; null in production and cannot be set from the environment.",
      "Seam uji untuk celah kontrak 429 yang dilihat pagar enforce; null di produksi dan tidak dapat diatur dari environment."
    ),
  "src/modules/_shared/route-rate-limit.ts#warnedAboutFence": pure(
    "Warn-once flag; one notice per process.",
    "Penanda peringatan-sekali; satu pemberitahuan per proses."
  ),
  "src/modules/site-search/application/search-facet-cache.ts#entries": bounded(
    "30 s TTL cache of public facet counts, tenant-first key, at most 500 entries, dropped per tenant when this process writes the index; another process sees an index change within the TTL (#1980). Memory is N times the entries.",
    "Cache TTL 30 dtk untuk hitungan facet publik, kunci berawalan tenant, paling banyak 500 entri, dibuang per tenant saat proses ini menulis indeks; proses lain melihat perubahan indeks dalam TTL (#1980). Memori N kali jumlah entri."
  ),
  "src/modules/blog-content/application/tag-link-candidate-cache.ts#entries":
    bounded(
      "60 s TTL cache with in-process invalidation; another process sees a tag change within the TTL (#1472). Memory is N times the entries.",
      "Cache TTL 60 dtk dengan invalidasi dalam-proses; proses lain melihat perubahan tag dalam TTL (#1472). Memori N kali jumlah entri."
    ),
  "src/modules/blog-content/application/tag-link-candidate-cache.ts#inflight":
    pure(
      "Coalesces concurrent fills inside one process; losing it only means two processes fill separately.",
      "Menggabungkan pengisian bersamaan di dalam satu proses; kehilangannya hanya berarti dua proses mengisi terpisah."
    ),
  "src/modules/blog-content/application/tag-link-candidate-cache.ts#generations":
    pure(
      "Per-process counter that stops a stale fill from being stored; the cross-process effect is already bounded by the TTL of the entries.",
      "Penghitung per proses yang mencegah pengisian basi tersimpan; efek lintas proses sudah dibatasi TTL entri."
    ),
  "src/modules/booking/application/booking-reminder-recipients.ts#resolver":
    pure(
      "Port set once by the composition root of a job; identical wherever it runs.",
      "Port yang diset sekali oleh composition root sebuah job; sama di mana pun dijalankan."
    ),
  "src/modules/channel-accounts/application/channel-accounts-route-support.ts#coveredScopesMemo":
    pure(
      "WeakMap keyed by Request: lives for one request, never across requests or processes.",
      "WeakMap berkunci Request: hidup selama satu request, tak pernah lintas request atau proses."
    ),
  "src/modules/channel-accounts/application/channel-accounts-route-support.ts#decisionMemo":
    pure(
      "WeakMap keyed by Request: lives for one request, never across requests or processes.",
      "WeakMap berkunci Request: hidup selama satu request, tak pernah lintas request atau proses."
    ),
  "src/modules/channel-accounts/application/channel-accounts-route-support.ts#readCaches":
    pure(
      "WeakMap keyed by Request: lives for one request, never across requests or processes.",
      "WeakMap berkunci Request: hidup selama satu request, tak pernah lintas request atau proses."
    ),
  "src/modules/channel-accounts/application/oauth-adapter-registry.ts#adapters":
    pure(
      "Adapter registry filled once at boot from code; identical in every process.",
      "Registri adapter diisi sekali saat boot dari kode; sama di setiap proses."
    ),
  "src/modules/channel-accounts/application/secret-store.ts#decryptCounts":
    pure(
      "Decrypt telemetry counters, flushed per process; N processes emit N partial counts, no decision reads them.",
      "Penghitung telemetri dekripsi, dikirim per proses; N proses mengirim N hitungan parsial, tak ada keputusan yang membacanya."
    ),
  "src/modules/channel-accounts/domain/risk-acknowledgements.ts#catalogue":
    pure(
      "Catalogue set from code at boot (a test setter swaps it); identical in every process.",
      "Katalog diset dari kode saat boot (setter uji menggantinya); sama di setiap proses."
    ),
  "src/modules/crm-leads/application/lead-scope.ts#readCaches": pure(
    "WeakMap keyed by Request: lives for one request, never across requests or processes.",
    "WeakMap berkunci Request: hidup selama satu request, tak pernah lintas request atau proses."
  ),
  "src/modules/crm-leads/application/lead-scope.ts#routeActors": pure(
    "WeakMap keyed by Request: the per-request memo of the scope decisions of one caller; never across requests or processes.",
    "WeakMap berkunci Request: memo per-request keputusan scope satu pemanggil; tak pernah lintas request atau proses."
  ),
  "src/modules/crm-leads/application/lead-scope.ts#warnedNotEnforced": pure(
    "Once-per-process flag of an operator warning about the rollback switch; no correctness effect, every process warns once.",
    "Penanda sekali-per-proses untuk peringatan operator tentang saklar rollback; tanpa efek kebenaran, tiap proses memperingatkan sekali."
  ),
  "src/modules/comments/domain/timing-token.ts#ephemeralTimingSecret": coord(
    "Without the timing secret each process signs with its own random key, so a token issued by one process fails verification on another and the visitor must resubmit.",
    "Tanpa secret timing tiap proses menandatangani dengan kunci acaknya sendiri, sehingga token yang diterbitkan satu proses gagal diverifikasi di proses lain dan pengunjung harus mengirim ulang.",
    "#1578 (require the secret when APP_PROCESS_COUNT > 1)"
  ),
  "src/modules/data-lifecycle/application/archive-purge-job.ts#primaryKeyColumnsCache":
    pure(
      "Primary-key columns resolved from the catalog; a schema change ships as a migration with a deploy, so it cannot change under a running process. Used by a job container.",
      "Kolom primary key dari katalog; perubahan skema datang sebagai migrasi bersama deploy, jadi tak dapat berubah di bawah proses yang berjalan. Dipakai container job."
    ),
  "src/modules/domain-event-runtime/infrastructure/broker-adapter-port.ts#registeredAdapter":
    pure(
      "Optional broker adapter registered once by the composition root; identical in every process.",
      "Adapter broker opsional yang didaftarkan sekali oleh composition root; sama di setiap proses."
    ),
  "src/modules/domain-event-runtime/infrastructure/consumer-registry.ts#testExtras":
    pure("Test seam; empty in production.", "Seam uji; kosong di produksi."),
  "src/modules/email/application/email-webhook-guard.ts#counts": pure(
    "Rejection telemetry flushed per process; N processes write N partial audit counts, no decision reads them.",
    "Telemetri penolakan dikirim per proses; N proses menulis N hitungan audit parsial, tak ada keputusan yang membacanya."
  ),
  "src/modules/email/application/email-webhook-guard.ts#windowStartedAt": pure(
    "Start of this process's own flush window.",
    "Awal jendela pengiriman milik proses ini sendiri."
  ),
  "src/modules/email/domain/email-template-categories.ts#derivedCategoryAllowlists":
    pure(
      "Derived from module descriptors, which are build-time constant.",
      "Diturunkan dari descriptor modul yang konstan waktu-build."
    ),
  "src/modules/identity-access/application/login-policy.ts#warnedEnvValues":
    pure(
      "Warn-once memo; one notice per process.",
      "Memo peringatan-sekali; satu pemberitahuan per proses."
    ),
  "src/modules/identity-access/application/policy-cache.ts#cache": bounded(
    "Each authorization compares the entry with the tenant's policy version in the database (exact, one cheap query, #1482 / PR #1487, owner decision K19.19); a change on another process is honoured on the very next request. The 5-minute max age is only the backstop.",
    "Setiap otorisasi membandingkan entri dengan versi kebijakan tenant di database (tepat, satu query murah, #1482 / PR #1487, keputusan pemilik K19.19); perubahan di proses lain dihormati pada request berikutnya. Usia maks 5 menit hanyalah cadangan."
  ),
  "src/modules/identity-access/application/granter-bounds.ts#warnedModeValues":
    pure(
      "Warn-once memo of unrecognized IDENTITY_ACCESS_GRANTER_BOUND_MODE values; the effect is one notice per process. The resolved mode itself is derived from the env, identical in every process.",
      "Memo peringatan-sekali nilai IDENTITY_ACCESS_GRANTER_BOUND_MODE yang tak dikenali; efeknya satu pemberitahuan per proses. Mode yang diputuskan diturunkan dari env, sama di setiap proses."
    ),
  "src/modules/identity-access/application/session-idle-policy.ts#warned": pure(
    "Warn-once memo of out-of-bounds idle-timeout env values; the effect is one notice per process. The clamped value itself is derived from the env, identical in every process.",
    "Memo peringatan-sekali nilai env batas-diam yang di luar rentang; efeknya satu pemberitahuan per proses. Nilai yang dijepit diturunkan dari env, sama di setiap proses."
  ),
  "src/modules/identity-access/domain/mfa-required-permissions.ts#cached": pure(
    "Derived from module descriptors, build-time constant.",
    "Diturunkan dari descriptor modul, konstan waktu-build."
  ),
  "src/modules/identity-access/domain/platform-scope.ts#cached": pure(
    "Derived from module descriptors, build-time constant.",
    "Diturunkan dari descriptor modul, konstan waktu-build."
  ),
  "src/modules/identity-access/domain/webauthn-cose.ts#probed": pure(
    "One-time capability probe of the runtime; the same answer in every process of one image.",
    "Probe kemampuan runtime satu kali; jawaban sama di setiap proses dari satu image."
  ),
  "src/modules/module-management/application/health-registry.ts#yamlDocumentCache":
    pure(
      "Parsed YAML of files shipped in the image; immutable for the life of the process.",
      "YAML hasil parse dari berkas dalam image; tak berubah selama hidup proses."
    ),
  "src/modules/omes-control/application/architecture-directory.ts#cached": pure(
    "Directory built from files shipped in the image; immutable for the life of the process.",
    "Direktori dibangun dari berkas dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/index.ts#stateMachineCache": pure(
    "Cache of state machines vendored in the image; immutable for the life of the process.",
    "Cache state machines yang divendor dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/loader.ts#jsonFileCache": pure(
    "Cache of vendored JSON files vendored in the image; immutable for the life of the process.",
    "Cache vendored JSON files yang divendor dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/loader.ts#pinCache": pure(
    "Cache of the vendoring PIN manifest vendored in the image; immutable for the life of the process.",
    "Cache the vendoring PIN manifest yang divendor dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/loader.ts#schemaCache": pure(
    "Cache of schemas vendored in the image; immutable for the life of the process.",
    "Cache schemas yang divendor dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/loader.ts#stateTableCache": pure(
    "Cache of state tables vendored in the image; immutable for the life of the process.",
    "Cache state tables yang divendor dalam image; tak berubah selama hidup proses."
  ),
  "src/modules/omes-control/domain/contracts/schema.ts#ALLOWED_ANNOTATION_KEYWORDS":
    pure(
      "Exported lookup table never mutated; a constant of the code.",
      "Tabel acuan terekspor yang tak pernah dimutasi; konstanta kode."
    ),
  "src/modules/omes-control/domain/contracts/schema.ts#SUPPORTED_VALIDATION_KEYWORDS":
    pure(
      "Exported lookup table never mutated; a constant of the code.",
      "Tabel acuan terekspor yang tak pernah dimutasi; konstanta kode."
    ),
  "src/modules/omes-control/domain/mission-control.ts#sourceMapCache": pure(
    "Vendored source map loaded once; immutable for the life of the process.",
    "Source map tervendor dimuat sekali; tak berubah selama hidup proses."
  ),
  "src/modules/omnichannel-inbox/domain/sla-calendar.ts#formatterCache": pure(
    "Memoized Intl formatters, a pure function of time zone.",
    "Formatter Intl yang dimemo, fungsi murni dari zona waktu."
  ),
  "src/modules/push-delivery/infrastructure/google-access-token.ts#tokenCache":
    bounded(
      "Short-lived access token cached with its expiry; each process mints its own, a worse hit rate but the same correctness.",
      "Access token berumur pendek di-cache bersama kedaluwarsanya; tiap proses menerbitkan sendiri, rasio hit lebih buruk tetapi kebenaran sama."
    ),
  "src/modules/push-delivery/infrastructure/vapid-jwt.ts#tokenCache": bounded(
    "Short-lived signed token cached with its expiry; each process signs its own.",
    "Token bertanda tangan berumur pendek di-cache bersama kedaluwarsanya; tiap proses menandatangani sendiri."
  ),
  "src/modules/social-publishing/infrastructure/social-adapter-registry.ts#adapters":
    pure(
      "Adapter registry filled once at boot from code; identical in every process.",
      "Registri adapter diisi sekali saat boot dari kode; sama di setiap proses."
    ),
  "src/modules/telegram-delivery/application/telegram-webhook-guard.ts#counts":
    pure(
      "Rejection telemetry flushed per process; N partial counts, no decision reads them.",
      "Telemetri penolakan dikirim per proses; N hitungan parsial, tak ada keputusan yang membacanya."
    ),
  "src/modules/telegram-delivery/application/telegram-webhook-guard.ts#windowStartedAt":
    pure(
      "Start of this process's own flush window.",
      "Awal jendela pengiriman milik proses ini sendiri."
    ),
  "src/modules/telegram-delivery/domain/telegram-templates.ts#registry": pure(
    "Template registry filled once at boot from code; identical in every process.",
    "Registri template diisi sekali saat boot dari kode; sama di setiap proses."
  ),
  "src/modules/telegram-delivery/infrastructure/telegram-provider-resolver.ts#cached":
    pure(
      "Provider resolved from env/config at first use; identical in every process.",
      "Provider diselesaikan dari env/konfigurasi saat pemakaian pertama; sama di setiap proses."
    ),
  "src/modules/telegram-engagement/application/webhook-ingest.ts#counts": pure(
    "Rejection telemetry flushed per process; N partial counts, no decision reads them.",
    "Telemetri penolakan dikirim per proses; N hitungan parsial, tak ada keputusan yang membacanya."
  ),
  "src/modules/telegram-engagement/application/webhook-ingest.ts#windowStartedAt":
    pure(
      "Start of this process's own flush window.",
      "Awal jendela pengiriman milik proses ini sendiri."
    ),
  "src/modules/theming/theme-registry.ts#cached": pure(
    "Composed from the reviewed base themes; immutable for the life of the process.",
    "Disusun dari tema dasar yang telah ditinjau; tak berubah selama hidup proses."
  ),
  "src/modules/whatsapp-delivery/application/whatsapp-meta-directory.ts#templateIdentityTableSeen":
    pure(
      "Remembers that sql/1060 has created its table. Only a yes is kept, and it stays true; a process without it asks the database again on every send.",
      "Mengingat bahwa sql/1060 sudah membuat tabelnya. Hanya jawaban ya yang disimpan, dan itu tetap benar; proses yang belum memilikinya bertanya lagi ke basis data pada setiap pengiriman."
    ),
  "src/modules/whatsapp-delivery/domain/whatsapp-templates.ts#loadedDescriptors":
    pure(
      "Per-process memo of which descriptors were already loaded into the registry.",
      "Memo per proses tentang descriptor yang sudah dimuat ke registri."
    ),
  "src/modules/whatsapp-delivery/domain/whatsapp-templates.ts#registry": pure(
    "Template registry filled once at boot from code; identical in every process.",
    "Registri template diisi sekali saat boot dari kode; sama di setiap proses."
  ),
  "src/modules/workflow-approval/infrastructure/condition-action-registry.ts#WORKFLOW_ACTION_HANDLERS":
    pure(
      "Handler registry set by the composition root at boot; identical in every process.",
      "Registri handler diset oleh composition root saat boot; sama di setiap proses."
    ),
  "src/modules/workflow-approval/infrastructure/condition-action-registry.ts#WORKFLOW_CONDITION_RESOLVERS":
    pure(
      "Handler registry set by the composition root at boot; identical in every process.",
      "Registri handler diset oleh composition root saat boot; sama di setiap proses."
    )
};
