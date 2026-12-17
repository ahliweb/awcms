🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:b0c2e7aeb61533ac956ac5c7f79ad8a9c97da3be1aea89bb89af2d7b84c6bc49 -->

# File drive — draf Master Blueprint, PRD, model ancaman, dan DPIA (langkah alur 1-3)

> **Status: DRAF DESAIN, bukan deskripsi kode.** Per dokumen ini tidak ada
> modul `file_drive`, tabel `awcms_file_drive_*`, migrasi, permission,
> endpoint, entri OpenAPI atau AsyncAPI, adapter storage, maupun integrasi
> pemindai di repo ini. Sumber kebenaran tentang apa yang ada tetap
> `src/modules/index.ts`, `sql/`, `openapi/`, `asyncapi/` dan `bun run check`;
> bila folder ini berbeda dari kode, **kodelah yang benar**.
>
> **Accepted bukan izin membangun.** [ADR-0017](../../adr/0017-document-infrastructure-module-admission.id.md)
> berstatus Accepted tetapi **belum diimplementasikan**. ADR admission
> `file_drive` **akan disusun** (ADR-0012, ADR-0055); tidak ada isi folder ini
> yang merupakan ADR itu, menerimanya, atau meloloskan **gerbang 9**. Gerbang 9
> dan gerbang 15 tetap tindakan pemilik yang terpisah.

Alur: [`../alur-pengembangan.id.md`](../alur-pengembangan.id.md) (v2, ADR-0156).
Folder ini adalah **langkah 1 (Master Blueprint), langkah 2 (PRD), dan langkah 3
(model ancaman dan draf DPIA)** untuk modul manajemen berkas self-hosted ala
Google Drive bernama `file_drive`. Penomoran berkas mengikuti paket billing: 05
dan 06 sudah ada, sedangkan 02 sampai 04 (alur UX, ERD dan data dictionary, API
dan event) datang pada langkah alur 4 sampai 8.

## Tujuan

Memberi tenant (pengguna pertama: instansi pemerintah) tempat untuk menyimpan,
menata, memberi versi, dan membagikan berkas di dalam AWCMS, pada penyimpanan
yang dijalankan operator atau instansi, tanpa menyerahkan berkas ke cloud pihak
ketiga. Desainnya dipotong agar irisan pertama kecil dan setiap fitur
berikutnya (klien sinkronisasi, penyuntingan office, pencarian isi) bersifat
tambahan.

## Posisi dalam alur

| Langkah | Artefak                                     | Status                                                                                                 |
| ------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1       | Master Blueprint (README ini)               | **Draf (PR ini)**                                                                                      |
| 2       | PRD ([01-prd.id.md](01-prd.id.md))          | **Draf (PR ini)**, butuh bukti pengguna; **direvisi langkah 3 (temuan F-1 sampai F-6)**                |
| 3       | Threat model dan analisis privasi (DPIA)    | **Draf dalam tinjauan** ([05](05-threat-model.id.md), [06](06-dpia-draft.id.md)), belum ditandatangani |
| 4       | Visualisasi UX/UI dan alur tervalidasi      | **Alur sudah didraf** ([02](02-ux-flows.id.md)); validasi prototipe **menunggu**, belum ada sesi       |
| 5       | ERD dan data dictionary                     | Belum dimulai                                                                                          |
| 6       | Matriks RBAC + ABAC + RLS                   | Belum dimulai                                                                                          |
| 7       | Spesifikasi domain dan algoritma verifikasi | Belum dimulai                                                                                          |
| 8       | Kontrak API (OpenAPI + AsyncAPI) + mock     | Belum dimulai                                                                                          |
| 9       | Cross-spec review / Definition of Ready     | **Belum lolos**, keputusan pemilik                                                                     |
| 13      | Deploy staging                              | Berlaku (staging ada, lihat keputusan 5)                                                               |

## Keputusan pemilik (dicatat 2026-12-17)

Keputusan ini diambil lewat dialog pilihan baku pemilik. Kutip sebagai
"keputusan pemilik 2026-12-17".

1. **Lanjut ke langkah 1-2.** Pengguna pertama adalah **instansi pemerintah**,
   misalnya staf dinas kesehatan kabupaten yang berbagi dokumen secara internal
   dan dengan instansi lain.
2. **Penempatan.** **Modul baru `file_drive`**. Ia memakai ADR-0017
   `document_infrastructure` (Accepted, belum diimplementasikan) sebagai fondasi
   versi dan klasifikasi. `media_library` tetap untuk gambar konten publik.
   ADR admission di repo ini diperlukan kemudian (ADR-0012, ADR-0055); statusnya
   "akan disusun" dan bukan bagian PR ini.
3. **Penyimpanan hanya self-hosted (tanpa Cloudflare R2).** Backend
   S3-compatible yang dijalankan di server instansi atau server kami. Kandidat
   yang dievaluasi kemudian (belum dipilih): Garage (AGPL-3.0, multi-node, tanpa
   object versioning), RustFS (Apache-2.0, 1.0.7), Silo (AGPL-3.0, fork MinIO),
   MaxIO (Apache-2.0, v0.4.2, hanya single-node; untuk pengembangan dan CI
   sampai ada 1.0 bertag dengan replikasi). Karena itu versi dan tempat sampah
   hidup di **PostgreSQL dengan object key yang immutable**, tidak bergantung
   pada backend. Ini bertentangan dengan constraint `media_library`
   `storage_driver = 'cloudflare_r2'` (`sql/041`) dan berarti **abstraksi
   storage-driver** adalah prasyarat.
4. **Enkripsi sisi server, per kelas data.** Berkas kelas data pribadi (S3 pada
   standar klasifikasi data internal) mendapat enkripsi per dokumen dengan data
   key yang dibungkus, pemindaian malware sebelum disajikan dengan **fail-closed**,
   tiket unduh sekali pakai berumur pendek yang disajikan aplikasi, bucket privat
   dengan kredensial terpisah, dan rekonsiliasi terjadwal DB-ke-objek. Kelas lain
   memakai enkripsi sisi storage, unggah multipart presigned langsung, dan
   pemindaian-setelah-unggah dengan `pending_scan` fail-closed. Ini **bukan**
   end-to-end: E2E membuat pemindaian, pratinjau, dan pencarian isi mustahil.
5. **Target deploy (ditambahkan 2026-12-17).** Host **dinkes-prod**, server milik
   instansi Dinkes yang juga menjalankan layanan lain. Domain produksi
   `sskdata.dinkes.top`; domain staging `sskdata-staging.dinkes.top`. Fitur ini
   karena itu **punya lingkungan staging dan langkah alur 13 berlaku**. Paket ini
   hanya mencatat nama host dan dua domain itu; bentuk deployment masih terbuka
   (OQ-12), dan kapasitas serta isolasi host adalah pertanyaan terbuka, bukan
   fakta.

   **Domain dan DNS (instruksi pemilik 2026-12-17, memperkuat keputusan ini).**
   Produksi adalah `https://sskdata.dinkes.top` dan staging adalah
   `https://sskdata-staging.dinkes.top`. Status DNS dicek 2026-12-17 dari server
   dengan resolver publik: **kedua nama belum punya record**. Zona `dinkes.top`
   berada di Cloudflare dan apex-nya diproksikan. Pemilik membuat record dengan
   token Cloudflare per-tujuan; agent tidak mengubah DNS. Record adalah
   **dependensi deploy, bukan sesuatu yang sudah ada**. Requirement: PRD bagian
   5.9 (NFR-20 sampai NFR-25), risiko R-15, pertanyaan terbuka OQ-52 sampai
   OQ-55.

6. **Riwayat versi menyimpan 10 versi terakhir per berkas** (ditambahkan
   2026-12-17). Setiap unggah ulang atau penggantian membuat versi append-only
   (dasar ADR-0017); paling banyak 10 versi per berkas (versi aktif ditambah
   sembilan sebelumnya). Versi ke-11 memangkas yang tertua secara otomatis,
   dengan tombstone, audit event, dan pemusnahan byte oleh job; legal hold
   (ADR-0037) menahan pemangkasan; memulihkan versi lama membuat versi baru;
   kuota menghitung setiap versi yang tersimpan. Lihat FR-15, FR-16, FR-19,
   FR-26 di PRD.

7. **Pengguna langsung dan aplikasi lain lewat satu API** (ditambahkan
   2026-12-17). `file_drive` melayani manusia (UI web untuk staf instansi) dan
   aplikasi lain (mesin-ke-mesin) lewat permukaan API-first yang sama dan satu
   fragmen OpenAPI milik modul (ADR-0007); akses mesin dibangun di atas ADR-0049
   dan ADR-0092, event berkas lewat outbox dan AsyncAPI, dan webhook keluar
   mengikuti ADR-0169. Klien native kelak memakai ADR-0171 (bukan irisan
   pertama, tetapi API tidak boleh menghalanginya). Berbagi antarinstansi
   ditautkan ke ADR-0090 dan tetap pertanyaan terbuka (OQ-7). Lihat FR-27
   sampai FR-34 dan NFR-10 sampai NFR-13 di PRD.

8. **Nama aplikasi: "SSK Data"** (ditambahkan 2026-12-17). Dipakai sebagai nama
   produk di teks UI dan judul dokumen (contoh: "SSK Data — manajemen berkas").
   Identifier kode tetap `file_drive`. Domain tetap `sskdata.dinkes.top` dan
   staging `sskdata-staging.dinkes.top`.

9. **Penyimpanan objek memakai MaxIO yang sudah berjalan di dinkes-prod**
   (ditambahkan 2026-12-17). Ini mengganti rekomendasi riset bahwa MaxIO hanya
   untuk dev dan CI (keputusan 3 mencantumkannya sebagai kandidat; kini dipilih
   untuk deployment ini). Fakta baca-saja 2026-12-17: dikelola Coolify (proyek
   `dinkes-kobar-1`, layanan `maxio`); image `ghcr.io/coollabsio/maxio:latest`
   (digest `sha256:2e7fc2a32d66...`, kemungkinan v0.4.2, **belum dipastikan**);
   data di volume Docker pada disk sekitar 2,7 TB (sekitar 2,3 TB bebas);
   jaringan Docker sendiri, **port tidak dipublikasikan ke host**; host 8 vCPU
   dan RAM 23 GiB. Konsekuensi di PRD: image dipin (NFR-17), bucket dan
   pengguna IAM terpisah dengan kebijakan minimal (NFR-18), cadangan berkala
   volume data dan kunci SSE (NFR-19), versi dan sampah tetap di PostgreSQL
   (FR-15, FR-26) dan versioning bucket MaxIO **tidak** diandalkan (statusnya
   dilaporkan `Suspended`), dan batasan v0.4.x menjadi risiko (R-14: satu node,
   tanpa Object Lock, replikasi, dan notifikasi). Pertanyaan terbuka baru:
   OQ-48 sampai OQ-51.

10. **Repo pengembangan SSK Data: `ahliweb/awdata-dkdkobar`** (ditambahkan
    2026-12-17). Pemilik membuat repo ini untuk mengembangkan SSK Data (manajemen
    berkas). Dokumen desain modul di `docs/awcms/file-drive/` tetap menjadi
    rujukan desain. Status 2026-12-17: akun agent belum punya akses ke repo itu,
    sehingga isi dan bentuknya **belum diverifikasi**. Ini menjawab OQ-12 (bentuk
    deployment) **sebagian**: pengembangan dilakukan di repo terpisah. Hubungannya
    dengan awcms **belum diketahui dan belum diputuskan**; pilihannya mengikuti
    pola keluarga yang ada (menyematkan awcms lewat `git subtree` seperti turunan
    `awcms-one`, menjadi konsumen API awcms, atau membangun modul lalu
    di-upstream ke awcms). Pertanyaan terbuka baru: OQ-56 sampai OQ-58.

## ADR terkait

| ADR                                                                                                                                                                                    | Mengapa relevan                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [0003](../../adr/0003-postgresql-rls-multi-tenant.id.md)                                                                                                                               | RLS tenant (`withTenant`, FORCE RLS) untuk setiap tabel berkas                       |
| [0004](../../adr/0004-rbac-abac-default-deny.id.md)                                                                                                                                    | RBAC + ABAC default deny; berbagi harus lewat chokepoint                             |
| [0006](../../adr/0006-offline-first-sync-outbox.id.md)                                                                                                                                 | Pola outbox; provider (storage, pemindai) dipanggil di luar transaksi                |
| [0012](../../adr/0012-module-admission-and-trusted-registry-boundary.id.md)                                                                                                            | Proses admission modul untuk `file_drive`                                            |
| [0017](../../adr/0017-document-infrastructure-module-admission.id.md)                                                                                                                  | Fondasi versi dan klasifikasi (belum diimplementasikan)                              |
| [0036](../../adr/0036-media-library-module-admission-ownership-inversion.id.md)                                                                                                        | Kepemilikan `media_library`; gambar publik tetap di sana                             |
| [0037](../../adr/0037-data-lifecycle-module-admission.id.md)                                                                                                                           | Retensi, legal hold                                                                  |
| [0055](../../adr/0055-development-confined-to-awcms-and-awcms-astro.id.md)                                                                                                             | Kemampuan baru dibangun di sini, dengan ADR admission sendiri                        |
| [0137](../../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md)                                                                                                       | Preseden enkripsi field dan keyed hashing                                            |
| [0186](../../adr/0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.id.md)                  | Objek privat, permission unduh terpisah, presigned GET berbatas                      |
| [0193](../../adr/0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.id.md)                                | Rate limit per principal untuk route tulis dan berat                                 |
| [0007](../../adr/0007-openapi-asyncapi-contracts.id.md)                                                                                                                                | Satu fragmen OpenAPI per modul; kanal AsyncAPI                                       |
| [0049](../../adr/0049-machine-credentials-and-session-introspection.id.md)                                                                                                             | Kredensial mesin terikat ke akun layanan                                             |
| [0090](../../adr/0090-delegated-access-prints-a-real-tenant-user.id.md)                                                                                                                | Akses terdelegasi sebagai pengguna tenant sungguhan (berbagi antarinstansi, terbuka) |
| [0092](../../adr/0092-machine-credentials-may-write.id.md)                                                                                                                             | Tulis mesin adalah irisan daftar aksi                                                |
| [0129](../../adr/0129-idempotency-key-is-a-shared-openapi-parameter-component.id.md), [0145](../../adr/0145-idempotency-keys-are-scoped-per-actor-and-the-request-hash-is-keyed.id.md) | `Idempotency-Key` untuk tulis, per aktor                                             |
| [0169](../../adr/0169-integration-hub-admission-is-unimplemented-and-the-provider-boundary-already-lives-in-domain-owned-ports-and-outboxes.id.md)                                     | Pengiriman keluar adalah outbox milik domain, bukan integration hub                  |
| [0171](../../adr/0171-native-clients-authenticate-with-authorization-code-pkce-app-links-rotating-refresh-tokens-and-dpop-bound-device-sessions.id.md)                                 | Klien native (kelak): OAuth PKCE                                                     |

Dipakai ulang juga (tanpa keputusan baru): ADR-0033 (decision log ABAC),
ADR-0077 (outbox domain event), ADR-0094 (subjek data per tenant), ADR-0129
(`Idempotency-Key`), `recordAuditEvent`, job runner.

## Yang sudah ada hari ini (riset internal 2026-12-17)

- Tidak ada modul berkas. `media_library` hanya gambar: empat tipe MIME raster,
  batas 2 MiB, presigned PUT ke R2 lalu langkah finalize dengan pemeriksaan
  magic-byte dan verifikasi SHA-256; kelas privat ada lewat ADR-0186 dengan
  presigned GET berbatas di bawah `media_library.media.download`.
- Yang belum ada untuk drive: pohon folder, ACL berbagi, versi, unggah multipart
  atau resumable, kuota, pratinjau sisi server, tipe MIME non-gambar, pencarian
  berkas, WebDAV, abstraksi storage-driver, enkripsi per berkas, pemindaian
  malware, dan tiket sekali pakai.
- Dapat dipakai ulang: RLS tenant, `authorizeInTransaction()` dengan decision log
  ABAC, `recordAuditEvent`, outbox domain event, jobs, idempotensi, rate limit
  per principal, data lifecycle dengan legal hold, enkripsi field.
- Produk rujukan dipelajari untuk ide, bukan diadopsi (Internxt; Nextcloud,
  Seafile, oCIS, Pydio). Ide yang dipakai: memisahkan metadata dari objek,
  multipart presigned start-parts-finish dengan verifikasi server, unggah
  resumable tus, spaces, WOPI untuk penyuntingan office kelak. Ide yang
  dihindari: kunci akun diturunkan dari mnemonic, AES-CTR tanpa autentikasi,
  rahasia berbagi di path URL, nama berkas plaintext sambil mengklaim zero
  knowledge.

## Peta dokumen

| Berkas                                         | Langkah alur | Isi                                                                                                                        |
| ---------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| [01-prd.id.md](01-prd.id.md)                   | 1, 2         | Masalah, status bukti, pengguna dan tugas, tujuan, non-tujuan, kebutuhan, risiko, rencana irisan.                          |
| [05-threat-model.id.md](05-threat-model.id.md) | 3            | Model ancaman STRIDE: 72 ancaman dalam delapan area, mitigasi dipetakan ke FR dan NFR, risiko sisa, uji, temuan untuk PRD. |
| [06-dpia-draft.id.md](06-dpia-draft.id.md)     | 3            | Draf DPIA: data dan asumsi, tujuan, retensi, penerima, transfer, hak, risiko. Belum ditandatangani, tanpa kutipan hukum.   |
| [02-ux-flows.id.md](02-ux-flows.id.md)         | 4            | Alur UX, inventaris layar (FD-xx, FP-01), state, panduan teks, rencana validasi prototipe (belum ada sesi).                |

Berkas 03 dan 04 (ERD dan data dictionary, API dan event) dan artefak
langkah 5 sampai 8 lainnya belum ada (lihat daftar periksa di bawah).

## Daftar periksa artefak langkah 3-8

| Artefak                                                         | Langkah   | Status                                                                      |
| --------------------------------------------------------------- | --------- | --------------------------------------------------------------------------- |
| Threat model (unggah, tautan berbagi, tiket, pemindai, kunci)   | 3         | **Draf dalam tinjauan** ([05](05-threat-model.id.md)), belum ditandatangani |
| Draf DPIA (data pribadi di berkas, retensi, berbagi)            | 3         | **Draf dalam tinjauan** ([06](06-dpia-draft.id.md)), belum ditandatangani   |
| Alur UX dan prototipe tervalidasi                               | 4         | **Alur didraf** ([02](02-ux-flows.id.md)); validasi prototipe menunggu      |
| ERD dan data dictionary (`awcms_file_drive_*`)                  | 5         | Belum dimulai                                                               |
| Matriks permission, ABAC, dan RLS (`file_drive.*`)              | 6         | Belum dimulai                                                               |
| Spesifikasi domain (state machine, pindai, tiket, rekonsiliasi) | 7         | Belum dimulai                                                               |
| API (OpenAPI) dan event (AsyncAPI) beserta mock                 | 8         | Belum dimulai                                                               |
| ADR admission untuk `file_drive`                                | sebelum 9 | Akan disusun                                                                |
| ADR abstraksi storage-driver                                    | sebelum 9 | Akan disusun                                                                |

## Daftar pertanyaan terbuka (perlu konfirmasi manusia)

Tidak satu pun diasumsikan. Jawabannya adalah keputusan pemilik, instansi, atau hukum.

| ID    | Pertanyaan                                                                                                                                                                                                                                                                                                                                       | Butuh                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| OQ-1  | Instansi mana yang menjadi pilot pertama, dan pengguna perwakilan siapa yang ikut validasi langkah 4?                                                                                                                                                                                                                                            | Pemilik                                   |
| OQ-2  | Kelas data apa yang sebenarnya disimpan tiap instansi (berkas mana yang data pribadi, internal, publik)?                                                                                                                                                                                                                                         | Instansi, tinjauan privasi                |
| OQ-3  | Aturan retensi dan arsip untuk rekod pemerintah: apa yang berlaku, berapa lama, dan siapa yang boleh menghapus. Tidak ada peraturan yang dikutip di sini sampai diverifikasi ke sumber resmi.                                                                                                                                                    | Tinjauan hukum, petugas arsip             |
| OQ-4  | Ukuran berkas maksimum dan total ukuran per sesi unggah.                                                                                                                                                                                                                                                                                         | Pemilik, baseline kapasitas               |
| OQ-5  | Backend storage mana (Garage, RustFS, Silo, MaxIO, atau lain) dan siapa yang mengoperasikannya, termasuk kewajiban upgrade dan patch keamanannya.                                                                                                                                                                                                | Pemilik, ADR                              |
| OQ-6  | Mesin antivirus mana, jalur pembaruan signature-nya, dan anggaran memorinya di host.                                                                                                                                                                                                                                                             | Pemilik, tinjauan keamanan                |
| OQ-7  | Berbagi lintas tenant atau instansi: boleh sama sekali? Bila ya, bagaimana model persetujuan dan auditnya, dan siapa pengendali berkas yang dibagikan?                                                                                                                                                                                           | Pemilik, penasihat hukum                  |
| OQ-8  | Penyuntingan dokumen office di peramban (WOPI): diinginkan, dan editor yang mana?                                                                                                                                                                                                                                                                | Pemilik                                   |
| OQ-9  | Kuota penyimpanan per instansi dan per pengguna, dan apa yang terjadi saat batas tercapai.                                                                                                                                                                                                                                                       | Pemilik, instansi                         |
| OQ-10 | Kapasitas **dinkes-prod**: disk dan memori yang tersedia untuk penyimpanan objek self-hosted dan pemindai malware.                                                                                                                                                                                                                               | Operator host, pengukuran                 |
| OQ-11 | Isolasi dari layanan lain di host yang sama: penyimpanan, kredensial, dan jaringan (kredensial bucket privat tidak boleh terjangkau layanan lain).                                                                                                                                                                                               | Operator host, tinjauan keamanan          |
| OQ-12 | Bentuk deployment: instans awcms yang menyertakan modul `file_drive`, atau repo produk turunan. Keputusan pemilik di langkah berikutnya. Dijawab sebagian oleh keputusan 10 (repo terpisah; hubungannya terbuka, OQ-56).                                                                                                                         | Pemilik                                   |
| OQ-13 | Apakah staging (`sskdata-staging.dinkes.top`) dan produksi (`sskdata.dinkes.top`) berada di host yang sama, dan apa akibatnya bagi pemisahan data (bucket, kredensial, database terpisah; tanpa data produksi di staging)?                                                                                                                       | Operator host, pemilik                    |
| OQ-14 | Siapa yang mengoperasikan cadangan dan replikasi penyimpanan objek dan database, dan bukti restore apa yang diperlukan sebelum go-live?                                                                                                                                                                                                          | Pemilik, operator host                    |
| OQ-15 | Apakah batas 10 versi berlaku sama untuk semua tipe berkas dan kelas data, atau ada yang perlu lebih atau kurang?                                                                                                                                                                                                                                | Pemilik, petugas arsip                    |
| OQ-16 | Apakah batas itu dapat diatur per instansi (dan dalam rentang apa)?                                                                                                                                                                                                                                                                              | Pemilik                                   |
| OQ-17 | Apakah perlu batas umur versi selain batas jumlah?                                                                                                                                                                                                                                                                                               | Pemilik, tinjauan hukum                   |
| OQ-18 | Aplikasi mana yang pertama terintegrasi? (Tidak ada aplikasi yang disebut atau diasumsikan.)                                                                                                                                                                                                                                                     | Pemilik                                   |
| OQ-19 | Apakah aplikasi bertindak atas namanya sendiri (akun layanan) atau atas nama pengguna (delegasi atau token exchange)? Delegasi atas nama pengguna belum punya ADR.                                                                                                                                                                               | Pemilik, ADR                              |
| OQ-20 | Apakah webhook keluar masuk irisan pertama atau tetap P1?                                                                                                                                                                                                                                                                                        | Pemilik                                   |
| OQ-21 | Kuota dan batas laju per aplikasi atau akun layanan: nilai dan siapa yang menetapkan.                                                                                                                                                                                                                                                            | Pemilik, baseline kapasitas               |
| OQ-22 | Format penamaan scope izin untuk mesin, dan daftar usulan aksi `file_drive` yang boleh ditulis mesin (ADR-0092). **Direvisi langkah 3 (F-1):** juga, apakah ADR baru memperluas batas mesin sehingga mesin boleh diterbitkan tiket unduh dan boleh berbagi (FR-28); sampai ADR itu ada, aksi tersebut ditolak bagi mesin.                        | Pemilik, tinjauan keamanan, ADR           |
| OQ-23 | Pengangkutan rahasia pembawa: NFR-11 dan FR-12 menyatakan rahasia tidak pernah muncul di URL, tetapi GET presigned membawa tanda tangannya di query. Pembawa apa yang dipakai URL presigned, tiket sekali pakai, dan rahasia tautan publik (misalnya fragmen yang ditukar dengan POST, header, atau transfer lewat aplikasi untuk setiap kelas)? | Pemilik, tinjauan keamanan, langkah 7     |
| OQ-24 | Apakah browser menjangkau endpoint storage secara langsung (endpoint S3 terbuka ke publik di `dinkes-prod`), dan apakah byte berkas disajikan dari origin terpisah supaya cookie sesi tidak pernah berlaku?                                                                                                                                      | Operator host, pemilik, tinjauan keamanan |
| OQ-25 | Apakah tautan publik mengunci satu versi atau mengikuti head, dan apakah versi baru atau klasifikasi ulang butuh persetujuan ulang sebelum tautan menyajikannya?                                                                                                                                                                                 | Pemilik                                   |
| OQ-26 | Apakah diinginkan jeda antara tombstone dan penghancuran byte versi yang di-prune atau di-purge (melindungi dari pembanjiran versi dan kekeliruan), dan berapa lama?                                                                                                                                                                             | Pemilik, petugas arsip                    |
| OQ-27 | Kebijakan pindai ulang: apakah berkas tersimpan dipindai ulang saat tanda tangan diperbarui, dan apa yang terjadi pada berkas yang ditemukan terinfeksi setelah disajikan atau dibagikan?                                                                                                                                                        | Pemilik, tinjauan keamanan                |
| OQ-28 | Kustodi kunci: di mana cincin kunci berada pada host self-hosted, siapa memegangnya, bagaimana di-escrow terpisah dari cadangan data, dan apakah KMS atau HSM eksternal diinginkan.                                                                                                                                                              | Pemilik, operator host, tinjauan keamanan |
| OQ-29 | Bolehkah administrator (ruang, instansi, operator platform) membaca isi, atau hanya penggunaan dan audit dengan jalur break-glass? Apakah unduhan kelas data pribadi butuh autentikasi step-up?                                                                                                                                                  | Pemilik, tinjauan keamanan                |
| OQ-30 | Apakah nama berkas dan folder adalah data pribadi yang harus dilindungi menurut kelas (misalnya dienkripsi untuk kelas data pribadi)?                                                                                                                                                                                                            | Pemilik, tinjauan privasi                 |
| OQ-31 | Apakah ada cadangan atau replika objek atau basis data yang meninggalkan `dinkes-prod` (salinan luar-host adalah transfer), dan organisasi mana yang mengoperasikannya?                                                                                                                                                                          | Pemilik, operator host                    |
| OQ-32 | Dasar hukum per tujuan dan peran instansi, operator, pemilik host, dan vendor backend storage mana pun, beserta perjanjian pemrosesan; pengendali berkas yang dibagikan lintas instansi.                                                                                                                                                         | Penasihat hukum, instansi                 |
| OQ-33 | Aturan mana yang berlaku untuk data kesehatan dan arsip pemerintah yang disimpan di drive; diidentifikasi di sumber resmi (misalnya portal JDIH), tidak dikutip sebelum diverifikasi.                                                                                                                                                            | Penasihat hukum, petugas arsip            |
| OQ-34 | Permintaan subjek data: siapa menerimanya, bagaimana orang yang disebut di dalam dokumen ditemukan, dan bagaimana penghapusan bertemu retensi, sampah, versi, turunan, dan cadangan.                                                                                                                                                             | Penasihat hukum, instansi, pemilik        |
| OQ-35 | Apakah DPIA formal diperlukan untuk penerapan ini, siapa yang menandatangani, siapa DPO atau pejabat penanggung jawab, dan bagaimana jalur serta tenggat pemberitahuan kebocoran?                                                                                                                                                                | Penasihat hukum, instansi                 |
| OQ-36 | Privasi staf: apakah mengaudit staf mana membuka berkas mana dapat diterima, di bawah aturan apa, dan siapa yang boleh membaca catatan itu?                                                                                                                                                                                                      | Penasihat hukum, instansi                 |
| OQ-37 | Nilai untuk kontrol yang ditambahkan di langkah 3: laju pembuatan versi per berkas (FR-40), umur sesi dan batas sesi terbuka (FR-35), ambang volume unduhan tidak wajar (FR-37).                                                                                                                                                                 | Pemilik, baseline kapasitas               |
| OQ-38 | Bolehkah pengguna mengosongkan tempat sampah atau menghapus permanen satu item lebih awal (FR-17 hanya mengizinkan purge oleh job)? Lihat [02](02-ux-flows.id.md) bagian 11.                                                                                                                                                                     | Pemilik, petugas arsip                    |
| OQ-39 | Bawaan bila nama berkas yang diunggah sudah ada: versi baru, simpan keduanya, atau tanya setiap kali?                                                                                                                                                                                                                                            | Pemilik, validasi langkah 4               |
| OQ-40 | Siapa yang memilih kelas data unggahan: batas turun-temurun, pengunggah, atau yang lebih ketat dari keduanya?                                                                                                                                                                                                                                    | Pemilik, tinjauan privasi                 |
| OQ-41 | Kanal dan penerima notifikasi pemindaian gagal, karantina, kuota, dan pemangkasan (dalam aplikasi atau e-mail lewat outbox).                                                                                                                                                                                                                     | Pemilik                                   |
| OQ-42 | Bolehkah penonton melihat siapa lagi yang punya akses, dan seberapa jauh pemilih orang dan grup boleh mencari?                                                                                                                                                                                                                                   | Pemilik, tinjauan privasi                 |
| OQ-43 | Apakah aksi multi-pilih dan unduh folder sebagai arsip masuk irisan pertama?                                                                                                                                                                                                                                                                     | Pemilik, validasi langkah 4               |
| OQ-44 | Siapa yang boleh membaca alasan penahanan hukum?                                                                                                                                                                                                                                                                                                 | Petugas arsip, penasihat hukum            |
| OQ-45 | Siapa yang menyetujui teks persetujuan sesi validasi, dan berapa lama catatan mentah atau rekaman boleh disimpan?                                                                                                                                                                                                                                | Pemilik, instansi, penasihat hukum        |
| OQ-46 | Apa yang dilihat penerima tautan sebelum langkah kata sandi (nama instansi, nama berkas, ukuran)?                                                                                                                                                                                                                                                | Pemilik, tinjauan privasi                 |
| OQ-47 | Apakah aturan 8 dan 9 design system (alasan wajib, step-up) berlaku apa adanya untuk aksi berkas seperti tempat sampah, pencabutan, dan berbagi?                                                                                                                                                                                                 | Pemilik, tinjauan keamanan                |
| OQ-48 | Siapa lagi yang sudah memakai instance MaxIO di dinkes-prod (aplikasi, pemilik, bucket), agar kredensial dan kapasitas tidak terbagi tanpa sengaja?                                                                                                                                                                                              | Operator host, pemilik                    |
| OQ-49 | Versi persis MaxIO yang berjalan (digest diketahui, versi belum dipastikan) dan rencana naik ke 1.0 bertag.                                                                                                                                                                                                                                      | Operator host, pemilik                    |
| OQ-50 | Apakah browser menjangkau endpoint MaxIO untuk unggah presigned (FR-42, OQ-24)? Saat ini port tidak dipublikasikan, sehingga jalurnya lewat aplikasi atau domain tersendiri.                                                                                                                                                                     | Operator host, pemilik, tinjauan keamanan |
| OQ-51 | Di mana cadangan luar-host volume data MaxIO dan kunci SSE disimpan, dan siapa yang mengoperasikannya (lihat OQ-14, OQ-31)?                                                                                                                                                                                                                      | Pemilik, operator host                    |
| OQ-52 | Apakah kedua nama diproksikan Cloudflare atau hanya DNS? (Proksi membawa batas ukuran badan permintaan NFR-25; hanya-DNS tidak.)                                                                                                                                                                                                                 | Pemilik, operator host                    |
| OQ-53 | Siapa yang membuat record DNS dan sertifikat, dan dengan token per-tujuan yang mana?                                                                                                                                                                                                                                                             | Pemilik                                   |
| OQ-54 | Apakah staging perlu akses terbatas (misalnya Cloudflare Access atau allowlist alamat instansi)?                                                                                                                                                                                                                                                 | Pemilik, tinjauan keamanan                |
| OQ-55 | Zona `dinkes.top` memakai paket Cloudflare yang mana? Paket menentukan batas ukuran badan permintaan (NFR-25) dan belum diketahui.                                                                                                                                                                                                               | Pemilik                                   |
| OQ-56 | Apa hubungan `awdata-dkdkobar` dengan awcms: awcms tersemat lewat `git subtree` (seperti turunan `awcms-one`), konsumen API awcms, atau modul yang di-upstream ke awcms? Belum diputuskan.                                                                                                                                                       | Pemilik, ADR                              |
| OQ-57 | Apakah modul `file_drive` dikembangkan di awcms lalu ditarik ke `awdata-dkdkobar`, atau dikembangkan langsung di repo itu?                                                                                                                                                                                                                       | Pemilik, ADR                              |
| OQ-58 | Di mana dokumen langkah 5 sampai 8 (ERD, matriks RBAC dan RLS, OpenAPI dan AsyncAPI) akan tinggal: di awcms di samping paket desain ini, atau di `awdata-dkdkobar`?                                                                                                                                                                              | Pemilik                                   |

## Tindak lanjut dari keputusan 8 dan 9 (threat model tidak diedit di sini)

Threat model ([05](05-threat-model.id.md), di branch lain) ditulis sebelum
keputusan 9 dan **tidak diubah oleh paket ini**. Ancaman berikut perlu ditinjau
ulang terhadap deployment MaxIO nyata (satu node, rilis muda, host bersama,
jaringan Docker internal, port tidak dipublikasikan) pada revisi berikutnya
berkas 05: T-58 (layanan sehost menjangkau bucket atau kredensial, kini juga
pengguna MaxIO yang sama), T-59 (endpoint terbuka; port tidak dipublikasikan saat
ini, sehingga premisnya berubah), T-60 (pemisahan staging dan produksi, cookie
domain induk di bawah `dinkes.top`), T-61 (disk dan memori host bersama), T-62
(backend belum matang), T-63 (cadangan dan replika), T-50 sampai T-52 (cincin
kunci dan kunci terbungkus, bila SSE dipakai), T-19 dan T-56 (enkripsi sisi
storage diasumsikan, belum diverifikasi).

## Yang BELUM dikerjakan dan tidak boleh diklaim

- Belum ada wawancara pengguna atau uji kegunaan: setiap kebutuhan pengguna di
  PRD adalah asumsi (`A-n`).
- Belum ada backend storage, pemindai, atau desain pembungkusan kunci yang
  dipilih atau diuji.
- Model ancaman dan DPIA adalah draf: tidak ada yang diukur, diuji penetrasi, ditandatangani, atau ditinjau penasihat hukum, DPO, atau pemeriksa keamanan; tidak ada undang-undang, pasal, atau masa retensi yang dikutip (OQ-3, OQ-32 sampai OQ-35).
- Belum ada angka kapasitas, performa, atau ketersediaan yang diukur.
- Gerbang 9, ADR admission, deployment staging, UAT, gerbang 15, dan produksi
  adalah tindakan pemilik yang tidak dilakukan atau disiratkan oleh folder ini.
