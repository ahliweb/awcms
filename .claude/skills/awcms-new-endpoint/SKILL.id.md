---
name: awcms-new-endpoint
description: Tambah atau ubah endpoint REST AWCMS di /api/v1 dengan benar. Gunakan saat membuat route baru, menambah handler, atau mengubah request/response API. Menegakkan route tipis, auth/tenant/ABAC/validasi, response helper standar, header standar, dan update OpenAPI sesuai doc 05 & 10.
---

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](SKILL.md)

<!-- i18n-source-hash: sha256:a03339480c37b79d4d7badb6ae30864aace27d71d779f3a7e79b7eb47c68afa4 -->

# AWCMS — New / Changed API Endpoint

Ikuti `docs/awcms/05_openapi_asyncapi_detail.md` dan `docs/awcms/10_template_kode_coding_standard.md`. Integrasi frontend: `docs/awcms/15_frontend_architecture_integration.md`; akses data/RLS: `docs/awcms/16_backend_data_access_integration.md`.

## Urutan handler (route tipis)

```mermaid
flowchart LR
  R[Route] --> Auth[Ambil auth/tenant context] --> ABAC[ABAC guard] --> Val[Validasi body/query] --> Idem{High-risk?} -->|Ya| Key[Idempotency] --> Svc[Service + transaction] --> Resp[Response helper]
  Idem -->|Tidak| Svc
```

## Pembukaan rute: `defineTenantRoute` WAJIB untuk rute baru

Rute tenant-scoped **tidak lagi** menulis sendiri
`resolveAuthInputs → cek tenant/token → getDatabaseClient → hashSessionToken →
withTenant → authorizeInTransaction → auth.denied`. Semua itu hidup satu kali di
`src/modules/_shared/tenant-route.ts`.

```ts
export const GET = defineTenantRoute({
  workClass: "reporting", // WAJIB — tanpa default, lihat di bawah
  authorize: { moduleKey: "reporting", activityCode: "dashboard", action: "read" },
  prepare: async ({ request, url }) => {
    // body/query/cursor — SEBELUM koneksi diambil, jadi request cacat
    // tidak memakan slot pool. Kembalikan `Response` untuk short-circuit.
  },
  handler: async ({ tx, auth, tenantId, prepared }) => ok(...)
});
```

- **`workClass` wajib, tanpa default.** 176 dari 204 berkas rute lama tidak
  meneruskannya, jadi berbagi budget pool dengan login karena kelalaian, bukan
  keputusan. Menegaskan ulang `"interactive"` jawaban yang sah.
- **Bentuk callback `authorize`:** tulis `prepare` SEBELUM `authorize` di object
  literal. TypeScript menyimpulkan `TPrepared` menurut urutan sumber; `authorize`
  duluan mem-pin-nya ke `undefined` dan errornya menyesatkan.
- **Gate `bun run api:tenant-route:check`** menolak rute BARU yang membuka
  transaksi tenant sendiri. Ia memindai **dua** root sejak Issue #424:
  `src/pages/api` (`.ts`) dan `src/pages/admin` (`.astro`). `NOT_YET_MIGRATED`
  memuat 236 berkas — rute API lama plus **32 layar admin** (PROJECT_STATE §4
  R3). Daftar itu **hanya boleh menyusut**; entri basi juga menggagalkan gate.
  **Jangan pernah menambah baris ke daftar itu.**
- Migrasi rute lama: satu modul per PR, tanpa perubahan perilaku, hapus barisnya
  dari daftar.
- **`machineWrite` WAJIB pada rute yang guard-nya bisa `create` atau `update`**
  (ADR-0092 sebagaimana diamandemen ADR-0193, Issue #2184). Factory meneruskan
  alamat klien, sehingga rute yang tidak menyatakannya akan MENERIMA kredensial
  mesin kelas tulis (ADR-0092) di dalam CIDR-nya. Tulis `machineWrite: "refuse"`
  (tidak ada kredensial mesin sama sekali: ditolak untuk setiap aksi, `read`
  termasuk; baris deny dengan `machine_credential_write_forbidden`, `403
ACCESS_DENIED`, tidak ada yang dibebankan rate limiter) untuk rute administratif
  dan rute mana pun yang guard-nya bisa menjadi `read` di samping aksi tulis, atau
  `machineWrite: { admit: "<alasan>" }` untuk data bisnis biasa yang memang
  dimaksudkan dikelola kredensial tulis. Rute yang tidak menyatakan keduanya
  menolak setiap aksi non-read. `authorize` bentuk-fungsi dengan `"refuse"` juga
  butuh `authorizeUnprepared` (guard tempat body tidak valid diputuskan).
  Pemeriksaan `viaMachineCredential` buatan-tangan di handler bukan caranya (ia
  mencatat allow dan sudah membebankan). Pakai `defineTenantRoute({ ... })` sebagai
  panggilan langsung: alias, anggota namespace, atau ekspor ulang menggagalkan
  gerbang. `api:tenant-route:check` menggagalkan pernyataan yang hilang, tidak
  perlu, atau tak terbaca.

## Aturan

1. Route hanya orkestrasi; business logic di service, query di repository.
2. Base path `/api/v1`. Auth wajib kecuali endpoint public eksplisit.
3. Tenant-scoped → wajib header `X-AWCMS-Tenant-ID` + tenant context + RLS.
   **Rute publik tenant-scoped** (tanpa sesi/header — mis. halaman blog publik, RSS, sitemap) resolve tenant lewat segmen path `tenantCode` (`/<prefix>/{tenantCode}/...`), **bukan** subdomain — lihat ADR-0009 (`docs/adr/0009-public-tenant-scoped-routes.md`) untuk alasan lengkap (subdomain butuh wildcard DNS/TLS, bertentangan dengan topologi LAN-first default). Contoh nyata sudah ada di base ini: rute publik `blog_content` (`src/pages/blog/[tenantCode]/**`, Issue #540) adalah konsumen pertama, `site_search` dan route discovery `seo_distribution` menyusul. Sebagian rute discovery `seo_distribution` sudah host-resolved (bukan path) — ikuti modulnya, jangan generalisasi satu pola ke semuanya.
4. Cek akses dengan `awcms-abac-guard` (default deny).
5. Validasi semua input (UUID, enum, length, numeric range, unknown field).
   Periksa tanggal dengan `isRealDate()`. Baca waktu dengan
   `parseRealInstant()`, setelah memastikan teksnya ISO 8601 dengan zona (kedua
   fungsi ada di `src/modules/_shared/calendar-date.ts`). `new Date()` saja
   membaca 30 Februari sebagai 2 Maret, dan waktu tanpa zona menurut zona server
   (Issue #2293).
   Baca body lewat `readJsonBody`/`readTextBody`/`readFormBody`
   (`src/lib/security/request-body-limit.ts`, Issue #686) —
   **jangan pernah** panggil `request.json()`/`.text()`/`.formData()`
   langsung, endpoint ini menegakkan batas ukuran body level aplikasi
   (bukan hanya reverse-proxy). Pola drop-in:
   ```ts
   const bodyRead = await readJsonBody<XBody>(
     request /* , "large" bila konten berat */
   );
   if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);
   const validation = validateXInput(bodyRead.value); // sama seperti sebelumnya
   ```
   Tier `default` (128 KiB) untuk mayoritas endpoint; `large` (5 MiB)
   hanya untuk endpoint konten-berat (HTML/rich content, batch sync).
   Jangan menambah tier baru tanpa memperbarui plafon keras
   `BODY_SIZE_HARD_CEILING_BYTES`, lalu jalankan ulang
   `tests/request-body-limit-coverage.test.ts` — sapuan yang membuktikan
   tidak ada route membaca body tanpa plafon. Perhatikan yang TIDAK
   diasersikannya: tidak ada test yang memaku nilai
   `BODY_SIZE_HARD_CEILING_BYTES` itu sendiri, jadi mengubahnya tidak
   menggagalkan apa pun.
6. Mutation high-risk → `awcms-idempotency` (`Idempotency-Key`). Di fragmen OpenAPI deklarasikan header dengan `- $ref: "#/components/parameters/IdempotencyKey"` (bersama, berbatas, mendokumentasikan `400 IDEMPOTENCY_KEY_INVALID`, ADR-0129) — jangan pernah parameter inline `name: Idempotency-Key`; sebuah gate gagal bila ada.
7. Data sensitif keluar lewat mapper (`awcms-sensitive-data`); jangan return row mentah.
8. DELETE resource deletable berarti soft delete; restore/purge butuh ABAC, audit, OpenAPI, dan idempotency bila high-risk.
9. **Update OpenAPI** — sejak Issue #182 (epic #177, ADR-0026) `openapi/awcms-public-api.openapi.yaml` adalah artefak GENERATED, jangan diedit langsung. Edit fragment sumbernya: `openapi/modules/<module-key>.openapi.yaml` (path/operation/schema milik modul itu — satu berkas = satu modul) atau `openapi/awcms-public-api.src.yaml` (info/servers/tags/security/securitySchemes/parameters/responses/schema yang genuinely dipakai 2+ modul). **Tag operasi WAJIB ada di katalog `tags:` root** — generator referensi mengelompokkan menurut tag yang DIDEKLARASIKAN, jadi tag tak-terdeklarasi membuat endpoint Anda hilang dari `docs/awcms/api-reference.md` tanpa error apa pun (pernah terjadi pada 55 operasi milik empat modul; PR #308). Lalu jalankan `bun run openapi:bundle` (regenerate bundle) dan `bun run api:docs:generate` (regenerate `docs/awcms/api-reference.md`), lalu validasi dengan `bun run api:spec:check` (route parity, operationId unik, path parameter, standard error schema `ApiError`, security metadata + allow-list `security: []`, bundle freshness, **katalog tag dua arah**, **kepemilikan fragment dua arah** — `openApiPath` menunjuk fragment modul sendiri yang benar-benar ada, bukan bundel) dan `bun run api:docs:check`. Commit fragment sumber, bundle, DAN referensi Markdown hasil regenerate dalam PR yang sama — lihat `openapi/README.md`. Modul turunan menyumbang fragment lewat seam `buildBundledDocument({ extraFragmentFiles })` tanpa mengedit fragment base (`docs/awcms/api-contribution-guide.md`).
10. Endpoint publik/mahal (tanpa auth, atau operasi berat) → rate limiting sumber, **dua tingkat** di `src/lib/security/rate-limit.ts` (reuse — jangan bikin limiter baru): `checkSharedRateLimit` (berbagi lewat Redis, lintas-instans — wajib untuk permukaan auth dan apa pun yang butuh konsistensi lintas-replika, ADR-0066) dan `checkRateLimit` (in-process, per-instans) untuk permukaan lain. Lihat `awcms-integration`.
11. **Cache tepi (ADR-0042) — dua kewajiban berlawanan arah, keduanya senyap bila dilewatkan.** Lihat skill `awcms-edge-cache`.
    - Endpoint **mutasi** pada modul yang punya permukaan ter-cache: enqueue purge di dalam transaksi yang sama (`enqueueModuleContentPurge`, `src/lib/edge-cache/content-purge.ts`). Melewatkannya = konten basi tersaji sampai TTL habis, tanpa satu pun test yang merah.
    - Endpoint **baca publik** yang ingin di-cache: daftarkan permukaannya di `src/lib/edge-cache/surface-registry.ts`. Lapisan ini **default-deny** — rute yang tidak terdaftar tidak akan pernah di-cache, yang aman tetapi diam. Jangan mendaftarkan permukaan yang belum bisa memenuhi syaratnya (mis. belum bisa me-resolve tenant): deklarasi mati lebih buruk daripada tidak mendeklarasikan. Gate `bun run edge-cache:surfaces:check` menegakkan daftar probe `MUST_NEVER_MATCH`.
12. **Sebelum MENGUBAH endpoint yang sudah ada, cek apakah path-nya beku di `scripts/api-consumer-contract.ts`** (`CONSUMED_PATHS` — benar-benar dipanggil `awcms-astro`; `COMMITTED_PATHS` — dijanjikan lewat ADR). Mengubah bentuknya memerahkan `bun run api:consumer-contract:check` dan merusak build `awcms-astro`; **regenerasi kontrak bukan langkah rutin** — ia berarti konsumennya harus ikut berubah (ADR-0065/ADR-0068).
13. **Statement yang _diharapkan_ gagal dijalankan di dalam savepoint (Issue #1099).** Memetakan `23505` / `23503` menjadi 409/404 bersih dari dalam `withTenant` / `defineTenantRoute` hanya sah bila statement itu berjalan di `tx.savepoint((sp) => …)` (atau fungsi aplikasi yang menerbitkannya yang melakukannya). PostgreSQL membatalkan seluruh transaction pada statement yang gagal; Bun ≤ 1.4.2 menyembunyikannya dengan menurunkan `COMMIT` menjadi `ROLLBACK`, dan **Bun 1.4.3 melempar `ERR_POSTGRES_COMMIT_ROLLED_BACK`**, sehingga `try { await createX(tx, …) } catch (e) { if (dup) return fail(409) }` tanpa penjaga menjadi 500 di sana. Tulis `try { x = await tx.savepoint((sp) => createX(sp, …)) } catch (e) { … }` — bungkus HANYA pemanggilan yang gagal (tipe parameternya menjadi `Bun.TransactionSQL`), atau masukkan kedua statement dari pasangan yang berkaitan ke satu savepoint, atau lempar ulang dan petakan di luar transaction. Jangan pernah menelan `ERR_POSTGRES_COMMIT_ROLLED_BACK` itu sendiri. Error domain yang dilempar pada transaction yang sehat (pemeriksaan baca-saja sebelum penulisan apa pun) boleh dipetakan di tempat, tetapi catch-nya harus menyatakannya: `// tx-swallow-ok: <alasan>` (komentar pertama catch itu, ≥20 karakter, menyebut kategori atau kelas error). `bun run db:transaction-swallow:check` (di `bun run check`) menegakkannya; konvensinya ada di `docs/awcms/16_backend_data_access_integration.md` §"Catching a failed statement inside a transaction".

## Response helper

Sukses `{ success:true, data, meta }`; error `{ success:false, error:{ code, message, details }, meta }`. Gunakan `ok()`, `created()`, dan `fail()` (`src/modules/_shared/api-response.ts`): `created()` mengembalikan status 201 dan adalah helper yang benar untuk POST yang membuat resource baru; `ok()` (200) untuk read/update. Contoh endpoint create yang sudah benar: `POST /api/v1/abac/policies`, `POST /api/v1/roles`, dan `POST /api/v1/offices` (`src/pages/api/v1/{abac/policies,roles,offices}/index.ts`) semuanya memanggil `created(...)`. `meta.correlationId` **otomatis** terisi oleh middleware sejak Issue #447 untuk setiap response JSON `/api/*` — jangan set `correlationId` di dalam `error`, dan jangan wiring manual `meta.correlationId` kecuali butuh nilai eksplisit lebih awal (baca `context.locals.correlationId`, jangan generate UUID baru), lihat `awcms-observability`.

## Error code standar

`VALIDATION_ERROR`(400), `AUTH_REQUIRED`(401), `TOKEN_EXPIRED`(401), `ACCESS_DENIED`(403), `TENANT_REQUIRED`(400), `RESOURCE_NOT_FOUND`(404), `RESOURCE_DELETED`(410), `IDEMPOTENCY_REQUIRED`(400), `IDEMPOTENCY_CONFLICT`(409), `WORKFLOW_APPROVAL_REQUIRED`(409), `STOCK_NOT_AVAILABLE`(409), `SYNC_CONFLICT`(409), `PAYLOAD_TOO_LARGE`(413), `DATABASE_BUSY`(503), `PROVIDER_ERROR`(502), `INTERNAL_ERROR`(500). Jangan expose stack trace.

## Header standar

`Authorization`, `X-AWCMS-Tenant-ID`, `Idempotency-Key`, `X-Correlation-ID`, `Accept-Language`; sync: `X-AWCMS-Node-ID`, `X-AWCMS-Timestamp`, `X-AWCMS-Signature`.

## Verifikasi

```bash
bun run openapi:bundle
bun run api:spec:check
bun test
```

(`api:contract:test` sempat direncanakan di blueprint awal, doc 11 — belum pernah dibangun; `bun test` mencakup unit+integration termasuk kontrak API hari ini, lihat `awcms-testing`.)

Endpoint mutation high-risk (post, cancel, resolve, link, merge, delete/restore/purge master data, transfer approve/ship/receive, cycle-count, adjustment, vat generate, coretax batch, receipt send, sync push, workflow decision) **wajib** idempotency.
