🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0174-social-token-ingress-runs-as-its-own-database-role-derives-one-least-privilege-token-per-page-and-discards-the-user-token.md)

<!-- i18n-source-hash: sha256:62c7293f8b3e21c7af68da8d82873ba8249e36115a0889d2154491790e3332ea -->

# ADR-0174 — Token ingress sosial berjalan sebagai role database sendiri, menurunkan satu token berhak-akses-minimum per Page, dan membuang token pengguna

- **Status:** Diterima (Accepted, 2026-12-01). Hanya dokumen: keputusan pemilik tercatat di bagian "Keputusan pemilik" di bawah. Flag konektor tetap MATI sampai slice implementasi lulus review keamanan independen yang diwajibkan `AGENTS.md` untuk kode penanganan secret.
- **Tanggal:** 2026-12-01
- **Pengambil keputusan:** ahliweb (pemilik). Diputuskan 2026-12-01.
- **Menyelesaikan:** Issue [#1473](https://github.com/ahliweb/awcms/issues/1473) (temuan M3 review jalur kredensial #1145, 23 November 2026). Issue menyebut empat hal untuk diputuskan; bagian 1 sampai 4 di bawah menjawabnya berurutan.
- **Memblokir:** konektor yang keluar dari flag: #1146, #1147, #1157, #1151, #1149, #1148.
- **Memperluas:** [ADR-0157](0157-social-publishing-is-an-account-scoped-publication-intent-and-per-account-job-module.id.md) bagian 6 (jalur kredensial dispatcher dan role terpisah `awcms_social_dispatch`), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) I10 dan bagian 5 (I/O provider di luar transaksi; secret lewat referensi).
- **Terkait:** [ADR-0162](0162-email-senders-verify-is-scheduled-hourly-as-a-named-app-role-exception.id.md) (pengecualian job `awcms_app` bernama, yang tidak dipakai ulang oleh ADR ini), [ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.id.md) (klaim id akun lewat verifikasi), [`provider-outcome-contract.id.md`](../awcms/provider-outcome-contract.id.md) (kelas outcome, Issue #1410), [`provider-outage-runbook.id.md`](../awcms/provider-outage-runbook.id.md), [`src/modules/channel-accounts/README.id.md`](../../src/modules/channel-accounts/README.id.md), `sql/358`, `sql/373`, `sql/427`.

**Hanya dokumen.** Tidak ada kode, migrasi, OpenAPI, AsyncAPI, atau dependensi yang ditulis di sini. Pernyataan tentang perilaku token provider berasal dari pengetahuan umum atas API tersebut dan ditandai **perlu verifikasi**; belum dikonfirmasi ke dokumentasi provider terkini dan wajib sebelum slice mana pun bersandar padanya.

## Konteks

Sisi **konsumen** kredensial sudah ada dan diperkeras. Sisi **produsen** belum.

1. **Tidak ada yang memasukkan token provider ke vault.** `ChannelOAuthAdapter` (`channel-accounts/application/oauth-adapter-registry.ts`) adalah registry tanpa adapter terdaftar, sehingga `POST connections/oauth/start` menjawab `422 PROVIDER_ADAPTER_UNAVAILABLE`. Callback sudah meninggalkan hand-off tahan lama (koneksi `pending` yang memegang kode otorisasi dan verifier PKCE sebagai ciphertext), dan `activateConnectionGrant`, `acquireRefreshLease`, `completeRefresh`, `failRefresh` (`connection-directory.ts`) sudah ditulis dan diuji, tetapi tidak punya pemanggil produksi. `omnichannel-foundation.md` menyerahkannya ke "job konektor pertama".
2. **Dispatcher tidak bisa menjadi pemanggil itu, sesuai desain.** `awcms_social_dispatch` (`sql/358`) hanya membaca satu hal: `provider_access_token` akun sosial yang hidup dan berhak publish, lewat policy baris RESTRICTIVE. Ia tidak punya INSERT, UPDATE, maupun akses baca kode, verifier, atau refresh token. Itulah sifat yang dibayar oleh temuan audit H1. `awcms_worker` juga tidak cocok: `whatsapp:dispatch` memakainya bersama dan berbagi key ring.
3. **Vault menyimpan satu `access_secret_id` per koneksi**, dan `referenceFor` (`channel-sender-credential-adapter.ts`) me-resolve akun oauth2 hanya lewat `account.connection_id` ke `connection.access_secret_id`; `account.secret_id` diabaikan. Policy baris `sql/358` berkunci pada `connection_id` milik akun itu sendiri dan menolak kredensial pinjaman dari induk (L10).
4. **Facebook Page butuh token Page.** Persetujuan OAuth oleh seseorang menghasilkan token **pengguna**. Bila job pertukaran menyimpannya, dispatcher memegang kredensial yang lebih lebar dari kebutuhan publish: setiap Page yang diadministrasi orang itu, ditambah izin tingkat pengguna. Instagram, Threads, TikTok, YouTube, dan LinkedIn memberi izin ke satu profil atau kanal, sehingga perbedaan pengguna-versus-Page hanya milik Facebook, tetapi pertanyaan principal dan refresh berlaku untuk keenamnya.
5. **Masa berlaku token berbeda dan dispatcher menolak token kedaluwarsa** (`CONNECTION_EXPIRED`, "tunggu refresh konektor"). Tanpa job refresh, setiap koneksi berhenti publish saat tokennya kedaluwarsa.

Akibat membiarkannya terbuka bukan hanya fitur yang hilang. Siapa pun yang menulis job pertukaran pertama akan memilih role, dan jalan termudah adalah `awcms_app` (pengecualian ADR-0162) atau `awcms_social_dispatch` yang dilebarkan. Keduanya menaruh wewenang menerbitkan dan wewenang mendekripsi dalam satu principal, bentuk yang ditolak audit.

## Keputusan

Rekomendasi. Lihat "Pertanyaan terbuka" untuk pilihan pemilik dan alternatifnya.

### 1. Principal: role ketiga yang khusus beserta job-nya sendiri

Buat **role NOLOGIN baru `awcms_social_token`** (nama sementara) dengan URL login sendiri (`SOCIAL_TOKEN_DATABASE_URL`) dan dua job terjadwal yang hanya berjalan sebagai role itu:

- `social-publishing:token-exchange`: menyelesaikan koneksi `pending` (menukar kode, menurunkan token akhir, mengaktifkan).
- `social-publishing:token-refresh`: menjaga koneksi hidup tetap mendahului kedaluwarsa.

Keduanya skrip terpisah agar jalur pertukaran dapat berjalan dengan cron satu menit dan jalur refresh lebih lambat, dan agar kegagalan satu tidak menghentikan yang lain. Keduanya berbagi role.

Sifat normatif, masing-masing dengan tes merah yang wajib (tes yang gagal bila kontrolnya dirusak, pelajaran 11 daftar audit):

- **Pemisahan wewenang.** `awcms_social_dispatch` tetap hanya-baca dan tidak dapat membaca refresh token, kode, atau verifier; `awcms_social_token` tidak pernah membaca `access_secret` yang terikat pada akun hidup untuk publish, melebihi yang dibutuhkan refresh (di bawah). Kedua role tidak pernah diberi hak satu sama lain, dan `security:readiness` mem-pin keduanya dengan ekspresi policy kanonik persis (`normalizePolicyExpression`) ditambah probe perilaku dalam transaksi ber-rollback. Pin substring ditolak.
- **Kelas job.** Kedua job adalah "job role-khusus" di `scripts/jobs-env-allowlist.ts` (pola `social-publishing:dispatch` dan `telegram-engagement:dispatch`): runner menahan `DATABASE_URL`, `WORKER_DATABASE_URL`, dan `SETUP_DATABASE_URL`, job memeriksa `current_user` saat start dan menolak bila bukan, dan key ring tidak bertemu login yang dapat membaca secret WhatsApp, Mailketing, atau Telegram.
- **Grant sempit, dengan batas nilai, bukan hanya batas kolom.** SELECT: hanya kolom yang dibaca kedua job, lewat policy RESTRICTIVE yang mengizinkan (a) koneksi `pending` dari enam provider sosial dengan hand-off, (b) secret kode dan verifier milik tepat koneksi itu, (c) secret refresh dan akses milik koneksi `active` atau `expired` dari keenam provider. INSERT pada `awcms_channel_secrets`: hanya purpose `provider_access_token` dan `provider_refresh_token`, ditegakkan `WITH CHECK` (role tidak dapat menulis webhook signing secret atau API token). UPDATE pada `awcms_channel_provider_connections`: hanya kolom penunjuk token dan siklus hidup, dengan trigger yang hanya mengizinkan transisi sah (`pending` ke `active` atau `failed`; `active` ke `expired`, `failed`, atau kembali `active`) dan menolak menyentuh `tenant_id`, `provider`, `business_scope_*`, atau `connected_by`. DELETE pada secret: hanya baris yang sudah dapat dilihatnya dan hanya dua purpose token. Role tidak boleh memperluas pandangannya sendiri lewat UPDATE (pelajaran 2 dan 5 daftar audit): `WITH CHECK` mencerminkan `USING`.
- **Ber-scope tenant, satu tenant dalam satu waktu.** Job menyetel GUC tenant per koneksi yang diklaim di dalam transaksi pendek, tidak memegang transaksi melewati I/O provider (ADR-0148 I10), dan kegagalan satu koneksi atau tenant tidak pernah menghentikan yang lain (pelajaran 7).
- **Tanpa wewenang ambient.** Role tidak dapat menjalankan aksi operator (tanpa `accounts.*`), tidak dapat membaca daftar akun melebihi kolom yang dibutuhkan, dan tidak dapat publish.

**Pakai ulang, bukan implementasi kedua.** Fungsi state machine di `connection-directory.ts` tetap satu implementasi; job mengoper `tx`-nya sendiri dan grant, trigger, serta policy yang menentukan statement mana yang mungkin. UPDATE tulisan tangan kedua di job adalah temuan review.

**Risiko sisa, dinyatakan, tidak dihilangkan.** Job `social-publishing:token-*` yang dikompromikan dan menyetel setting tenant dapat membaca token **refresh** (lebih awet dari token akses) keenam provider untuk setiap tenant, dan dapat menulis token pilihannya. Menulis token penyerang hanya membuat token itu dapat publish ke Page penyerang sendiri (akun mengikat `external_id` dan dispatcher memposting ke sana), tetapi ia dapat menurunkan koneksi tenant. Mitigasi: job memegang key ring dan app secret dan tak ada yang lain; tak ada di aplikasi web yang memegangnya; alur Page Facebook (bagian 2) **tidak membuat refresh token sama sekali**, sehingga untuk provider terbesar role tidak memegang apa pun yang tahan lama; dan allow-list provider per run job (`SOCIAL_TOKEN_PROVIDERS`) memungkinkan operator menjalankan refresh untuk satu keluarga provider tanpa yang lain.

### 2. Token Page: turunkan satu per Page, buang token pengguna, satu koneksi per Page

Untuk Facebook, job pertukaran:

1. menukar kode dengan token pengguna berumur pendek, lalu (perlu verifikasi) dengan token pengguna berumur panjang;
2. mendaftar Page yang diizinkan orang itu (`/me/accounts`; dengan persetujuan granular orang itu memilih Page di dialog provider, sehingga daftarnya sudah pilihan tenant, perlu verifikasi);
3. untuk tiap Page, memperoleh **token Page** (token Page yang diturunkan dari token pengguna berumur panjang didokumentasikan tidak kedaluwarsa, perlu verifikasi) dan menyimpannya sebagai `provider_access_token` Page itu;
4. **membuang token pengguna pada langkah yang sama**: hanya di memori dan tidak pernah ditulis. Tidak ada ciphertext token pengguna yang disimpan, bahkan sementara.

**Satu koneksi per Page**, bukan satu koneksi dengan banyak Page. Ini menjaga model yang ada (satu `access_secret_id` per koneksi, `connection_id` milik akun, policy `sql/358` tidak berubah) dan memberi hak akses minimum per Page: mencabut atau kehilangan satu Page hanya memengaruhi koneksinya. Biayanya, satu persetujuan yang diberikan orang itu menjadi N baris koneksi. Baris `pending` yang dibuat callback ditutup (kode dan verifier-nya dihapus oleh `eraseHandoffSecrets` seperti sekarang) setelah Page diturunkan, atau ditandai `failed` dengan alasan berkode.

Akibat yang butuh slice skema (S1, tidak dirancang di sini): koneksi butuh id subjek eksternal (id Page) agar operator dapat mendaftarkan akun yang cocok, dan koneksi yang tidak diklaim akun mana pun dalam jendela terbatas (usulan: 24 jam) dicabut dan ciphertext-nya dihapus keras oleh sapuan terbatas, sehingga token Page tak terklaim tidak menumpuk. Pendaftaran memverifikasi id Page dengan token yang diterbitkan untuknya ([ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.id.md): konektor yang dapat membuktikan id boleh mengklaimnya lewat verifikasi), yang juga menghilangkan keharusan memercayai id yang diketik operator.

Kelima provider lain tetap satu persetujuan, satu koneksi, satu pasang token; pertukaran menyimpan token akses dan, bila diterbitkan, token refresh. Instagram dan Threads (model token berumur panjang) serta TikTok, YouTube, dan LinkedIn (model refresh token) dirinci per provider di issue konektor masing-masing; ADR ini hanya menetapkan aturan yang harus dipatuhi semuanya.

**Kegagalan pertukaran.** Kode otorisasi sekali pakai dan berumur pendek (perlu verifikasi). Timeout setelah permintaan keluar adalah outcome **tidak diketahui** (`provider-outcome-contract.id.md`): kode mungkin sudah terpakai. Job tidak pernah mengulang pertukaran dengan kode yang sama; ia menandai koneksi `failed` dengan alasan berkode dan tenant mengotorisasi ulang. Teks error dibersihkan sebelum mencapai baris mana pun (respons provider dapat membawa token).

### 3. App secret: hanya job, dimiliki platform secara bawaan, dapat dirotasi tanpa celah

- **Client secret** OAuth (`SOCIAL_META_APP_SECRET`, satu per keluarga provider, nama sementara) adalah nilai environment **hanya** kedua job token. Aplikasi web memegang app id publik (ia membangun URL otorisasi) dan tidak pernah secret-nya. Job `awcms_social_dispatch` memegang key ring dan bukan app secret. `config:validate` menolak deployment yang environment proses web atau job dispatch-nya memuatnya (memperluas pemeriksaan pemisahan ring yang ada).
- K11 S4 B: app publishing adalah app Meta yang **terpisah** dari app WhatsApp Cloud, sehingga kebocoran satu tidak dapat menandatangani panggilan yang lain.
- Bawaannya app **milik platform** (satu app, satu secret, satu app review). App milik tenant ("bawa app sendiri") tidak diterima di sini; lihat Q4.
- **Runbook rotasi** (menjadi dokumen di slice konektor): tambahkan `..._SECRET_NEXT`, deploy, ganti app secret di provider (perlu verifikasi apakah provider mendukung dua secret aktif; bila tidak, rotasi adalah jendela pemeliharaan singkat di mana percobaan pertukaran gagal-tertutup dan pengguna mengulang), hapus nilai lama, jalankan `social-publishing:token-refresh` sekali, pastikan tak ada koneksi `failed` karena autentikasi klien. Rotasi tidak membatalkan token tersimpan (perlu verifikasi). Runbook juga menyatakan apa yang dilakukan saat dugaan bocor: reset di provider dulu, lalu rotasi, lalu paksa otorisasi ulang setiap koneksi provider itu (cabut grant, hapus keras ciphertext).
- **Risiko `appsecret_proof` (Q6).** Bila app provider dikonfigurasi mewajibkan bukti yang ditandatangani app secret pada setiap panggilan API, **dispatcher** akan butuh secret itu, yang merusak poin di atas. Rekomendasinya mematikan setelan itu untuk app publishing dan tidak mengirim dispatcher yang butuh secret; ini perlu verifikasi dan jawaban pemilik sebelum #1146.

### 4. Refresh: sapuan berlease, terbatas, tanpa kelaparan, dengan pertukaran atomik

- **Pemilihan.** `token-refresh` memilih koneksi yang tokennya kedaluwarsa dalam jendela refresh, diurutkan `expires_at` menaik sehingga yang paling dekat kedaluwarsa lebih dulu dan tak ada yang kelaparan di atas batas batch (pelajaran 13), disaring di SQL hanya pada baris yang akan diproses, dengan `LIMIT` dan tes di atas batas. Jendela adalah usulan yang butuh baseline terukur: token berumur panjang (sekitar 60 hari, perlu verifikasi) di-refresh saat tersisa 14 hari, diulang tiap jam dengan back-off eksponensial yang ada, dengan peringatan terlihat pada 7 hari; token berumur pendek (sekitar 1 jam untuk keluarga Google, sekitar 24 jam untuk TikTok, perlu verifikasi) di-refresh saat separuh umur lewat, yang butuh kadens beberapa menit. Kadens cron mengikuti provider berumur terpendek yang aktif, sehingga deployment yang hanya mengaktifkan provider berumur panjang menjalankan sapuan harian.
- **Lease.** `acquireRefreshLease` (compare-and-set, satu pemenang dari N pesaing) diambil sebelum panggilan provider apa pun. Proses yang crash meninggalkan lease yang kedaluwarsa sendiri (`REFRESH_LEASE_SECONDS`).
- **Panggilan provider di luar transaksi mana pun**, `ssrfSafeFetch` ke host yang dipatok per provider, tanpa redirect, timeout terbatas, circuit breaker per provider (`getProviderCircuitBreaker`, metrik Issue #1412).
- **Pertukaran atomik.** Dalam satu transaksi pendek: sisipkan secret akses baru (dan, bila provider merotasinya, refresh), arahkan koneksi ke sana di bawah versi lease (`completeRefresh` hanya menerima versi pemegang), hapus ciphertext lama. Refresh token yang dirotasi provider ditulis sebelum yang lama dihapus, sehingga crash tidak pernah meninggalkan koneksi tanpa refresh token valid di sisi kita.
- **Outcome tidak diketahui pada refresh yang merotasi.** Bila provider mungkin sudah merotasi refresh token dan respons hilang, token lama mungkin sudah mati. Job mencoba ulang **sekali** dengan token yang sama (aman bila provider tidak merotasi) dan selain itu menurunkan koneksi ke `needs_reauth` dan akunnya ke `degraded`; ia tidak pernah berputar pada kredensial yang mungkin mati. `failRefresh` sudah mengkedaluwarsakan grant pada kegagalan permanen.
- **Token Page Facebook tidak punya refresh.** Ia diturunkan ulang hanya lewat otorisasi ulang. Jawaban `401` atau "token tidak valid" dari panggilan publish dispatcher sudah dipetakan ke `needs_reauth`; tidak ada yang mengulanginya di sini.
- **Observabilitas.** Metrik mengikuti aturan kardinalitas rendah yang ada (keluarga provider, outcome; tidak pernah id tenant atau akun): koneksi per ember hari-menuju-kedaluwarsa, outcome refresh, outcome pertukaran, perebutan lease. Baris audit `info` untuk aktivasi dan `warning` untuk kegagalan refresh dan otorisasi ulang paksa, tanpa secret, kode, atau token di field mana pun. Jawaban seragam untuk "koneksi tidak ada", "bukan milikmu", dan "tidak boleh" pada pembacaan status yang terlihat operator (pelajaran 14).
- **Permukaan operator.** Status hanya-baca di `/admin/channel-accounts` (hari menuju kedaluwarsa, kode outcome refresh terakhir, aksi Reconnect yang sudah ada sebagai `oauth/start`). Layar itu slice tersendiri, dengan entri `navigation`-nya dalam perubahan yang sama.

### 5. Di luar cakupan

Adapter khusus provider dan fakta token per provider (issue konektor), app review Meta dan verifikasi bisnis (prasyarat tercatat di `omnichannel-foundation.md`, bukan tugas kode), token system-user WhatsApp Cloud (#1143, jenis kredensial lain), perubahan apa pun pada policy dispatch `sql/358`, dan adapter KMS atau vault untuk key ring.

## Slice (usulan, semua di balik flag konektor)

| Slice | Isi                                                                                                                                                                                      | Gerbang mulai                |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| S1    | Migrasi: role `awcms_social_token`, grant kolom, policy RESTRICTIVE baca dan tulis, trigger transisi, id subjek eksternal koneksi, sapuan koneksi tak terklaim, pin `security:readiness` | ADR Diterima                 |
| S2    | Job `token-exchange` (Facebook dulu), kelas env allowlist, pemeriksaan pemisahan secret `config:validate`, tes                                                                           | S1 merge, review keamanan S1 |
| S3    | Job `token-refresh`, lease, pertukaran atomik, penanganan outcome tidak diketahui, metrik                                                                                                | S2                           |
| S4    | Status hanya-baca di layar channel-accounts dan verifikasi id Page saat pendaftaran akun                                                                                                 | S2; mekanisme ADR-0170       |
| S5+   | Satu issue konektor per provider tersisa (#1147, #1157, #1151, #1149, #1148), masing-masing menyatakan model tokennya                                                                    | S3                           |

Tes merah yang wajib (masing-masing gagal bila kontrolnya dirusak, dibuktikan dengan mutasi sementara): role tidak dapat INSERT purpose di luar dua purpose token; role tidak dapat UPDATE `tenant_id` atau `provider`; role tidak dapat melakukan transisi grant ilegal; role tidak dapat memperluas pandangannya sendiri; `awcms_social_dispatch` tetap tidak melihat refresh token, kode, atau verifier setelah S1; app secret tidak ada di environment web dan dispatch (`config:validate` merah); token pengguna tidak pernah ada di baris mana pun setelah pertukaran Facebook (probe atas `awcms_channel_secrets` setelah pertukaran palsu); crash refresh antara respons provider dan pertukaran meninggalkan token lama yang dapat dipakai atau `needs_reauth` yang bersih; koneksi lebih banyak dari batas batch semuanya akhirnya di-refresh; satu tenant yang gagal tidak menghentikan yang lain; teks error tidak pernah membawa token.

## Konsekuensi

- **Positif:** wewenang menerbitkan dan wewenang mendekripsi untuk publish tetap di principal berbeda; alur provider terbesar tidak menyisakan token pengguna maupun refresh token yang tahan lama; model koneksi yang ada, `referenceFor`, dan policy `sql/358` tidak perlu berubah; satu koneksi per Page memberi pencabutan per Page; pengerasan sisi konsumen tidak dibatalkan.
- **Negatif / trade-off:** role kredensial sosial ketiga, dua job role-khusus tambahan, dan pin-nya menambah permukaan operasional dan review; satu persetujuan menjadi N baris koneksi; sapuan koneksi tak terklaim adalah logika retensi baru; kadens sapuan refresh harus mengikuti provider aktif berumur terpendek; app milik platform berarti satu app review dan satu secret yang kompromi-nya memengaruhi persetujuan baru semua tenant.
- **Netral:** key ring dan job rekey yang ada tidak berubah (baris role baru di-rekey job yang sama sebagai `awcms_app`); start dan callback OAuth tetap seperti yang dibangun.

## Alternatif yang dipertimbangkan

- **Menjalankan pertukaran dan refresh sebagai `awcms_app` (pengecualian ADR-0162).** Permukaan baru paling sedikit, dan job memakai ulang fungsi yang ada apa adanya. Ditolak sebagai rekomendasi: `awcms_app` dapat membaca dan menulis setiap tabel, sehingga job memegang key ring dan login yang menjangkau jauh melampaui secret kanal, dan catatan ADR-0162 sendiri menyebut pilihan `awcms_app`-nya sementara. Dipertahankan sebagai cadangan bila pemilik memilih lebih sedikit role (Q1).
- **Melebarkan `awcms_social_dispatch` agar menulis.** Satu role, satu key ring. Ditolak: ia membuat ulang temuan H1 dalam bentuk lain (dispatcher yang dikompromikan dapat menerbitkan dan membaca token).
- **Menyimpan token pengguna berumur panjang dan menurunkan token Page sesuai kebutuhan.** Memungkinkan menurunkan ulang token Page tanpa otorisasi ulang dan mendeteksi pencabutan tingkat pengguna. Ditolak sebagai rekomendasi: kredensial paling awet dan paling lebar akan diam saat istirahat untuk setiap tenant, terbaca oleh role token. Dipertahankan sebagai opsi (b) Q2.
- **Satu koneksi memegang banyak Page.** Baris lebih sedikit. Ditolak: merusak satu `access_secret_id` per koneksi dan policy per akun, dan kehilangan pencabutan per Page.
- **App provider milik tenant.** Radius ledakan terkecil per tenant dan tanpa app review platform. Ditolak sebagai bawaan: tenant harus memiliki app terverifikasi dan satu secret per tenant di vault, yang tidak dapat dilakukan kebanyakan tenant. Tidak dikecualikan sebagai opt-in nanti (Q4).
- **Refresh sesuai kebutuhan di dalam dispatcher.** Tak perlu sapuan. Ditolak: dispatcher akan butuh refresh token, client secret, dan jalur tulis.
- **Broker token vendor atau bersama.** Ditolak oleh alasan yang sama dengan ADR-0169: batas provider hidup di port milik domain dan outbox, tanpa gateway produksi bersama.

## Pertanyaan terbuka untuk pemilik

Masing-masing punya rekomendasi; belum ada yang diambil.

| #   | Pertanyaan                                                                     | Opsi                                                                                                                          | Rekomendasi                                                                                                           |
| --- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Q1  | Principal DB mana yang menjalankan pertukaran dan refresh?                     | (a) role baru `awcms_social_token`; (b) `awcms_app` sebagai pengecualian bernama; (c) `awcms_social_dispatch` yang dilebarkan | (a). (c) ditolak. (b) hanya bila pemilik menerima satu role lebih sedikit dengan imbalan login yang jauh lebih lebar. |
| Q2  | Apa yang terjadi pada token pengguna?                                          | (a) hanya di memori, dibuang seketika; (b) disimpan terenkripsi agar token Page dapat diturunkan ulang                        | (a). Biayanya otorisasi ulang saat token Page mati.                                                                   |
| Q3  | Granularitas Page                                                              | (a) satu koneksi per Page; (b) satu koneksi, banyak Page                                                                      | (a).                                                                                                                  |
| Q4  | Siapa pemilik app provider?                                                    | (a) hanya milik platform; (b) bawaan platform plus BYO tenant nanti; (c) hanya milik tenant                                   | (a) sekarang, (b) sebagai ADR berikutnya.                                                                             |
| Q5  | Di mana app secret berada dan bagaimana dirotasi?                              | (a) environment kedua job token saja, rotasi dua-nilai; (b) adapter KMS                                                       | (a); adapter KMS adalah keputusan terpisah untuk seluruh key ring.                                                    |
| Q6  | Bolehkah app publishing mewajibkan `appsecret_proof`? (perlu verifikasi)       | (a) tidak, setelan tetap mati dan dispatcher tak pernah memegang secret; (b) ya, dan dispatcher mendapat secret               | (a). (b) membuka kembali H1.                                                                                          |
| Q7  | Jendela refresh dan kadens cron                                                | usulan di atas (14 hari / ulang tiap jam untuk token 60 hari; separuh umur untuk token 1 jam dan 24 jam)                      | Terima sebagai usulan; tetapkan setelah baseline terukur, bukan sebelumnya.                                           |
| Q8  | Di mana kode konektor berada?                                                  | (a) `social_publishing/infrastructure` untuk I/O provider, grant dimiliki `channel_accounts`; (b) semua di `channel_accounts` | (a): pengetahuan provider milik konektor, control plane tetap netral provider.                                        |
| Q9  | Jendela sebelum koneksi Page tak terklaim dicabut                              | 1 jam, 24 jam, 7 hari                                                                                                         | 24 jam.                                                                                                               |
| Q10 | Apakah app review Meta dan verifikasi bisnis adalah gerbang keras untuk #1146? | (a) ya, tercatat di `omnichannel-foundation.md`; (b) tidak                                                                    | (a): konektor berflag-mati tak butuh review; keluar dari flag butuh.                                                  |

### Keputusan pemilik, 2026-12-01

Keputusan pemilik 2026-12-01 (dialog pemilik, dicatat orchestrator pada PR #1575). Analisis opsi di atas dipertahankan sebagai catatan apa yang dipertimbangkan.

- **Q1:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) role baru `awcms_social_token`; `awcms_app` dan `awcms_social_dispatch` yang dilebarkan tidak dipakai.
- **Q2:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) token pengguna hanya di memori dan dibuang seketika.
- **Q3:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) satu koneksi per Page.
- **Q4:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) app milik platform sekarang; BYO tenant adalah ADR berikutnya.
- **Q5:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) app secret hanya di environment kedua job token, dengan rotasi dua-nilai.
- **Q6:** Keputusan pemilik 2026-12-01: `appsecret_proof` tetap MATI untuk app publishing, sehingga dispatcher tak pernah memegang app secret. Setelan app wajib diverifikasi sebelum #1146.
- **Q7:** Keputusan pemilik 2026-12-01: 14 hari dan retry per jam adalah nilai awal yang **dapat dikonfigurasi**, ditinjau setelah baseline terukur.
- **Q8:** Keputusan pemilik 2026-12-01: rekomendasi diterima, (a) I/O provider di `social_publishing/infrastructure`, grant dimiliki `channel_accounts`.
- **Q9:** Keputusan pemilik 2026-12-01: rekomendasi diterima, 24 jam.
- **Q10:** Keputusan pemilik 2026-12-01: app review Meta plus verifikasi bisnis adalah **gerbang keras** sebelum #1146 dan #1147 siap produksi.

## Status implementasi (slice S3, Issue #1473)

S1 (role, `sql/478`, `sql/479`) dan S2 (job pertukaran, `sql/482`) sudah merged. **S3** menambah job refresh `social-publishing:token-refresh` dan `sql/670`. Di mana hasil bangun berbeda dari bagian 4 sebagaimana tertulis, dan mengapa:

- **Penukaran adalah satu pernyataan, bukan "sisipkan, pindahkan, hapus".** Dua pernyataan membuat role tidak dapat melihat, sehingga tidak dapat menghapus, token lama setelah penunjuk pindah (barisnya tak lagi terlihat lewat penunjuk itu). Token baru disisipkan, lalu CTE yang dapat menulis memindahkan penunjuk koneksi dan menghapus ciphertext lama (teknik yang dipakai `sql/482` untuk sweep tak-diklaim). `completeRefresh` adalah satu implementasi itu untuk `awcms_app` dan untuk role; `sql/670` mensyaratkan perpindahan penunjuk role berupa penyelesaian refresh yang BER-LEASE (lease diambil, dilepas di langkah yang sama, hitungan kegagalan direset, token akses baru, kedaluwarsa baru di depan). Itu pertahanan berlapis terhadap job yang BUGGY, bukan batas bagi job yang dikompromikan: role dapat mengambil lease sendiri lalu memindahkan penunjuk, yang tetap menjadi risiko residual bagian 1.
- **Grant yang tak dapat di-refresh berakhir (`expired`) tetapi akunnya tidak di-degrade.** Role tidak punya tulis akun (butuh definer yang ditinjau, seperti `sql/426`); dispatcher sudah menolak grant yang bukan `active`. Diserahkan ke pemilik, dicatat di README modul sebagai keputusan terbuka.
- **Batas percobaan menutup jendela refresh.** Bagian 4 menyebut "retry per jam dengan back-off eksponensial yang ada"; batas lima kegagalan yang ada akan mengakhiri setiap grant 60 hari setelah gangguan penyedia satu jam, sehingga `failRefresh` menerima interval retry dan batas jendela dibagi interval (336 untuk 14 hari dan per jam). Kedua nilai tetap dapat dikonfigurasi (Q7, `SOCIAL_TOKEN_REFRESH_WINDOW_DAYS`, `SOCIAL_TOKEN_REFRESH_RETRY_MINUTES`).
- **Keberhasilan refresh rutin dihitung, tidak diaudit; hanya kegagalan dan grant yang berakhir menulis baris.** Bagian 4 menyebut audit `info` untuk aktivasi dan `warning` untuk kegagalan refresh dan otorisasi ulang paksa; penyedia 1 jam akan menulis satu baris per koneksi per jam.
- **Metrik:** hanya `provider_call_http_class_total` (Issue #1412) yang dipasang, pada HTTP job refresh. Seri hasil dan hari-ke-kedaluwarsa butuh kosakata metrik tertutup diperluas dan ditinjau, dan peringatan hari ke-7 adalah status operator (S4).
- **Tidak ada refresher yang didaftarkan.** Token Page Facebook tidak punya refresh; isu konektor mendaftarkan miliknya, masing-masing dengan allow-list scope per penyedia (audit L4), ditegakkan di kedua sisi panggilan (grant di luar daftar tidak diperpanjang; token hasil refresh yang scope-nya berbeda dari himpunan tersimpan dibuang).
