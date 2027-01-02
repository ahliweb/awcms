🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.md)

<!-- i18n-source-hash: sha256:14e0d17e1eb863759924b66342c9b527ebaa6a92925b8bb211077b45f90c568e -->

# ADR-0193 — Route tulis dan route berat yang terautentikasi mendapat rate limit bawaan per principal di factory route, dengan opt-out beralasan

- **Status:** Diterima
- **Tinjauan:** diterima pemilik pada 2026-12-17 lewat dialog pilihan baku, dengan semua rekomendasi; jawaban atas kelima pertanyaan ada di bagian Keputusan pemilik. Penerimaan ini sendiri hanya mengubah dokumen: kode di `main` tetap berperilaku seperti dijelaskan di Konteks sampai langkah implementasi di Rencana migrasi mendarat, masing-masing dalam PR sendiri.
- **Tanggal:** 2026-12-16
- **Pengambil keputusan:** ahliweb (pemilik). Diterima 2026-12-17, dicatat di Issue #1993. Arahan pemilik 2026-12-16 (tercatat di issue #1993): ADR mengusulkan limiter BAWAAN di `defineTenantRoute`, per principal dan per kelas route, dengan opt-out yang eksplisit dan beralasan. Dua alternatif yang tidak dipilih pemilik ada di "Alternatif yang dipertimbangkan". Angka di bawah adalah usulan untuk persetujuan itu; pemilik menerimanya sebagai titik awal mode `report` (Keputusan pemilik).
- **Terkait:** [ADR-0066](0066-shared-rate-limiting-and-full-auth-surface-coverage.id.md) (limiter bersama yang menjadi dasar ADR ini), [ADR-0073](0073-suspension-is-a-service-state-not-a-login-state.id.md) (field beralasan, default-tolak, pertama di factory: `allowedWhileTenantSuspended`), [ADR-0121](0121-tenant-route-authorize-any-of-array-form.id.md) (perluasan factory), [ADR-0049](0049-machine-credentials-and-session-introspection.id.md) (machine credential), Issue #255 (`defineTenantRoute`), Issue #1385 dan Issue #1395 (kontrak wajib mendeklarasikan `429`), Issue #1993 (issue ini).

> **Nomor dan judul ADR acuan.** Brief issue menyebut "ADR-0073 (tenant route factory)". Factory-nya diperkenalkan Issue #255 dan tidak punya ADR sendiri; ADR-0073 adalah yang menambah field beralasan (`allowedWhileTenantSuspended`) yang polanya ditiru ADR ini. Nomor 0193 adalah yang berikutnya setelah 0191 dan 0192 yang dipakai PR #2105 yang terbuka; bila ADR lain mendarat lebih dulu, beri nomor ulang sebelum merge.

## Konteks

Diverifikasi pada `origin/main` `1a3b5e2df`.

**Ancamannya.** Pemanggil terautentikasi, atau session atau machine credential yang dicuri atau bocor, mengulang request yang memang boleh dilayani route. Tidak ada yang dilewati: autentikasi, ABAC, dan RLS semuanya lolos. Kerusakan datang dari volume:

- **Amplifikasi biaya.** Route yang mengirim email atau WhatsApp, mengantrekan push, menjalankan laporan atau ekspor, membangun indeks pencarian, atau membaca proyeksi besar memakan uang operator atau sumber daya bersama per panggilan (`email/announcements`, `whatsapp/messages`, `push/test`, `reports/*`, status `site-search`, `blog/search`).
- **Pergantian kredensial dan rahasia.** Tulis `rotate`, `revoke`, `invitations`, `resend`, `auth/mfa/*`, dan `access/*` murah per panggilan dan mahal akibatnya (undangan massal, mengunci pengguna lain, kebisingan di jejak audit).
- **Kehabisan pool dan antrean.** Setiap route yang mencapai `withTenant` memegang satu koneksi tercadang dan satu slot work-class. Loop tulis valid dari satu principal bersaing dengan semua request lain di work class yang sama (antrean dibatasi `queueTimeoutMs`, tetapi biaya bagi yang lain nyata).
- **Machine credential.** Machine credential tidak punya manusia yang memperhatikan loop liar, dan `sync/push` serta `sync/pull` persis bentuk yang diambil node tepi yang lepas kendali.

Limit per-IP adalah kunci yang salah untuk ancaman ini. Di balik proxy tepercaya satu kantor, sekolah, atau operator seluler berbagi satu alamat, sehingga batas per-IP menghukum orang di sekitar dan mudah dihindari penyerang dengan satu kredensial valid dan banyak alamat. Principal adalah identitas yang diotorisasi dan yang volumenya ingin kita batasi.

**Yang ada sekarang (ADR-0066).** `checkSharedRateLimit` (`src/lib/security/rate-limit.ts`) adalah penghitung fixed-window di Redis, dengan `Map` dalam-proses bila Redis tidak dikonfigurasi. Ia gagal TERBUKA secara bawaan dan punya opsi `onBackendError: "local"` yang jatuh ke penghitung dalam-proses (ADR-0186 bagian 6). Ia dipasang oleh tiap route dengan tangan: `checkAuthRateLimit` (per sumber dan per tenant) pada sebelas permukaan auth, dan pemanggilan ad hoc di beberapa handler publik atau webhook (intake website-engagement, webhook telegram, lookup crm-leads, halaman pencarian publik site-search, collect visitor-analytics, tangkapan not-found seo).

**Yang dilakukan factory sekarang.** `defineTenantRoute`, `defineSelfServiceTenantRoute`, `defineClientCredentialTenantRoute`, dan `defineSseTenantRoute` (`src/modules/_shared/tenant-route.ts`) me-resolve tenant dan token, menjalankan `prepare` (parsing body, di luar transaksi), membuka `withTenant`, memanggil `authorizeInTransaction`, lalu menjalankan handler. Tak satu pun punya langkah rate limit. Factory self-service punya hook `beforeTransaction` tempat route boleh memanggil limiter dengan tangan, dan `defineTenantRoute` tidak punya hook itu. Jadi membatasi route terautentikasi bersifat opt-in lewat menyalin pemanggilan helper dengan tangan, yaitu penegakan lewat copy-paste yang oleh Issue #255 sudah ditutup untuk rantai guard.

**Celah yang terukur.** Inventaris di Lampiran A (penurunannya dijelaskan di sana) menelusuri call graph setiap handler terekspor dengan walker yang sama dengan gerbang kontrak (`scripts/lib/route-handler-graph.ts`, `reaches` dengan `RATE_LIMITED`). Dari 467 handler non-GET di bawah `src/pages/api/v1`, 49 mencapai limiter; **417 handler tulis terautentikasi tidak mencapai satu pun** (248 di `defineTenantRoute`, 2 self-service, 167 dengan rantai auth sendiri), ditambah **22 GET berat terautentikasi** (laporan, ekspor, proyeksi, pencarian). Satu-satunya kendali adalah catatan review yang berulang ("sudah tambah limiter?"), dan itu tidak bertahan.

## Keputusan

### 1. Limiter bawaan di dalam factory route

Setiap route factory yang terautentikasi dibatasi secara bawaan. Pemeriksaannya bagian dari factory, bukan route, sehingga route baru mewarisinya tanpa ada yang perlu ingat. Limiter ini TIDAK menggantikan `checkAuthRateLimit` di sebelas permukaan auth atau limiter tulisan-tangan di route publik; itu melindungi pemanggil tanpa principal dan tetap seperti adanya.

Factory yang tercakup: `defineTenantRoute`, `defineSelfServiceTenantRoute`, `defineClientCredentialTenantRoute`. `defineSseTenantRoute` sudah punya batas koneksi per aktor, per tenant, dan per instans (`progress-sse-route.ts`), jadi di luar cakupan. Handler yang membuka rantai autentikasinya sendiri (167 handler tulis di inventaris) tercakup dengan memindahkannya ke factory, yang sudah di-ratchet `api:tenant-route:check`; sampai itu terjadi mereka tercantum di rencana migrasi dan ratchet yang ada menghitung mundur (Rencana migrasi, langkah 4).

### 2. Kelas route

Kelas diturunkan dari method request kecuali route mendeklarasikannya, sehingga 417 handler yang ada tidak perlu diedit agar tercakup.

| Kelas             | Dipilih oleh                                                                 | Yang dilindungi                                                                                    |
| ----------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `write`           | Bawaan untuk `POST`, `PUT`, `PATCH`, `DELETE`                                | Mutasi biasa (buat, ubah, soft delete, restore).                                                   |
| `sensitive_write` | Dideklarasi: `rateClass: "sensitive_write"`                                  | Kredensial, peran, grant, MFA, undangan, rotasi dan pencabutan kunci, pengungkapan rahasia.        |
| `costly_write`    | Dideklarasi: `rateClass: "costly_write"`                                     | Apa pun yang mengirim ke atau membelanjakan di penyedia eksternal, atau memulai ekspor atau build. |
| `heavy_read`      | Dideklarasi: `rateClass: "heavy_read"` (`GET` tidak dibatasi bila tidak)     | Laporan, ekspor, proyeksi, status dan kegagalan pencarian, pembacaan rekonsiliasi.                 |
| `machine_bulk`    | Bawaan untuk principal machine-credential pada `POST` (menggantikan `write`) | Lalu lintas sync dan integrasi dari machine credential, yang wajar berlonjak.                      |

`GET` biasa tidak dibatasi secara bawaan: itu lalu lintas dominan, murah, dan dapat di-cache, dan membatasinya secara bawaan menghasilkan positif palsu terbanyak untuk perlindungan tersedikit. `GET` berat ikut serta dengan mendeklarasikan `heavy_read`. `GET` yang ternyata mahal cukup diubah satu baris.

### 3. Budget adalah parameter bernama, bukan literal

Satu tabel, satu tempat, tiap nilai bernama dan terdokumentasi, dibaca seperti `AUTH_SOURCE_RATE_LIMIT_MAX` dibaca (nilai di-parse di modul, nama variabel ditulis penuh agar `config:env:coverage:check` melihatnya):

| Nama                                           | Nilai awal usulan | Jendela |
| ---------------------------------------------- | ----------------- | ------- |
| `DEFAULT_ROUTE_WRITE_RATE_LIMIT_MAX`           | 120               | 60 d    |
| `DEFAULT_ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX` | 20                | 60 d    |
| `DEFAULT_ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX`    | 10                | 60 d    |
| `DEFAULT_ROUTE_HEAVY_READ_RATE_LIMIT_MAX`      | 30                | 60 d    |
| `DEFAULT_ROUTE_MACHINE_BULK_RATE_LIMIT_MAX`    | 600               | 60 d    |
| `DEFAULT_ROUTE_RATE_LIMIT_WINDOW_SEC`          | 60                | n/a     |

Masing-masing punya override lingkungan berbentuk sama (`ROUTE_WRITE_RATE_LIMIT_MAX`, dan seterusnya) dengan default terdokumentasi, batas bawah 1, dan `config:validate` menolak kombinasi tak masuk akal (misalnya batas `costly_write` di atas batas `write`). Nilai-nilai ini **titik awal yang akan diganti hasil pengukuran**: bagian 6 mengirim limiter dalam mode lapor-saja dulu sehingga distribusi nyata per principal diketahui sebelum request apa pun ditolak. Route yang butuh angka lain tidak mengubah tabel; ia mendeklarasikan override beralasan (bagian 7).

### 4. Kuncinya: principal dan kelas, bukan route dan bukan alamat

Kunci bucket adalah `route-default:{tenantId}:{principalKind}:{principalId}:{class}`:

- `principalKind` adalah `user` (`tenantUserId` hasil resolve) atau `machine` (id machine credential). Tidak pernah token mentah dan tidak pernah hash token: session yang dirotasi akan mereset jatah, dan penyerang yang memegang beberapa session satu pengguna akan mendapat beberapa bucket.
- `class`, bukan route. Kunci per route melipatgandakan jatah sebanyak jumlah route, kesalahan yang sudah dihindari bucket sumber ADR-0066 ("enam route x batas"). Satu principal berbagi satu budget `write` di semua route. `costly_write` satu-satunya pengecualian: kuncinya juga memuat template route, karena dua endpoint berbiaya penyedia berbeda adalah dua keputusan belanja berbeda.
- Alamat klien bukan bagian kunci. Ia tetap dicatat di baris log penolakan, untuk forensik.
- Id tenant ada di kunci, sehingga jatah satu orang di tenant A terpisah dari tenant B; principal platform yang bertindak lintas tenant dibatasi per tenant tempat ia bertindak.
- Kunci memakai fixed window dengan jendela-di-dalam-kunci yang sudah ada (ADR-0066 bagian A). Pengelompokan IPv6 /64 tidak relevan di sini (tidak ada alamat di kunci).

### 5. Di mana pemeriksaan berjalan

Setelah `authorizeInTransaction` MENGIZINKAN request, sebelum handler, di dalam transaksi tenant. Alasannya, berurutan menurut biaya:

1. **Bukan sebelum autentikasi.** Principal belum diketahui, dan bucket berkunci token yang belum diverifikasi akan membiarkan pemanggil tak terautentikasi membuat kunci Redis tak terbatas atau menghabiskan jatah korban. Banjir tak terautentikasi adalah urusan middleware dan edge.
2. **Bukan sebelum otorisasi.** Request yang ditolak tidak boleh memakai budget: pemanggil yang menyelidiki permission akan menghabiskan jatah principal sah yang berbagi kunci itu (misalnya session curian yang sedang diselidiki), dan penolakan sudah dicatat decision log. Menghitung hanya request yang diizinkan juga berarti limiter tidak pernah mengubah jawaban permission yang dilihat pemanggil (request yang akan ditolak ditolak, bukan 429).
3. **Sebelum handler, dan sebelum idempotency.** Pengisian terjadi sebelum pekerjaan handler apa pun dan sebelum store `Idempotency-Key` dibaca. Replay kunci tetap sebuah request, dan loop replay persis volume yang dibatasi ini. Maka 429 tidak pernah merekam baris idempotency, sehingga retry setelah `Retry-After` berjalan normal.
4. **Sebelum parsing body TIDAK mungkin di sini, dan itu batas yang dicatat.** `prepare` mem-parse body di luar transaksi sebelum otorisasi (agar koneksi tidak ditahan klien lambat). Maka 429 menanggung satu pembacaan body. Ini dibatasi batas ukuran body yang ada dan tidak lebih buruk dari jalur 403 di sebelahnya. Perubahan kelak dapat menambah limit kasar sebelum parse berkunci hash-token; ADR ini tidak.

Biaya penempatan ini: round trip Redis terjadi di dalam transaksi, menahan koneksi tercadang paling lama sebatas command timeout 250 ms limiter. Pada kasus normal itu satu pasang `SET NX PX` plus `INCR` ter-pipeline (satu milidetik atau kurang). Alternatif (me-resolve principal di transaksi singkat terpisah sebelum yang utama) menggandakan biaya koneksi setiap tulis demi menghemat milidetik itu, dan ditolak (Alternatif).

`defineSelfServiceTenantRoute` tidak punya `AccessRequest` dan tidak punya hasil `authorizeInTransaction`; principal-nya adalah pengguna session, di-resolve dari token. Baginya pemeriksaan berjalan setelah session ter-resolve dan `beforeTransaction` lolos, dan berkunci pada pengguna itu.

### 6. Backend penyimpanan dan mode kegagalannya

Backend: `checkSharedRateLimit`, jadi Redis bila dikonfigurasi dan map dalam-proses bila tidak, dengan peringatan multi-instans yang sama dan penolakan `config:validate` yang sama atas profil batas N x (ADR-0066, #1285). Tanpa store baru, tanpa migrasi.

Mode kegagalan saat Redis dikonfigurasi tetapi gagal dipilih **per kelas**, karena jawabannya berbeda:

| Kelas             | Saat backend error                                              | Alasan                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write`           | `local` (penghitung dalam-proses)                               | Tidak pernah "tanpa batas" dan tidak pernah "tak seorang pun bisa menulis". Dengan N replika batas efektifnya N x, keadaan terdegradasi yang jujur dan dilaporkan `security:readiness`.                                               |
| `sensitive_write` | `local`                                                         | Sama. Ini aksi admin; gangguan Redis tidak boleh menghentikan operator mencabut kredensial, aksi yang paling ingin tetap jalan saat insiden.                                                                                          |
| `heavy_read`      | `local`                                                         | Sama.                                                                                                                                                                                                                                 |
| `machine_bulk`    | `local`                                                         | Limiter fail-closed menghentikan sync tepi saat Redis mati; sync memang dirancang untuk di-retry (ADR-0049 dan outbox sync).                                                                                                          |
| `costly_write`    | **tertutup**: `503 RATE_LIMIT_UNAVAILABLE` dengan `Retry-After` | Gangguan limiter tidak boleh menjadi belanja tanpa takaran di penyedia eksternal. Pemanggil bisa mencoba lagi; biaya menunggu lebih rendah dari biaya pengiriman liar. Ini satu-satunya tempat postur bawaan repo (tolak) dipulihkan. |

Fail-open (`allow`, bawaan ADR-0066 untuk login) tidak dipakai untuk kelas mana pun: login adalah jalur tempat gangguan limiter dapat dipicu penyerang sebagai denial of service atas control plane, dan lockout PostgreSQL adalah rem sebenarnya. Tulis terautentikasi tidak punya rem kedua itu, sehingga "tanpa batas" adalah kegagalan yang lebih buruk daripada yang terdegradasi. Mode tertutup `costly_write` memerlukan tambahan kecil di `checkSharedRateLimit` (nilai `"deny"` di samping `"allow"` dan `"local"`), satu-satunya perubahan pada limiter itu sendiri.

### 7. Opt-out: dideklarasikan di route, dengan alasan, dijaga gerbang

Route yang tidak boleh dibatasi secara bawaan menyatakannya di konfigurasinya, dengan alasan, persis seperti `allowedWhileTenantSuspended` (ADR-0073):

```ts
rateLimit: {
  optOut: "<mengapa route ini tidak boleh dibatasi secara bawaan>";
}
```

dan route yang butuh kelas atau angka lain mendeklarasikannya, juga dengan alasan:

```ts
rateLimit: { class: "sensitive_write" }
rateLimit: { class: "write", max: 400, reason: "<mengapa route ini butuh lebih dari bawaan>" }
```

Aturan, semua ditegakkan:

- **Alasan wajib dan tidak sepele.** `api:tenant-route:check` (gerbang yang ada di `scripts/tenant-route-factory-check.ts`) mendapat aturan baru: `optOut` atau override `max` tanpa string alasan dengan panjang minimum yang ditetapkan, atau dengan placeholder, gagal. Gerbang yang sama sudah melakukan ini untuk `allowedWhileTenantSuspended`.
- **Daftarnya ledger yang hanya bisa diperdebatkan, tidak diam-diam membesar.** Gerbang menyimpan ledger terkomit dan ditinjau berisi route opt-out dan override beserta alasannya (bentuk satu arah yang sama dengan allowlist `withTenant`). Opt-out baru adalah diff pada ledger, terlihat di review, dan entri ledger yang route-nya tak lagi opt-out gagal dengan instruksi menghapusnya.
- **Alasan bukan tempat "nanti".** "TODO", "sementara", dan "legacy" bukan alasan. Opt-out yang sebenarnya penundaan masuk tabel migrasi, dengan nomor issue.
- Contoh alasan yang nyata: route yang sendiri adalah intake publik yang terlindungi limiter dengan budget per sumber sendiri; penerima webhook yang diautentikasi HMAC yang penyedianya me-retry setiap non-2xx (429 akan memperkuat retry) dan sudah punya limiter per sumber; operasi pemulih keamanan yang harus berfungsi saat insiden (logout di mana-mana, cabut session sendiri).

### 8. Kontrak 429

- Status `429`, kode error `RATE_LIMITED` (kode yang sudah dikembalikan setiap limiter yang ada), pesan `"Too many requests."`, header `Retry-After: <detik>` (bilangan bulat, dari `retryAfterSec` limiter), lewat envelope `fail()` yang ada.
- Operasi OpenAPI wajib mendeklarasikan `429` dengan `Retry-After`. Issue #1385 dan #1395 sudah menjaga ini per handler dengan mengikuti call graph; karena limiter kini ada di factory, pola `RATE_LIMIT_HELPER` walker harus mengenal pemanggilan factory, atau gerbang berhenti menuntut `429` pada route yang kini mengembalikannya. Perubahan itu bagian implementasi dan kriteria penerimaannya (Rencana migrasi, langkah 1).
- Header iklan (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`) TIDAK dikirim saat sukses. Mereka membuka budget kepada penyerang dan menambah header di setiap tulis; `Retry-After` saat penolakan cukup bagi klien yang patuh. Tinjau ulang hanya bila tim klien membutuhkannya.
- `costly_write` tertutup: `503`, kode `RATE_LIMIT_UNAVAILABLE`, `Retry-After: 5`.
- Body 429 tidak pernah memuat kunci, id principal, budget kelas, atau sisa hitungan.

### 9. Audit dan metrik

- **Metrik.** Counter `route_rate_limit_decisions_total` berlabel `class` dan `outcome` (`allowed_report_only`, `refused`, `degraded_local`, `closed_unavailable`), didaftarkan di `METRIC_DEFINITIONS` dengan catatan privasi. Tanpa label tenant, principal, atau route: template route adalah enum statis terbatas di Astro dan aman, tetapi label per principal tidak, dan ADR ini menahan keduanya sampai kebutuhan terbukti. Data per route berasal dari baris log.
- **Log.** Satu baris log terstruktur per penolakan, disampel pada penolakan pertama per principal per jendela (agar loop tidak membanjiri log): kelas, outcome, template route, `principalKind`, referensi principal yang dimasking, alamat klien, jendela. Tidak pernah token atau hash-nya.
- **Audit log.** Penolakan `sensitive_write` atau `costly_write` adalah peristiwa audit (`security.route_rate_limited`), dicatat sekali per principal per jendela, dengan aturan redaksi yang sama seperti baris audit lain. Penolakan `write` biasa hanya log dan metrik: volumenya tinggi dan jarang menjadi insiden sendirian, dan menulis satu baris per penolakan menjadikan limiter pengganda tulis atas tabel audit.
- **Readiness.** `security:readiness` sudah melaporkan Redis yang dikonfigurasi tetapi tak terjangkau. ADR ini menambahkan mode (`report` atau `enforce`) ke laporan itu.

### 10. Peluncuran: lapor-saja sebelum penegakan

Mode `ROUTE_RATE_LIMIT_MODE` dengan nilai `report` (hitung dan catat apa yang AKAN ditolak, tolak nihil) dan `enforce`. Implementasi dikirim dalam `report`. Pemilik mempromosikan kelas ke `enforce` per kelas setelah membaca distribusi nyata selama satu periode, dan budget awal bagian 3 diganti nilai turunannya (misalnya budget jauh di atas p99,9 teramati principal sah). Default `report` yang basi adalah temuan sendiri: `security:readiness` menandai profil produksi yang masih `report` setelah tanggal yang ditetapkan pemilik.

## Rencana migrasi

Berurutan, tiap langkah PR sendiri dengan review sendiri. Tidak ada yang mulai sebelum ADR ini Diterima.

1. **Mekanismenya, tanpa perubahan perilaku.** Tambah langkah limiter ke tiga factory di balik `ROUTE_RATE_LIMIT_MODE=report`; tambah `"deny"` ke `onBackendError`; tambah metrik dan baris log; ajari `RATE_LIMIT_HELPER` di `route-handler-graph.ts` tentang factory agar gerbang kontrak `429` tetap bekerja; tambah tipe konfigurasi `rateLimit` dengan `class`/`max`/`reason`/`optOut`. Uji: budget habis mengembalikan 429 dengan `Retry-After` dan tidak membuat baris idempotency; request ditolak tidak mengisi; principal machine berkunci terpisah dari pengguna; Redis mati memberi `local` untuk `write` dan `503` untuk `costly_write`; mode `report` tidak pernah menolak.
2. **Gerbangnya.** Perluas `api:tenant-route:check` dengan aturan alasan dan ledger opt-out (bagian 7); isi ledger dengan route yang menurut review Lampiran A harus opt-out (diperkirakan sedikit).
3. **Klasifikasi.** Tambah `rateClass: "sensitive_write"`, `"costly_write"`, dan `"heavy_read"` ke route di Lampiran A yang termasuk di sana, dalam PR per modul (irama satu-modul-per-PR yang sama dengan migrasi factory). Tambah respons `429` ke operasi OpenAPI yang mendapat penolakan dan regenerasi bundle.
4. **Route tulisan-tangan.** 167 handler tulis yang membuka rantai autentikasinya sendiri tidak tercakup factory. Mereka dipindahkan ke `defineTenantRoute` oleh ratchet yang ada (`api:tenant-route:check`), modul demi modul; ratchet membuat hitungannya hanya turun. Route yang belum bisa dimigrasi dan berisiko tinggi (`sensitive_write` atau `costly_write` di lampiran) mendapat pemanggilan eksplisit helper bersama `checkRouteRateLimit` selama itu, tercantum di ledger dengan nomor issue.
5. **Penegakan.** Setelah periode pengukuran yang ditinjau, pemilik mempromosikan kelas ke `enforce` satu per satu, `costly_write` dan `sensitive_write` lebih dulu.
6. **Dokumentasi.** `docs/awcms/` (konvensi keamanan dan API), skill `awcms-new-endpoint` dan `awcms-abac-guard`, `.env.example`, dan dokumentasi operasi mendapat budget, aturan opt-out, dan flag mode. Changeset menyertai PR implementasi, karena perilaku berubah.

## Konsekuensi

**Positif.**

- Bawaan terbalik: route terautentikasi baru dibatasi kecuali ada yang menuliskan mengapa tidak, dan alasannya ditinjau. 417 handler tulis yang ada berhenti bergantung pada ingatan reviewer.
- Kuncinya principal, sehingga kendali bertahan terhadap alamat bersama, alamat berganti, dan kredensial curian yang dipakai dari banyak host.
- Machine credential mendapat kelas dan batas sendiri, menutup kasus "node tepi lepas kendali".
- Lapor-saja dulu berarti angka berasal dari pengukuran, dan rilis pertama tidak mengubah respons.
- Aksi eksternal berbiaya tidak bisa menjadi tanpa takaran karena gangguan limiter.

**Negatif dan risiko.**

- **Positif palsu untuk klien sah yang berlonjak** (alat impor, aksi admin massal, node sync yang mengejar ketertinggalan). Dimitigasi kelas `machine_bulk`, lapor-saja dulu, budget per kelas di atas distribusi teramati, dan override `max` beralasan. Layar massal yang memanggil satu endpoint per baris akan kena `write`; perbaikan yang tepat adalah endpoint massal atau override, dan data lapor-saja akan menunjukkan layar mana.
- **Budget bersama per kelas mengaitkan route yang tak berhubungan.** Principal yang menghabiskan budget `write` dengan panggilan satu layar dibatasi di yang lain sepanjang sisa jendela. Itu perilaku yang dimaksud (membatasi principal) dan juga alasan budget harus dari pengukuran.
- **Satu round trip Redis tambahan per tulis**, di dalam transaksi. Biaya terukurnya satu batch ter-pipeline limiter yang ada; batasnya command timeout 250 ms, hanya saat Redis tidak sehat.
- **Fail-closed pada `costly_write`** membuat gangguan Redis terlihat sebagai 503 pada pengiriman email, WhatsApp, dan push. Itu pertukaran yang dimaksud, dan sebab kelasnya kecil dan dideklarasikan.
- **Batas deteksi inventaris.** Walker Lampiran A bersifat tekstual (lihat batasnya di `route-handler-graph.ts`): ia dapat melewatkan limiter yang dicapai lewat path alias, dan mengklasifikasikan menurut teks berkas, jadi daftar ini titik awal untuk review per modul dalam rencana migrasi dan bukan bukti.
- **Perlindungan per-IP tidak ditambahkan.** Banjir anonim terhadap route terautentikasi tetap urusan middleware dan edge; ADR ini membatasi apa yang dapat dilakukan principal terautentikasi, bukan apa yang dapat dikirim internet.
- **Biaya implementasi kecil dan terpusat**: satu langkah factory, satu tipe konfigurasi, satu perubahan helper, satu aturan gerbang. Biaya lebih besar adalah review ledger opt-out dan PR klasifikasi per modul.

## Alternatif yang dipertimbangkan

1. **Hanya route pelaporan dan machine-credential** (opsi pemilik, tidak dipilih). Batasi pembacaan `reports/*` dan route machine, biarkan sisanya. Termurah dan paling kecil kemungkinan positif palsu, tetapi menyisakan 400+ handler tulis, termasuk route kredensial dan berbiaya penyedia, tanpa perlindungan terhadap session manusia curian, dan membuat "route mana yang dibatasi" tetap daftar yang dirawat tangan. Ia juga butuh mesin gerbang yang sama agar tetap benar. Ditolak pemilik karena cakupan itu.
2. **Opt-in per route** (opsi pemilik, tidak dipilih). Tiap route yang ingin limiter memanggil helper, atau mendeklarasikan field. Ini yang ada sekarang dengan baju sedikit lebih baik, dan gagal seperti dulu gagal: route baru tanpa batas sampai reviewer menyadari, dan inventaris di atas adalah hasilnya. Field wajib akan bekerja (error compile bila dilewat, seperti `workClass`) tetapi memaksa keputusan atas 400+ route sekaligus yang jawabannya untuk tiap-tiapnya "bawaan". Ditolak pemilik.
3. **Limit per-IP bawaan di middleware.** Sederhana dan mencakup setiap route termasuk yang tulisan-tangan. Tetapi kuncinya salah untuk ancaman ini (alamat bersama menghukum orang di sekitar; penyerang dengan satu kredensial dan banyak alamat tak terbatas) dan ia tak bisa membedakan pengguna dari machine credential. Dipertahankan sebagai lantai tak terautentikasi, bukan kendali ini.
4. **Budget per route, bukan per kelas.** Lebih presisi, dan mengundang perkalian yang sudah ditolak ADR-0066 untuk bucket sumber auth. Hanya `costly_write` yang memuat route di kuncinya.
5. **Me-resolve principal di transaksi singkat sebelum yang utama, agar mengisi sebelum menahan slot work-class.** Menghemat menahan koneksi selama satu pemanggilan Redis dan menggandakan biaya koneksi dan setup RLS setiap tulis terautentikasi. Ditolak: waktu tahannya satu round trip ter-pipeline.
6. **Fail OPEN di mana-mana (bawaan ADR-0066).** Benar untuk login, tempat limiter punya rem kedua PostgreSQL dan gangguan dapat dipicu penyerang. Salah untuk tulis terautentikasi yang tak punya rem kedua. Ditolak demi `local`, dengan `closed` untuk belanja penyedia.
7. **Fail CLOSED di mana-mana.** Mengubah gangguan Redis menjadi "tak ada admin yang bisa menulis", termasuk pencabutan yang dibutuhkan tim saat insiden. Ditolak kecuali `costly_write`.
8. **Mengirim header `RateLimit-*` di setiap respons.** Membantu penulis klien; menambah header per request dan memublikasikan budget. Ditunda.
9. **Token-bucket atau sliding window menggantikan fixed window.** Lebih mulus di tepi jendela, dan bukan yang dibangun atau diuji ADR-0066; lonjakan batas fixed window (hingga 2x sesaat) dapat diterima untuk budget ini. Di luar cakupan ADR ini.

## Verifikasi

- **Uji kode (PR implementasi).** Tiap factory mengembalikan 429 dengan `Retry-After` setelah budget, dan respons tidak memuat principal atau budget; request ditolak tidak mengisi; replay dengan `Idempotency-Key` sama tetap mengisi; kunci berbeda menurut jenis principal dan kelas; `costly_write` tertutup dan lainnya terdegradasi ke `local`; mode `report` tidak pernah menolak dan menghitung; gerbang opt-out gagal pada alasan hilang, kosong, atau placeholder dan pada entri ledger yang route-nya tak lagi opt-out; salah ketik `rateClass`/`rateLimit` adalah error compile.
- **Gerbang kontrak.** `tests/openapi-rate-limit-and-idempotency-declared.test.ts` dan `scripts/api-contract-policy.ts` tetap menuntut `429` pada route yang dibatasi factory, yang membutuhkan perubahan `RATE_LIMIT_HELPER` di langkah 1.
- **Inventaris.** Lampiran A diregenerasi dengan metode di bawah pada tiap PR klasifikasi; jumlah handler tulis terautentikasi tanpa limiter hanya boleh turun, dan ledger opt-out harus menjelaskan setiap route yang tetap tanpa limiter.
- **Gerbang dokumen untuk perubahan ini (hanya dokumen).** `bun run check:docs`, `bun run check:docs:translation`, `bun run docs:i18n:stamp:check`, `prettier --check` pada berkas yang berubah.

## Keputusan pemilik

Diterima pemilik pada 2026-12-17 (dialog pilihan baku, opsi yang direkomendasikan), dicatat di Issue #1993. Pertanyaan sebagaimana diajukan dipertahankan di bawah beserta jawabannya.

1. Budget awal di bagian 3 (120 / 20 / 10 / 30 / 600 per 60 d): dapat diterima sebagai titik awal mode `report`, atau usulkan keluarga nilai lain? **Jawaban:** diterima sebagai titik awal mode `report`.
2. Fail-closed hanya pada `costly_write` (bagian 6), atau `local` untuk setiap kelas? **Jawaban:** fail-closed hanya pada `costly_write`; kelas lain memakai `local`.
3. Audit-log penolakan `sensitive_write` dan `costly_write` (sekali per principal per jendela), dengan penolakan `write` biasa hanya log dan metrik (bagian 9)? **Jawaban:** ya; penolakan `write` biasa hanya log dan metrik.
4. Bolehkah implementasi menambah `"deny"` ke `onBackendError` milik `checkSharedRateLimit` (satu-satunya perubahan pada limiter itu)? **Jawaban:** ya.
5. Tanggal berapa yang menjadikan profil produksi yang masih mode `report` sebagai temuan readiness? **Jawaban:** 60 hari setelah langkah 1 rencana migrasi dideploy.

## Amendemen

### 2026-12-17: langkah 1 menunda pengawatan kontrak 429 ke langkah 3, dengan pagar

Keputusan pemilik 2026-12-17. Rencana migrasi langkah 1 meminta gerbang kontrak 429 diajari tentang factory. Melakukannya di langkah 1 akan langsung mewajibkan `429` pada 253 operasi yang dibatasi factory (249 di antaranya belum memilikinya di bundle), padahal factory tidak menolak apa pun di mode `report`. Karena itu langkah 1 mempertahankan `RATE_LIMIT_HELPER` khusus helper untuk setiap gerbang yang memutuskan kewajiban 429, dan menambah pola terpisah yang sadar-factory dan hanya dipakai untuk MENGHITUNG selisihnya. Deklarasi 429 dipindah ke langkah 3.

Pagar yang menjaga ini tetap aman: `ROUTE_RATE_LIMIT_MODE=enforce` ditolak `config:validate`, dan dilaporkan sebagai temuan kritis oleh `security:readiness`, selama jumlah operasi yang dibatasi factory tetapi belum mendeklarasikan `429` masih di atas nol. Jumlahnya adalah konstanta tercatat `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` (`src/modules/_shared/route-rate-limit-contract-gap.ts`), murah dibaca saat runtime; `tests/route-rate-limit-factory-wiring.test.ts` menghitung ulangnya dari bundle dan berkas route yang nyata dan gagal bila konstanta berbeda ke salah satu arah, sehingga ia hanya bisa diturunkan dengan benar-benar mendeklarasikan `429`.

Tercatat juga: `defineClientCredentialTenantRoute` tidak menagih di langkah 1 (tidak ada principal terautentikasi saat penagihan, bagian 5); langkah 2 memberinya opt-out beralasan.

Dua hal lain yang dicatat: saat runtime `enforce` dikunci ke `report` (satu galat terstruktur per proses) selama selisih di atas nol, sehingga deploy yang melewati `config:validate` tetap tidak bisa menegakkan; dan di langkah 1 satu orang punya satu jatah per kelas di `defineTenantRoute` (kunci: id tenant user) dan satu lagi di `defineSelfServiceTenantRoute` (kunci: id identitas), sehingga jatah efektifnya berlipat dua per orang sampai kunci disatukan.

### 2026-12-17: langkah 2 mengecualikan tiga route swalayan pemulih keamanan

Keputusan pemilik 2026-12-17 (dialog pilihan baku, opsi yang disarankan). `POST /api/v1/auth/sessions/end-everywhere`, `POST /api/v1/auth/sessions/revoke-all`, dan `DELETE /api/v1/auth/sessions/{id}` membawa opt-out beralasan di ledger langkah 2. Ketiganya adalah aksi pemulih keamanan yang harus berfungsi saat insiden, dan kunci principal bawaan untuk route swalayan adalah identitas, yang dipakai bersama oleh korban dan penyerang pemegang sesi curian: pada `enforce`, budget tulis per identitas akan memungkinkan penyerang menghabiskannya dan mencegah korban mengakhiri sesi penyerang. Route tetap di balik autentikasi sesi. `POST /api/v1/auth/session-handoff/redeem` adalah entri ledger keempat (tidak ada principal terautentikasi saat penagihan, bagian 5).

### 2026-12-17: langkah 3 mendeklarasikan 429 pada setiap operasi yang dibatasi dan mengangkat pagar

Langkah 3 rencana migrasi, dengan keputusan pemilik sebelumnya bahwa deklarasi `429` menunggu langkah ini di balik pagar. Setiap operasi yang bisa ditolak limiter kini mendeklarasikan `429`: 249 operasi terbatas-factory yang belum punya merujuk komponen bersama `components.responses.RateLimited` (kode `RATE_LIMITED`, header `Retry-After`), dan konstanta terkomit `FACTORY_LIMITED_OPERATIONS_WITHOUT_429` bernilai `0`, sehingga pagar `enforce` terbuka (`config:validate` dan `security:readiness` menerima `ROUTE_RATE_LIMIT_MODE=enforce`; runtime tidak lagi menjepitnya). Menyalakan `enforce` tetap keputusan pemilik pada langkah 5 setelah masa pengukuran; langkah 3 hanya mencabut alasan kontrak yang melarangnya.

Cara daftar diturunkan, agar dihitung dan bukan dirawat tangan: `scripts/lib/route-handler-graph.ts` memetakan setiap method route yang diekspor ke operasi OpenAPI-nya (`discoverRouteHandlers`) dan memutuskan apakah limiter bisa menolaknya lewat `FACTORY_RATE_LIMITED` (helper di call graph, atau factory route penagih yang tidak opt-out; `GET` dihitung hanya bila mendeklarasikan class). Pola itu kini memutuskan kewajiban `429` di semua tempat: sapuan seluruh bundle (`tests/openapi-rate-limit-and-idempotency-declared.test.ts`), `api:contract:policy:check` untuk operasi baru, dan penghitungan ulang di `tests/route-rate-limit-factory-wiring.test.ts` yang harus sama dengan konstanta terkomit di kedua arah dan kini mencetak pelanggarnya. Route factory baru tanpa `429` karena itu menggagalkan CI, bukan membuka pagar diam-diam.

Klasifikasi. Satu putaran awal yang konservatif mendeklarasikan `rateLimit: { class: "sensitive_write" }` pada 29 route pada awalnya (kredensial, grant, keanggotaan grup, undangan, rotasi dan pencabutan kunci, pembukaan rahasia, suspend dan restore tenant, persetujuan registrasi) dan `rateLimit: { class: "costly_write" }` pada 8 (pengiriman antrean ke provider, ekspor subjek, rebuild proyeksi dan saldo). Route `costly_write` gagal tertutup, sehingga operasinya juga harus mendeklarasikan `503`: 4 dari 8 mendapat komponen bersama `components.responses.RateLimitUnavailable` (kode `RATE_LIMIT_UNAVAILABLE`, header `Retry-After`) dan 4 yang sudah mendeklarasikan `503` untuk kode lain mendapat header `Retry-After`-nya; tes baru mengunci "costly_write mendeklarasikan 503". Tiga operasi terbatas-helper (`POST /api/v1/auth/session-handoff/issue`, `PATCH /api/v1/auth/profile`, `POST /api/v1/auth/preferences`) kini benar-benar mengirim `Retry-After` pada 429-nya sendiri dan mendeklarasikannya (yang pertama merujuk `RateLimited` alih-alih `RateLimitedNoRetryAfter`). Operasi dengan 429 domain (`HOLD_LIMIT_EXCEEDED`, `TOO_MANY_PENDING`) tetap dengan deklarasinya tanpa perubahan. Class adalah titik awal yang ditinjau, bukan bukti: anggaran hanya mengikat pada `enforce`, dan route lain tetap memakai default method (`write`).

Ditunda di dalam langkah 3: `heavy_read` belum dideklarasikan pada `GET` mana pun (setiap deklarasi menambah kewajiban `429` pada operasi yang belum punya, dan 22 kandidat Lampiran A perlu pembacaan biaya per modul); route yang diklasifikasi putaran awal terdaftar lewat grep `rateLimit: { class:` dan ditinjau ulang per modul dengan distribusi terukur dari mode `report`.

### 2026-12-17: langkah 3 memindahkan route pencabutan dan penahanan ke kelas `write` (keputusan pemilik)

Keputusan pemilik 2026-12-17 (dialog pilihan baku, opsi yang disarankan). Putaran klasifikasi pertama menaruh 13 route pencabutan dan penahanan di `sensitive_write`: cabut semua sesi pengguna, cabut kredensial mesin, suspend tenant, cabut grant terdelegasi, akhiri keterlibatan mitra, cabut callback webhook email, binding Telegram, bot Telegram, sumber website, koneksi kanal, putuskan akun kanal, cabut tantangan enrollment worker, cabut undangan. Kini route itu tanpa deklarasi, sehingga default method `write` (120 per menit) berlaku (`POST` dan `DELETE` menjadi `write`). Alasan: aksi pemulih keamanan tidak boleh berbagi anggaran 20 per menit dengan grant, undangan, dan penerbitan kredensial, atau operator yang mencabut massal saat insiden terblokir, dan penyerang dengan sesi admin curian bisa menghabiskan anggaran itu lewat undangan. Route grant, issue, rotate, dan reveal tetap `sensitive_write` (16 route). Deklarasi `429` tetap, karena `write` tetap dibatasi.

Butir langkah 5 dicatat (ukur sebelum `enforce`): `503` gagal-tertutup `costly_write` dan anggarannya 10 per menit untuk balasan keluar manusia (pesan dan consent prompt Telegram engagement, retry social publishing) harus diukur terhadap distribusi nyata sebelum dipromosikan; dan empat operasi `costly_write` (dua route Telegram itu, retry job social publishing, ekspor subjek lead) mempertahankan deskripsi `503` lama yang tidak menyebut `RATE_LIMIT_UNAVAILABLE` (string yang ada dibekukan), sehingga kontraknya hanya menggambarkan kode itu lewat header `Retry-After` yang ditambahkan dan ADR ini.

### 2026-12-17: langkah 4 gelombang 1 memindahkan 13 handler tulis buatan-tangan ke factory dan menambah `checkRouteRateLimit`

Langkah 4 rencana migrasi, gelombang pertama. Penurunan daftar, dihitung dan bukan dirawat tangan: walker yang sama dengan Lampiran A (`discoverRouteHandlers`), menyimpan handler non-`GET` dari berkas route yang memanggil `withTenant`/`withTenantOrThrow` dan tidak memakai route factory; ratchet-nya sendiri (`api:tenant-route:check`) menghitung sifat yang sama per berkas. Di awal gelombang ada 169 handler tulis (angka 167 di Konteks dihitung sebelum migrasi dan penambahan berikutnya); sesudahnya 156. Berkas pada ratchet turun dari 204 menjadi 192.

Gelombangnya, dipilih sebagai satu kesatuan: route buatan-tangan berisiko tinggi yang kelasnya sudah didefinisikan ADR (sebuah build, ekspor, kiriman keluar, faktor kedua, kredensial), ditambah modul yang paling murah dipindah karena handler-nya membuka satu transaksi tenant. Dipindah ke `defineTenantRoute` dengan pemeriksaan izin, ABAC, idempotensi, baris audit, kode galat, kode status, dan envelope yang sama: `reports` (buat ekspor terjadwal, nonaktifkan ekspor terjadwal, rebuild proyeksi, batalkan rebuild, rekonsiliasi), `site-search` (rebuild indeks, rekonsiliasi indeks, ubah setelan), pengumuman `email` (kiriman yang bisa massal), `auth/mfa/admin/reset`, dan `auth/sso-providers` (buat, ubah, hapus). Kelas: `costly_write` untuk rebuild proyeksi, rebuild indeks site-search, dan kiriman pengumuman; `sensitive_write` untuk reset MFA administratif serta buat dan ubah penyedia SSO (menyimpan rahasia klien); sisanya tetap memakai bawaan metode `write`, termasuk dua route batalkan dan hapus (penahanan, menurut keputusan pemilik 2026-12-17) dan dua route rekonsiliasi (terbatas, bukan sebuah build). Jadi `sensitive_write` kini 19 route dan `costly_write` 12, dengan menghitung route helper di bawah.

Yang berubah perilakunya, semuanya ke arah yang sudah ditetapkan ADR untuk factory: di `main` hanya `413` untuk isi yang terlalu besar (dan `400` pada ubah penyedia SSO) yang datang sebelum pemeriksaan izin; keduanya kini ditahan sampai sesudahnya, sehingga pemanggil tanpa izin mendapat `403` dan bukan jawaban yang membuka skema (buat penyedia SSO dan reset MFA sudah menjawab `400` sesudah pemeriksaan izin); reset MFA membaca isinya dengan `request.json()` tanpa batas dan kini memakai `readJsonBody`, yang diwajibkan `api:body-limit:check`; dan pemanggilan otorisasi kini juga membawa alamat klien dan cache baca bersama, seperti pada setiap route factory. Empat handler `GET` di berkas yang dimigrasi (daftar ekspor terjadwal, setelan site-search, daftar penyedia SSO dan satu penyedia) ikut pindah dan tidak dibatasi (tanpa kelas yang dideklarasikan); beda paritasnya sama seperti di atas (alamat klien dan cache baca pada pemanggilan otorisasi).

Route yang belum bisa pindah dan berisiko tinggi memanggil helper bersama. `checkRouteRateLimit` (`src/modules/_shared/route-rate-limit.ts`) adalah `chargeFactoryRouteRateLimit` dengan principal diambil dari keputusan yang DIIZINKAN (`principalFromAuth`, kini dipakai juga oleh factory): satu jalur pembebanan, satu set anggaran, satu sakelar mode, satu bentuk penolakan. `POST /api/v1/reports/exports/trigger` adalah satu-satunya pemakai di gelombang ini: ia menulis berkas ekspor di antara dua transaksi tenant, yang tidak bisa dinyatakan `defineTenantRoute`, sehingga ia membebani `costly_write` di dalam transaksi pertama, sesudah keputusan izin dan sebelum penolakan masukan yang ditahan dan pencarian idempotensi, persis di tempat factory membebani. Ia terdaftar di `ROUTE_RATE_LIMIT_HELPER_LEDGER` yang di-commit dengan isu #1993 dan alasan; `api:tenant-route:check` gagal di kedua arah (panggilan yang tidak ada di ledger, entri yang panggilannya sudah hilang). Gerbang kontrak mengenal helper: `checkRouteRateLimit` ada di `RATE_LIMIT_HELPER` (jadi operasinya wajib mendeklarasikan `429`, dan tes yang memaku nama helper terhadap fungsi `check*RateLimit` yang diekspor tetap berlaku), dan pemanggilan helper yang mendeklarasikan `costly_write` juga wajib mendeklarasikan `503`.

Kontrak: 14 operasi yang baru menjangkau limiter mereferensikan respons bersama `RateLimited`, dan 4 operasi `costly_write` juga mendeklarasikan `503` (`RateLimitUnavailable` bersama, atau header `Retry-After`-nya pada `503 KEY_RING_UNAVAILABLE` pengumuman yang sudah ada, yang string-nya tidak berubah). Satu batas deteksi ditemukan dan ditutup di gelombang ini: pola call-graph yang mengenali route factory (`FACTORY_RATE_LIMIT_CALL`) dulu hanya membaca argumen generik tanpa pemanggilan, generik bersarang, panah, atau komentar, sehingga route seperti `defineTenantRoute<Record<string, never>>(` atau PATCH self-service dengan komentar di dalam generiknya terbaca tidak dibatasi. Pola kini hanya mensyaratkan `defineTenantRoute` atau `defineSelfServiceTenantRoute` diikuti `<` atau `(`, yang tidak mungkin kurang cocok, dan `tests/route-rate-limit-factory-wiring.test.ts` melakukan lex pada setiap berkas route dan gagal bila ada pemanggilan semacam itu yang tidak cocok. Route yang baru dikenali adalah route `GET` (tidak dibatasi tanpa kelas yang dideklarasikan) dan satu route yang sudah dibatasi lewat helper, sehingga jumlah operasi tanpa `429` tetap `0`.

Migrasi harus mempertahankan apa yang TIDAK diteruskan handler lama. Handler penyedia SSO di `main` tidak memberi `authorizeInTransaction` alamat klien, sehingga `isMachineCredentialWriteRefused` menolak setiap kredensial mesin pada penulisan ini; factory meneruskan alamat klien, yang akan menerima kredensial kelas-tulis di dalam CIDR-nya dan membiarkan kredensial bocor memasang IdP penyerang (audit M-1, keputusan pemilik 2026-12-17). Handler buat, ubah, dan hapus karena itu menolak `auth.context.viaMachineCredential` secara eksplisit dengan `403 ACCESS_DENIED` (kalimat read-only milik guard), dan tes integrasi memakunya, bersama reset MFA (yang tidak bisa dilakukan kredensial mesin karena aksinya di luar plafon tulis). Pola yang sama ada di route factory lain (undangan, user group, partner, pembuatan kredensial mesin); gerbang strukturalnya dilacak di isu terpisah. Dicatat juga: reset MFA mengambil jam step-up dan kedaluwarsa sesinya saat memeriksa, bukan saat permintaan mulai (audit L-1), dan pembebanan rate limit mendahului pemeriksaan step-up menurut rancangan (bagian 5; audit L-2), sehingga permintaan yang ditolak karena tanpa step-up sudah memakai satu unit anggaran.

Diakui: pada kiriman pengumuman, target massal (sebuah peran atau seluruh tenant) menjalankan `authorizeInTransaction` kedua sesudah pembebanan `costly_write`, sehingga permintaan yang ditolak pemeriksaan kedua itu sudah memakai satu unit anggaran. Pemeriksaan pertama, yang dilalui setiap permintaan, mendahului pembebanan.

Sisa langkah 4: 156 handler tulis buatan-tangan pada inventaris yang sama (blog 31, auth 12, workflows 13, seo 11, email 9, access 8, tenant 8, dan 17 modul lain), ditambah satu route yang dibatasi lewat helper. Kelas yang belum ditinjau ditetapkan modul demi modul, seperti pada gelombang ini; tidak ada yang diputuskan oleh helper.

### 2026-12-17: langkah 4 gelombang 2 memindahkan 18 handler tulis buatan-tangan lagi ke factory dan menutup dua celah kredensial mesin gelombang 1

Langkah 4 rencana migrasi, gelombang kedua, daftarnya diturunkan seperti gelombang 1 (dihitung dengan `discoverRouteHandlers`, handler non-`GET` pada berkas route yang memanggil `withTenant`/`withTenantOrThrow` dan tidak memakai factory route; ratchet menghitung properti yang sama per berkas). Sebelum: 156 handler tulis ditambah satu route yang dibatasi lewat helper; sesudah: 138 ditambah route yang sama. Berkas pada ratchet turun dari 192 ke 175.

Gelombangnya: seluruh modul `email` (paling murah dipindah dan paling mahal secara agregat, sembilan handler pada jalur satu-transaksi), serta route sensitif atau mahal yang tersisa di modul lain. Dipindah ke `defineTenantRoute` dengan pemeriksaan izin, ABAC, idempotensi, baris audit, kode galat, kode status, dan amplop yang sama: `email` (buat, ubah, hapus, pulihkan, dan pratinjau templat; pratinjau pengumuman; buat dan hapus suppression; batalkan pesan), `data-lifecycle` (dry run sesuai permintaan, pelepasan legal hold), `analytics` (ubah pengaturan, purge retensi), `tenant/modules` (aktifkan, nonaktifkan, ubah pengaturan), ubah pengaturan tenant, dan pemeriksaan kesehatan modul. Enam handler `GET` pada berkas yang dipindah ikut pindah dan tidak dibatasi. Kelas: `sensitive_write` untuk pelepasan legal hold (mengangkat pembekuan retensi) dan purge retensi (penghapusan tak terpulihkan); sisanya tetap pada bawaan metode `write`, termasuk pembatalan pesan (penahanan, menurut keputusan pemilik 2026-12-17) dan dua route pratinjau (dry run yang membaca dan merender, bukan pengiriman). Pemeriksaan kesehatan modul tetap `write` (kerjanya lokal: sinyal kesehatan penyedia `not_applicable` saat ini). Pengaktifan dan penonaktifan modul tenant tetap `write`: penonaktifan adalah penahanan (keluarga keputusan pemilik 2026-12-17) dan pengaktifan tidak memberi akses. Jadi `sensitive_write` kini 21 route dan `costly_write` tetap 12, dengan menghitung route helper.

Tidak dipindah, dan alasannya. `POST /api/v1/data-lifecycle/legal-holds` menangkap galat yang dilempar transaksi (lock timeout) DI LUAR transaksi untuk menjawab `503 Retry-After`; factory tidak punya tempat untuk catch di sekeliling seluruh transaksi, jadi ia tetap buatan-tangan sampai ada. Tiga route `domain-events` memutuskan akses lewat `authorizeOutboxReader` (penolakan pemanggil terkurung yang menyatu dengan keputusan izin, ADR-0183), bukan lewat panggilan `authorizeInTransaction` factory sendiri, sehingga memindahkannya mengubah baris decision-log; mereka menunggu opsi factory. `auth/mfa/recovery-codes/regenerate` tidak disentuh (kelasnya masih pertanyaan terbuka), begitu juga berkas pekerjaan ADR-0191 yang masih terbuka.

Kredensial mesin, per route, karena pelajaran gelombang 1 berlaku untuk setiap pemindahan. Handler buatan-tangan yang tidak memberi `authorizeInTransaction` alamat klien menolak setiap kredensial mesin kelas tulis secara tidak sengaja (`isMachineCredentialWriteRefused` gagal-tertutup pada alamat tak dikenal); factory meneruskan alamatnya. Plafon ADR-0092 hanya aksi `create` dan `update`, jadi hanya route yang guard-nya memakai salah satunya yang terpapar: buat dan ubah templat, pratinjau pengumuman, buat suppression, ubah pengaturan analytics, ubah pengaturan tenant, dan ubah pengaturan modul (tujuh route). Masing-masing kini memanggil `refuseMachineWrite(auth)` (`src/modules/_shared/machine-write-refusal.ts`: `403 ACCESS_DENIED` dengan kalimat read-only milik guard sendiri), sehingga jawaban akhirnya sama. Batas penolakan tingkat-handler: decision log mencatat `allow` sebelum handler menolak, limiter sudah membebankan permintaan, dan pesannya kalimat read-only, bukan kalimat kelas-tulis; penolakan di tingkat guard adalah tindak lanjut yang direncanakan (PR terpisah). Itu route yang mengubah apa yang dikirim, ditampilkan, atau dilakukan tenant, jadi menerima kredensial bocor tidak pernah dimaksudkan; tidak ada yang dibuka. Setiap route tulis hasil migrasi lain punya aksi guard di luar plafon (`delete`, `restore`, `cancel`, `release`, `purge`, `enable`, `disable`, `analyze`, `check`), yang ditolak guard dengan atau tanpa alamat, sehingga tidak ada yang berubah; dua pembacaan bergaya pratinjau (`read`) menerima kredensial baca di kedua jalur. Satu uji integrasi per route yang ditolak mengirim kredensial tulis di dalam CIDR-nya dan mengharapkan `403`, dan kontrol dengan pemanggil sesi mengharapkan berhasil; menghapus penolakan membuatnya gagal.

Audit yang sama menemukan celah itu pada dua route gelombang 1 yang belum dicakup audit gelombang 1: `POST /api/v1/email/announcements` (kiriman surel yang bisa massal, aksi guard `create`) dan `PUT /api/v1/site-search/settings` (`update`) menerima kredensial kelas tulis di dalam CIDR-nya setelah dipindah. Keduanya kini menolaknya, dengan uji yang sama. Gerbang struktural untuk pola ini tetap dilacak terpisah.

Juga dipertahankan, tidak diubah: cache baca bersama dan alamat klien pada panggilan otorisasi (satu-satunya perbedaan yang dibawa factory di sana), jam awal-permintaan (`now`) yang di `main` juga diambil sebelum membuka transaksi, dan urutan validasi input terhadap pemeriksaan izin, yaitu milik factory (ditahan sampai setelah jawaban izin, seperti gelombang 1). Pada pelepasan legal hold, jawaban izin, jawaban `Idempotency-Key`, jawaban JSON, dan replay kini datang berurutan di dalam handler, seperti di `main`.

Kontrak: 18 operasi yang baru dibatasi mereferensikan `RateLimited` bersama. String yang ada tidak berubah (hanya aditif).

Sisa langkah 4: 138 handler tulis buatan-tangan pada inventaris yang sama (blog 31, workflows 13, auth 12, seo 11, access 8, theming 6, sync 6, roles 6, news-portal 6, identity 6, tenant 5, comments 5, dan 23 pada 9 modul yang lebih kecil), ditambah satu route yang dibatasi lewat helper.

### 2026-12-17: postur kredensial mesin diputuskan di dalam access guard, dan setiap route factory menyatakannya (Issue #2184)

Keputusan pemilik 2026-12-17 atas audit gelombang 1 dan 2, dan gerbang yang disebut amandemen gelombang 2 sebagai "dilacak terpisah". Mendarat sebelum langkah 4 gelombang 3.

Masalahnya. Route factory meneruskan alamat klien pemanggil ke access guard; route buatan-tangan biasanya tidak meneruskan apa pun, dan `isMachineCredentialWriteRefused` gagal-tertutup pada alamat tak dikenal, sehingga route semacam itu menolak setiap kredensial mesin kelas tulis (ADR-0092) secara tidak sengaja. Setelah dipindah ke factory, kredensial yang sama di dalam CIDR-nya diterima untuk aksi `create` dan `update`. Gelombang 1 dan 2 mempertahankan jawaban lama dengan `refuseMachineWrite` tingkat-handler; penolakan itu berjalan setelah guard memutuskan, sehingga decision log mencatat `allow`, limiter sudah membebankan, dan pesannya bukan milik guard. Setiap migrasi berikutnya juga bergantung pada seseorang yang ingat memanggilnya.

Yang berubah.

1. **Satu opsi, dievaluasi di guard.** `defineTenantRoute` menerima `machineWrite: "refuse" | { admit: "<alasan>" }` dan meneruskannya ke `authorizeInTransaction`, tempat pemeriksaannya berada di gerbang kredensial mesin ADR-0092 (di atas pencarian permission, dalam `if` yang sama).
   - `"refuse"` berarti tidak ada kredensial mesin sama sekali di route itu: guard menolaknya untuk setiap aksi, `read` termasuk, apa pun kelas, CIDR, dan grant kredensialnya. Itu menutup bentuk array any-of dan bentuk fungsi `authorize` bila salah satu kandidat menjadi `read` di samping aksi tulis. Penolakannya adalah baris DENY di decision log dengan sentinel `machine_credential_write_forbidden` yang sudah ada dan id kredensialnya (kredensial read-only yang ditolak pada aksi non-read tetap memakai `machine_credential_readonly`), jawabannya `403 ACCESS_DENIED`, dan diputuskan sebelum rate limiter, sehingga tidak ada yang dibebankan. Penolakan `prepare` yang ditahan datang setelah guard, jadi body tidak valid dari kredensial semacam itu dijawab `403`, bukan `400`.
   - `{ admit: "<alasan>" }` tidak menolak apa pun lewat postur; alasannya adalah teks yang ditinjau.
   - Route yang tidak menyatakan keduanya mendapat `"refuse-write"` dari factory: setiap aksi selain `read` ditolak untuk kredensial mesin. Di luar `read`, gerbang ADR-0092 sudah menolak semua yang di luar `create` dan `update`, dan gerbang di bawah mewajibkan setiap route yang guard-nya bisa salah satu dari keduanya untuk menyatakan, sehingga bawaan ini tidak mengubah route yang ada; ia hanya menutup route masa depan yang lupa. Panggilan `authorizeInTransaction` buatan-tangan yang tidak meneruskan apa pun mendapat gerbang ADR-0092 saja, seperti sebelumnya.
   - `defineSelfServiceTenantRoute`, factory client-credential, dan factory SSE tidak punya guard jenis ini dan tidak menerima opsi ini.
2. **Bentuk fungsi `authorize`.** Ia butuh body yang sudah disiapkan, jadi ketika `prepare` menolak ia dulu mengembalikan penolakan yang ditahan sebelum guard mana pun berjalan: `400` yang menggambarkan skema dan tanpa baris decision log. Route bentuk-fungsi yang menyatakan `"refuse"` kini juga wajib menyebut `authorizeUnprepared`, guard tempat permintaan body-ditolak dari kredensial mesin diputuskan (dipaksakan saat route didefinisikan). Untuk kredensial semacam itu factory mengevaluasi guard tersebut dan menjawab `403`-nya dengan baris deny; pemanggil lain tetap mendapat penolakan yang ditahan seperti sebelumnya.
3. **Penolakan tingkat-handler dihapus.** `src/modules/_shared/machine-write-refusal.ts` (`refuseMachineWrite`) dihapus dan route yang memanggilnya, atau yang memeriksa `viaMachineCredential` secara inline, menyatakan `machineWrite: "refuse"`. Jawaban ke luar tetap `403 ACCESS_DENIED`; kalimatnya kini kalimat kelas-tulis milik guard untuk kredensial kelas tulis.
4. **Sebuah gerbang, dua arah.** `api:tenant-route:check` (berbasis lexer, `scripts/lib/machine-write-posture-gate.ts`) membaca setiap pemanggilan `defineTenantRoute` di bawah `src`.
   - Route yang guard-nya bisa `create` atau `update` (konstanta hidup `MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS`, bukan salinan) wajib menyatakan `"refuse"` atau `{ admit: "<alasan>" }`, dengan alasan yang lolos aturan yang sama dengan alasan opt-out rate limit.
   - Guard yang tidak bisa diselesaikan gerbang (fungsi, impor tak dikenal, nama yang didefinisikan dua kali) dianggap mungkin tulis dan wajib menyatakan. `admit` pada route yang semua guard-nya dikenal dan tidak satu pun tulis gagal sebagai tidak perlu.
   - Setiap pemakaian `defineTenantRoute` yang bukan panggilan langsung gagal: impor beralias, impor namespace atau akses anggota, penugasan, ekspor ulang, `export *` atau impor dinamis modul factory. Spread, config non-literal, `machineWrite` yang salah bentuk atau berulang gagal-tertutup.
   - Guard diselesaikan lewat konstanta guard literal yang sudah diwajibkan `access:permissions:enforcement:check`, termasuk jalur anggota.

Deklarasi. Setiap route factory yang guard-nya bisa `create` atau `update` menyatakan postur. Route administratif menolak kredensial mesin kelas tulis (keputusan pemilik 2026-12-17). Route yang berupa data bisnis biasa untuk integrasi menyatakannya di alasan `admit`. Route yang handler-nya sudah menolak setiap kredensial mesin dengan `INTERACTIVE_SESSION_REQUIRED` yang terdokumentasi tetap memberi jawaban itu dan menyatakannya di alasan `admit`; memindahkannya ke guard mengubah kode galat yang terdokumentasi dan diserahkan ke pemilik. Dua route yang guard-nya fungsi dari body, `POST /api/v1/omes/operations` dan `PATCH /api/v1/partners/{partnerTenantId}/status`, menyatakan `"refuse"` secara eksplisit dan menyebut `authorizeUnprepared`: guard-nya menjadi `read` atau aksi di luar plafon ADR-0092, sehingga deklarasi itu menyatakan apa yang memang sudah dilakukan guard untuk aksi tersebut dan, karena `"refuse"` mencakup `read`, juga menolak operasi berpemetaan-read untuk kredensial mesin.

Verifikasi. `tests/machine-write-posture.test.ts` (aturan dan bawaannya, posisinya di guard, opsi factory dan pemeriksaan saat definisi, gerbang dua arah termasuk setiap ejaan non-langsung, pohon sebenarnya) dan `tests/integration/machine-write-posture.integration.test.ts` (kredensial kelas tulis di dalam CIDR pada setiap route yang menyatakan `"refuse"` mendapat `403`, baris deny dengan sentinel dan tanpa baris allow; body tidak valid dijawab `403`, juga pada route bentuk-fungsi; operasi berpemetaan-read pada route `"refuse"` ditolak sementara route tanpa deklarasi tetap membaca; anggaran satu tidak habis oleh tiga penolakan; seorang pengguna dan route `admit` tidak terpengaruh). Uji integrasi gagal tanpa factory meneruskan opsinya, tanpa guard unprepared, dan tanpa `"refuse"` mencakup `read`.

Batas. Route yang menolak kredensial mesin hanya di handler mempertahankan jawaban `INTERACTIVE_SESSION_REQUIRED` yang bergantung pada handler itu, bukan guard. Route buatan-tangan (antrean migrasi langkah 4) tidak dicakup gerbang ini sampai dipindah ke factory. Handler yang membuat panggilan `authorizeInTransaction` tambahan dengan `clientIp` meneruskan posturnya sendiri.

### 2026-12-18: langkah 4 gelombang 3a memindahkan keluarga kendali akses (22 handler tulis buatan-tangan) ke factory

Langkah 4, gelombang ketiga, bagian pertama: berkas route keluarga kendali akses di bawah `src/pages/api/v1/{access,roles,users,abac,identity}` yang membuka transaksi tenant sendiri. Dua puluh dua berkas pindah ke `defineTenantRoute`, masing-masing dengan pemeriksaan izin, idempotensi, baris audit, dan bentuk respons yang sama dengan main (sembilan handler baca di berkas itu ikut pindah dan tidak dikenai biaya). Ratchet turun dari 175 ke 153 berkas. Diukur pada pohon setelah pemindahan: tersisa 115 handler tulis buatan-tangan (blog 31, workflows 13, auth 12, seo 11, sync 6, news-portal 6, theming 6, tenant 5, comments 5, dan 20 di 8 modul yang lebih kecil).

Kelas. Pencabutan dan penahanan adalah `write` (keputusan pemilik pada #2173); route yang memberi hak, atau dapat mencabut pembatasan, adalah `sensitive_write`.

| Kelas             | Handler                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sensitive_write` | penugasan peran (POST), pemberian izin peran (POST), pemulihan peran (POST), pembuatan penugasan lingkup bisnis (POST), persetujuan pengecualian SoD (POST), pembaruan kebijakan ABAC (PATCH), pembaruan kebijakan akses (PUT), penonaktifan kebijakan akses (POST)                                                                                                                                                     |
| `write`           | pencabutan penugasan peran (DELETE), pembuatan, penggantian nama, dan hapus-lunak peran, pencabutan izin peran, pembaruan pengguna (PATCH; aktivasi dan nonaktivasi memakai satu handler, sehingga anggaran penahanan yang berlaku), pembuatan kebijakan ABAC dan kebijakan akses, pengaktifan dan simulasi kebijakan akses, pencabutan penugasan lingkup bisnis, pembuatan, penolakan, dan pencabutan pengecualian SoD |

Kredensial mesin. Setiap handler non-baca yang dipindah menyatakan `machineWrite: "refuse"` (issue #2184), termasuk yang aksi guard-nya (`configure`, `assign`, `revoke`, `approve`, `reject`, `analyze`) sudah ditolak oleh plafon ADR-0092, sehingga penolakan dinyatakan di guard dan log keputusan mencatat sentinel write-forbidden. Dua route `create` (penugasan lingkup bisnis dan pengecualian) adalah yang akan menerima kredensial kelas tulis di dalam CIDR-nya bila postur dinyatakan `{ admit }`; sebuah uji integrasi mengunci penolakan di sana. Handler baca tidak menyatakan apa pun, sehingga kredensial baca-saja tetap dapat membaca seperti sebelumnya. Tidak ada handler yang butuh `authorizeUnprepared` (semua guard berupa konstanta statis).

Perbedaan dari main, semuanya disengaja atau melekat pada factory.

1. Validasi input, jawaban ukuran badan, id path yang hilang, dan nilai query yang cacat pada route yang dipindah kini datang setelah jawaban izin (ditahan oleh `prepare`, atau di handler untuk query), seperti gelombang sebelumnya. Pemanggil tak berwenang mendapat `403` dan baris log keputusan, bukan `400` atau `413` yang mendahului pemeriksaan.
2. Cache kebijakan. Enam route tulis kebijakan menyegarkan cache kebijakan lokal setelah transaksinya commit; factory tidak punya titik setelah-commit, sehingga kini memanggil `invalidatePolicyCache` di handler tepat sebelum factory melakukan commit. Cache diperiksa terhadap versi basis data pada setiap pemakaian (issue #1482), jadi ini optimasi lokal dengan hasil yang terlihat sama, bukan ketergantungan kebenaran; penulisan yang di-rollback paling buruk membuat cache tersegarkan satu permintaan lebih awal.
3. Route idempoten (penugasan peran, penugasan lingkup bisnis, persetujuan pengecualian) mempertahankan urutannya: izin, `Idempotency-Key`, validasi, replay atau eksekusi. Penolakan self-assignment dan batas pemberi hak dari ADR-0191 tetap ditangkap di dalam transaksi dan dijawab `409`, sehingga baris audit yang dicatat sebelum penolakan tetap ter-commit; uji mengirim self-assignment dan menghitung barisnya.

Dibiarkan buatan-tangan, dengan alasan: `POST /api/v1/access/evaluate` tidak punya guard izin (pemanggil menanyakan aksesnya sendiri lewat `resolveTenantContext`, pengecualian chokepoint yang sudah ada). `defineSelfServiceTenantRoute` akan menambah penolakan tenant ditangguhkan dan mengubah perilaku kredensial mesinnya, sehingga pemindahan tidak mempertahankan perilaku; ia tetap di ratchet.

Kontrak: 22 operasi yang kini dibatasi merujuk `RateLimited` bersama (hanya 429 tambahan; tidak ada respons lain yang berubah).

### 2026-12-20: langkah 4 gelombang 3b memindahkan rute admin news-portal (6 handler tulis buatan-tangan) ke factory

Langkah 4, gelombang ketiga, bagian kedua, sengaja kecil: empat berkas rute di `src/pages/api/v1/news-portal/{ad-placements,homepage-sections}` (rute koleksi dan item) yang membuka transaksi tenant sendiri. Semuanya pindah ke `defineTenantRoute` dengan pemeriksaan izin (`blog_content` / `ad_placements` dan `homepage_sections`, aksi `configure`), baris audit, validasi referensi, antrean purge edge-cache, kode galat, dan bentuk respons yang sama. Dua handler baca (daftar) ikut pindah dan tidak ditagih. Ratchet turun dari 153 ke 149 berkas; terukur pada pohon setelah pemindahan, 109 handler tulis buatan-tangan tersisa (blog 31, workflows 13, auth 12, seo 11, sync 6, theming 6, tenant 5, comments 5, dan 20 di 8 modul kecil). Modul ini tidak punya lagi entri di ledger; `ad-placements/active` dan `homepage-sections/composed` adalah baca publik dan tidak pernah ada di sana.

Kelas. Keenam tulis tetap di bawaan metode `write`: mengatur apa yang tampil di halaman publik (seksi beranda, slot iklan), tidak memberi akses, tidak mengirim, dan tidak membangun apa pun; kedua penghapusan adalah containment (keputusan pemilik 2026-12-17). Tidak ada rute `costly_write` atau `sensitive_write` baru, sehingga jumlahnya tetap 12 dan 21.

Kredensial mesin. Aksi guard adalah `configure`, yang sudah ditolak plafon ADR-0092, jadi tidak ada perubahan bagi kredensial; tiap rute tulis tetap mendeklarasikan `machineWrite: "refuse"` seperti gelombang 3a, sehingga penolakan dinyatakan di guard dan tercatat dengan sentinel write-forbidden. Handler baca tidak mendeklarasikan apa pun.

Perbedaan dari main, semuanya milik factory. Jawaban ukuran body, validasi input, dan id path yang hilang kini datang setelah jawaban izin (ditahan oleh `prepare`, atau diperiksa di handler), seperti gelombang sebelumnya: pemanggil tak berwenang mendapat `403` dan baris decision log, bukan `400` atau `413` yang mendahului pemeriksaan. Selebihnya (urutan validasi referensi, savepoint untuk konflik kunci seksi beranda, penulisan audit dan purge di dalam transaksi) tidak berubah.

Kontrak: keenam operasi yang kini dibatasi merujuk `RateLimited` bersama (hanya 429 aditif). Bukti: `tests/route-rate-limit-step4-wave3b.test.ts` (tingkat sumber, tanpa DB) mengunci jangkauan limiter, kelas, postur, ketiadaan `withTenant`, dan penghapusan dari ledger.

### 2026-12-21: langkah 4 gelombang 3c memindahkan rute admin theming (6 handler tulis buatan-tangan) ke factory

Langkah 4, gelombang ketiga, bagian ketiga, lagi-lagi satu modul kecil: tujuh berkas rute di `src/pages/api/v1/theming` (draft, publish, retire, rollback, preview, validate, dan baca ikhtisar) yang membuka transaksi tenant sendiri. Semuanya pindah ke `defineTenantRoute` dengan pemeriksaan izin (`theming` / `config`, `version`, `preview`), scope dan replay idempotensi, baris audit, antrean purge edge-cache, kode galat, dan bentuk respons yang sama. Baca ikhtisar juga berhenti menjalankan tiga kuerinya bersamaan pada satu koneksi transaksi yang dipesan (kontrak terdokumentasi factory); hasilnya identik. Ratchet turun dari 149 ke 142 berkas; 103 handler tulis buatan-tangan tersisa (blog 31, workflows 13, auth 12, seo 11, sync 6, tenant 5, comments 5, dan 20 di 8 modul kecil).

Kelas. Keenam tulis tetap di bawaan metode `write`: theming memilih tampilan halaman publik, tidak memberi akses, tidak mengirim, dan tidak membangun apa pun. Retire adalah containment dan rollback adalah pemulihan (keputusan pemilik 2026-12-17), dan publish hanya memindahkan penunjuk aktif ke versi immutable yang sudah disusun operator yang sama. `validate` adalah dry run baca-saja lewat `POST`, sehingga juga memakai bawaan metode. Tidak ada rute `costly_write` atau `sensitive_write` baru, sehingga jumlahnya tetap 12 dan 21.

Kredensial mesin. Lima tulis dengan guard berstatus (`update`, `publish`, `archive`, `restore`, `create`) mendeklarasikan `machineWrite: "refuse"`: kredensial kelas tulis ditolak di access guard dengan sentinel ADR-0092, yang diwajibkan untuk `create` dan `update` dan dinyatakan di guard untuk tiga lainnya seperti gelombang 3a dan 3b. `validate` (guard `read`) dan baca ikhtisar tidak mendeklarasikan apa pun.

Perbedaan dari main, semuanya milik factory. Jawaban ukuran body dan pemeriksaan `Idempotency-Key` kini datang sesudah jawaban izin, dan jawaban ukuran body pindah dari sebelum ke sesudahnya (ditahan oleh `prepare`), seperti gelombang sebelumnya. Pencarian idempotensi, penulisan audit dan purge, dan respons tersimpan tidak berubah, dan permintaan yang ditolak limiter tidak menyimpan baris idempotensi.

Kontrak: enam operasi yang baru dibatasi merujuk `RateLimited` bersama (hanya 429 tambahan). Bukti: `tests/route-rate-limit-step4-wave3c.test.ts` (tingkat sumber, tanpa DB) mengunci jangkauan limiter, kelas, postur, ketiadaan `withTenant`, dan penghapusan dari ledger; `tests/integration/route-rate-limit-step4-wave3c.integration.test.ts` menjalankan handler sungguhan (penolakan mesin dengan baris deny dan tanpa tulisan, izin sebelum penolakan, kontrak idempotensi wajib/replay/konflik, anggaran bawaan, mode lapor).

### 2026-12-30: langkah 4 gelombang 4 memindahkan rute admin SEO (11 handler tulis buatan-tangan) ke factory

Langkah 4, gelombang keempat, satu modul: sepuluh berkas rute di `src/pages/api/v1/seo` (bawaan, aturan redirect dan siklus hidupnya, validate, impor, penangkapan perubahan URL, pengaturan redirect, dan pengamatan 404) yang membuka transaksi tenant sendiri. Semuanya pindah ke `defineTenantRoute` dengan pemeriksaan izin (`seo_distribution` / `config`, `redirect`, `not_found`), scope dan replay idempotensi, baris audit, antrean purge edge-cache, kode galat, dan bentuk respons yang sama. Lima handler baca di berkas itu ikut pindah dan tidak dihitung ke limiter. Ratchet turun dari 142 ke 132 berkas; 92 handler tulis buatan-tangan tersisa (blog 31, workflows 13, auth 12, sync 6, tenant 5, comments 5, dan 20 di 8 modul kecil).

Kelas. Kesebelas tulis tetap di bawaan metode `write`: pengaturan redirect dan penemuan mengatur cara halaman publik ditemukan, tidak memberi akses, tidak mengirim apa pun ke penyedia, dan tidak memulai build. Impor dibatasi 200 aturan dan hanya menulis baris lokal. Aksi `purge` pada rute siklus hidup tidak dapat dibatalkan untuk satu aturan yang sudah dihapus lunak; ia berbagi rute dengan empat aksi yang dapat dibalik dan kelas dideklarasikan per rute, sehingga tetap `write`. Tidak ada rute `costly_write` atau `sensitive_write` baru, sehingga jumlahnya tetap 12 dan 21.

Kredensial mesin. Sepuluh tulis berstatus mendeklarasikan `machineWrite: "refuse"`. Pembukaan buatan-tangan tidak meneruskan alamat klien, sehingga kredensial kelas tulis sudah ditolak di semuanya; deklarasi ini mempertahankan jawaban itu setelah pemindahan dan mencatatnya di guard. Ini mencakup impor dan penangkapan perubahan URL, yang bentuknya untuk integrasi tetapi tidak pernah menerima kredensial mesin; menerimanya adalah keputusan baru. `validate` (guard `read`) dan handler baca tidak mendeklarasikan apa pun.

Perbedaan dari main, semuanya milik factory. Jawaban ukuran body, validasi input, id tidak valid, dan kursor rusak kini datang sesudah jawaban izin (ditahan oleh `prepare`): pemanggil tanpa izin mendapat `403` dan baris decision log, bukan `400` atau `413` yang dulu mendahului pemeriksaan. Satu rute mempertahankan urutan lamanya. Guard siklus hidup adalah fungsi dari body (`purge` memerlukan `redirect.delete`, sisanya `redirect.update`), sehingga memakai bentuk fungsi dari `authorize`: input yang ditolak dijawab sebelum otorisasi, seperti di main, dan rute itu tetap di ledger utang otorisasi-dahulu, karena mengotorisasi aksi tebakan atau gabungan keduanya adalah keputusan produk. Ia menyebut `authorizeUnprepared` (`redirect.update`), sehingga kredensial mesin dengan body yang ditolak kini mendapat `403` dan baris deny, bukan `400`.

Kontrak: sebelas operasi yang baru dibatasi merujuk `RateLimited` bersama (hanya 429 tambahan). Bukti: `tests/route-rate-limit-step4-wave4.test.ts` (tingkat sumber, tanpa DB) dan `tests/integration/route-rate-limit-step4-wave4.integration.test.ts` (handler sungguhan).

### 2026-12-31: langkah 4 gelombang 5 memindahkan rute moderasi komentar, kantor, dan profil (13 handler tulis buatan-tangan) ke factory

Langkah 4, gelombang kelima, tiga modul kecil: 14 berkas rute di `src/pages/api/v1/comments/admin` (queue, settings, moderate, bulk moderate, archive, restore), `offices`, dan `profiles` yang membuka transaksi tenant sendiri. Semuanya pindah ke `defineTenantRoute` dengan pemeriksaan izin (`comments` / `moderation` dan `settings`, `tenant_admin` / `office_management`, `profile_identity` / `profile_management`), scope dan replay idempotensi, baris audit, perilaku soft delete dan restore, jawaban konflik yang dijaga savepoint, proyeksi profil tersamar, kode galat, dan bentuk respons yang sama. Delapan handler baca ikut pindah dan tidak dihitung ke limiter. Ratchet turun dari 132 ke 118 berkas; 79 handler tulis buatan-tangan tersisa (blog 31, workflows 13, auth 12, sync 6, tenant 5, dan 12 di 5 modul kecil).

Kelas. Ketiga belas tulis tetap di bawaan metode `write`: tidak satu pun memberi role atau grant, menyimpan kredensial, mengirim ke penyedia, atau memulai build. Menambah identifier profil menyimpan data pribadi, bukan kredensial, sehingga bukan `sensitive_write`. Tidak ada rute `costly_write` atau `sensitive_write` baru, sehingga jumlahnya tetap 12 dan 21.

Kredensial mesin. Ketiga belas tulis mendeklarasikan `machineWrite: "refuse"`. Pembukaan buatan-tangan tidak meneruskan alamat klien, sehingga kredensial kelas tulis sudah ditolak untuk `create` dan `update`, dan plafon ADR-0092 menolak aksi lainnya; kredensial baca-saja ditolak untuk semuanya. Deklarasi ini mempertahankan jawaban itu, dengan sentinel yang sama, dan menyatakannya di guard. Handler baca tidak mendeklarasikan apa pun, dan baca tidak pernah terkena syarat alamat, sehingga perilakunya sama.

Perbedaan dari main, semuanya milik factory. Pada rute dengan guard statis, jawaban ukuran body, penolakan teks yang tidak dapat disimpan, alasan penghapusan kantor, kursor kantor rusak, `type` dan `limit` daftar profil, serta kueri resolve kini datang sesudah jawaban izin (ditahan oleh `prepare`): pemanggil tanpa izin mendapat `403` dan baris decision log, bukan `400` atau `413` yang dulu mendahului pemeriksaan. Jam permintaan diambil sebelum body dibaca, bukan sesudahnya. Dua rute mempertahankan urutan lamanya: guard `moderate` dan `bulk-moderate` adalah fungsi dari body (`approve` memerlukan `moderation.approve`, `reject` dan `spam` memerlukan `moderation.reject`), sehingga memakai bentuk fungsi dari `authorize`, input yang ditolak dijawab sebelum otorisasi seperti di main, dan keduanya tetap di ledger utang otorisasi-dahulu. Keduanya menyebut `authorizeUnprepared` (`moderation.reject`), sehingga kredensial mesin dengan input yang ditolak kini mendapat `403` dan baris deny, bukan `400` atau `413`.

Kontrak: tiga belas operasi yang baru dibatasi merujuk `RateLimited` bersama (hanya 429 tambahan). Path yang sudah ada sebelum pemecahan OpenAPI modular diakui di uji kontrak beku, seperti pada gelombang sebelumnya. Bukti: `tests/route-rate-limit-step4-wave5.test.ts` (tingkat sumber, tanpa DB) dan `tests/integration/route-rate-limit-step4-wave5.integration.test.ts` (handler sungguhan).

### 2027-01-02: langkah 4 gelombang 6 memindahkan route workflow ke factory dan membatasi dua route keputusan tugas lewat helper

Langkah 4, gelombang keenam, satu modul: 12 dari 14 berkas route di bawah `src/pages/api/v1/workflows` (definisi beserta siklus hidupnya, delegasi, baca dan batal instance, kotak masuk tugas dan reassign) pindah ke `defineTenantRoute` dengan pemeriksaan izin yang sama (`workflow` / `definition`, `delegation`, `approval`, `recovery`), cakupan, hash, dan replay idempotensi, baris audit, soft delete, kode galat, dan bentuk respons yang sama. Handler baca di berkas tersebut ikut pindah dan tidak dikenai biaya. Dua route tugas, `decisions` dan `force-decision`, tetap ditulis tangan: guard-nya membaca baris tugas di dalam transaksi sebelum memutuskan (penolakan persetujuan sendiri memerlukan id peminta), yang tidak dapat diungkapkan factory. Keduanya memanggil `checkRouteRateLimit` setelah keputusan izin dan sebelum pencarian idempotensi, dan tercatat di ledger helper di bawah #1993. Ratchet turun dari 118 ke 106 berkas; tersisa 66 handler tulis tulisan tangan tanpa limiter (blog 31, auth 12, sync 6, tenant 5, dan 12 di 5 modul kecil), ditambah tiga route yang dibatasi helper.

Kelas. Pembuatan delegasi (memberi orang lain kedudukan pendelegasi), reassign tugas (memindahkan kursi persetujuan), dan force-decision (melewati kuorum) adalah `sensitive_write`, menurut aturan gelombang 3a bahwa route yang memberikan grant atau dapat mengangkat pembatasan masuk kelas itu. Sepuluh tulis lainnya tetap pada bawaan metode `write`: mengubah, menerbitkan, dan memensiunkan definisi adalah perubahan kebijakan seperti kebijakan akses di gelombang 3a, revoke dan cancel adalah penahanan (keputusan pemilik 2026-12-17), dan keputusan biasa adalah pekerjaan harian modul. Jumlah `sensitive_write` naik dari 21 ke 24; `costly_write` tetap 12.

Kredensial mesin. Sepuluh tulis factory di balik guard selain baca mendeklarasikan `machineWrite: "refuse"`, yang mempertahankan jawaban pembukaan tulisan tangan (tidak meneruskan alamat klien, dan plafon ADR-0092 menolak aksi selain `create` dan `update`). `validate` adalah uji coba tanpa tulis pada `POST` di balik guard baca dan tidak mendeklarasikan apa pun, sehingga kredensial hanya-baca tetap menjangkaunya. Dua route helper tetap memakai panggilan guard sendiri dan tidak berubah.

Perbedaan dari main, semuanya bawaan factory. Pada route factory, jawaban ukuran body, penolakan teks yang tak dapat disimpan, serta penolakan kueri `status`, `cursor`, dan `lifecycleStatus` kini datang setelah jawaban izin (ditahan oleh `prepare`): pemanggil tanpa izin mendapat `403` dan satu baris decision log, bukan `400` atau `413` yang mendahului pemeriksaan, dan jam permintaan diambil sebelum body dibaca.

Kontrak: tiga belas operasi yang baru dibatasi merujuk `RateLimited` bersama (hanya penambahan 429), diakui di uji kontrak beku. Bukti: `tests/route-rate-limit-step4-wave6.test.ts` (tingkat sumber, tanpa DB) dan `tests/integration/route-rate-limit-step4-wave6.integration.test.ts` (handler asli).

### 2027-01-02: langkah 4 gelombang 7 memindahkan route konfigurasi dan taksonomi blog ke factory

Langkah 4, gelombang ketujuh, sebagian dari satu modul: 13 berkas route di bawah `src/pages/api/v1/blog` untuk iklan, menu, widget, templat, term, tema, pengaturan, dan pengaturan tautan tag internal pindah ke `defineTenantRoute` dengan pemeriksaan izin, baris audit, soft delete, antrean purge cache, kode galat, dan bentuk respons yang sama. Handler baca di berkas tersebut ikut pindah dan tidak dikenai biaya. Enam belas handler tulis menjadi terbatasi, semuanya di kelas bawaan metode `write`: mereka mengubah presentasi dan taksonomi situs, dan tidak satu pun memberikan grant atau mengangkat pembatasan. Stub pensiun `POST /blog/ads` dan `PATCH /blog/ads/{id}` (`410`, dijawab sebelum autentikasi apa pun) tidak punya principal dan tetap seperti semula, walaupun hitungan tulisan tangan mencakupnya. Ratchet turun dari 106 ke 93 berkas; tersisa 50 handler tulis tulisan tangan tanpa limiter (post dan halaman blog 13, dua stub iklan pensiun, auth 12, sync 6, tenant 5, dan 12 di 5 modul kecil), ditambah tiga route yang dibatasi helper.

Kredensial mesin. Enam belas tulis factory mendeklarasikan `machineWrite: "refuse"`, yang mempertahankan jawaban pembukaan tulisan tangan (tidak meneruskan alamat klien).

Perbedaan dari main, semuanya bawaan factory. Jawaban ukuran body, penolakan teks yang tak dapat disimpan, serta validasi body dan kueri yang tadinya mendahului pemeriksaan izin (`PATCH` pada term, templat, menu, widget, pengaturan, dan pengaturan tautan tag; pemeriksaan kueri `GET` pada term dan widget) kini datang setelah jawaban izin: pemanggil tanpa izin mendapat `403` dan satu baris decision log.

Kontrak: enam belas operasi yang baru dibatasi merujuk `RateLimited` bersama (hanya penambahan 429), diakui di uji kontrak beku. Bukti: `tests/route-rate-limit-step4-wave7.test.ts` (tingkat sumber, tanpa DB) dan `tests/integration/route-rate-limit-step4-wave7.integration.test.ts` (handler asli).

### 2027-01-02: langkah 4 gelombang 8 mencakup domain tenant, media, draf formulir, sinkronisasi modul, dan route operator domain event

Langkah 4, gelombang kedelapan: 10 berkas route pindah ke `defineTenantRoute` dengan pemeriksaan izin, scope, hash, dan replay idempotensi, baris audit, soft delete, kode galat, dan bentuk respons yang sama: `tenant/domains` (koleksi, item, `set-primary`), `modules/sync`, `media/enforcement`, `media/news-images/upload-sessions` (buat, batal), dan `form-drafts` (koleksi, item, `submit`). Handler bacanya ikut pindah dan tidak dibebani. Sesi unggah tetap menandatangani URL setelah commit: handler factory mengembalikan placeholder dan wrapper menandatangani setelah `await route(context)`, bentuk yang sudah dipakai `media/objects/{id}/download-url`.

Empat penulisan tidak dapat dinyatakan lewat factory dan memanggil `checkRouteRateLimit` setelah keputusan izin dan sebelum pencarian idempotensi, tercatat di ledger helper di bawah #1993: `tenant/domains/{id}/verify` (pencarian DNS di antara dua transaksi; batas per principal miliknya untuk pencarian tetap berlaku) serta `pause` dan `resume` consumer dan `replay` pengiriman `domain-events` (`authorizeOutboxReader`, ADR-0183).

Keenam belasnya berkelas bawaan metode `write`: tidak ada yang memberi hak, mengangkat pembatasan akses, atau membelanjakan di penyedia berbayar. Ratchet turun dari 93 menjadi 83 berkas; tersisa 34 handler tulis buatan tangan tanpa limiter (post dan halaman blog 13, dua stub iklan yang sudah pensiun, auth 12, sync 6, dan pembuatan legal hold data lifecycle), ditambah tujuh route berlimiter lewat helper. `POST /api/v1/access/evaluate` tetap seperti dicatat pada gelombang 3a.

Machine credential. Penulisan factory mendeklarasikan `machineWrite: "refuse"`, yang menjaga jawaban pembukaan buatan tangan (yang tidak meneruskan alamat klien).

Perbedaan dari main, semuanya milik factory. Pada route yang pindah, jawaban ukuran body, penolakan teks yang tidak dapat disimpan, penolakan query `cursor` pada `GET /tenant/domains`, penolakan query `status` pada `GET /form-drafts`, penolakan `502`, `503`, dan `400` sesi unggah (yang sudah ditahan), serta kegagalan registry modul pada `modules/sync` (`500 MODULE_REGISTRY_INVALID`) kini datang setelah jawaban izin.

Kontrak: lima belas operasi yang baru dibatasi dan belum memilikinya merujuk `RateLimited` bersama (hanya tambahan 429; `verify` sudah mendeklarasikan 429), diakui pada uji kontrak beku. Bukti: `tests/route-rate-limit-step4-wave8.test.ts` (tingkat sumber, tanpa basis data) dan `tests/integration/route-rate-limit-step4-wave8.integration.test.ts` (handler asli).

## Lampiran A — route tulis dan berat terautentikasi tanpa limiter saat ini

**Cara penurunannya.** Membaca kode pada `origin/main` `1a3b5e2df`, dengan skrip Bun sekali pakai (tidak dikomit: repo punya generator inventaris untuk hitungan, tetapi tidak untuk cakupan limiter per route, dan daftar yang diregenerasi per PR klasifikasi lebih baik dihasilkan reviewer yang menjalankan walker yang sama daripada berkas hasil generate terkomit yang membusuk) yang:

1. memanggil `discoverRouteHandlers` dari `scripts/lib/route-handler-graph.ts` (setiap `GET`/`POST`/`PUT`/`PATCH`/`DELETE` terekspor dari berkas di bawah `src/pages/api/v1`, 783 handler seluruhnya);
2. bertanya `reaches(RATED, file, method)` (call graph handler itu lewat simbol sama-berkas dan impor relatif, mencocokkan `checkRateLimit`, `checkSharedRateLimit`, atau `checkAuthRateLimit`), pertanyaan yang sama dengan uji kontrak `429`;
3. mengklasifikasikan bentuk autentikasi menurut teks berkas: `tenant` (handler menyebut `defineTenantRoute`), `self-service` (`defineSelfServiceTenantRoute`), `hand-rolled-auth` (berkas memanggil `withTenant`, `resolveAuthInputs`, `authorizeInTransaction`, `resolveTenantContext`, atau `hashSessionToken` tanpa factory), dan membuang sisanya (handler publik dan webhook, yang punya perlindungan sendiri dan di luar cakupan ini);
4. menyimpan handler non-GET, dan handler `GET` yang work class-nya `reporting` atau path-nya memuat `export` atau `report` (kandidat "pembacaan berat": heuristik, untuk ditinjau per modul).

**Hitungan.** Dari 467 handler non-GET, 49 mencapai limiter dan 418 tidak terdeteksi terbatasi. Dari itu, 417 adalah handler tulis terautentikasi (di bawah); satu sisanya handler tanpa principal (publik). 22 handler `GET` adalah kandidat pembacaan berat tanpa limiter. Per tag: `tenant` 248 tulis dan 13 pembacaan berat; `self-service` 2 tulis; `hand-rolled-auth` 167 tulis dan 9 pembacaan berat.

**Batas inventaris.** Penelusuran call graph tekstual: limiter yang dipasang lewat path alias, method kelas, method object-literal, atau re-export terlewat (jadi route mungkin muncul di sini padahal sebenarnya terbatasi); tag `hand-rolled-auth` menurut teks berkas dan sebagian handler itu mendelegasikan ke fungsi modul yang menerapkan pemeriksaan, sehingga daftar tiap modul butuh pass manusia sebelum menjadi opt-out atau klasifikasi. Kolom kelas (`sensitive_write`, `costly_write`) TIDAK ditetapkan di sini: itu review per modul langkah 3 migrasi. Method dan path ditulis relatif terhadap `/api/v1`; `[tag]` adalah bentuk autentikasi.

**`abac`**

```text
PATCH /policies/{id}  [hand-rolled-auth]
POST /policies  [hand-rolled-auth]
```

**`access`**

```text
DELETE /delegated-grants/{id}  [tenant]
POST /delegated-grants  [tenant]
POST /evaluate  [hand-rolled-auth]
POST /machine-credentials/{id}/revoke  [tenant]
POST /machine-credentials  [tenant]
POST /assignments  [hand-rolled-auth]
DELETE /assignments  [hand-rolled-auth]
PUT /policies/{id}  [hand-rolled-auth]
POST /policies/{id}/disable  [hand-rolled-auth]
POST /policies/{id}/enable  [hand-rolled-auth]
POST /policies/simulate  [hand-rolled-auth]
POST /policies  [hand-rolled-auth]
DELETE /partner-engagements/{id}  [tenant]
POST /partner-engagements  [tenant]
```

**`analytics`**

```text
PATCH /settings  [hand-rolled-auth]
POST /retention/purge  [hand-rolled-auth]
```

**`auth`**

```text
PATCH /sso-providers/{id}  [hand-rolled-auth]
DELETE /sso-providers/{id}  [hand-rolled-auth]
POST /sso-providers  [hand-rolled-auth]
POST /sso/{providerKey}/link  [hand-rolled-auth]
POST /sso/{providerKey}/unlink  [hand-rolled-auth]
PATCH /sso-policy  [hand-rolled-auth]
POST /mfa/recovery-codes/regenerate  [hand-rolled-auth]
POST /mfa/admin/reset  [hand-rolled-auth]
PUT /mfa/policy  [hand-rolled-auth]
POST /mfa/totp/disable  [hand-rolled-auth]
POST /logout  [hand-rolled-auth]
```

**`blog`**

```text
PATCH /templates/{id}  [hand-rolled-auth]
DELETE /templates/{id}  [hand-rolled-auth]
POST /templates  [hand-rolled-auth]
PATCH /internal-tag-links/settings  [hand-rolled-auth]
PATCH /ads/{id}  [hand-rolled-auth]
DELETE /ads/{id}  [hand-rolled-auth]
POST /ads  [hand-rolled-auth]
GET /search  [hand-rolled-auth, heavy read]
PATCH /posts/{id}  [hand-rolled-auth]
DELETE /posts/{id}  [hand-rolled-auth]
POST /posts/{id}/publish  [hand-rolled-auth]
POST /posts/{id}/archive  [hand-rolled-auth]
POST /posts/{id}/revisions/{revisionId}/restore  [hand-rolled-auth]
POST /posts/{id}/restore  [hand-rolled-auth]
POST /posts/{id}/submit-review  [hand-rolled-auth]
POST /posts/{id}/schedule  [hand-rolled-auth]
POST /posts/{id}/purge  [hand-rolled-auth]
POST /posts  [hand-rolled-auth]
PATCH /widgets/{id}  [hand-rolled-auth]
DELETE /widgets/{id}  [hand-rolled-auth]
POST /widgets  [hand-rolled-auth]
PATCH /menus/{id}  [hand-rolled-auth]
DELETE /menus/{id}  [hand-rolled-auth]
POST /menus  [hand-rolled-auth]
PATCH /settings  [hand-rolled-auth]
PATCH /institutions/{id}  [tenant]
DELETE /institutions/{id}  [tenant]
POST /institutions/{id}/restore  [tenant]
POST /institutions/{id}/purge  [tenant]
POST /institutions  [tenant]
PATCH /theme  [hand-rolled-auth]
PATCH /terms/{id}  [hand-rolled-auth]
DELETE /terms/{id}  [hand-rolled-auth]
POST /terms  [hand-rolled-auth]
PATCH /pages/{id}  [hand-rolled-auth]
DELETE /pages/{id}  [hand-rolled-auth]
POST /pages/{id}/publish  [tenant]
POST /pages/{id}/archive  [tenant]
POST /pages/{id}/restore  [tenant]
POST /pages/{id}/purge  [tenant]
POST /pages  [hand-rolled-auth]
```

**`booking`**

```text
PATCH /schedules/{id}  [tenant]
DELETE /schedules/{id}  [tenant]
POST /schedules  [tenant]
PATCH /resources/{id}  [tenant]
DELETE /resources/{id}  [tenant]
POST /resources/{id}/restore  [tenant]
POST /resources  [tenant]
PATCH /offerings/{id}  [tenant]
DELETE /offerings/{id}  [tenant]
POST /offerings/{id}/restore  [tenant]
POST /offerings  [tenant]
GET /reports/occupancy  [tenant, heavy read]
GET /reports/utilization  [tenant, heavy read]
GET /reports/reservations  [tenant, heavy read]
DELETE /schedule-exceptions/{id}  [tenant]
POST /schedule-exceptions  [tenant]
POST /reservations/{id}/cancel  [tenant]
POST /reservations/{id}/no-show  [tenant]
POST /reservations/{id}/confirm  [tenant]
POST /reservations/{id}/reschedule  [tenant]
POST /reservations/{id}/check-out  [tenant]
POST /reservations/{id}/check-in  [tenant]
POST /reservations  [tenant]
PUT /policy  [tenant]
PATCH /resource-pools/{id}  [tenant]
DELETE /resource-pools/{id}  [tenant]
POST /resource-pools/{id}/restore  [tenant]
POST /resource-pools  [tenant]
POST /blocks/{id}/release  [tenant]
POST /blocks  [tenant]
```

**`channel-accounts`**

```text
POST /connections/{id}/revoke  [tenant]
POST /connections/oauth/start  [tenant]
PUT /accounts/{id}/capabilities/{capability}  [tenant]
PUT /accounts/{id}/credential  [tenant]
POST /accounts/{id}/disconnect  [tenant]
DELETE /accounts/{id}/assignments/{assignmentId}  [tenant]
POST /accounts/{id}/assignments  [tenant]
POST /accounts/{id}/webhook-subscription  [tenant]
PUT /accounts/{id}/access-mode  [tenant]
POST /accounts/{id}/attest-device  [tenant]
PUT /accounts/{id}/publish-authorization  [tenant]
PATCH /accounts/{id}  [tenant]
DELETE /accounts/{id}  [tenant]
POST /accounts  [tenant]
POST /claims/release  [tenant]
POST /risk-acknowledgements/{id}/revoke  [tenant]
POST /risk-acknowledgements  [tenant]
```

**`comments`**

```text
POST /admin/bulk-moderate  [hand-rolled-auth]
POST /admin/{id}/archive  [hand-rolled-auth]
POST /admin/{id}/restore  [hand-rolled-auth]
POST /admin/{id}/moderate  [hand-rolled-auth]
POST /admin/{id}/delete  [tenant]
PUT /admin/settings  [hand-rolled-auth]
POST /{id}/delete-request  [hand-rolled-auth]
PATCH /{id}  [hand-rolled-auth]
```

**`crm-follow-up`**

```text
POST /leads/{leadId}/stop-signals  [tenant]
POST /tasks/{id}/complete  [tenant]
POST /tasks/{id}/cancel  [tenant]
POST /rules/{id}/archive  [tenant]
POST /rules/{id}/revisions  [tenant]
POST /rules/simulate  [tenant]
POST /rules  [tenant]
PATCH /settings  [tenant]
```

**`crm-leads`**

```text
PATCH /extension-fields/{id}  [tenant]
POST /extension-fields  [tenant]
POST /conversions/{id}/reverse  [tenant]
POST /merges/{id}/revert  [tenant]
PUT /leads/{id}/extensions  [tenant]
POST /leads/{id}/restore  [tenant]
POST /leads/{id}/assign  [tenant]
POST /leads/{id}/move  [tenant]
DELETE /leads/{id}/notes/{noteId}  [tenant]
POST /leads/{id}/notes  [tenant]
POST /leads/{id}/manual-conversions  [tenant]
POST /leads/{id}/touches  [tenant]
POST /leads/{id}/anonymize  [tenant]
POST /leads/{id}/conversions  [tenant]
PATCH /leads/{id}  [tenant]
DELETE /leads/{id}  [tenant]
POST /leads/{id}/milestones  [tenant]
POST /leads  [tenant]
POST /leads/merge  [tenant]
PUT /intake-rules  [tenant]
POST /pipelines/{id}/revisions  [tenant]
POST /pipelines  [tenant]
PATCH /settings  [tenant]
POST /contact-link-evidence/{id}/revoke  [tenant]
POST /contact-link-evidence  [tenant]
PATCH /milestone-types/{id}  [tenant]
POST /milestone-types  [tenant]
```

**`data-lifecycle`**

```text
POST /subject-requests/export  [tenant]
POST /subject-requests/{id}/decide  [tenant]
POST /subject-requests/erase  [tenant]
POST /legal-holds  [hand-rolled-auth]
POST /dry-run  [hand-rolled-auth]
POST /legal-holds/{id}/release  [hand-rolled-auth]
```

**`domain-events`**

```text
POST /consumers/{name}/resume  [hand-rolled-auth]
POST /consumers/{name}/pause  [hand-rolled-auth]
POST /deliveries/{id}/replay  [hand-rolled-auth]
```

**`email`**

```text
PATCH /templates/{id}  [hand-rolled-auth]
DELETE /templates/{id}  [hand-rolled-auth]
POST /templates/{id}/restore  [hand-rolled-auth]
POST /templates/{id}/preview  [hand-rolled-auth]
POST /templates  [hand-rolled-auth]
PUT /sender-policy  [tenant]
POST /announcements/preview  [hand-rolled-auth]
POST /announcements  [hand-rolled-auth]
POST /provider-events/{id}/review  [tenant]
POST /webhook-callbacks/{id}/revoke  [tenant]
POST /webhook-callbacks  [tenant]
DELETE /suppressions/{id}  [hand-rolled-auth]
POST /suppressions  [hand-rolled-auth]
POST /senders/{accountId}/test-send  [tenant]
POST /messages/{id}/cancel  [hand-rolled-auth]
DELETE /test-recipients/{id}  [tenant]
POST /test-recipients  [tenant]
```

**`form-drafts`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/submit  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`hr-commission`**

```text
POST /accruals/{id}/approve  [tenant]
POST /accruals/{id}/pay  [tenant]
POST /accruals/{id}/release  [tenant]
POST /accruals/{id}/void  [tenant]
POST /accruals  [tenant]
PUT /intake/settings  [tenant]
PUT /rules/{id}  [tenant]
POST /rules/{id}/publish  [tenant]
POST /rules/{id}/retire  [tenant]
POST /rules  [tenant]
```

**`hr-workforce`**

```text
POST /attendance-events  [tenant]
DELETE /employments/{id}  [tenant]
POST /employments/{id}/restore  [tenant]
PUT /employments/{id}/account  [tenant]
POST /employments/{id}/terms  [tenant]
POST /employments  [tenant]
POST /geolocation/notices  [tenant]
POST /geolocation/notice-acknowledgements  [tenant]
PUT /geolocation/geofences/{id}  [tenant]
DELETE /geolocation/geofences/{id}  [tenant]
POST /geolocation/geofences/{id}/restore  [tenant]
POST /geolocation/geofences  [tenant]
PUT /geolocation/settings  [tenant]
POST /attendance-corrections/{id}/settle  [tenant]
POST /attendance-corrections/{id}/withdraw  [tenant]
POST /attendance-corrections  [tenant]
PATCH /shift-templates/{id}  [tenant]
DELETE /shift-templates/{id}  [tenant]
POST /shift-templates  [tenant]
POST /shift-assignments/{id}/publish  [tenant]
POST /shift-assignments/{id}/cancel  [tenant]
POST /shift-assignments  [tenant]
PUT /settings  [tenant]
```

**`identity`**

```text
POST /business-scope/exceptions/{id}/approve  [hand-rolled-auth]
POST /business-scope/exceptions/{id}/revoke  [hand-rolled-auth]
POST /business-scope/exceptions/{id}/reject  [hand-rolled-auth]
POST /business-scope/exceptions  [hand-rolled-auth]
POST /business-scope/assignments/{id}/revoke  [hand-rolled-auth]
POST /business-scope/assignments  [hand-rolled-auth]
```

**`idn-regions`**

```text
POST /datasets/{id}/activate  [tenant]
POST /datasets/rollback  [tenant]
```

**`inventory`**

```text
POST /adjustments/{id}/reversal  [tenant]
POST /adjustments  [tenant]
POST /openings  [tenant]
POST /movements  [tenant]
PATCH /locations/{id}  [tenant]
PUT /locations/{id}/negative-stock-policy  [tenant]
POST /locations  [tenant]
PUT /policy  [tenant]
GET /balances/reconciliation  [tenant, heavy read]
PUT /balances/threshold  [tenant]
POST /balances/rebuild  [tenant]
POST /transfers  [tenant]
```

**`invitations`**

```text
POST /{id}/resend  [tenant]
POST /{id}/revoke  [tenant]
POST /  [tenant]
```

**`media`**

```text
POST /news-images/upload-sessions/{id}/cancel  [hand-rolled-auth]
POST /news-images/upload-sessions/{id}/finalize  [hand-rolled-auth]
POST /news-images/upload-sessions  [hand-rolled-auth]
POST /enforcement  [hand-rolled-auth]
PATCH /objects/{id}  [tenant]
DELETE /objects/{id}  [tenant]
POST /objects/{id}/restore  [tenant]
POST /objects/{id}/purge  [tenant]
```

**`modules`**

```text
GET /{moduleKey}/audit  [tenant, heavy read]
POST /{moduleKey}/health/check  [hand-rolled-auth]
POST /sync  [hand-rolled-auth]
```

**`newsletter`**

```text
POST /subscribers/{id}/suppress  [tenant]
```

**`news-portal`**

```text
PATCH /homepage-sections/{id}  [hand-rolled-auth]
DELETE /homepage-sections/{id}  [hand-rolled-auth]
POST /homepage-sections  [hand-rolled-auth]
PATCH /ad-placements/{id}  [hand-rolled-auth]
DELETE /ad-placements/{id}  [hand-rolled-auth]
POST /ad-placements  [hand-rolled-auth]
```

**`offices`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`omes`**

```text
POST /jobs/{id}/cancel  [tenant]
POST /jobs/{id}/approve  [tenant]
PUT /repository-progress/config  [tenant]
DELETE /repository-progress/config  [tenant]
DELETE /servers/{id}  [tenant]
POST /servers/{id}/enrollment-challenges/{workerId}/revoke  [tenant]
```

**`omnichannel-inbox`**

```text
POST /conversations/{id}/status  [tenant]
POST /conversations/{id}/responses  [tenant]
POST /conversations/{id}/notes  [tenant]
POST /conversations/{id}/assignment  [tenant]
PUT /conversations/{id}/tags  [tenant]
POST /projection/rebuild  [tenant]
DELETE /tags/{id}  [tenant]
POST /tags  [tenant]
POST /sla-policies/{id}/retire  [tenant]
POST /sla-policies  [tenant]
```

**`partners`**

```text
PATCH /{partnerTenantId}/status  [tenant]
POST /  [tenant]
```

**`procurement`**

```text
PATCH /suppliers/{id}  [tenant]
DELETE /suppliers/{id}  [tenant]
POST /suppliers/{id}/restore  [tenant]
POST /suppliers/{id}/identifiers/{identifierId}/reveal  [tenant]
DELETE /suppliers/{id}/identifiers/{identifierId}  [tenant]
POST /suppliers/{id}/identifiers  [tenant]
POST /suppliers  [tenant]
GET /reports/suppliers  [tenant, heavy read]
GET /reports/receiving  [tenant, heavy read]
PUT /documents/{id}  [tenant]
GET /documents/reconciliation  [tenant, heavy read]
POST /documents/{id}/reversal  [tenant]
POST /documents/{id}/cancel  [tenant]
POST /documents/{id}/submit  [tenant]
POST /documents/{id}/finalise  [tenant]
POST /documents  [tenant]
PUT /policy  [tenant]
```

**`profiles`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [tenant]
POST /{id}/identifiers  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`push`**

```text
DELETE /subscriptions/{id}  [self-service]
POST /subscriptions  [self-service]
POST /messages/{id}/cancel  [tenant]
POST /test  [tenant]
```

**`registration-requests`**

```text
POST /{id}/approve  [tenant]
POST /{id}/reject  [tenant]
```

**`reports`**

```text
GET /module-usage  [tenant, heavy read]
GET /exports/runs/{id}/download  [hand-rolled-auth, heavy read]
POST /exports/{id}/disable  [hand-rolled-auth]
POST /exports/trigger  [hand-rolled-auth]
GET /exports/runs  [hand-rolled-auth, heavy read]
GET /exports  [hand-rolled-auth, heavy read]
POST /exports  [hand-rolled-auth]
GET /access-audit  [tenant, heavy read]
GET /sync-health  [tenant, heavy read]
GET /email-health  [hand-rolled-auth, heavy read]
GET /tenant-activity  [tenant, heavy read]
POST /projections/{key}/rebuild/cancel  [hand-rolled-auth]
POST /projections/{key}/rebuild  [hand-rolled-auth]
POST /projections/{key}/reconcile  [hand-rolled-auth]
GET /projections/{key}  [hand-rolled-auth, heavy read]
GET /projections  [hand-rolled-auth, heavy read]
```

**`roles`**

```text
PATCH /{id}  [hand-rolled-auth]
DELETE /{id}  [hand-rolled-auth]
POST /{id}/restore  [hand-rolled-auth]
POST /{id}/permissions  [hand-rolled-auth]
DELETE /{id}/permissions  [hand-rolled-auth]
POST /  [hand-rolled-auth]
```

**`seo`**

```text
POST /redirects/import  [hand-rolled-auth]
PUT /redirects/{id}  [hand-rolled-auth]
DELETE /redirects/{id}  [hand-rolled-auth]
POST /redirects/{id}/lifecycle  [hand-rolled-auth]
POST /redirects/capture-url-change  [hand-rolled-auth]
POST /redirects/validate  [hand-rolled-auth]
PUT /redirects/settings  [hand-rolled-auth]
POST /redirects  [hand-rolled-auth]
POST /not-found/{id}  [hand-rolled-auth]
DELETE /not-found/{id}  [hand-rolled-auth]
PUT /config  [hand-rolled-auth]
```

**`settings`**

```text
PATCH /  [hand-rolled-auth]
```

**`site-profile`**

```text
PUT /  [tenant]
```

**`site-search`**

```text
GET /index/status  [hand-rolled-auth, heavy read]
POST /index/reconcile  [hand-rolled-auth]
GET /index/failures  [hand-rolled-auth, heavy read]
POST /index/rebuild  [hand-rolled-auth]
PUT /settings  [hand-rolled-auth]
```

**`social-publishing`**

```text
POST /jobs/{id}/retry  [tenant]
POST /publications/{id}/cancel  [tenant]
POST /publications/{id}/approve  [tenant]
POST /publications/{id}/schedule  [tenant]
POST /publications  [tenant]
PATCH /rules/{id}  [tenant]
POST /rules  [tenant]
PATCH /settings  [tenant]
```

**`sync`**

```text
PATCH /nodes/{id}  [hand-rolled-auth]
POST /pull  [hand-rolled-auth]
POST /push  [hand-rolled-auth]
POST /object-queue/{id}/retry  [hand-rolled-auth]
POST /conflicts/{id}/resolve  [hand-rolled-auth]
POST /objects  [hand-rolled-auth]
```

**`tax`**

```text
POST /quote  [tenant]
GET /reports/reconciliation  [tenant, heavy read]
POST /snapshots/{id}/reverse  [tenant]
POST /snapshots  [tenant]
POST /rule-versions/{id}/publish  [tenant]
POST /rule-versions  [tenant]
```

**`telegram`**

```text
POST /bindings/me/confirm  [tenant]
POST /bindings/me/revoke  [tenant]
POST /bindings/me/reject  [tenant]
POST /bindings/{id}/revoke  [tenant]
POST /links  [tenant]
PUT /settings  [tenant]
```

**`telegram-engagement`**

```text
POST /contacts/{id}/messages  [tenant]
POST /contacts/{id}/consent-prompts  [tenant]
POST /contacts/{id}/erase  [tenant]
POST /bots/{id}/rotate  [tenant]
POST /bots/{id}/revoke  [tenant]
POST /bots  [tenant]
```

**`tenant`**

```text
PATCH /domains/{id}  [hand-rolled-auth]
DELETE /domains/{id}  [hand-rolled-auth]
POST /domains/{id}/set-primary  [hand-rolled-auth]
POST /domains  [hand-rolled-auth]
POST /modules/presets/{presetName}/apply  [tenant]
POST /modules/{moduleKey}/disable  [hand-rolled-auth]
POST /modules/{moduleKey}/enable  [hand-rolled-auth]
PATCH /modules/{moduleKey}/settings  [hand-rolled-auth]
PUT /navigation/sidebar  [tenant]
DELETE /navigation/sidebar  [tenant]
```

**`tenants`**

```text
POST /{id}/restore  [tenant]
POST /{id}/suspend  [tenant]
POST /  [tenant]
```

**`theming`**

```text
POST /publish  [hand-rolled-auth]
POST /retire  [hand-rolled-auth]
POST /preview  [hand-rolled-auth]
POST /rollback  [hand-rolled-auth]
POST /validate  [hand-rolled-auth]
PUT /draft  [hand-rolled-auth]
```

**`user-groups`**

```text
PATCH /{id}  [tenant]
POST /members  [tenant]
DELETE /members  [tenant]
POST /  [tenant]
```

**`users`**

```text
PATCH /{id}  [hand-rolled-auth]
POST /{id}/sessions/revoke-all  [tenant]
```

**`website-engagement`**

```text
POST /sources/{id}/rotate  [tenant]
POST /sources/{id}/revoke  [tenant]
PATCH /sources/{id}  [tenant]
DELETE /sources/{id}  [tenant]
POST /sources  [tenant]
POST /submissions/{id}/withdraw  [tenant]
POST /submissions/{id}/reveal  [tenant]
```

**`whatsapp`**

```text
PUT /sender-policy  [tenant]
DELETE /suppressions/{id}  [tenant]
POST /suppressions  [tenant]
POST /meta-signals/{id}/clear-restriction  [tenant]
POST /messages/{id}/cancel  [tenant]
PUT /meta-templates  [tenant]
POST /consents/{id}/withdraw  [tenant]
POST /consents  [tenant]
```

**`workflows`**

```text
POST /instances/{id}/cancel  [hand-rolled-auth]
POST /tasks/{id}/reassign  [hand-rolled-auth]
POST /tasks/{id}/decisions  [hand-rolled-auth]
POST /tasks/{id}/force-decision  [hand-rolled-auth]
PUT /definitions/{id}  [hand-rolled-auth]
DELETE /definitions/{id}  [hand-rolled-auth]
POST /definitions/{id}/publish  [hand-rolled-auth]
POST /definitions/{id}/retire  [hand-rolled-auth]
POST /definitions/{id}/new-version  [hand-rolled-auth]
POST /definitions/{id}/validate  [hand-rolled-auth]
POST /definitions  [hand-rolled-auth]
POST /delegations/{id}/revoke  [hand-rolled-auth]
POST /delegations  [hand-rolled-auth]
```
