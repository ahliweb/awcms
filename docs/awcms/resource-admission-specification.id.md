🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](resource-admission-specification.md)

<!-- i18n-source-hash: sha256:f2e498edfc6ea210729a004be9cccd0c4e4b7568e4ba54f995802c03c10dc56a -->

# Admisi sumber daya berbasis identitas — spesifikasi dan jejak kontrak

- Version: 0.1.0
- Date: 2026-12-01
- Status: spesifikasi USULAN, sebelum Gerbang 9. Bukan ADR yang diterima, bukan fitur yang terimplementasi, bukan bukti produksi, tanpa persetujuan gerbang dan tanpa klaim kepatuhan.
- Related issue: #1541 (acceptance: jejak ancaman/kontrol/API/tes, rollout dan pemilik, koordinasi)
- Builds on: [`identity-aware-resource-admission-research.id.md`](identity-aware-resource-admission-research.id.md) (riset dan usulan ADR, merge di #1542). Dokumen itu memuat pernyataan masalah, alternatif, dan verifikasi rujukan; dokumen ini tidak mengulanginya. Dokumen ini mengubah usulan menjadi spesifikasi yang dapat ditelusuri.
- Evidence snapshot: `origin/main` pada `7ab74de9` (2026-12-01), hanya pembacaan statis. Tidak ada yang dijalankan terhadap deployment atau Redis nyata.
- Batas lingkup: tanpa bypass auth, tanpa ambang produksi, tanpa admisi dependensi, tanpa klaim benchmark. Setiap angka yang dikutip dari kode adalah default saat ini, bukan rekomendasi.

## 1. Baseline, diverifikasi terhadap kode

Setiap pernyataan di bawah diperiksa dengan membaca berkas yang dikutip pada snapshot. "Tidak dijalankan" berarti persis itu.

| #   | Pernyataan                                                                                                                                                                                                                                                                                                                                                                                           | Bukti                                                                                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | Satu limiter, jendela tetap, berkunci string bentukan pemanggil. Jalur dalam-proses menjangkarkan jendela pada hit pertama; jalur bersama (Redis) menaruh `floor(now / windowMs)` di kunci, jadi kedua jangkar berbeda.                                                                                                                                                                              | `src/lib/security/rate-limit.ts:172` (`checkRateLimit`), `:365` (`checkSharedRateLimit`)                                                                         |
| B2  | Redis terkonfigurasi tetapi gagal: limiter bersama mengizinkan (fail open), sengaja, dengan lockout per-identitas di PostgreSQL sebagai kontrol penyeimbang. Tanpa Redis: penghitungan dalam-proses.                                                                                                                                                                                                 | `src/lib/security/rate-limit.ts:1-45` (header), `:365-432`                                                                                                       |
| B3  | Jalur bersama mengeluarkan `INCR`, lalu `PEXPIRE` terpisah pada hit pertama yang kegagalannya ditelan; refund adalah `DECR` polos pada kunci jendela saat ini. Siklus hidup dan semantik refund adalah pokok #1540 (PR #1557, terbuka saat snapshot), bukan dokumen ini.                                                                                                                             | `src/lib/security/rate-limit.ts:393-415`, `:455-492`                                                                                                             |
| B4  | Map dalam-proses dibatasi (sapuan plus batas keras yang mengusir penghitung yang paling cepat kedaluwarsa), sehingga memori terbatas dengan harga melupakan penghitung hidup saat banjir.                                                                                                                                                                                                            | `src/lib/security/rate-limit.ts:65-150`                                                                                                                          |
| B5  | IP klien: `X-Forwarded-For` dibaca hanya bila `TRUSTED_PROXY_ENABLED=true`, dihitung dari kanan oleh `TRUSTED_PROXY_HOP_COUNT`; rantai yang lebih pendek jatuh ke alamat socket. Konfigurasi produksi wajib menyatakan `TRUSTED_PROXY_ENABLED` eksplisit. `resolveClientIp` tidak melakukan kanonikalisasi atau validasi format IP.                                                                  | `src/lib/security/rate-limit.ts:262-315`; `scripts/validate-env.ts:135-136,1844-1846`                                                                            |
| B6  | Jumlah instance efektif dibaca dari `APP_INSTANCE_COUNT` saja; kasus multi-instance tanpa Redis adalah error yang dicatat sekali per proses. Replika kali proses adalah pokok #1503 (PR #1567, terbuka saat snapshot) dan ADR-0172.                                                                                                                                                                  | `src/lib/security/rate-limit.ts:323-348`; ADR-0172                                                                                                               |
| B7  | Rute auth memakai satu helper berpasangan: bucket per-sumber (default 60 per 60 dtk, dicek lebih dulu) plus bucket per-tenant `ip:tenant:scope`. Nilai tenant adalah header mentah `x-awcms-tenant-id` dan dipilih penyerang; hanya bucket sumber yang tak dapat dipalsukan. Sembilan rute auth dipaku ke helper oleh sebuah tes.                                                                    | `src/lib/security/auth-rate-limit.ts:56-130`; `tests/auth-source-rate-limit.test.ts:146-190`                                                                     |
| B8  | Introspeksi sesi (`GET /api/v1/auth/session`): token kredensial mesin ditolak lebih dulu; lalu satu bucket `session-introspect:<ip>` (60 per 60 dtk) berjalan di `beforeTransaction`, sebelum token diverifikasi. 429 membawa `no-store` dan `Retry-After`. Tidak ada dimensi aktor atau tenant.                                                                                                     | `src/pages/api/v1/auth/session.ts:38,64-90`                                                                                                                      |
| B9  | Pencarian publik: satu bucket `site-search:query:<ip>`, sebelum origin diklasifikasi; 429 membawa `Retry-After` dan `Vary: Origin`; tidak ada header `no-store` di jalur ini.                                                                                                                                                                                                                        | `src/pages/api/v1/site-search/query.ts:80-110`                                                                                                                   |
| B10 | Polling worker: setelah batas body, bucket per-IP (600 per 60 dtk) berjalan lebih dulu; lalu bucket pada pasangan `(tenant_id, worker_id)` klaim-body (120 per 60 dtk) berjalan sebelum validasi kontrak dan sebelum verifikasi tanda tangan (`verifyWorkerEnvelope`). Berkas itu mendokumentasikan bucket pasangan-klaim dapat direset dengan merotasi `worker_id`; bucket IP adalah batas agregat. | `src/pages/api/v1/omes/worker/poll.ts:41-48,70-125,136-148`                                                                                                      |
| B11 | Kontrak publik wajib mendeklarasikan 429 (dan `Retry-After`) tepat di tempat handler mencapai helper limiter, dan `Idempotency-Key` di tempat ia dibaca; ditegakkan statis per handler. Itu gerbang kehadiran kontrak, bukan tes perilaku atas limit apa pun.                                                                                                                                        | `tests/openapi-rate-limit-and-idempotency-declared.test.ts`; isu #1385 (tertutup, pekerjaan kontrak)                                                             |
| B12 | Limiter dijangkau dari sekitar 60 berkas rute dan aplikasi; `refundSharedRateLimit` dipakai jalur webhook Telegram, Mailketing, dan WhatsApp (charge, lalu refund bila permintaan ditolak karena alasan lain).                                                                                                                                                                                       | `grep checkSharedRateLimit\|checkRateLimit\|checkAuthRateLimit src`; refund di `src/modules/telegram-engagement`, `src/modules/email`, dan rute webhook WhatsApp |
| B13 | Tes yang ada mencakup: penghitungan bersama lintas dua instance limiter, TTL diset pada hit pertama, Redis mati mengizinkan, aritmetika `X-Forwarded-For`, helper auth berpasangan, pengusiran bucket. Semuanya memakai klien Redis palsu, bukan Redis nyata; tidak ada tes permintaan paralel, tes idempotensi refund, maupun tes multi-proses.                                                     | `tests/shared-rate-limit.test.ts`, `tests/rate-limit-trusted-proxy.test.ts`, `tests/auth-source-rate-limit.test.ts`, `tests/rate-limit-bucket-eviction.test.ts`  |

Tidak diverifikasi pada snapshot ini (diasumsikan, perlu verifikasi sebelum desain apa pun diterima): topologi dan versi Redis tiap deployment, apakah ACL nyata mengizinkan setiap perintah yang dibutuhkan skrip atomik di masa depan, biaya terukur per rute untuk operasi mahal, dan apakah proxy yang di-deploy menambahkan atau menimpa `X-Forwarded-For`.

Teks isu menggambarkan introspeksi sesi sebagai berlingkup IP-sumber dan polling worker sebagai pemeriksaan IP plus pasangan tak-terverifikasi sebelum verifikasi tanda tangan. B8 dan B10 membenarkan keduanya sebagaimana tertulis; dokumen riset menandainya belum terverifikasi. Ini menutup celah untuk pernyataannya, bukan untuk perilakunya (tidak ada yang dijalankan).

## 2. Inventaris rute

Tahap: PRE = keputusan berjalan sebelum kredensial diverifikasi, POST = sesudahnya. Tabel ini minimum yang dibutuhkan untuk menelusuri skenario acceptance; tabel lengkap dihasilkan secara mekanis pada fase implementasi (bagian 8, P1), tidak pernah dengan tangan.

| Permukaan                                | Tahap | Dimensi saat ini                                                   | Identitas terverifikasi pada titik itu                      | Celah terhadap usulan                                                                           |
| ---------------------------------------- | ----- | ------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST /auth/login`, `register`, MFA, ... | PRE   | sumber (bersama), klaim tenant + sumber (helper berpasangan)       | tidak ada (tenant klaim, login identifier klaim)            | Lockout PostgreSQL adalah kontrol akun; tanpa bucket global, tanpa satuan biaya                 |
| `GET /auth/session` (introspeksi)        | PRE   | hanya sumber                                                       | belum ada (token dicek di dalam handler)                    | Token valid yang berotasi tak pernah mendapat bucket aktor; egress bersama berbagi 60 per menit |
| `GET /site-search/query`                 | PRE   | hanya sumber                                                       | tidak ada (anonim)                                          | Tanpa agregat tenant, tanpa satuan biaya untuk kueri mahal                                      |
| `POST /omes/worker/poll`                 | PRE   | sumber; pasangan `(tenant, worker)` klaim                          | tidak ada sampai `verifyWorkerEnvelope`                     | Bucket pasangan bukan otoritas; tanpa bucket worker atau tenant pasca-verifikasi                |
| Rute admin dan tenant terautentikasi     | POST  | tidak ada dari limiter ini (kontrol akses adalah ABAC, bukan laju) | sesi, konteks tenant, dan keputusan otorisasi terverifikasi | Tanpa kuota aktor, tenant, atau biaya. Di luar lingkup sampai matriks rute P1 ada               |

## 3. Dimensi bucket dan kunci kanonik

Dimensi bucket yang independen. Sebuah permintaan dibebankan ke setiap dimensi yang berlaku pada tahapnya; keputusan yang lebih ketat menang.

| Dimensi         | Tahap | Sumber tepercaya nilainya                                                     | Tujuan                                                               |
| --------------- | ----- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `network`       | PRE   | IP kanonik dari aturan proxy bagian 5.1; tidak pernah ID dari pemanggil       | batas volumetrik anonim, perlu tetapi tidak cukup                    |
| `global`        | PRE   | konstanta per policy                                                          | melindungi proses dan basis data dari beban agregat                  |
| `claim`         | PRE   | tenant klaim, worker klaim, target identifier; di-pseudonim HMAC dan dibatasi | hanya sinyal percobaan; tidak pernah otoritas dan tidak pernah kuota |
| `actor`         | POST  | principal terverifikasi dari konteks otorisasi, bukan string token            | keadilan per-pengguna; bertahan dari rotasi sesi                     |
| `tenant`        | POST  | tenant terverifikasi dari konteks otorisasi                                   | batas tetangga-berisik; agregat per-tenant                           |
| `operation`     | POST  | registry rute server, bukan field permintaan                                  | kapasitas dan satuan biaya per operasi                               |
| `cost`/`active` | POST  | satuan biaya policy, jumlah pekerjaan aktif                                   | pekerjaan mahal dan konkurensi, terpisah dari laju kedatangan        |

Aturan kunci (usulan): field berurutan tetap dan berawalan-panjang sehingga dua tuple berbeda tak dapat diserialisasi ke kunci yang sama; namespace per deployment dan versi policy; HMAC khusus-tujuan (berotasi, dengan tumpang-tindih) untuk setiap identifier personal atau rahasia; batas keras jumlah kunci berbeda per dimensi, dengan aturan pengusiran dinyatakan per policy; tanpa token mentah, OTP, email, atau IP di baris log maupun label metrik.

## 4. Kontrak policy (berversi; desain, bukan skema)

Kontrak di bawah adalah dokumentasi. Dokumen ini tidak memperkenalkan format berkas, loader, atau tabel.

| Field                         | Arti                                                                       | Aturan validasi (CI, bila diimplementasikan)                              |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `policyId`, `version`         | identifier stabil dan integer yang naik monoton                            | unik; badan yang berubah memerlukan versi baru                            |
| `owner`                       | peran bernama, bukan orang                                                 | harus terselesaikan ke entri register pemilik (bagian 8)                  |
| `operation`, `stage`          | id rute atau operasi; PRE atau POST                                        | setiap rute non-publik dipetakan ke tepat satu policy; tanpa policy yatim |
| `dimensions[]`                | himpunan bagian bagian 3 dengan nama resolver tepercaya                    | policy PRE tidak boleh memakai `actor`, `tenant`, atau `operation`        |
| `algorithm`                   | `fixed_window` (kontrak saat ini), `token_bucket`, atau `sliding_counter`  | hanya nilai dari daftar yang disetujui; default tetap `fixed_window`      |
| `capacity`, `window`/`refill` | integer positif; biaya per permintaan adalah integer positif               | ditolak bila nol, negatif, non-integral, atau tak terbatas                |
| `maxActive`, `leaseTtl`       | batas konkurensi dan umur lease                                            | wajib bila `cost` ada pada pekerjaan mahal                                |
| `store`                       | `process`, `redis`, atau `postgres`                                        | `postgres` wajib untuk anggaran uang atau AI berbayar yang keras          |
| `failureClass`                | `fail_open_advisory`, `fail_closed_dependency`, `local_emergency`          | dipilih eksplisit; tanpa default implisit untuk policy baru               |
| `overshootBound`              | maksimum biaya yang diterima di atas kapasitas per lingkup, dideklarasikan | dicatat; dibandingkan dengan overshoot terukur di tes                     |
| `exceptionExpiry`             | tanggal setelah mana pengecualian terdokumentasi berhenti berlaku          | pengecualian kedaluwarsa menggagalkan CI                                  |
| `telemetry`                   | himpunan label dibatasi pada policy, rute, outcome, kelas alasan           | label lain menggagalkan lint metrik                                       |

Kosakata keputusan: `ALLOW`, `THROTTLED`, `DEPENDENCY_UNAVAILABLE`.

| Keputusan                | HTTP                                                                           | Header                                                                 | Aturan coba-ulang untuk pemanggil                                                              |
| ------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `THROTTLED`              | 429 (RFC 6585)                                                                 | `Retry-After` dalam detik bulat; `Cache-Control: no-store`             | coba lagi setelah jeda dengan jitter; mutasi hanya dengan `Idempotency-Key` yang sama          |
| `DEPENDENCY_UNAVAILABLE` | 503, hanya bila otoritas yang diperlukan (mis. ledger anggaran) tidak tersedia | `Retry-After` bila batas diketahui; `Cache-Control: no-store`          | coba ulang terbatas dengan jitter; jangan pernah mengulang buta mutasi atau pengeluaran ambigu |
| `ALLOW`                  | status rute itu sendiri                                                        | tidak ada tambahan; field IETF `RateLimit` tetap opsional menunggu RFC | tidak berlaku                                                                                  |

Celah teramati terhadap kosakata ini: B9 tidak menyetel `no-store` pada 429 pencarian, dan 429 polling worker hanya menyetel `Retry-After` serta memakai body kontrak worker. Apakah diselaraskan adalah keputusan kontrak untuk fase implementasi (mengubah respons publik); dicatat di sini, tidak diputuskan.

## 5. Spesifikasi kontrol

### 5.1 Asal proxy dan IP kanonik

- Percayai `X-Forwarded-For` hanya di belakang origin yang terautentikasi dan terisolasi: deployment harus menunjukkan bahwa lalu lintas mencapai proses hanya lewat hop yang dideklarasikan. Aturan saat ini (B5) benar untuk kasus proxy yang menambahkan dan jatuh ke alamat socket pada rantai pendek.
- Tambahan usulan: kanonikalisasi nilai terpilih (parse sebagai IPv4 atau IPv6, tolak teks non-IP, normalkan representasi IPv6, perlakukan alamat IPv6 terpetakan-IPv4 sebagai bentuk IPv4-nya, dan terapkan satu panjang prefiks IPv6 yang dinyatakan agar satu pelanggan tak memegang bucket dalam jumlah besar); pada nilai cacat, jatuh ke alamat socket dan hitung kejadiannya. Saat ini entri cacat dipakai apa adanya sebagai kunci bucket (B5), dibatasi hanya oleh batas map (B4).
- Permintaan yang mencapai origin langsung saat `TRUSTED_PROXY_ENABLED=true` adalah kesalahan operator yang harus dideteksi, bukan ditoleransi; metode deteksi (header rahasia yang disetel proxy, pemeriksaan peer mutual-TLS, ACL jaringan) adalah keputusan pemilik (bagian 10).

### 5.2 Tahap pra-auth

Bucket sumber dan global plus sinyal `claim` terbatas. Lalu lintas token-tak-valid tetap dibatasi oleh `network` dan `global` dan menerima respons yang sama serta waktu yang sebanding dengan tenant atau akun yang tak dikenal (anti-enumerasi; lihat S02 dan S03). Tahap pra-auth tidak pernah membaca baris basis data untuk memutuskan, sehingga penyerang tak dapat menjadikan limiter itu sendiri langkah yang mahal.

### 5.3 Tahap pasca-auth

Bucket `actor`, `tenant`, `operation`, dan `cost`, dengan nilai diambil dari konteks otorisasi yang ada (chokepoint ADR-0063) dan tidak pernah dari header atau body. Limiter tidak memberi apa pun dan tak dapat memperluas akses: ia berjalan sesudah, bukan sebagai pengganti, keputusan ABAC dan di bawah FORCE RLS. Plafon sumber dipertahankan untuk aktor terverifikasi (kredensial valid tidak menghapus batas infrastruktur) tetapi disetel terpisah untuk jaringan egress bersama.

### 5.4 Atomisitas, overshoot, dan lease

- Keputusan per-bucket dan TTL-nya harus satu unit atomik. Batas overshoot untuk `fixed_window` adalah `L` per jendela plus paling banyak `L` di sekitar batas (burst `2L`); untuk `token_bucket` dengan burst `B`, isi ulang `r`, dan interval `t`, biaya yang diterima paling banyak `B + r*t` dengan asumsi state terserialisasi. Keduanya sifat algoritma; overshoot yang diukur dengan Redis nyata dan permintaan paralel adalah hasil tes yang wajib (S07), bukan klaim.
- Refund idempoten dalam jendela asal dan no-op bila kunci tak ada atau kedaluwarsa (`DECR` saat ini tidak demikian, B3; #1540 memiliki perbaikannya). Percobaan yang dibebankan saat penolakan dan reservasi yang dilepas saat gagal adalah penghitung berbeda dan tidak boleh berbagi satu.
- Operasi Redis lintas-slot tidak membawa atomisitas semua-kunci. Pilih satu: pembebanan berurutan konservatif atas kunci independen; ko-lokasi hash-tag untuk kunci satu keputusan setelah ditinjau; atau transaksi PostgreSQL untuk anggaran multi-lingkup yang keras. Tidak ada desain yang boleh mengasumsikan atomisitas lintas-slot.
- Lease konkurensi membawa TTL dan token fencing yang dicek otoritas eksekusi; lease basi tak dapat memulai pekerjaan baru. Timeout saat memegang lease berarti pekerjaan mungkin sudah berjalan.

### 5.5 Kelas kegagalan

| Kelas                    | Kapan                                                           | Perilaku                                                                                         | Batasan                                                                       |
| ------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `fail_open_advisory`     | limiter edge atau Redis yang kehilangannya ditutup kontrol lain | izinkan, keluarkan sinyal terdegradasi                                                           | kontrol penyeimbang harus dinamai dan diuji (B2 melakukannya untuk login)     |
| `local_emergency`        | autentikasi atau registrasi saat penyimpanan bersama gagal      | plafon dalam-proses terbatas, tidak pernah tak terbatas                                          | hanya setelah ditinjau pemilik; tidak boleh mengubah gangguan menjadi lockout |
| `fail_closed_dependency` | pengeluaran provider, pembayaran, AI berbayar, ekspor mahal     | 503 `DEPENDENCY_UNAVAILABLE`, tanpa pekerjaan berbayar baru, pekerjaan yang diketahui dipulihkan | otoritas tahan-lama adalah PostgreSQL, tidak pernah edge atau Redis           |

### 5.6 Anggaran ketat

Batas uang dan AI berbayar adalah kontrol bisnis, bukan rate limit: reservasi setiap anggaran induk dalam satu transaksi PostgreSQL sebelum dispatch, dengan kunci idempotensi unik; selesaikan (settle) biaya aktual; lepas hanya reservasi yang diketahui tak terpakai; hasil eksternal yang ambigu tetap `pending` atau `unknown` dan direkonsiliasi, tidak pernah dihitung nol. Token rate limit bukan saldo moneter. Semantik biaya-parsial (apa yang tetap terbebani saat langkah k dari n gagal) harus ditulis per operasi sebelum implementasi.

### 5.7 Perbandingan algoritma (hanya sifat)

| Algoritma        | State per bucket                   | Perilaku burst                        | Biaya jaminan eksak             | Posisi                                                     |
| ---------------- | ---------------------------------- | ------------------------------------- | ------------------------------- | ---------------------------------------------------------- |
| Jendela tetap    | satu penghitung dan TTL            | hingga `2L` di sekitar batas          | murah, eksak dalam satu jendela | pertahankan sebagai kontrak sampai migrasi yang disetujui  |
| Penghitung geser | dua penghitung                     | aproksimasi, lebih mulus              | aproksimasi menurut konstruksi  | kandidat bila pengukuran menunjukkan burst batas merugikan |
| Log geser        | satu entri per permintaan          | eksak                                 | memori O(n) per bucket          | tidak diusulkan untuk jalur panas                          |
| Token bucket     | token dan waktu isi-ulang terakhir | dibatasi `B`, laju jangka panjang `r` | perlu baca-ubah-tulis atomik    | kandidat untuk biaya berbobot; perlu tabel biaya terukur   |
| Lease konkurensi | hitungan aktif dan catatan lease   | bukan laju; membatasi kerja berjalan  | perlu TTL dan fencing           | wajib untuk operasi mahal, terpisah dari laju kedatangan   |

Tidak ada ambang adaptif yang diusulkan tanpa telemetri stabil dan tes beban lebih (dokumen riset bagian 2).

## 6. Jejak ancaman, kontrol, API, dan tes

ID sementara (usulan); baris `C` ada di dokumen riset. "Saat ini" adalah apa yang ada, dari bagian 1. Setiap tes yang diusulkan harus gagal saat kontrolnya dihapus (bukti mutasi adalah bagian dari acceptance tes, bukan tambahan).

| ID  | Skenario                             | Ancaman                                                                                                      | Kontrol (usulan)                                                                                                                                        | API / permukaan                                                                   | Tes verifikasi (usulan, sintetis)                                                                                                                                                | Saat ini                                                                                                                                       | Memetakan ke |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| S01 | NAT bersama atau egress BFF bersama  | Pengguna tak berkaitan berbagi satu bucket sumber, sehingga satu pengguna berat men-throttle sisanya         | Tahap POST menambah kuota `actor` independen dan plafon agregat; plafon sumber tetap tetapi disetel untuk egress bersama                                | 429 pada introspeksi, pencarian, rute terautentikasi; OpenAPI 429 + `Retry-After` | N aktor sintetis di belakang satu sumber: tak ada yang di-throttle di bawah kuotanya sampai kapasitas agregat sebenarnya; satu aktor berat tidak menolak sisanya                 | B8, B9: hanya sumber, jadi penolakan kolateral egress bersama ada menurut konstruksi (tidak dijalankan)                                        | C01          |
| S02 | Sesi berotasi                        | Banyak token dari satu pengguna mengalahkan kunci per-token; token tak valid menghabiskan anggaran sumber    | Kunci bucket aktor pada principal terverifikasi, bukan string token; token tak valid dibebankan hanya ke `network`/`global`, 401 seragam                | `GET /auth/session` dan setiap rute terautentikasi                                | Satu principal merotasi K sesi tetap di bawah satu kuota aktor; K token tak valid tidak membuat K kunci (asersi kardinalitas) dan memberi respons identik                        | B8: hanya PRE; token valid dan tak valid berbagi bucket sumber, tanpa kunci per-token (tanpa bypass rotasi token, tetapi tanpa keadilan aktor) | C01          |
| S03 | Tenant atau worker tak terverifikasi | ID tenant atau worker klaim pilihan pemanggil memilih bucketnya sendiri                                      | Nilai klaim hanya sinyal `claim` (HMAC, terbatas); bucket tak dapat dipalsukan adalah `network`/`global`; bucket terverifikasi hanya setelah verifikasi | `POST /auth/login`, `register`, `POST /omes/worker/poll`, `enroll`                | UUID tenant atau `worker_id` acak per permintaan: total kerja yang diterima tetap di batas sumber; tenant yang tak ada dan yang nyata menjawab identik dalam body dan waktu      | B7, B10: bucket sumber adalah batas nyata (terdokumentasi di kode); bucket pasangan dapat direset; hanya B7 yang punya tes untuk ini           | C02          |
| S04 | Header proxy palsu                   | `X-Forwarded-For` palsu atau akses langsung ke origin memilih bucket                                         | Bagian 5.1: hop tepercaya, IP kanonik, nilai cacat jatuh ke alamat socket dan dihitung; isolasi origin                                                  | setiap rute PRE                                                                   | Header palsu, entri ekstra, teks cacat, varian IPv6, langsung-ke-origin dengan `TRUSTED_PROXY_ENABLED=true`: bucket tak pernah dipilih penyerang                                 | B5: aritmetika kanan-ke-kiri diuji; tanpa kanonikalisasi dan tanpa tes nilai cacat                                                             | C02          |
| S05 | Agregat per-tenant                   | Banyak aktor valid satu tenant menghabiskan kapasitas bersama (tetangga berisik)                             | Bucket `tenant` dan `operation` plus plafon `global`; keadilan per-tenant diukur ternormalisasi-permintaan                                              | rute terautentikasi, pencarian, ekspor                                            | Beban multi-tenant: tenant di atas kuota di-throttle sementara yang lain pada kuotanya tak terpengaruh; plafon global bertahan                                                   | tidak ada: limiter ini tak punya kuota tenant (ABAC tidak membatasi laju)                                                                      | C05          |
| S06 | Kegagalan Redis                      | Gangguan menonaktifkan limit atau mengunci semua pengguna                                                    | `failureClass` per-policy (5.5); kontrol penyeimbang bernama; sinyal terdegradasi; tanpa asumsi atomisitas lintas-slot                                  | login (terbuka, lockout DB), kerja mahal (tertutup, 503), anggaran (PostgreSQL)   | Suntik timeout sebelum dan sesudah perintah, failover, Redis lambat, pemulihan: tiap policy mengambil cabang yang dideklarasikan; 503 dan 429 dapat dibedakan                    | B2: fail open di mana-mana; diuji unit hanya dengan klien palsu, jadi kasus sebelum/sesudah eksekusi dan failover nyata tak teruji             | C06          |
| S07 | Konkurensi dan balapan penghitung    | Permintaan paralel overshoot; refund menciptakan kredit; balapan kedaluwarsa meninggalkan kunci tak terbatas | Keputusan atomik plus TTL; refund idempoten; lease dengan fencing; batas overshoot dideklarasikan dan diukur                                            | setiap rute berlimit; jalur refund (Telegram, Mailketing, WhatsApp)               | Redis nyata: M permintaan paralel pada kapasitas C menerima paling banyak batas yang dideklarasikan; refund dua kali adalah satu kredit; kunci absen tetap absen; TTL selalu ada | B3, B12, B13: `INCR`/`PEXPIRE` terpisah dan `DECR` polos (pembacaan statis; reproduksi dimiliki #1540); tanpa tes paralel                      | C03          |

Kontrol lintas-skenario: penolakan seragam (jawaban "tidak ada", "bukan milikmu", dan "tidak boleh" harus tak dapat dibedakan lewat body, header, dan waktu, termasuk urutan validasi dan replay `Idempotency-Key`), dan tanpa baris log, baris audit, atau label metrik baru per permintaan yang di-throttle.

## 7. Rencana tes (usulan; tidak ada yang sudah ada)

| Lapisan                | Tes                                                                                                                          | Dapat membuktikan                                                    | Tidak dapat membuktikan                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------- |
| Unit (murni)           | tabrakan serialisasi kunci, IP kanonik, aritmetika algoritma, validasi policy                                                | logika dan batas                                                     | perilaku Redis, waktu nyata                                    |
| Gerbang statis         | setiap rute non-publik dipetakan ke satu policy; tak ada nilai header atau body mentah mencapai kunci bucket; label dibatasi | cakupan dan bentuk (gaya sama dengan B11)                            | bahwa limit benar-benar mengikat saat runtime                  |
| Integrasi, Redis nyata | admisi paralel, keberadaan TTL, idempotensi refund, injeksi kegagalan, failover                                              | S06 dan S07 dengan konkurensi nyata                                  | topologi produksi, perilaku layanan terkelola                  |
| Integrasi, PostgreSQL  | reserve, settle, reconcile, pengiriman ganda, crash dan restart, hasil provider tak diketahui                                | invarian ledger di bawah konkurensi                                  | perilaku penagihan provider                                    |
| Multi-proses           | 1 dan 2 proses terawasi berbagi satu keputusan policy                                                                        | bahwa jumlah proses tidak melipatgandakan limit (dengan #1503/#1508) | perilaku multi-host                                            |
| Beban sintetis         | bentuk S01 dan S05: egress bersama, multi-tenant, burst sah, beban abusif, seed tetap                                        | positif palsu, keadilan, overshoot, p50/p95/p99, jumlah ditolak      | bentuk lalu lintas produksi; tak ada angka yang menjadi ambang |
| Bukti mutasi           | untuk tiap kontrol: hapus atau longgarkan, tes bernama harus gagal, pulihkan                                                 | bahwa tes membatasi kontrol                                          | kelengkapan himpunan skenario                                  |

Pelaporan mengikuti dokumen riset bagian 5 (perangkat keras, seed, SHA, versi policy, pengulangan, distribusi, ketidakpastian). Toleransi disepakati dengan pemilik sebelum mengukur; tidak ada di sini yang menetapkan ambang.

## 8. Rollout, rollback, dan kepemilikan (usulan)

Fase. Masing-masing memerlukan yang sebelumnya telah ditinjau; tak satu pun dimulai sebelum Gerbang 9.

1. **Inventaris (P1).** Hasilkan matriks rute-ke-policy, daftar call site, dan daftar call site refund dari kode pada HEAD saat itu. Keluarannya artefak yang ditinjau, bukan perubahan perilaku.
2. **Kontrak (P2).** Validasi policy di CI dengan perilaku saat ini diekspresikan sebagai policy (tanpa mengubah limit apa pun). Tambahkan deklarasi OpenAPI 429 dan `no-store` yang kurang hanya di tempat respons sudah berperilaku demikian.
3. **Bayangan (P3).** Evaluasi tiap dimensi baru dalam mode `shadow`: hitung keputusan, catat di telemetri terbatas, tegakkan tidak ada. Proteksi yang ada tidak pernah dinonaktifkan selama bayangan. Keluar saat pemilik menerima laporan positif-palsu dan keadilan terukur.
4. **Canary enforce (P4).** Tegakkan satu policy untuk satu deployment atau satu kelompok tenant, dengan pemicu rollback ditulis sebelum mulai (anggaran penolakan-sah yang disepakati dengan pemilik; tidak ditetapkan di sini).
5. **Enforce umum (P5).** Per policy, setelah tinjauan dan pemeriksaan repo saat itu; Gerbang 15 dan persetujuan sebelum produksi.

Rollback: kembalikan versi policy ke versi yang disetujui sebelumnya; kuras kunci lewat TTL, dengan jendela kompatibilitas dinyatakan di policy; jangan melemahkan autentikasi, jangan mengedit migrasi terapan, jangan mem-bypass ABAC atau RLS untuk meringankan beban. Policy `fail_closed_dependency` punya override manual terdokumentasi yang dimiliki peran pemilik, diaudit dan berkedaluwarsa.

Kepemilikan (peran usulan, perlu dikonfirmasi):

| Perkara                                       | Peran pemilik                                           |
| --------------------------------------------- | ------------------------------------------------------- |
| Kontrak dan registry policy                   | maintainer keamanan/platform                            |
| Ambang per-rute dan satuan biaya              | maintainer modul pemilik, disetujui maintainer platform |
| Topologi proxy dan isolasi origin             | pemilik operasi                                         |
| Anggaran uang dan AI berbayar                 | pemilik modul keuangan bersama pemilik keamanan         |
| Telemetri, retensi, tinjauan privasi (UU PDP) | pemilik privasi/pelindungan data                        |

## 9. Koordinasi dengan pekerjaan terbuka

Status berasal dari pembacaan pada snapshot (tidak ada yang diubah) dan bergerak; orchestrator, bukan dokumen ini, yang melacaknya.

| Butir                          | Status pada snapshot                                                                                                             | Hubungan dengan spesifikasi ini                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1503 / PR #1567               | terbuka; jumlah instance efektif menjadi replika kali `APP_PROCESS_COUNT`, di atas 1 mensyaratkan Redis                          | Memasok perbaikan B6. Spesifikasi ini mengasumsikannya dan tidak menambah apa pun; tes multi-proses S07 memakai ulang konfigurasinya                     |
| #1508 / PR #1576               | terbuka, parsial; tes koherensi dua-proses pada proses fork nyata                                                                | Memberi bentuk harness untuk baris multi-proses bagian 7; dokumen ini menambah asersi khusus-limiter                                                     |
| #1540 / PR #1557               | terbuka; umur penghitung dan refund tak-mencetak-kredit, direproduksi terhadap Redis nyata menurut deskripsinya                  | Memiliki B3 dan separuh refund S07. Ketergantungan, bukan duplikat: internal penghitung tidak dispesifikasikan dua kali                                  |
| #1385                          | tertutup; deklarasi kontrak (429, `Retry-After`, `Idempotency-Key`) ditegakkan statis                                            | B11. Setiap perubahan kontrak 429 atau 503 baru melewati gerbang yang sama                                                                               |
| #447, #483                     | tertutup; kunci tenant pilihan-penyerang ditutup di kode oleh helper berpasangan (B7); #483 adalah penghitung lockout tak-atomik | Lockout PostgreSQL adalah kontrol penyeimbang yang diandalkan B2; apakah perbaikan #483 bertahan di bawah beban paralel tidak diverifikasi ulang di sini |
| #1577, #1578 (PR #1579, #1581) | terbuka; rahasia per-proses yang penting saat instance efektif lebih dari 1 (rahasia hash IP, rahasia timing)                    | Satu keluarga dengan gerbang ADR-0172; setiap kunci bucket pseudonim (bagian 3) memerlukan rahasianya dibagi lintas proses                               |
| ADR-0066, ADR-0172, ADR-0063   | diterima                                                                                                                         | Membatasi pekerjaan ini: limiter bersama, gerbang jumlah proses, chokepoint otorisasi. Tidak ada keputusan di sini yang mengubahnya                      |

## 10. Keputusan yang diminta dari pemilik

1. Apakah `actor` plus `tenant` inkremen pertama yang tepat setelah Gerbang 9, atau isu atomik pertama hanya aturan IP kanonik (5.1) dan gerbang registry policy (P1, P2)?
2. Bagaimana isolasi origin dibuktikan saat `TRUSTED_PROXY_ENABLED=true` (header rahasia bersama, mutual TLS, ACL jaringan)?
3. Operasi mana yang `fail_closed_dependency` (pengeluaran, ekspor) dan mana yang tetap `fail_open_advisory`; konfirmasi bahwa login mempertahankan sikap saat ini yang disokong lockout PostgreSQL.
4. Prefiks agregasi IPv6 dan batas kardinalitas per dimensi (keputusan privasi dan kapasitas; tidak ada angka diusulkan di sini).
5. Peran pemilik di bagian 8, dan siapa yang menyetujui ambang per-rute dan kriteria keluar rollout.
6. Apakah respons 429 pencarian dan polling worker perlu diselaraskan dengan kosakata bagian 4 (`no-store`), mengingat itu mengubah respons publik.

## 11. Apa yang bukan dokumen ini

Dokumen ini tidak menambah kode, skema, dependensi, endpoint, ambang, atau konfigurasi. Ia tidak mengklaim skenario apa pun saat ini dapat dieksploitasi: baris bertanda "(tidak dijalankan)" adalah pembacaan statis. Ia tidak mengklaim kepatuhan terhadap standar atau regulasi apa pun. Ia tidak menyetujui gerbang. Pekerjaan lanjutan berupa isu atomik yang dibuka hanya setelah Gerbang 9, dengan seluruh pemeriksaan repo, tinjauan keamanan untuk permukaan `auth`/`access`/`sync`, dokumentasi Inggris dan Indonesia, dan changeset bila perilaku berubah.

## Changelog

### 2026-12-01 - v0.1.0

- Spesifikasi untuk #1541: baseline terverifikasi dengan berkas dan baris, inventaris rute, dimensi bucket dan aturan kunci, kontrak policy dan pemetaan keputusan, kelas kegagalan, jejak skenario S01 sampai S07 dengan rencana tes, rollout bertahap dan rollback, peran pemilik, tabel koordinasi, keputusan pemilik.
