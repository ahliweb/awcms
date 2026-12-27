🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](standar-performa-dan-keamanan.md)

<!-- i18n-source-hash: sha256:3d469d37b6c419fe8103cf83e13a79c58df75a2ff051e61c73dc8013c4b3b922 -->

# awcms — Standar Performa dan Keamanan

Peta antara kontrol yang benar-benar berjalan di repo ini dan **standar
internasional yang menamainya**, beserta daftar celah yang jujur.

Dokumen ini **tidak menambah satu pun aturan baru**. Aturannya sudah ada — di
[`AGENTS.md`](../../AGENTS.md), di 87 ADR, dan di 41 gerbang rantai
`bun run check`. Yang belum ada sampai hari ini adalah **satu tempat** yang
menyatakan standar mana yang diikuti, edisi mana, dan kontrol mana yang **tidak**
dipenuhi.

Bedanya dengan [`repo-assessment-2026-08-04.md`](repo-assessment-2026-08-04.md):
asesmen itu **potret satu titik waktu** dan tidak boleh diedit belakangan
(kalau diedit, ia berhenti menjadi potret). Dokumen ini **hidup** — ia
dimutakhirkan setiap kali sebuah kontrol mendarat atau dicabut.

> **Aturan isi.** Status tiap baris **diverifikasi ke berkas**, bukan
> diasumsikan. Baris yang tidak bisa dibuktikan ditulis `belum diukur`, bukan
> `terpenuhi`. Repo ini punya sejarah panjang dugaan yang ditulis sebagai temuan
> lalu tersalin jadi keputusan (ADR-0058 §1, ADR-0059, ADR-0060) — dan sejarah
> yang sama berlaku ke arah sebaliknya.

## 1. Standar yang diikat, beserta edisinya

| Standar                   | Edisi yang dipakai | Mengatur                                           | Mengikat di sini lewat                                                                   |
| ------------------------- | ------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| OWASP Top 10              | 2021               | Kategori risiko aplikasi web                       | §3                                                                                       |
| OWASP API Security Top 10 | 2023               | Risiko khas API                                    | §4 — repo ini **menyajikan** 255 berkas rute `/api/v1`                                   |
| OWASP ASVS                | 4.0.3 (L1/L2)      | Verifikasi kontrol per kategori                    | §5                                                                                       |
| OWASP Secure Headers      | berjalan           | Header respons HTTP                                | [`src/lib/security/security-headers.ts`](../../src/lib/security/security-headers.ts)     |
| ISO/IEC 27001             | 2022, Annex A      | Kontrol organisasi yang menyentuh kode             | §6                                                                                       |
| ISO/IEC 25010             | 2023               | Model mutu produk (performa, kompatibilitas)       | §8                                                                                       |
| NIST SSDF                 | SP 800-218 v1.1    | Praktik rantai pasok perangkat lunak               | §7                                                                                       |
| RFC 9111 (+ RFC 5861)     | —                  | Semantik `Cache-Control`, `stale-while-revalidate` | [`src/lib/edge-cache/response-headers.ts`](../../src/lib/edge-cache/response-headers.ts) |
| Core Web Vitals           | LCP · INP · CLS    | Performa yang dirasakan pengguna                   | §8                                                                                       |
| WCAG                      | 2.1 AA             | Aksesibilitas layar admin & publik                 | [`14_ui_ux_design_system.md`](14_ui_ux_design_system.md)                                 |

### Edisi adalah keputusan tingkat KELUARGA, dan pemiliknya repo ini

`ahliweb/awcms-astro` menyatakan secara eksplisit (ADR-0028 §A di repo itu)
bahwa ia **menyamakan edisi OWASP dengan repo ini dan tidak akan
mendahuluinya**. Alasannya benar dan berlaku dua arah: dua repo keluarga yang
memetakan diri ke dua edisi berbeda menghasilkan dua matriks yang tidak bisa
dijumlahkan, dan yang membacanya akan membaca selisih penomoran sebagai celah
kontrol.

Konsekuensinya yang perlu dinyatakan di sini, karena tidak ada tempat lain yang
menyatakannya: **pin 2021/4.0.3 di atas adalah warisan, bukan keputusan yang
pernah diambil.** Ia berasal dari skill `awcms-security-hardening` yang ditulis
saat itu edisi terbaru. Edisi yang lebih baru sudah ada di luar sana. Menaikkannya
berarti memetakan ulang §3 dan §5 **dan** memberi tahu repo sebelah — itu
pekerjaan ber-ADR, bukan penyuntingan tabel. Sampai ADR itu ditulis, pin ini
berlaku, dan sekarang ia **terbaca sebagai pin**, bukan sebagai kemutakhiran.
Lihat celah **C10**.

## 2. Header respons — dan satu selisih sengaja dari `awcms-astro`

Yang benar-benar dikirim
[`buildSecurityHeaders`](../../src/lib/security/security-headers.ts), dipasang
[`src/middleware.ts`](../../src/middleware.ts) ke **setiap** respons (JSON API,
HTML 404, 42 halaman `.astro`):

| Header                         | Nilai di sini                                                                                                                                                                                                                      | Nilai di `awcms-astro`                           | OWASP Secure Headers                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy`      | `default-src 'self'`; `object-src 'none'`; `base-uri 'none'`; `form-action 'self'` (`'none'` di halaman auth yang hanya berbasis skrip); `frame-ancestors 'none'`; `script-src 'self' <hash tema>` (+ origin Turnstile bila aktif) | sama, tanpa hash tema, plus origin media         | Wajib                                                                                                          |
| `X-Content-Type-Options`       | `nosniff`                                                                                                                                                                                                                          | sama                                             | Wajib                                                                                                          |
| `X-Frame-Options`              | `DENY`                                                                                                                                                                                                                             | sama                                             | Wajib                                                                                                          |
| `Referrer-Policy`              | `strict-origin-when-cross-origin`                                                                                                                                                                                                  | sama                                             | Wajib                                                                                                          |
| `Permissions-Policy`           | `geolocation=(), camera=(), microphone=(), payment=()`                                                                                                                                                                             | sama persis                                      | Wajib                                                                                                          |
| `Strict-Transport-Security`    | `max-age=31536000; includeSubDomains`, digerbangi `isProduction`                                                                                                                                                                   | `max-age=31536000` **tanpa** `includeSubDomains` | Wajib                                                                                                          |
| `Cross-Origin-Opener-Policy`   | `same-origin`, tanpa gerbang produksi                                                                                                                                                                                              | tidak dikirim                                    | Dianjurkan — C2 **DITUTUP** di sini; selisih terbalik ini kini divergence tercatat (ADR-0069, C15 **DITUTUP**) |
| `Cross-Origin-Resource-Policy` | `same-origin`, tanpa gerbang produksi                                                                                                                                                                                              | tidak dikirim — **ditolak eksplisit** di sana    | Dianjurkan — C2 **DITUTUP** di sini; selisihnya divergence tercatat (ADR-0069, C15 **DITUTUP**)                |

**Tak ada `'unsafe-inline'` di mana pun, dan itu bukan kebetulan.** Satu-satunya
skrip inline di repo ini (theme-init admin) diizinkan lewat **hash SHA-256** —
satu urutan byte persis, bukan kelas. `tests/theme-init-script.test.ts` merah
bila badan skrip dan hash-nya melenceng; tanpa gerbang itu, ketidakcocokan hash
gagal **senyap** (skrip diblokir, tanpa error, tanpa log).

### Selisih `includeSubDomains` adalah divergence yang benar — dan kini tercatat

`awcms-astro` sengaja tidak mengirim `includeSubDomains` (ADR-0029 di repo itu):
ia **template** yang berjalan di domain milik organisasi yang hampir pasti punya
layanan lain di subdomain lain, dan direktif itu memaksa seluruhnya HTTPS-saja
selama setahun di browser setiap pengunjung. Repo ini adalah **satu deployment**
yang operatornya tahu subdomainnya, jadi `includeSubDomains` benar di sini.

Keduanya benar, dan sejak [ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md)
selisihnya **tercatat**: [`awcms-family-compatibility.yaml`](../../awcms-family-compatibility.yaml)
kini memuat **tiga** entri `intentionalDivergences` ber-alasan/ber-pemilik/
ber-`reviewDate` 2027-02-04 (`hsts-include-subdomains`,
`astro-files-not-type-checked`, edisi OWASP). Celah **C9 DITUTUP**.

Selisih yang lahir dari penutupan C2 — repo ini kini mengirim COOP/CORP
`same-origin`, `awcms-astro` tidak — **sudah selesai dicatat di kedua sisi**
(5 Agustus 2026, celah **C15 DITUTUP**). CORP **ditolak eksplisit** di sana
("memblokir situs lain menyematkan gambar dari situs ini — keputusan yang bukan
milik sebuah TEMPLATE", ADR-0028 repo itu); COOP tidak relevan pada
permukaan **template**-nya, karena template itu tidak punya sesi untuk dipagari;
situs turunan yang menyalakan `permukaanAdmin` memikul sesi dan CSRF-nya sendiri
di sana ([ADR-0070](../adr/0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.md)),
dan keputusan COOP-nya ikut menjadi keputusan situs itu. Tabel repo
sebelah — yang sempat menulis kolom `awcms` = "tidak dikirim" untuk keduanya —
dikoreksi lebih dulu di PR #40 sana, dan
[ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md)
mengikat selisih itu ke entri manifest ber-`reviewDate` 2027-02-04, sehingga ia
kembali ke meja pada tanggal yang sama dengan tiga divergence ADR-0068.

## 3. OWASP Top 10 (2021) → permukaan repo ini

_Kolom:_ # — Kategori — Keadaan — Bukti (diverifikasi, bukan diasumsikan)

- **A01**
  - Kategori: Broken Access Control
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): ABAC default-deny + deny-overrides (ADR-0004); RLS `ENABLE`+`FORCE` (**115 tabel `FORCE`** per angka ter-generate [`repo-inventory.md`](repo-inventory.md) — grep tangan atas riwayat `sql/` selalu sedikit berbeda, jangan tulis-tangan angkanya; diuji sebagai `awcms_app` LOGIN bukan superuser); `bun run access:chokepoint:check` — **331 handler, 6 memutuskan permission, 2 pengecualian ber-alasan** (`auth/login.ts#POST` pra-autentikasi; `access/evaluate.ts#POST` introspeksi-diri yang memanggil evaluator yang sama — [ADR-0063](../adr/0063-ownership-grants-run-through-the-authorization-chokepoint.md)); `bun run access:permissions:enforcement:check` — **203/203 tergerbangi, 0 pengecualian** ([ADR-0058](../adr/0058-unenforced-permissions-disposition.md))
- **A02**
  - Kategori: Cryptographic Failures
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Password argon2id (digerbangi `security:readiness` sebagai `critical`); token sesi opaque, hanya hash disimpan; rahasia MFA terenkripsi dengan kunci tanpa default; identifier sensitif `value_hash` + `masked_value`; HSTS di produksi; cookie `Secure` ditegakkan **gagal-tertutup** di produksi (aturan `!== "true"` + test keadaan-ABSEN — C1 **DITUTUP**)
- **A03**
  - Kategori: Injection
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Seluruh query lewat tagged template parametrik `Bun.SQL` — tidak ada konkatenasi SQL; `tx.unsafe`/`SET LOCAL` hanya untuk nilai tervalidasi (`assertUuid`); komentar disimpan sebagai teks polos dan di-escape saat render (tidak ada XSS tersimpan, ADR-0041)
- **A04**
  - Kategori: Insecure Design
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Threat model [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md); fail-closed sebagai default (GUC tenant zero-UUID); immutability + idempotency; SoD menolak self-approval; ADR wajib untuk perubahan standar
- **A05**
  - Kategori: Security Misconfiguration
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): `bun run config:validate` + `bun run security:readiness` (temuan `critical` memblokir go-live); **delapan header** (tujuh tanpa syarat + HSTS produksi); error tanpa stack trace; `.env` gitignored + ditolak CI; aturan produksi `AUTH_COOKIE_SECURE` kini **gagal-tertutup** — C1 **DITUTUP**
- **A06**
  - Kategori: Vulnerable Components
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): `bun run deps:audit:check` DI RANTAI `check` sejak 8 Agustus 2026 — memblokir advisory `high`/`critical`, daftar pengecualian **kosong** — dipatok oleh `tests/dependency-audit-check.test.ts` sehingga entri baru tak bisa menyelinap (entri terakhir, `http-cache-semantics` GHSA-ch52-4w7c-c8xp, diterima 3 Oktober 2026 selagi belum ada rilis tambalan, dihapus saat `astro@7.4.0` membawa `http-cache-semantics@4.3.0` yang sudah ditambal) — gagal-tertutup saat registry tak terjangkau. Sebelumnya baris ini berbunyi "`bun audit` bersih per 4 Agustus 2026" sementara **tidak ada satu perintah pun yang menjalankannya**, dan pada 8 Agustus `bun audit` keluar dengan **3 high** (`nanoid` GHSA-2v37-7h3g-55p8, `js-yaml` GHSA-5p4m-2wfm-xmqj ×2) — ditutup lewat `overrides` `nanoid ^3.3.17`, `js-yaml ^4.3.1`, `read-yaml-file ^2.1.0`. `overrides` postcss `^8.5.23` (GHSA-fxqj-rqcc-2cmp); Dependabot; `bun install --frozen-lockfile` di CI dan image; CodeQL sebagai required check
  - Versi minimum yang sudah ditambal (#1998): `bun audit` tidak dapat melihat advisory yang hanya ada di tingkat repositori, sehingga `deps:audit:check` juga gagal bila `bun.lock` me-resolve SALINAN MANA PUN (termasuk yang bersarang) dari paket yang terdaftar di `scripts/dependency-minimum-patched.ts` di bawah versi minimum yang sudah ditambal. Entri pertama adalah `@astrojs/internal-helpers` (`0.13.3`), ditutup dengan rentang `overrides` `>=0.13.3`. Daftar dipelihara manual.
- **A07**
  - Kategori: Identification & Auth Failures
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Lockout **per-principal — satu penghitung per manusia, lintas seluruh tenant** ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md), `sql/113`, menutup #430: `awcms_identities` UNIQUE pada `(tenant_id, login_identifier)` dulu memberi penyerang N penghitung untuk satu orang, dan nilai tenant bukan rahasia karena `/login` menerbitkan pemilihnya); **di-increment di DB dalam satu statement** (`failed_login_count = failed_login_count + 1` + `CASE WHEN … >= max`, bukan read-modify-write JS — dikoreksi #483, sebelumnya baris ini menjanjikan properti yang tidak dipenuhi jalur password); kelima jalur reset (login sukses, reset password, ganti password, callback SSO, verifikasi enrolment MFA) menyentuh penghitung yang sama, sehingga lockout global tidak pernah berpasangan dengan pemulihan per-tenant; pesan generik anti-enumeration; MFA TOTP + session-assurance aal1/aal2 dengan rotasi anti-fixation; `checkSharedRateLimit` berbagi lewat Redis di **26 berkas rute** ([ADR-0066](../adr/0066-shared-rate-limiting-and-full-auth-surface-coverage.md); angka ini **18 sampai ADR-0088** dan sudah basi enam berkas sebelum PR itu menambah dua — dihitung ulang dengan `grep -rl 'checkAuthRateLimit|checkSharedRateLimit' src/pages`, bukan disalin); deaktivasi mencabut sesi seketika. Kebijakan kata sandi (Issue #1961, A-SEC-09): satu `validateNewPassword` bersama (`src/lib/auth/password-policy.ts`) untuk setup, pembuatan tenant, reset, ganti kata sandi sendiri, dan penerimaan undangan: minimal 12 karakter tanpa MFA, minimal 8 dengan MFA, maksimal 128 (ditolak sebelum hashing), tidak sama dengan identifier login, tidak ada di daftar kata sandi umum yang dibundel lokal (tanpa pencarian eksternal); lihat `src/modules/identity-access/README.id.md`.
- **A08**
  - Kategori: Software & Data Integrity
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Checksum migration (`validateAppliedChecksums`); audit append-only; rilis ber-SBOM ×2 + sign/attest lewat `.github/workflows/release.yml` dengan approval gate environment; HMAC v2 terikat tenant+node untuk kanal sync
- **A09**
  - Kategori: Logging & Monitoring Failures
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): Audit high-risk + decision log + correlation ID otomatis di seluruh `/api/*`; `bun run logging:lint:check` menolak pola log yang membocorkan; retensi/purge audit; extension point `setLogSink`/`setAuditExportHook` untuk SIEM
- **A10**
  - Kategori: SSRF
  - Keadaan: **Terpenuhi**
  - Bukti (diverifikasi, bukan diasumsikan): [`src/lib/auth/ssrf-guard.ts`](../../src/lib/auth/ssrf-guard.ts) — blokir IP privat/metadata, batas hop, `AbortController` yang membentang fetch **dan** pembacaan body, plus cap ukuran respons. URL provider dari env tepercaya, bukan input pengguna

### Detail A10: header kredensial dan redirect di `ssrfSafeFetch` (Issue #1242)

`ssrfSafeFetch` mengikuti redirect secara manual dan memvalidasi ulang URL tiap
hop, tetapi sampai Issue #1242 ia juga mengirim ulang `headers` pemanggil tanpa
perubahan di setiap hop, sehingga `302`/`307` ke origin lain (alamat publik,
jadi diizinkan) menerima `Authorization` atau `Cookie` yang dimaksudkan untuk
origin pertama. Aturan lintas-origin dari standar fetch tidak berjalan di bawah
`redirect: "manual"`; guard kini menerapkannya sendiri.

- **Aturan.** `Authorization`, `Cookie`, `Proxy-Authorization` dan header apa pun
  yang disebut pemanggil di opsi baru `credentialHeaders` (tak peka huruf besar,
  ditambahkan ke bawaan, tidak pernah menggantikannya) hanya dikirim selama
  request tetap berada di origin **request awal** (skema + host + port; port
  bawaan dinormalkan). Hop pertama yang keluar dari origin itu membuangnya.
- **Sekali dibuang, tetap terbuang.** Rantai `A -> B -> A` tidak mendapatkannya
  kembali: origin yang tidak dipilih pemanggil sudah ada di jalur, dan tak ada
  bukti bahwa kembalinya bukan pilihan penyerang. Hasilnya lebih ketat daripada
  pandangan per-hop standar, hanya untuk jalur kembali itu.
- **Selebihnya tidak berubah.** Header non-kredensial (`Accept`, `User-Agent`,
  `Content-Type`, ...) dikirim di setiap hop; `301`/`302`/`303`/`307`/`308`
  tetap menjadi `GET` tanpa body; validasi SSRF per hop, batas hop, timeout
  total, dan batas ukuran tidak disentuh; objek `headers` pemanggil tidak pernah
  dimutasi; pemanggil yang tidak pernah bertemu redirect tidak melihat beda.
- **Bukti.** `tests/ssrf-redirect-credentials.test.ts` (fixture dua origin,
  tanpa jaringan).
- **Audit pemanggil (setiap pemanggil `ssrfSafeFetch`).** Tak satu pun bergantung
  pada header kredensial yang diteruskan; pemanggil yang membawa kredensial dan
  tidak perlu mengikuti redirect tetap sebaiknya memakai `maxRedirects: 0`
  (pertahanan berlapis).

| Pemanggil                                                         | Header kredensial                 | Dapat di-redirect                                        | Bergantung pada penerusan                                                   |
| ----------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| `generic-oidc-client.ts` discovery dan JWKS                       | tidak ada                         | ya (bawaan 3)                                            | tidak                                                                       |
| `generic-oidc-client.ts` tukar token                              | tidak ada (secret di body)        | tidak (`maxRedirects: 0`)                                | tidak                                                                       |
| `omes-control` `repository-progress-poller.ts` (`api.github.com`) | `Authorization: Bearer`           | ya (bawaan 3); redirect GitHub tetap di `api.github.com` | tidak (hop satu origin mempertahankannya)                                   |
| `push-delivery` kirim FCM                                         | `Authorization: Bearer`           | ya (bawaan 3)                                            | tidak                                                                       |
| `push-delivery` token Google                                      | tidak ada (assertion di body)     | ya (bawaan 3)                                            | tidak                                                                       |
| `push-delivery` Web Push (endpoint dari pelanggan)                | `Authorization` (VAPID)           | ya (bawaan 3)                                            | tidak (token VAPID terikat ke origin endpoint, jadi origin lain menolaknya) |
| `whatsapp-delivery` Fonnte                                        | `Authorization`                   | ya (bawaan 3)                                            | tidak                                                                       |
| `whatsapp-delivery` Meta Cloud                                    | `Authorization: Bearer`           | ya (bawaan 3)                                            | tidak                                                                       |
| `whatsapp-delivery` StarSender                                    | `Authorization`                   | tidak (`maxRedirects: 0`)                                | tidak                                                                       |
| `email` Mailketing v2                                             | `Authorization: Bearer`           | tidak (`maxRedirects: 0`)                                | tidak                                                                       |
| `telegram-delivery`                                               | tidak ada (token ada di path URL) | tidak (`maxRedirects: 0`)                                | tidak                                                                       |

`seo-distribution/domain/edge-redirect-probe.ts` menyebut guard tetapi tidak
memanggilnya (ia tidak mengirim kredensial). Tidak ada skrip yang memanggil
`ssrfSafeFetch`.

**Risiko sisa.** Kredensial di path atau query URL (token bot Telegram) bukan
header dan tidak tercakup aturan header; pemanggil itu menolak setiap redirect.
Header dengan nama kredensial khusus harus dideklarasikan di
`credentialHeaders`; yang tidak dideklarasikan dianggap biasa. Hop lintas-origin
ke host se-situs tetap origin berbeda dan kehilangan kredensial. `Set-Cookie`
yang dikembalikan sebuah hop tidak disimpan maupun diputar ulang oleh guard.

## 4. OWASP API Security Top 10 (2023)

Kategori ini **tidak berlaku** di `awcms-astro` (repo itu tidak menyajikan API).
Ia berlaku penuh di sini, dan itu salah satu alasan matriks kedua repo tidak
boleh disalin bolak-balik.

_Kolom:_ # — Kategori — Keadaan — Bukti

- **API1**
  - Kategori: Broken Object Level Authorization
  - Keadaan: Terpenuhi
  - Bukti: RLS `FORCE` per tenant + filter kepemilikan eksplisit; tabel global terdaftar di `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` dengan alasan per entri
- **API2**
  - Kategori: Broken Authentication
  - Keadaan: Terpenuhi
  - Bukti: Lihat A07. Kredensial mesin **mengautentikasi, tidak pernah mengotorisasi** ([ADR-0049](../adr/0049-machine-credentials-and-session-introspection.md))
- **API3**
  - Kategori: Broken Object Property Level Authz
  - Keadaan: Terpenuhi
  - Bukti: DTO eksplisit per endpoint; masking identifier sensitif; `bun run api:spec:check` mengikat bentuk respons ke fragment OpenAPI pemiliknya
- **API4**
  - Kategori: Unrestricted Resource Consumption
  - Keadaan: Terpenuhi
  - Bukti: Rate limit berbagi lewat Redis (ADR-0066); pagination keyset di 34 berkas; `OFFSET` berbatas keras (`MAX_PAGE_NUMBER` 10.000, clamp dua sisi); work-class pool + backpressure `503 DATABASE_BUSY`; `statement_timeout`
- **API5**
  - Kategori: Broken Function Level Authorization
  - Keadaan: Terpenuhi
  - Bukti: Chokepoint tunggal `authorizeInTransaction`, digerbangi **per handler** (ADR-0063) — bukan per berkas, karena pembacaan per-berkas justru yang melahirkan temuan salah di asesmen
- **API6**
  - Kategori: Unrestricted Access to Sensitive Flows
  - Keadaan: Terpenuhi
  - Bukti: Idempotency-Key wajib pada mutasi high-risk; kode handoff sesi ≤60 detik sekali pakai ([ADR-0050](../adr/0050-bff-session-handoff-code.md))
- **API7**
  - Kategori: Server Side Request Forgery
  - Keadaan: Terpenuhi
  - Bukti: Lihat A10
- **API8**
  - Kategori: Security Misconfiguration
  - Keadaan: Terpenuhi
  - Bukti: Lihat A05 — C1 **DITUTUP**
- **API9**
  - Kategori: Improper Inventory Management
  - Keadaan: Terpenuhi
  - Bukti: OpenAPI modular per-modul + bundler deterministik (ADR-0026); `api:spec:check` menuntut tiap operasi ber-tag terdeklarasi **dan** tiap tag terdeklarasi dipakai; `api:consumer-contract:check` membekukan kontrak konsumen ([ADR-0065](../adr/0065-awcms-astro-consumer-contract-is-frozen.md)), kini dipisah `CONSUMED_PATHS` (3) / `COMMITTED_PATHS` (2) — C8 **DITUTUP** ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md))
- **API10**
  - Kategori: Unsafe Consumption of APIs
  - Keadaan: Terpenuhi
  - Bukti: Setiap panggilan keluar berbatas waktu (`withTimeout`/`AbortController`) dan bergerbang circuit breaker; provider di luar transaksi (ADR-0006)

## 5. OWASP ASVS 4.0.3 — kategori yang punya permukaan di sini

| Kategori                 | Keadaan   | Catatan                                                                                                                                                                                                                                                       |
| ------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V2 Authentication        | Terpenuhi | argon2id, lockout per-principal (ADR-0086) yang di-increment dan dikunci dalam SATU statement PostgreSQL (#483), anti-enumeration, MFA TOTP, break-glass yang direkonsiliasi dengan MFA                                                                       |
| V3 Session Management    | Terpenuhi | Token opaque server-side, TTL, rotasi aal1→aal2 anti-fixation, logout mencabut, deaktivasi mencabut seketika. `HttpOnly` + `SameSite=Lax` **tanpa syarat**; `Secure` ditegakkan validator di produksi, gagal-tertutup — C1 **DITUTUP**                        |
| V4 Access Control        | Terpenuhi | Lihat A01/API5                                                                                                                                                                                                                                                |
| V5 Validation & Encoding | Terpenuhi | Validasi per endpoint; Astro auto-escape; tak ada jalur HTML mentah dari konten                                                                                                                                                                               |
| V7 Error & Logging       | Terpenuhi | Error generik tanpa detail internal; `logging:lint:check` menolak `String(error)` mentah                                                                                                                                                                      |
| V9 Communications        | Terpenuhi | HSTS produksi; HMAC v2 untuk kanal mesin-ke-mesin                                                                                                                                                                                                             |
| V11 Anti-automation      | Terpenuhi | ADR-0066 — dan **gagal-terbuka saat Redis mati dinyatakan keras**, bukan disembunyikan: gagal-tertutup akan mengubah gangguan Redis menjadi penolakan login total yang bisa dipicu penyerang, sementara lockout per-principal di PostgreSQL tidak terpengaruh |
| V12 Files & Resources    | Terpenuhi | Sniff magic-byte + SHA-256 pada unggahan media; presigned direct-to-R2; path objek tak pernah dari input tak tepercaya                                                                                                                                        |
| V13 API & Web Service    | Terpenuhi | Kontrak OpenAPI terdefinisi dan digerbangi; kontrak konsumen dipisah "dikonsumsi" (3, dipin ke hitungan gerbang repo sebelah) vs "dijanjikan" (2, tiap entri ber-ADR) — C8 **DITUTUP**                                                                        |
| V14 Configuration        | Terpenuhi | **Delapan header** + `config:validate` + `security:readiness`. COOP/CORP kini dikirim `same-origin` (C2 **DITUTUP**), aturan `AUTH_COOKIE_SECURE` produksi gagal-tertutup (C1 **DITUTUP**)                                                                    |

## 6. ISO/IEC 27001:2022 Annex A — kontrol yang menyentuh kode

_Kolom:_ Kontrol — Bagaimana dipenuhi di sini

- **A.5.15 / A.8.3 Access control:** RBAC + ABAC default-deny lewat satu chokepoint; RLS `FORCE` sebagai pertahanan berlapis
- **A.8.2 Privileged access:** Pemisahan role DB `awcms_app` / `awcms_worker` / `awcms_setup`, matriks grant digerbangi `security:readiness` sebagai `critical`
- **A.8.5 Secure authentication:** Lihat A07/V2
- **A.8.8 Technical vulnerability management:** `bun run deps:audit:check` (di rantai `check`, memblokir high/critical), Dependabot, SAST OpenGrep (`keamanan / sast-rahasia-dependensi`, ADR-0173; menjadi required check setelah pemilik menambahkannya ke ruleset), GitGuardian sebagai required check
- **A.8.9 Configuration management:** `config:validate` + `config:env:coverage:check` — tiap variabel yang dibaca kode wajib terdaftar beserta konsekuensi salah isi
- **A.8.12 Data leakage prevention:** Masking/redaction identifier sensitif; `logging:lint:check`
- **A.8.15 / A.8.16 Logging & monitoring:** Audit + decision log + correlation ID; extension point SIEM (bukan implementasi SIEM)
- **A.8.24 Cryptography:** argon2id, HMAC v2, enkripsi rahasia MFA dengan kunci wajib
- **A.8.25 Secure development lifecycle:** ADR wajib; changeset per perubahan perilaku; 41 gerbang di rantai `check`
- **A.8.26 Application security requirements:** Threat model doc 20; module admission ber-ADR ([`21_module_admission_governance.md`](21_module_admission_governance.md))
- **A.8.28 Secure coding:** [`10_template_kode_coding_standard.md`](10_template_kode_coding_standard.md) + guardrail `AGENTS.md`
- **A.8.31 Separation of environments:** Repo ini men-deploy **satu** environment — produksi ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)); yang dipisahkan karenanya adalah produksi vs pengembangan/CI, dengan DB & secret terpisah dan `APP_ENV` menggerbangi aturan produksi. Profil `staging` DIHAPUS; kontrak isolasinya tetap hidup sebagai aturan untuk environment kedua apa pun ([`environments.md`](environments.md) §Kontrak isolasi environment kedua)

## 7. NIST SSDF (SP 800-218 v1.1)

| Praktik                                    | Keadaan                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PS.1 Lindungi seluruh bentuk kode          | Terpenuhi — branch protection, tanpa commit langsung ke `main`                                                                                                                                                                                                                                         |
| PS.2 Verifikasi integritas rilis           | Terpenuhi — SBOM ×2 + sign/attest + GitHub Release, dengan required reviewer di environment `release`                                                                                                                                                                                                  |
| PW.4 Komponen pihak ketiga yang aman       | Terpenuhi — lockfile di-commit, install ter-freeze, audit di CI                                                                                                                                                                                                                                        |
| PW.7 Review kode                           | Terpenuhi — PR + CI wajib hijau                                                                                                                                                                                                                                                                        |
| PW.8 Uji kode yang dieksekusi              | **Sebagian** — 293 berkas test (`find tests -name '*.test.ts'`; inventori ter-generate menghitung 304 dengan pola lebih luas — dua definisi, dua angka, keduanya benar) dengan pola mutation-proven, tetapi **42 berkas `.astro` (22.328 baris) tak pernah diperiksa tipe sama sekali** — celah **C4** |
| RV.1 Identifikasi kerentanan berkelanjutan | Terpenuhi — SAST OpenGrep (ADR-0173, menggantikan CodeQL) + Dependabot + `bun run deps:audit:check` (digerbangi, bukan sekadar tersedia)                                                                                                                                                               |

## 8. Performa

### Target hasil, dan status pengukurannya

| Metrik                                                 | Ambang "baik"                 | Keadaan                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LCP — Largest Contentful Paint                         | ≤ 2,5 detik                   | **diukur di LAB** — `tests/e2e/cwv-lab.e2e.ts` (Opsi D ADR-0067, 5 Agustus 2026); detektor regresi satu-mesin, **bukan** p75 lapangan                                                                                                                       |
| INP — Interaction to Next Paint                        | ≤ 200 milidetik               | **belum diukur, dan lab tidak mengklaimnya** — INP butuh interaksi pengunjung nyata; menunggu keputusan RUM (ADR-0067 Opsi B)                                                                                                                               |
| CLS — Cumulative Layout Shift                          | ≤ 0,1                         | **diukur di LAB** — berkas yang sama, batas yang sama                                                                                                                                                                                                       |
| Query per permintaan baca panas                        | ≤ 3 di ROUTE-nya              | **diukur, dan cakupannya kini dinyatakan** — `tests/integration/query-budget.integration.test.ts` (publik, fixture 40 post) + `tests/integration/query-budget-admin.integration.test.ts` (dashboard admin, daftar blog, sitemap — anggaran = aktual persis) |
| Query yang dibelanjakan MIDDLEWARE sebelum route jalan | 5 (passthrough), 7 (redirect) | **diukur** — `tests/integration/middleware-query-budget.integration.test.ts`; hitungan persis, dan merupakan BATAS BAWAH (`BEGIN`/`COMMIT` dua lagi yang tak bisa dilihat Proxy mana pun)                                                                   |

Angka lab menjawab "apakah perubahan ini membuat halaman lebih lambat", bukan
"apa yang dialami pengunjung" — menukar keduanya adalah kelas cacat yang ADR-0067
tulis eksplisit. Bagian RUM tetap menunggu pemilik produk.

**Plafon ≤ 3 selalu merupakan anggaran ROUTE, dan sampai 22 Agustus 2026 tabel
ini tidak mengatakannya** (temuan B5 putaran 17 Agustus). Kedua suite yang
dirujuknya menyerahkan `tx` penghitung ke sebuah fungsi directory, sehingga
semua yang dibayar permintaan publik SEBELUM route — meresolusi tenant dari
host, membuka transaksi tenant, menanyai `seo_distribution` apakah path itu
redirect — berada di luar jangkauan hitungan keduanya. Kata "diukur" benar untuk
apa yang diukur dan salah untuk apa yang akan ditangkap pembaca: batas atas
sebuah permintaan.

Baris middleware di atas menutup celah itu. Ia sengaja menjadi anggaran
TERPISAH, bukan dilebur ke dalam ≤ 3: keduanya dibayar oleh kode berbeda dengan
alasan berbeda, dan menjumlahkannya menjadi satu angka akan menyembunyikan
paruh mana yang bergerak.

### Yang sudah benar

| Keputusan                                    | Akibat performa                                                                                         | Di mana                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Cache tepi Varnish, default MATI             | 11 surface ter-deklarasi, allow-list fail-closed, TTL ber-ramp otomatis, invalidasi lewat surrogate key | [`edge-cache-architecture.md`](edge-cache-architecture.md), ADR-0042/ADR-0061                        |
| Validator kondisional (ETag/`Last-Modified`) | 304 di seluruh rute discovery — sitemap/feed tidak dikirim ulang tanpa perubahan                        | modul `seo_distribution`                                                                             |
| Pagination keyset                            | Konstan terhadap kedalaman halaman; kursor membawa presisi mikrodetik sebagai teks                      | `src/modules/_shared/keyset-pagination.ts` (34 berkas)                                               |
| `OFFSET` berbatas keras                      | Bukan permukaan amplifikasi — clamp dua sisi, `MAX_PAGE_NUMBER` 10.000                                  | `src/modules/_shared/offset-pagination.ts`                                                           |
| Work-class pool + backpressure               | Laporan berat tak menjenuhkan pool interaktif; saturasi → `503`, bukan antrean tak berujung             | `bun run db:work-class:check`                                                                        |
| Setiap kolom FK terjangkau index             | 182 kolom FK, semuanya terjangkau, 1 pengecualian ber-alasan                                            | `bun run db:fk-index:check` ([ADR-0064](../adr/0064-foreign-key-columns-must-be-index-reachable.md)) |
| Panggilan keluar selalu berbatas waktu       | Provider lambat tidak menahan koneksi DB — `withTimeout`/`AbortController` di keempat adapter keluar    | `src/lib/integration/timeout.ts`                                                                     |

### Gerbang performa: dari satu menjadi empat permukaan

Rantai `bun run check` kini memuat **34** gerbang (gerbang ke-34 =
`project-state:inventory:check`). Performa dijaga di **empat** tempat, dan
batas masing-masing perlu diketahui:

1. **`db:fk-index:check`** — anggota rantai, murni, selalu jalan (182 kolom FK
   terjangkau index).
2. **`build:asset-budget:check`** — dirantai **di dalam** script `build`
   (anggota rantai terakhir), jadi ikut jalan di CI Quality dan release:
   `dist/client` ≤ 180.000 byte total, ≤ 21.000 byte per berkas (dasar
   terukur 139.048 B, 5 Agustus 2026).
3. **Anggaran query** — test integrasi DB-gated, kini menutup jalur publik
   blog DAN dashboard admin + daftar blog admin + pembangun sitemap
   (anggaran = aktual persis, tanpa ruang longgar). Pada mesin tanpa
   PostgreSQL ia di-`skip` dengan pernyataan — CI-lah yang menjalankannya.
4. **CWV lab** (`bun run perf:cwv:lab`) — di job E2E, env-gated
   (`E2E_CWV_LAB`), menyatakan skip saat tidak berjalan.

"CI hijau" kini adalah jaminan performa yang jauh lebih kuat daripada saat
kalimat ini pertama ditulis — tetapi angka lapangan (p75 pengunjung nyata)
tetap belum ada sampai keputusan RUM diambil.

## 9. Celah

Diurutkan menurut akibat, bukan menurut usaha. Aturan yang mengikat
penutupannya diambil dari repo ini sendiri: **aturan tanpa pemeriksanya adalah
aturan yang akan dilanggar** — dan itu berlaku juga bagi aturan yang datang dari
standar luar. Karena itu tiap baris menyebut pemeriksa yang harus ikut mendarat.

Baris yang tertutup **tetap di tabel**. Dihapus, ia akan diusulkan lagi sebagai
temuan baru enam bulan kemudian, dan pemeriksanya akan dilonggarkan oleh orang
yang tidak tahu kenapa ia ada.

_Kolom:_ # — Celah — Sumbu — Keadaan — Pemeriksa yang harus ikut mendarat

- **C1**
  - Celah: ~~`AUTH_COOKIE_SECURE` gagal-terbuka saat tidak diset~~
  - Sumbu: Keamanan
  - Keadaan: **DITUTUP** — aturan `!== "true"`; test keadaan-ABSEN, mutation-proven
  - Pemeriksa yang harus ikut mendarat: Balik aturan `scripts/validate-env.ts` dari `=== "false"` menjadi "bukan `true`", plus test yang membuktikan `APP_ENV=production` tanpa variabel itu DITOLAK
- **C2**
  - Celah: ~~COOP / CORP tidak dikirim~~
  - Sumbu: Keamanan
  - Keadaan: **DITUTUP** — keduanya `same-origin`, tanpa gerbang produksi; asersi menyasar NILAI
  - Pemeriksa yang harus ikut mendarat: Tambahkan di `buildSecurityHeaders` + asersi di test header yang sudah ada
- **C3**
  - Celah: ~~Repo tak mengompresi apa pun; kompresi **diwarisi** dari Cloudflare, lapisan yang repo ini tak kontrol dan tak periksa~~
  - Sumbu: Performa
  - Keadaan: **DITUTUP dengan syarat kejujurannya** (5 Agustus 2026) — cabang KEDUA resepnya yang ditempuh, karena cabang pertama sudah **dicabut** asesmen §9.3 (Cloudflare sudah mengompresi; kompresor kedua di sini adalah persis "dua tempat yang memutuskan hal yang sama"). `checkResponseCompressionOwnership` di `scripts/security-readiness.ts` memindai lima lapisan yang repo ini KIRIM, dan menuntut blok bertanda `kompresi-tepi` di [`environments.md`](environments.md). Yang ditutup adalah **ketidakterlihatannya**, bukan ketiadaan kompresinya: repo ini tetap tidak mengompresi apa pun. Dua arah dibuktikan `tests/security-readiness-compression.test.ts` (12 tes): blok dihapus, dikosongkan, atau penandanya tinggal separuh → MERAH; kompresi menyala di lapisan yang dikirim → pemeriksa menyebut `berkas:baris` dan menuntut blok itu ditulis ulang; komentar yang menyebut `do_gzip` dan `Vary: Accept-Encoding` **tidak** dihitung sebagai kompresi
  - Pemeriksa yang harus ikut mendarat: Asersi `Content-Encoding` pada respons teks bila kompresi dipindah ke lapisan yang repo miliki; ATAU catat ketergantungannya di `security:readiness`
- **C14**
  - Celah: ~~Purge menjangkau Varnish, bukan tier yang benar-benar menyajikan pembaca~~
  - Sumbu: Performa
  - Keadaan: **DITUTUP lewat pernyataan** (5 Agustus 2026), **terimplementasi di balik flag default-mati** (Issue #1282, 12 November 2026) — selama `EDGE_CACHE_CDN_PURGE` mati (default) batas yang diterima tetap berlaku: kebasian berbatas `s-maxage` ≤ 300 detik ([`environments.md`](environments.md) §uji penerimaan). Dengan flag nyala dan credential terisi, worker purge juga membersihkan salinan CDN per tag setelah BAN Varnish ([`edge-cache-architecture.md`](edge-cache-architecture.md) §Purge CDN); pemilik mengaktifkannya dengan mengisi credential lalu menyalakan flag
  - Pemeriksa yang harus ikut mendarat: Purge Cloudflare (API zona) di worker yang sama, ATAU pernyataan tertulis bahwa `s-maxage` adalah batas kebasian yang diterima — terpenuhi keduanya: pernyataan tetap berlaku saat flag mati, purge ada saat flag nyala (uji fake-CDN: `tests/edge-cache-cdn-purge.test.ts`)
- **C4**
  - Celah: ~~42 berkas `.astro` (22.328 baris) tidak diperiksa tipe — TERBLOKIR eksternal~~
  - Sumbu: Standar
  - Keadaan: **DITUTUP (23 Agustus 2026) oleh [ADR-0112](../adr/0112-astro-frontmatter-is-type-checked-by-extraction.id.md)** — blokir eksternalnya NYATA dan tidak berubah (`@astrojs/check@0.9.10` menuntut API programatik TypeScript, yang tidak dikirim kompiler native 7.x; diverifikasi dengan MEMASANG dan MENJALANKANNYA), jadi jawabannya MEMUTARINYA: `check:astro-frontmatter:check` mengekstrak setiap frontmatter `.astro` ke `.ts` bersebelahan lalu menjalankan `tsc` milik repo ini — teknik yang sudah dipakai `check:astro-scripts:check` untuk blok `<script>` (#552). **Seluruh 61 berkas (~34.760 baris) kini diperiksa** untuk variabel tak terdefinisi, tipe salah lintas setiap impor `src/`, penanganan null, dan urutan pernyataan. Jalannya yang PERTAMA menemukan `/admin/seo` membaca tiga `const` 130 baris sebelum deklarasinya — temporal dead zone, sehingga layar itu melempar `ReferenceError` sebagai pernyataan ketiganya dan sudah menjawab **404 di setiap permintaan** sementara semua gerbang tetap hijau. Empat shim membuat blok terekstrak kompilasi dan masing-masing melepaskan sesuatu (impor `*.astro`, global `Astro`, `export {}` untuk scope modul, `noUnusedLocals` dimatikan) — bersama-sama menurunkan keluaran mentah dari 920 diagnostik menjadi 6 yang nyata. Yang masih TIDAK diperiksa, dan seluruh yang kini dicakup selisih `astro-files-not-type-checked`: `Props` komponen di call site-nya
  - Pemeriksa yang harus ikut mendarat: ~~`astro check` di rantai `bun run check` (butuh `@astrojs/check`)~~ — digantikan; instruksi membaca-dengan-mata di `awcms-testing`/`awcms-pr-review` kini HANYA mencakup props komponen
- **C5**
  - Celah: ~~Anggaran query hanya menutup jalur baca publik blog~~
  - Sumbu: Performa
  - Keadaan: **DITUTUP** (5 Agustus 2026, #393) — `tests/integration/query-budget-admin.integration.test.ts`: dashboard admin (15), daftar blog admin (2, konstan terhadap kedalaman, +1 panel revisi), pembangun sitemap (4 indeks + 6 halaman anak); anggaran = aktual persis, dibuktikan di CI atas Postgres nyata
  - Pemeriksa yang harus ikut mendarat: Perluas `countQueries` ke layar admin terberat + pembangun sitemap
- **C6**
  - Celah: ~~Tidak ada anggaran ukuran aset klien~~
  - Sumbu: Performa
  - Keadaan: **DITUTUP** (5 Agustus 2026, #389) — `build:asset-budget:check` dirantai di dalam `build`: total ≤ 180.000 B, per-berkas ≤ 21.000 B, dasar terukur 139.048 B; mutation-proven, `dist/client` absen = gagal keras
  - Pemeriksa yang harus ikut mendarat: Jumlahkan byte `dist/client` per halaman di `build`; hari ini 139 KB mentah — inilah saat termurah menggerbanginya
- **C7**
  - Celah: ~~Core Web Vitals: bagian RUM menunggu pemilik produk~~ — diputuskan; belum dibangun
  - Sumbu: Performa
  - Keadaan: **SEBAGIAN DITUTUP** — Opsi D mendarat 2026-08-05: `tests/e2e/cwv-lab.e2e.ts` mengukur LCP+CLS `/login` (gerbang `E2E_CWV_LAB` di job `e2e-smoke`, `bun run perf:cwv:lab`); angka lab = detektor regresi, BUKAN p75 lapangan, INP tidak diklaim. Keputusan RUM diambil 2026-08-08: **Opsi B** (agregat di titik masuk, nol baris mentah) — ADR-0067 kini `Accepted (belum diimplementasikan)`, digerbangi dua arah oleh peta `tests/adr-implementation-status.test.ts`. Yang tersisa pembangunannya, bukan keputusannya; `POST /api/v1/analytics/vitals` adalah permukaan tulis publik tanpa autentikasi dan wajib di-review sebagai itu
  - Pemeriksa yang harus ikut mendarat: Keputusan pemilik produk atas bagian RUM ADR-0067 — gerbang lab **nol** data pengunjung-nya sudah mendarat dan menyatakan skip saat tidak berjalan
- **C8**
  - Celah: ~~Kontrak konsumen membekukan 6 permukaan; konsumennya memanggil 3~~
  - Sumbu: Interop
  - Keadaan: **DITUTUP** — `CONSUMED_PATHS` (3, dipin ke hitungan gerbang repo sebelah) vs `COMMITTED_PATHS` (2, tiap entri wajib menyebut ADR)
  - Pemeriksa yang harus ikut mendarat: Pisahkan "dikonsumsi" dari "dijanjikan", dan turunkan yang pertama dari blok bertanda di repo sebelah
- **C9**
  - Celah: ~~Divergence `includeSubDomains` tidak tercatat~~
  - Sumbu: Standar
  - Keadaan: **DITUTUP** — entri manifest ber-`reviewDate` 2027-02-04 ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md))
  - Pemeriksa yang harus ikut mendarat: Satu entri di `awcms-family-compatibility.yaml` (mekanismenya sudah ada dan sudah digerbangi)
- **C10**
  - Celah: ~~Pin edisi OWASP tidak pernah jadi keputusan tertulis~~
  - Sumbu: Standar
  - Keadaan: **DITUTUP** — ADR-0068 §A menuliskannya beserta tanggal tinjau
  - Pemeriksa yang harus ikut mendarat: ADR tingkat keluarga; §1 dokumen ini sudah membuatnya terbaca sebagai pin
- **C11**
  - Celah: ~~`skills:check` punya DUA lubang~~: pembebasan per-SKILL yang total, dan ekstraktor path yang buta terhadap path terpotong baris
  - Sumbu: Standar
  - Keadaan: **DITUTUP** — blok `<!-- aspirational:mulai -->` + normalisasi whitespace dalam backtick; keduanya mutation-proven
  - Pemeriksa yang harus ikut mendarat: Persempit pembebasan ke blok bertanda; normalkan whitespace di dalam backtick sebelum mencocokkan path
- **C12**
  - Celah: ~~Enam ADR ber-status `Accepted` tanpa satu baris kode~~ (**ADR-0016–0021**)
  - Sumbu: Standar
  - Keadaan: **DITUTUP** (5 Agustus 2026, #390) — status `Accepted (belum diimplementasikan)` + gerbang dua-arah `tests/adr-implementation-status.test.ts`: artefak absen menuntut kualifikasi, artefak hadir MEMAKSA flip ke `Accepted` polos
  - Pemeriksa yang harus ikut mendarat: Gerbang yang mengikat status ADR ke keberadaan modul/berkasnya, atau status baru (`Accepted (belum diimplementasikan)`)
- **C13**
  - Celah: ~~101 changeset menunggu; approval rilis tertahan~~
  - Sumbu: Standar
  - Keadaan: **DITUTUP** (2026-08-08) — approval yang tertahan itu diberikan: GitHub Release `v7.0.0` DAN `v7.0.1` terbit (`gh release list` → `v7.0.1` Latest), job `Sign, attest, publish` tidak lagi `waiting`, dan `.changeset/` kembali dari 101 ke nol lalu terisi ulang secara normal. Teks asli dipertahankan sebagai konteks: commit rilis `v7.0.0` mendarat di `main` (#395), tag ada di remote, dua job pertama alur `Release` hijau, tetapi job ketiga menunggu environment `release` sehingga GitHub Release terbaru masih `v6.4.0` — approval itu milik pemilik repo dan tidak bisa dikerjakan dari repo
  - Pemeriksa yang harus ikut mendarat: Terbit `v7.0.0` + `v7.0.1`
- **C15**
  - Celah: ~~Selisih COOP/CORP lintas-repo tidak tercatat, dan dokumen `awcms-astro` menyatakan fakta keliru tentang repo ini~~
  - Sumbu: Interop
  - Keadaan: **DITUTUP** (5 Agustus 2026) — [ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md) + entri manifest `coop-corp-cross-origin-isolation` ber-`reviewDate` 2027-02-04; tabel repo sebelah sudah dikoreksi lebih dulu (PR #40 di sana) dan penolakan CORP-nya tercatat sebagai keputusan template
  - Pemeriksa yang harus ikut mendarat: Entri divergence di `awcms-family-compatibility.yaml` + koreksi tabel di dua berkas repo sebelah; COOP di sana butuh ADR-nya sendiri
- **C16**
  - Celah: ~~`codeql.yml` mengklaim memindai "TypeScript/Astro source"; CodeQL tidak punya ekstraktor Astro~~
  - Sumbu: Keamanan
  - Keadaan: **DITUTUP** (5 Agustus 2026) — temuan baru dari sinkronisasi lintas-repo: CodeQL sudah berjalan berbulan-bulan, yang salah adalah kalimat di sebelahnya. 42 berkas `.astro` (22.328 baris — permukaan yang sama yang C4 sebut) berada di luar setiap pemindaian sementara komentar repo menyatakan sebaliknya. Langkah `State coverage` kini menulis ke ringkasan run berapa berkas dianalisis dan berapa `.astro` TIDAK, **dihitung `git ls-files` saat run**; komentar matriksnya berhenti mengklaim Astro
  - Pemeriksa yang harus ikut mendarat: Langkah pernyataan cakupan di `.github/workflows/codeql.yml` + `tests/codeql-coverage-statement.test.ts` (7 tes): langkah hilang, angka ditulis tangan, atau komentar mengklaim Astro lagi → MERAH
- **C17**
  - Celah: ~~Job `quality` di `ci.yml` adalah cermin manual yang kehilangan **16 dari 34** gerbang~~
  - Sumbu: Standar
  - Keadaan: **DITUTUP** (6 Agustus 2026) — job itu kini menjalankan `bun run check` PENUH dengan `DATABASE_URL: ""` (pola yang sama dengan job `Validate` di `release.yml`), jadi tiap gerbang yang masuk rantai jalan di CI PR **secara konstruksi**. Kelas yang sama dengan C16: komentar berkasnya mengklaim "cerminan … bukan daftar independen yang bisa drift" sementara ia sudah drift. Yang tak pernah jalan di PR sejak mendarat termasuk **dua gerbang otorisasi** — `access:permissions:enforcement:check` dan `access:chokepoint:check` ([ADR-0063](../adr/0063-ownership-grants-run-through-the-authorization-chokepoint.md)) — plus `skills:check`, `db:fk-index:check` (ADR-0064), `db:tenant-context:check`, `edge-cache:surfaces:check`, `api:consumer-contract:check`, `modules:table-writes:check`, `modules:jobs:check`, dan tujuh lainnya. Bukan lubang total: `release.yml` sudah menjalankan rantai penuh, jadi ke-16 gerbang itu tetap berjalan — **di rilis, bukan di PR yang menyebabkannya**
  - Pemeriksa yang harus ikut mendarat: `tests/family-conformance-ci-parity.test.ts` yang menyasar **BENTUK** (`run: bun run check` + `env: DATABASE_URL: ""`), bukan kehadiran satu gerbang bernama: bentuk lamanya lahir dari pelajaran PR #770 tetapi hanya menjaga `family:conformance:check`, sehingga 16 gerbang lain bisa hilang tanpa satu tes pun merah
- **C18**
  - Celah: ~~77 endpoint API ber-gate sesi menyerahkan skema validasinya kepada TOKEN BEARER APA PUN, dan tak mencatat apa-apa~~
  - Sumbu: Keamanan
  - Keadaan: **DITUTUP** (24 Agustus 2026) — ditemukan dengan MENJALANKAN API, bukan membacanya: `defineTenantRoute` memeriksa token ADA, lalu menjalankan hook `prepare` milik rute, yang mem-parse dan memvalidasi body. Maka `Authorization: Bearer nonsense` mengembalikan nama field, nilai enum, dan batas panjang — terukur, **77 endpoint**. Pengungkapan itu bagian terkecilnya: request tersebut tak pernah sampai ke `authorizeInTransaction`, yang justru penulis decision log, jadi **enumerasi endpoint sama sekali tak meninggalkan jejak**. Seluruh gerbang statis repo HIJAU pada hari itu; pemindaian tekstual "validasi sebelum otorisasi" melaporkan 297 dari 305 blok rute — angka yang salahnya cukup untuk jadi tak berguna. Ditutup dengan SATU batas di `src/middleware.ts`, bukan 77 suntingan rute (63 di antaranya handler tulis-tangan tanpa bentuk bersama): tidak ada body API yang di-parse sampai kredensial pemanggil resolve, dengan endpoint yang dikecualikan DIDEKLARASIKAN beralasan di `SESSION_FREE_BODY_ENDPOINTS`. Autentikasi saja — otorisasi tetap di chokepoint ADR-0063 dan TIDAK diduplikasi. Terpisah dari itu, `defineTenantRoute` kini MENAHAN penolakan `prepare` sampai otorisasi menjawab, sehingga pemanggil tanpa permission mendapat `403` beserta baris decision-log, bukan `400` beserta skema
  - Pemeriksa yang harus ikut mendarat: `tests/e2e/api-body-auth-boundary.e2e.ts` — menguji SETIAP rute ber-body terhadap server hidup dengan token palsu dan menuntut `401` kecuali dideklarasikan dikecualikan; terbukti lewat mutasi (batas dimatikan → **185 kegagalan asersi**). Plus `tests/api-body-auth-boundary.test.ts` (10 tes) untuk daftarnya sendiri: alasan kosong, duplikat, bypass trailing-slash, atau pengecualian yang menyebut rute yang sudah tak ada → MERAH
- **C19**
  - Celah: ~~121 endpoint MENOLAK pengguna tenant TANPA MENCATAT bahwa mereka melakukannya~~ (**11** tersisa, tiap satunya kelas bernama)
  - Sumbu: Keamanan
  - Keadaan: **DILACAK, hanya-mengecil** (24 Agustus 2026) — pendamping C18, dan paruh yang tak bisa dilihat gerbang statis. Sesi ber-NOL permission ditembakkan ke setiap endpoint ber-body ber-gate: 84 menjawab `403` (benar), **61** menjawab `400 VALIDATION_ERROR` beserta skema endpoint-nya, **54** menjawab `400 IDEMPOTENCY_REQUIRED`, 3 menjawab `404` dari pencarian eksistensi. Temuannya BUKAN kode statusnya: ADR-0063 menjadikan `authorizeInTransaction` satu-satunya tempat keputusan diambil DAN dicatat, jadi rute yang menolak sebelum sampai ke sana tak meninggalkan baris `awcms_access_decision_log` — 121 endpoint menolak secara tak terlihat. Ditutup sebagai LEDGER alih-alih 121 suntingan, bentuk yang sama dengan `api:tenant-route:check`, karena sebagian besar entri butuh pertimbangan per-rute dan TIGA di antaranya struktural (basis grant kepemilikan; guard yang dihitung dari body) dan mungkin tak pernah pergi. Penyusutan pertama 24 Agustus 2026: **121 -> 70**, dan paruh `IDEMPOTENCY_REQUIRED` **54 -> 3**. Kelas itu menjadi SATU pekerjaan alih-alih 51 karena semuanya menolak HEADER YANG HILANG — pemeriksaan yang tak butuh database dan tak bisa gagal — lalu, sebagian besar, body yang tak lolos validasi. Pekerjaannya TETAP berjalan sebelum transaksi (membaca body menunggu KLIEN, dan melakukannya di dalam `withTenant` menahan koneksi terpesan beserta slot work-class-nya); yang kini MENUNGGU adalah JAWABANNYA. Plafon ukuran body sengaja TIDAK dipindah: batas PROTOKOL tak memberi tahu pemanggil apa pun yang belum ia kirim sendiri. Tiga dari 54 tetap tinggal dan merupakan sebuah KELAS, bukan sisa — `comments/admin/:id/moderate`, `comments/admin/bulk-moderate` dan `seo/redirects/:id/lifecycle` membaca AKSI guard-nya dari body, sehingga mengotorisasi duluan berarti mengotorisasi terhadap aksi TEBAKAN dan menjawab `403` kepada moderator yang kesalahannya cuma salah ketik. Penyusutan kedua, hari yang sama: **70 -> 11**, mempensiunkan kelas `VALIDATION_ERROR` dengan cara yang sama. Seluruh putaran itu mengerucut ke satu kalimat — **pindahkan JAWABANNYA, bukan pekerjaannya** — dan satu aturan tentang apa yang TIDAK pindah: plafon ukuran body (batas PROTOKOL) dan penjaga BENTUK permintaan (header tenant, token, atau parameter path yang hilang), karena pemanggil yang menghilangkan segmen path-nya sendiri tak belajar apa pun dari diberi tahu itu. Ke-**11** yang bertahan adalah kelas BERNAMA, bukan sisa: pembacaan basis-grant-kepemilikan (`PATCH` posts/pages, submit-review), guard yang AKSInya dibaca dari body, dan tiga rute alur-autentikasi yang memang tak pernah sampai ke chokepoint. Contoh kerja: `media/news-images/upload-sessions`. Untuk kandidat MASA DEPAN di kelas "guard yang AKSInya dibaca dari body": cek dulu apakah pertanyaan sesungguhnya tak bergantung body ("apakah pemanggil memegang setidaknya satu dari N permission") — jika ya, bentuk any-of `readonly AccessRequest[]` milik [ADR-0121](../adr/0121-tenant-route-authorize-any-of-array-form.id.md) mengotorisasi SEBELUM body dipercaya dan tak pernah butuh ledger ini sama sekali, itulah kenapa `PATCH /api/v1/media/objects/{id}` (Issue #794/PR #797) pindah MENINGGALKAN bentuk fungsi alih-alih bergabung ke kelas ini
  - Pemeriksa yang harus ikut mendarat: `tests/e2e/api-authorization-first.e2e.ts` + `tests/e2e/support/authorization-first-ledger.ts`, ditegakkan DUA ARAH: endpoint tak terdaftar yang menjawab selain `403` → MERAH (utang tak bisa tumbuh), dan endpoint TERDAFTAR yang menjawab `403` → MERAH (sudah diperbaiki; barisnya harus pergi, atau ledger jadi hiasan dinding). Keduanya terbukti lewat mutasi

> **C3 diturunkan pada 4 Agustus 2026 setelah diprobe ke staging DAN produksi,
> dan koreksinya penting.** Klaim aslinya — "tidak ada kompresi respons di mana
> pun di jalur penyajian" — benar untuk **apa yang repo ini miliki** (nol
> kompresi di aplikasi, nol `do_gzip` di `infra/varnish/default.vcl`, nol
> middleware `compress` di `deploy/`), dan **salah untuk apa yang diterima
> pembaca**: kedua environment ter-deploy mengembalikan `content-encoding: gzip`,
> karena Cloudflare berada di depan Traefik dan mengompresi. Topologi itu
> **sudah tertulis** di [`environments.md`](environments.md) §Cache tepi
> (`Cloudflare (proxied) -> Traefik :443 -> varnish:80 -> app`) — putaran kedua
> nyaris melaporkannya sebagai "tier CDN tak terdokumentasi" karena membaca
> separuh berkas. Yang tersisa dan tetap benar: sebuah deployment template ini
> yang **tidak** di belakang CDN pengompresi tidak mendapat kompresi apa pun.
>
> **Ditutup 5 Agustus 2026, dan yang ditutup perlu disebut persis.** Kalimat
> terakhir paragraf di atas dulu berbunyi "dan tidak ada satu pun gerbang atau
> `security:readiness` yang mengatakannya" — itulah separuh yang hilang, dan
> itulah yang mendarat: `bun run security:readiness` kini memuat
> `checkResponseCompressionOwnership`, yang memindai lima lapisan yang repo ini
> kirim (`src/middleware.ts`, `astro.config.mjs`,
> `infra/varnish/default.vcl`, `infra/varnish/docker-compose.varnish.yml`,
> `Dockerfile.production`) dan, karena tak satu pun mengompresi, menuntut blok
> bertanda `kompresi-tepi` di [`environments.md`](environments.md) §Cache tepi
> menyebut tier yang mengompresi beserta akibatnya di luar CDN. Repo ini
> **tetap tidak mengompresi apa pun**: yang berubah bukan jalur penyajiannya
> melainkan bahwa ketergantungan itu kini muncul di layar operator sebelum
> go-live, dan hilangnya deklarasi itu memerahkan `bun run check` lewat
> `tests/security-readiness-compression.test.ts`.
>
> **C14 lahir dari probe yang sama, dan ia lebih tajam daripada C3 pernah.**
> `EDGE_CACHE_PURGE_ENDPOINT` menunjuk container Varnish
> (`http://awcms-staging-varnish:80`), jadi antrean purge ADR-0042 mem-ban di
> Varnish — sementara yang benar-benar menjawab pembaca hari ini adalah
> Cloudflare: `/robots.txt` staging balas `cf-cache-status: HIT`, `age: 182`,
> di saat yang sama aplikasi menandai `x-edge-cache-skip: surface_not_declared`.
> Menerbitkan konten karena itu meng-invalidasi tier yang **tidak** menyajikan
> dan membiarkan tier yang menyajikan tetap basi sampai `s-maxage` habis.
> Kebasiannya **berbatas** (`EDGE_CACHE_MAX_TTL_SECONDS=300`, jadi ≤5 menit)
> sehingga ini bukan kebocoran melainkan jeda — tetapi uji penerimaan di
> `environments.md` mengukur `X-Cache` dari Varnish, yaitu tier yang bukan
> penjawabnya, sehingga jeda itu tak akan pernah muncul di pengujian mana pun.

Rincian bukti tiap celah ada di
[`repo-assessment-2026-08-04.md`](repo-assessment-2026-08-04.md) §9.

## 10. Yang sengaja TIDAK diadopsi

Sama pentingnya untuk ditulis: sebuah kontrol yang direkomendasikan standar dan
**ditolak dengan alasan** tidak akan diusulkan lagi enam bulan kemudian sebagai
temuan baru.

- **`EDGE_CACHE_MODE` menyala sebagai default.** Cache bersama di depan aplikasi
  multi-tenant adalah mesin kebocoran lintas-tenant bila salah dikonfigurasi.
  Default MATI adalah keputusan ADR-0042 dan tetap benar.
- **Rate limiting yang gagal-TERTUTUP.** Ditolak di ADR-0066 dengan alasan yang
  masih berlaku: ia mengubah gangguan Redis menjadi penolakan login total yang
  bisa dipicu penyerang, sementara kontrol yang benar-benar mengikat — lockout
  per-principal di PostgreSQL ([ADR-0086](../adr/0086-the-lockout-counter-is-global.md))
  — tidak bergantung pada Redis sama sekali.
- **Baris Core Web Vitals mentah per kunjungan (Opsi C ADR-0067).** Ia membalik
  postur privasi `visitor_analytics` yang sudah tertulis (purge = `DELETE` tanpa
  arsip) demi kemampuan drill-down yang tak ada kebutuhan tercatat menuntutnya.
- **Menggerbangi `docs/awcms/` seperti `.claude/skills/`.** Isinya sengaja
  campuran sejarah + spesifikasi dan tidak dieksekusi sebagai instruksi;
  [ADR-0062](../adr/0062-skills-are-gated-against-the-code-they-describe.md) §3
  sudah menyatakan batas itu. Dokumen **ini** adalah pengecualian yang dinyatakan:
  ia current-state, jadi ia harus dimutakhirkan saat kontrol berubah.
- **Menaikkan cakupan test demi persentase.** 293 berkas test dengan pola
  mutation-proven yang konsisten lebih bernilai daripada angka cakupan — yang
  hilang bukan kuantitas melainkan **kelas** (celah C4, C5).

## 11. Hubungannya dengan `ahliweb/awcms-astro`

Repo itu **mengonsumsi** repo ini dan tidak menyajikan API apa pun. Sebagian
besar kontrol di atas — RLS, ABAC, idempotency, audit trail, HMAC — ditegakkan
di sini dan tidak punya padanan di sana. Yang **bukan** berarti tidak relevan:
keputusan di sini mengubah apa yang benar di sana, dan sebaliknya.

_Kolom:_ Fakta lintas-repo — Akibatnya

- **Edisi OWASP di-pin oleh **repo ini**:** `awcms-astro` menyatakan mengikuti, tidak mendahului. Menaikkan edisi tanpa memberi tahu repo sana menghasilkan dua matriks yang tidak bisa dijumlahkan — celah **C10**
- **`awcms-astro` memanggil **tiga** permukaan, bukan enam:** C8 **DITUTUP**: `CONSUMED_PATHS` di sini kini dipin ke blok bertanda repo sana (yang membuang komentar sebelum mengekstrak, dan digerbangi dua arah oleh `tests/kontrak-awcms.test.mjs`-nya). Catatan 5 Agustus 2026 (memperbaiki catatan putaran ketiga, yang menulis "repo sana belum mengenal ADR-0065/0068 — nol rujukan"): **gelombang itu sudah diserap di sana** lewat PR #40, dan tabel lintas-reponya kini punya baris sendiri untuk ADR-0065, 0067, dan 0068
- **`awcms-astro` mengompresi di PENYAJInya; repo ini mewarisinya dari Cloudflare:** Bukan selisih kualitas melainkan selisih **kepemilikan** — repo sana menepati janjinya sendiri, repo ini menepatinya lewat lapisan yang tak dimilikinya. Selisihnya **tetap ada dan kini terdeklarasi**: `checkResponseCompressionOwnership` menuntut blok `kompresi-tepi` di `environments.md` menyebut tier pengompresi beserta akibatnya di luar CDN — celah **C3 DITUTUP** tanpa memindahkan kompresi ke sini (kompresor kedua = dua tempat yang memutuskan hal yang sama)
- **`awcms-astro` menjalankan `astro check`, repo ini tidak:** Repo dengan 42 berkas `.astro` tidak memeriksanya; repo dengan lebih sedikit memeriksanya — celah **C4**, kini **TERBLOKIR eksternal** (`@astrojs/check` menuntut API TypeScript 6.x, repo di 7.0.2) dan tercatat sebagai divergence ber-`reviewDate` 2027-02-04 ([ADR-0068](../adr/0068-family-standards-posture-editions-and-recorded-divergences.md) §C). Permukaan yang sama juga di luar CodeQL di **kedua** repo — yang sejak C16 dinyatakan di ringkasan run, bukan diasumsikan
- **HSTS berbeda **dengan sengaja**:** Benar di kedua sisi; kini tercatat sebagai divergence ber-`reviewDate` di manifest keluarga — C9 **DITUTUP** (ADR-0068)
- **COOP/CORP dikirim di sini, **tidak** di sana:** Selisih hasil penutupan C2, dan kini **disengaja serta terdokumentasi di kedua sisi** — celah **C15 DITUTUP**: CORP ditolak eksplisit di sana sebagai keputusan template, COOP tidak relevan pada permukaan **template**-nya (template itu tidak punya sesi untuk dipagari; situs turunan yang menyalakan `permukaanAdmin` memikul sesi dan CSRF-nya sendiri, ADR-0070), dan [ADR-0069](../adr/0069-cross-origin-isolation-divergence-with-awcms-astro.md) mencatatnya sebagai divergence ber-`reviewDate` 2027-02-04. Dokumen repo sana sudah dikoreksi lebih dulu (PR #40) dan kini menyebut repo ini mengirim keduanya, beserta alasan itu tidak menular ke sana
- **Permukaan admin **USER** boleh di sana, admin **SISTEM** tidak:** Divergence keluarga **kelima**: [ADR-0070](../adr/0070-peran-keluarga-awcms-astro-memikul-publik-dan-admin-user.md) mempersempit ADR-0051 dari "seluruh layar admin" menjadi "seluruh layar admin SISTEM". Entri `admin-user-surface-in-awcms-astro` ber-`reviewDate` 2027-02-04, sekohort dengan empat entri di atas. Akibat postur: sebuah situs turunan yang menyalakan `permukaanAdmin` menambahkan permukaan **terautentikasi** pada repo yang tabel ini asumsikan publik-saja — sesi, CSRF, dan COOP-nya menjadi keputusan situs itu, bukan warisan template. Peran `owner` ditolak gerbang di sana, dan tidak ada kemampuan yang hanya ada di sana (ADR-0070 §2/§4)
- **~~ADR-0059 (`/news/**` host-resolved) mendarat di sini~~ — **DICABUT ADR-0071**:** Pertanyaannya kini dijawab oleh pembelahan KOSAKATA, bukan oleh perbandingan: `/blog/**` permanen di repo ini, `/news/**` milik `awcms-astro`, satu keluarga per repo. Jawaban lama tetap benar dan tetap alasan utamanya — **nol panggilan ke CMS saat pembaca meminta halaman**, bukan bentuk URL — tetapi "kapan memakai yang mana" bukan lagi pilihan yang dibuat per situs
- **Analisis statik berjalan di **kedua** repo, dan cakupannya dinyatakan:** Repo sana menutup celah 7-nya (ADR-0032 §A) dengan syarat "cakupan DINYATAKAN di ringkasan run"; repo ini menjalankan CodeQL lebih dulu tetapi komentarnya mengklaim `.astro` ikut terpindai — celah **C16**, ditutup dengan langkah pernyataan yang sama. Postur keluarga kini satu kalimat: **`.astro` tidak teranalisis statik di mana pun, dan kedua repo mengatakannya sendiri**. Pembaruan (27 November 2026, ADR-0173): repo ini mengganti CodeQL dengan OpenGrep; OpenGrep juga tidak punya parser Astro, dan pernyataannya pindah ke langkah `State coverage` di `keamanan.yml`, dijaga `tests/sast-coverage-statement.test.ts`
- **SBOM pada rilis: ada di **kedua** repo, dengan mekanisme berbeda:** Repo ini: `anchore/sbom-action` atas pohon sumber DAN image, plus tanda tangan cosign dan `actions/attest-build-provenance`/`actions/attest` di job `Sign, attest, publish`. Repo sana ([ADR-0031](https://github.com/ahliweb/awcms-astro/blob/main/docs/adr/0031-sbom-cyclonedx-dari-lockfile-pada-rilis.md) di sana): `scripts/sbom.mjs` menurunkan CycloneDX 1.5 dari `bun.lock` tanpa dependency baru, ditulis SEBELUM commit rilis sehingga ikut di dalam tag. Selisih mekanisme, bukan selisih postur — repo template tidak membangun image untuk di-attest
- **Core Web Vitals: **kedua** repo mengukur LAB, tidak satu pun mengukur lapangan:** Repo ini mendarat Opsi D ADR-0067 pada 5 Agustus 2026 (`tests/e2e/cwv-lab.e2e.ts`, gerbang `E2E_CWV_LAB`); repo sana menutup celah 8-nya hari yang sama lewat Lighthouse CI atas sampel `dist/client`. Keduanya menyatakan batas yang sama: **INP tidak diklaim** (metrik lapangan), dan angka lab adalah detektor regresi, bukan p75 pengunjung. Bagian RUM tetap keputusan pemilik produk di sini; di sana RUM sudah **ditolak** sebagai postur
- **Pin action ke SHA commit: **kedua** repo:** Di sana [ADR-0030](https://github.com/ahliweb/awcms-astro/blob/main/docs/adr/0030-aturan-tertulis-mendapat-pemeriksanya.md) menjadikannya aturan ber-pemeriksa; di sini seluruh `uses:` di `ci.yml`, `keamanan.yml`, `changesets.yml`, dan `release.yml` sudah ber-SHA dengan komentar `# vX.Y.Z` yang Dependabot baca. `tests/sast-coverage-statement.test.ts` menjaganya di `keamanan.yml` (mengambil alih dari uji CodeQL yang dihapus bersama `codeql.yml`, ADR-0173)

## 12. Cara memakai dokumen ini

1. **Sebelum audit/go-live** — baca §9. Celah `TERBUKA` yang tidak muncul di
   `bun run security:readiness` adalah persis yang tidak akan ada yang
   mengingatkan.
2. **Saat menambah kontrol** — tambahkan barisnya di §3–§8 **beserta bukti
   berkasnya**, dan pindahkan celahnya ke `DITUTUP` dengan pemeriksa yang
   benar-benar mendarat. Baris tanpa pemeriksa adalah klaim, bukan kontrol.
3. **Saat ditanya kepatuhan** — §3 sampai §7 adalah jawaban yang bisa dikirimkan.
   §9 adalah bagian yang membuatnya bisa dipercaya.
4. **Saat menaikkan edisi standar** — itu ADR tingkat keluarga, dan repo sebelah
   ikut, tidak mendahului.
