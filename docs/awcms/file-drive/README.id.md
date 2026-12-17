🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:d0f5e8e05bc9de4c68f48f3cc2e7511b4856dcd8393af1f72e34bd7c75d0df77 -->

# File drive — draf Master Blueprint dan PRD (langkah alur 1-2)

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
Folder ini adalah **draf langkah 1 (Master Blueprint) dan langkah 2 (PRD)** untuk
modul manajemen berkas self-hosted ala Google Drive bernama `file_drive`.

## Tujuan

Memberi tenant (pengguna pertama: instansi pemerintah) tempat untuk menyimpan,
menata, memberi versi, dan membagikan berkas di dalam AWCMS, pada penyimpanan
yang dijalankan operator atau instansi, tanpa menyerahkan berkas ke cloud pihak
ketiga. Desainnya dipotong agar irisan pertama kecil dan setiap fitur
berikutnya (klien sinkronisasi, penyuntingan office, pencarian isi) bersifat
tambahan.

## Posisi dalam alur

| Langkah | Artefak                                     | Status                                   |
| ------- | ------------------------------------------- | ---------------------------------------- |
| 1       | Master Blueprint (README ini)               | **Draf (PR ini)**                        |
| 2       | PRD ([01-prd.id.md](01-prd.id.md))          | **Draf (PR ini)**, butuh bukti pengguna  |
| 3       | Threat model dan analisis privasi (DPIA)    | Belum dimulai                            |
| 4       | Visualisasi UX/UI dan alur tervalidasi      | Belum dimulai                            |
| 5       | ERD dan data dictionary                     | Belum dimulai                            |
| 6       | Matriks RBAC + ABAC + RLS                   | Belum dimulai                            |
| 7       | Spesifikasi domain dan algoritma verifikasi | Belum dimulai                            |
| 8       | Kontrak API (OpenAPI + AsyncAPI) + mock     | Belum dimulai                            |
| 9       | Cross-spec review / Definition of Ready     | **Belum lolos**, keputusan pemilik       |
| 13      | Deploy staging                              | Berlaku (staging ada, lihat keputusan 5) |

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

| Berkas                       | Langkah alur | Isi                                                                                               |
| ---------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| [01-prd.id.md](01-prd.id.md) | 1, 2         | Masalah, status bukti, pengguna dan tugas, tujuan, non-tujuan, kebutuhan, risiko, rencana irisan. |

Artefak langkah 3-8 belum ada (lihat daftar periksa di bawah).

## Daftar periksa artefak langkah 3-8

| Artefak                                                         | Langkah   | Status        |
| --------------------------------------------------------------- | --------- | ------------- |
| Threat model (unggah, tautan berbagi, tiket, pemindai, kunci)   | 3         | Belum dimulai |
| Draf DPIA (data pribadi di berkas, retensi, berbagi)            | 3         | Belum dimulai |
| Alur UX dan prototipe tervalidasi                               | 4         | Belum dimulai |
| ERD dan data dictionary (`awcms_file_drive_*`)                  | 5         | Belum dimulai |
| Matriks permission, ABAC, dan RLS (`file_drive.*`)              | 6         | Belum dimulai |
| Spesifikasi domain (state machine, pindai, tiket, rekonsiliasi) | 7         | Belum dimulai |
| API (OpenAPI) dan event (AsyncAPI) beserta mock                 | 8         | Belum dimulai |
| ADR admission untuk `file_drive`                                | sebelum 9 | Akan disusun  |
| ADR abstraksi storage-driver                                    | sebelum 9 | Akan disusun  |

## Daftar pertanyaan terbuka (perlu konfirmasi manusia)

Tidak satu pun diasumsikan. Jawabannya adalah keputusan pemilik, instansi, atau hukum.

| ID    | Pertanyaan                                                                                                                                                                                                                 | Butuh                            |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| OQ-1  | Instansi mana yang menjadi pilot pertama, dan pengguna perwakilan siapa yang ikut validasi langkah 4?                                                                                                                      | Pemilik                          |
| OQ-2  | Kelas data apa yang sebenarnya disimpan tiap instansi (berkas mana yang data pribadi, internal, publik)?                                                                                                                   | Instansi, tinjauan privasi       |
| OQ-3  | Aturan retensi dan arsip untuk rekod pemerintah: apa yang berlaku, berapa lama, dan siapa yang boleh menghapus. Tidak ada peraturan yang dikutip di sini sampai diverifikasi ke sumber resmi.                              | Tinjauan hukum, petugas arsip    |
| OQ-4  | Ukuran berkas maksimum dan total ukuran per sesi unggah.                                                                                                                                                                   | Pemilik, baseline kapasitas      |
| OQ-5  | Backend storage mana (Garage, RustFS, Silo, MaxIO, atau lain) dan siapa yang mengoperasikannya, termasuk kewajiban upgrade dan patch keamanannya.                                                                          | Pemilik, ADR                     |
| OQ-6  | Mesin antivirus mana, jalur pembaruan signature-nya, dan anggaran memorinya di host.                                                                                                                                       | Pemilik, tinjauan keamanan       |
| OQ-7  | Berbagi lintas tenant atau instansi: boleh sama sekali? Bila ya, bagaimana model persetujuan dan auditnya, dan siapa pengendali berkas yang dibagikan?                                                                     | Pemilik, penasihat hukum         |
| OQ-8  | Penyuntingan dokumen office di peramban (WOPI): diinginkan, dan editor yang mana?                                                                                                                                          | Pemilik                          |
| OQ-9  | Kuota penyimpanan per instansi dan per pengguna, dan apa yang terjadi saat batas tercapai.                                                                                                                                 | Pemilik, instansi                |
| OQ-10 | Kapasitas **dinkes-prod**: disk dan memori yang tersedia untuk penyimpanan objek self-hosted dan pemindai malware.                                                                                                         | Operator host, pengukuran        |
| OQ-11 | Isolasi dari layanan lain di host yang sama: penyimpanan, kredensial, dan jaringan (kredensial bucket privat tidak boleh terjangkau layanan lain).                                                                         | Operator host, tinjauan keamanan |
| OQ-12 | Bentuk deployment: instans awcms yang menyertakan modul `file_drive`, atau repo produk turunan. Keputusan pemilik di langkah berikutnya.                                                                                   | Pemilik                          |
| OQ-13 | Apakah staging (`sskdata-staging.dinkes.top`) dan produksi (`sskdata.dinkes.top`) berada di host yang sama, dan apa akibatnya bagi pemisahan data (bucket, kredensial, database terpisah; tanpa data produksi di staging)? | Operator host, pemilik           |
| OQ-14 | Siapa yang mengoperasikan cadangan dan replikasi penyimpanan objek dan database, dan bukti restore apa yang diperlukan sebelum go-live?                                                                                    | Pemilik, operator host           |
| OQ-15 | Apakah batas 10 versi berlaku sama untuk semua tipe berkas dan kelas data, atau ada yang perlu lebih atau kurang?                                                                                                          | Pemilik, petugas arsip           |
| OQ-16 | Apakah batas itu dapat diatur per instansi (dan dalam rentang apa)?                                                                                                                                                        | Pemilik                          |
| OQ-17 | Apakah perlu batas umur versi selain batas jumlah?                                                                                                                                                                         | Pemilik, tinjauan hukum          |
| OQ-18 | Aplikasi mana yang pertama terintegrasi? (Tidak ada aplikasi yang disebut atau diasumsikan.)                                                                                                                               | Pemilik                          |
| OQ-19 | Apakah aplikasi bertindak atas namanya sendiri (akun layanan) atau atas nama pengguna (delegasi atau token exchange)? Delegasi atas nama pengguna belum punya ADR.                                                         | Pemilik, ADR                     |
| OQ-20 | Apakah webhook keluar masuk irisan pertama atau tetap P1?                                                                                                                                                                  | Pemilik                          |
| OQ-21 | Kuota dan batas laju per aplikasi atau akun layanan: nilai dan siapa yang menetapkan.                                                                                                                                      | Pemilik, baseline kapasitas      |
| OQ-22 | Format penamaan scope izin untuk mesin, dan daftar usulan aksi `file_drive` yang boleh ditulis mesin (ADR-0092).                                                                                                           | Pemilik, tinjauan keamanan       |

## Yang BELUM dikerjakan dan tidak boleh diklaim

- Belum ada wawancara pengguna atau uji kegunaan: setiap kebutuhan pengguna di
  PRD adalah asumsi (`A-n`).
- Belum ada backend storage, pemindai, atau desain pembungkusan kunci yang
  dipilih atau diuji.
- Belum ada angka kapasitas, performa, atau ketersediaan yang diukur.
- Gerbang 9, ADR admission, deployment staging, UAT, gerbang 15, dan produksi
  adalah tindakan pemilik yang tidak dilakukan atau disiratkan oleh folder ini.
