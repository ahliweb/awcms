🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0066-shared-rate-limiting-and-full-auth-surface-coverage.md)

<!-- i18n-source-hash: sha256:ad2576a442a6a5246784a600387ba27d35fe099cb39d2d7563d28e3fae8debd8 -->

# ADR-0066 — Rate limit berbagi lintas-instans, dan seluruh permukaan auth ter-cakup

- **Status:** Accepted
- **Tanggal:** 2026-08-04
- **Pengambil keputusan:** @ahliweb
- **Terkait:** [`../awcms/repo-assessment-2026-08-04.md`](../awcms/repo-assessment-2026-08-04.md) §3 (temuannya), [ADR-0050](0050-bff-session-handoff-code.md) (handoff sesi), [ADR-0049](0049-machine-credentials-and-session-introspection.md) (introspeksi sesi)

## Konteks

### 1. Batas melemah linier terhadap jumlah replika

`src/lib/security/rate-limit.ts` menghitung di **`Map` dalam-proses**. Berkasnya
sendiri sudah mencatat itu sebagai keterbatasan yang diketahui — jadi ini bukan
cacat tersembunyi, melainkan **utang yang jatuh tempo begitu deployment
diskalakan horizontal**.

Aritmetikanya: dengan **N** replika di belakang load balancer, batas efektif
menjadi **N × batas terkonfigurasi**. Untuk `POST /api/v1/auth/login` artinya
anti-brute-force melemah persis sebanding dengan jumlah replika — sehingga
deployment yang paling butuh perlindungan (trafik tinggi → banyak replika)
justru yang paling lemah.

Redis **sudah ada di repo** (`src/lib/redis/`), jadi ini penyambungan, bukan
kemampuan baru.

### 2. Tiga permukaan autentikasi tanpa limiter sama sekali

`auth/session-handoff/issue`, `auth/session-handoff/redeem`, dan
`auth/sso/{providerKey}/callback`. Ketiganya punya mitigasi lain (kode handoff
≤60 detik + sekali pakai + `redeem` menuntut client secret; callback SSO terikat
state), jadi ini **kelengkapan, bukan lubang** — tetapi ASVS V11.2 menuntut
anti-automation di **seluruh** permukaan autentikasi, bukan sebagian.

## Keputusan

### §A — `checkSharedRateLimit`, dengan window di dalam KUNCI

Fixed window di Redis: `INCR` pada kunci window, `PEXPIRE` sekali pada hit
pertama.

**Nomor window adalah bagian dari KUNCI, bukan timestamp tersimpan.** Itu yang
membuatnya benar di tempat `Map` tidak: dua instans yang menambah window yang
sama sepakat **tanpa read-modify-write**, jadi tidak ada balapan untuk
dimenangkan siapa pun.

`PEXPIRE` hanya pada hit pertama. Menyetel ulang tiap hit akan menggeser window
dan membiarkan penyerang yang stabil menahan kunci hidup tanpa batas.

**Tanpa Redis terkonfigurasi ia jatuh ke `Map` dalam-proses.** Itu bukan
kompromi: deployment satu-instans tak punya apa pun untuk dibagi, dan menuntut
Redis untuknya akan menjadikan limiter dependensi keras baru bagi topologi
terkecil.

### §B — GAGAL-TERBUKA, dan hanya di sini

Bila Redis terkonfigurasi tapi tak terjangkau, limiter **MENGIZINKAN**. Ini
kebalikan dari postur default repo ini, jadi dinyatakan keras-keras:

Rate limiter adalah perkakas **ketersediaan** di jalur autentikasi. Gagal-tertutup
akan mengubah gangguan Redis menjadi _"tidak ada yang bisa login"_ — penolakan
layanan total atas control plane, yang **bisa dipicu penyerang**.

Yang menjaga itu tetap jujur: **ia bukan satu-satunya kontrol.** Lockout
per-identitas milik `identity-access` (`login-policy.ts`) ditegakkan **di
PostgreSQL, atomik**, dan tidak terpengaruh gangguan Redis. Limiter ini backstop
ber-scope SUMBER di atasnya — penangkap penyerang yang merotasi
`loginIdentifier` — bukan garis terakhir. Timeout perintahnya 250 ms supaya Redis
lambat merosot ke "diizinkan" dengan cepat alih-alih menambah latensi tiap
percobaan, dan `security:readiness` melaporkan Redis terkonfigurasi-tapi-mati
sehingga keadaan terdegradasi terlihat, bukan senyap.

### §C — Sebelas permukaan, bukan delapan

Ketiga endpoint tanpa limiter mendapatkannya. Cakupannya kini: `login`,
`register`, `mfa/totp/verify`, `mfa/step-up`, `password/reset`,
`password/forgot`, `session`, `session-handoff/issue`, `session-handoff/redeem`,
`sso/{providerKey}/start`, `sso/{providerKey}/callback` — **sebelas**, dijaga
test yang juga menegakkan bahwa tak ada rute yang masih memakai limiter
per-instans secara langsung.

> **Diperbarui (ADR-0082, Gelombang 4 PR 4.2):** sebelas menjadi **tiga belas**.
> `auth/invitations/{token}` dan `auth/invitations/{token}/accept` keduanya
> tak-terautentikasi dan ber-token, dan yang kedua MENCETAK AKUN — permukaan
> tulis tak-terautentikasi paling berkonsekuensi di modul ini. Angka itu hidup
> di `tests/shared-rate-limit.test.ts`, bukan di `scripts/`, jadi ia yang paling
> mudah terlupa; kalimat ini ada supaya prosanya tidak menua sendirian.

## Konsekuensi

**Yang didapat.** Batas rate menjadi properti deployment, bukan properti satu
proses. Permukaan autentikasi ter-cakup penuh.

**Yang dibayar.** Jalur login mendapat satu round-trip Redis (dibatasi 250 ms,
gagal-terbuka). Call site berubah jadi `await` — lima belas berkas, mekanis.

**Yang TIDAK berubah.** Limiter tetap fixed-window, bukan sliding/token-bucket.
Fixed window mengizinkan lonjakan 2× di perbatasan window; diterima karena
kontrol yang benar-benar mengikat brute-force adalah lockout per-identitas di DB,
dan mengganti algoritma tanpa mengubah itu hanya memindahkan angka.

**Nol migrasi, nol permission, nol perubahan OpenAPI.**

> **Diperbarui (#1285):** kebenaran multi-instance kini eksplisit. `APP_INSTANCE_COUNT` (default 1) menyatakan jumlah replika; di atas 1, `bun run config:validate` gagal kecuali `REDIS_ENABLED=true` dan `REDIS_URL` diset, dan limiter yang tetap berjalan per-proses dengan jumlah terdeklarasi di atas 1 mencatat `security.rate_limit.multi_instance_without_redis` pada level `error` sekali. Keputusan fail-open di atas tidak berubah. Lihat [`deployment-profiles.id.md`](../awcms/deployment-profiles.id.md).

> **Diperbarui (#1988):** default tetap gagal-terbuka, tetapi ember per-alamat di depan webhook publik Meta WhatsApp dan Telegram (`whatsapp-meta-webhook-unverified:`, `telegram-webhook-denied:`, `telegram-webhook:`) memilih `onBackendError: "local"` (ADR-0186 §6): saat Redis mati, ember dihitung dalam-proses, per instance, bukan mengizinkan semuanya. Pengembalian unit pada pengiriman Meta yang terverifikasi membawa opsi yang sama dan mengembalikan unitnya ke penghitung lokal. Ember per-chat dan per-tenant serta jalur login tidak berubah.

> **Diperbarui (2026-12-26):** permintaan yang sudah membawa kredensial mendapat batas kedua yang lebih sempit, karena masing-masing membuka transaksi sebelum ada yang tahu apakah kredensial itu ada. (1) Bearer atau cookie yang bentuknya bukan token sesi dan bukan kredensial mesin dijawab seperti yang tidak ada, tanpa kerja basis data. (2) Sumber dengan lebih dari 30 kredensial tak dikenal dalam 60 detik: kredensial tak dikenal berikutnya dicari satu per satu (20 boleh menunggu, paling lama 2 detik, lalu `429` dengan `Retry-After: 1`). **Keputusan: antrean per sumber, bukan penolakan per sumber**, karena banyak orang memakai satu alamat dan penolakan akan mengeluarkan mereka semua; kredensial yang terverifikasi dalam 15 menit melewati antrean. **Keputusan: dalam-proses, bukan Redis**, karena pool yang dilindungi ada per proses dan satu perjalanan bolak-balik per permintaan lebih mahal daripada yang dihemat; dengan N instance satu sumber memegang paling banyak N slot. Alternatif yang ditolak: `429` polos per alamat (mengunci rekan sekantor) dan batas per token yang diajukan (pemanggil bisa mengajukan yang baru setiap kali). Sisa risiko: di alamat yang membanjiri tanpa jeda, login baru mungkin harus mencoba ulang sekali atau lebih sebelum permintaan pertamanya dilayani, dan front end yang memanggil API untuk banyak orang dari satu alamat dihitung satu sumber. Konstanta, bukan setelan, sampai ada deployment yang membutuhkannya. Implementasi: `src/lib/auth/presented-credential.ts`. `POST /auth/password/forgot` juga menjawab dengan jeda tetap 500 ms, sehingga lamanya tidak bergantung pada ada tidaknya akun.
