🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0200-each-sync-node-signs-with-its-own-key-and-the-shared-secret-ends-on-a-date-the-operator-sets.md)

<!-- i18n-source-hash: sha256:8b43bedad32bae4d470fd5ed2be097ba72e47d754e94bb7994a95cdb902a96c7 -->

# ADR-0200 — Setiap node sinkronisasi menandatangani dengan kuncinya sendiri, dan rahasia bersama berakhir pada tanggal yang ditetapkan operator

- **Status:** Diterima
- **Tanggal:** 2026-12-27
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 2026-12-27 lewat dialog pilihan baku: pilihan yang disarankan pada keenam hal. Angka yang dilihat pemilik disebut di bagian "Keputusan pemilik". Sebelumnya pada hari yang sama pemilik menetapkan dua hal: ADR dulu baru kode, dan node yang ada tetap tersambung selama masa peralihan.
- **Terkait:** [ADR-0006](0006-offline-first-sync-outbox.id.md) (offline-first dan HMAC sinkronisasi), [ADR-0049](0049-machine-credentials-and-session-introspection.id.md) (kredensial yang tampil sekali), [ADR-0077](0077-one-outbox-sync-pull-reads-domain-events.id.md) (apa yang boleh dikembalikan pull), [ADR-0137](0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md) (ring kunci), [ADR-0141](0141-permissions-may-require-an-enrolled-mfa-factor.id.md) (izin yang butuh faktor kedua), [ADR-0177](0177-omes-worker-request-signature-format-is-reconciled-with-the-control-center-envelope.id.md) (skema tanda tangan yang dipatok per pemanggil), [ADR-0182](0182-national-and-tax-identifiers-are-stored-as-ciphertext-plus-a-keyed-hash-plus-a-mask-migrated-in-four-releases.id.md) §9 (enkripsi ulang dengan peran sendiri), [ADR-0193](0193-authenticated-write-and-heavy-routes-get-a-default-per-principal-rate-limit-in-the-route-factories-with-a-reasoned-opt-out.id.md) (batas laju), [README `sync-storage`](../../src/modules/sync-storage/README.id.md)

Ini pengerasan. ADR ini tidak menambah kode, migrasi, atau setelan; slice di bagian akhir yang membangunnya.

## Konteks

Dibaca pada `baccea925`, 2026-12-27.

- Permintaan sinkronisasi ditandatangani dengan HMAC-SHA256 dan satu rahasia per deployment, `AWCMS_SYNC_HMAC_SECRET`. Tanda tangan yang berlaku adalah v2; v1 ditolak kecuali `SYNC_HMAC_ALLOW_LEGACY=true`. [README `sync-storage`](../../src/modules/sync-storage/README.id.md) menjelaskan keduanya.
- Lima rute memakainya: `POST /sync/push`, `POST /sync/pull`, `GET /sync/status`, `POST /sync/objects`, dan `GET /sync/objects/status`.
- Node baru mulai sebagai `inactive` dan diaktifkan administrator. `PATCH /api/v1/sync/nodes/{id}` mematikan satu node sejak permintaan berikutnya, dan diaudit.
- Mengganti rahasia adalah satu langkah untuk seluruh deployment: server dan semua node berganti bersama.

Tujuannya: setiap node punya kunci sendiri, yang bisa diterbitkan, diganti, dan dicabut tanpa menyentuh node lain.

Repositori ini tidak memuat program node, dan sejak ADR-0055 repositori lain di keluarga ini juga tidak. Apakah hari ini ada node yang berjalan di deployment nyata tidak diketahui. Karena itu masa peralihan menganggap ada.

## Keputusan

### 1. Kuncinya: acak, satu per node, terenkripsi saat disimpan

Server membutuhkan kuncinya sendiri untuk memeriksa HMAC. Hash dari kunci, seperti pada kata sandi dan kredensial mesin, tidak bisa dipakai untuk itu. Ada tiga bentuk:

|                                              | A. Kunci acak, disimpan terenkripsi (dipilih)                       | B. Kunci diturunkan dari kunci induk      | C. Asimetris (Ed25519)                                            |
| -------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| Di basis data                                | Ciphertext (AES-256-GCM)                                            | Nomor generasi                            | Kunci publik                                                      |
| Di setelan server                            | Ring kunci                                                          | Kunci induk                               | Tidak ada                                                         |
| Dibutuhkan untuk menandatangani sebagai node | Basis data dan ring                                                 | Kunci induk saja                          | Kunci privat, yang hanya ada di node                              |
| Mengganti kunci di sisi server               | Barisnya dienkripsi ulang; node tidak merasakan apa pun             | Setiap node butuh kunci baru              | Tidak berlaku                                                     |
| Kehilangan kunci di sisi server              | Setiap node butuh kunci baru                                        | Setiap node butuh kunci baru              | Tidak berlaku                                                     |
| Pekerjaan di node untuk kunci pertama        | Mengganti satu nilai konfigurasi; v2 tetap jalan                    | Sama dengan A                             | Kode penandatanganan baru, dan pasangan kunci yang dibuat di node |
| Bagian tambahan di server                    | Ring, fungsi pembaca yang sempit, job enkripsi ulang, tampil sekali | Kunci induk dan aturan untuk menggantinya | Tidak ada satu pun                                                |

Pemilik memilih **A**. Peralihan baru selesai bila setiap node meninggalkan rahasia bersama, dan pada A langkah pertama sebuah node hanyalah satu nilai konfigurasi baru: node yang hari ini mengirim v2 menaruh kuncinya sendiri di tempat rahasia bersama tadi. Harganya sebuah ring kunci dan job enkripsi ulang.

Pada **C** server tidak memegang apa pun yang bisa menandatangani, tetapi setiap node butuh perangkat lunak baru lebih dulu. Pada **B** satu nilai mewakili semua node.

Kolom yang menamai skema (bagian 5) menyisakan ruang untuk menambah C kelak.

**Bentuk.** `awcmsn_<32 digit heksadesimal id kunci>_<32 byte acak, base64url>`. Seluruh teks itu adalah kunci HMAC. Awalannya membuat nilai ini mudah dikenali orang dan pemindai rahasia. Id kunci bukan rahasia.

**Pembuatan.** `POST /api/v1/sync/nodes/{id}/keys` membuat kunci di server dengan `crypto.randomBytes`. Jawabannya memuat kunci itu satu kali, dengan `Cache-Control: private, no-store`. Tidak ada endpoint yang mengembalikannya lagi. Permintaan ini tidak menerima `Idempotency-Key`: replay yang disimpan harus menyimpan kuncinya. Permintaan yang diulang membuat kunci lain, sampai batas dua, seperti pada kredensial mesin. Deployment di jaringan lokal tanpa TLS mengirim kunci itu sekali dalam teks terbuka; di sana administrator menerbitkannya dari server itu sendiri.

**Node baru.** Administrator membuat node dengan `POST /api/v1/sync/nodes` lalu menerbitkan kuncinya. Node itu langsung aktif dengan skema `node-v2` (bagian 5) dan tidak pernah memakai rahasia bersama. Pendaftaran sendiri tetap jalan selama rahasia bersama diterima, dengan batas 50 node menunggu per tenant, dan node yang terdaftar dengan cara itu setelah perubahan ini baru bisa diaktifkan bila sudah punya kunci sendiri. Node yang aktif hari ini tidak terpengaruh.

### 2. Tempat menyimpan, dan siapa yang boleh membacanya

Tabel `awcms_sync_node_keys`, satu baris per kunci:

| Kolom                                                       | Arti                                                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `id`, `tenant_id`, `node_id`                                | Id kunci dipilih sebelum enkripsi. Kunci asing gabungan ke `(tenant_id, id)` milik node                   |
| `slot`                                                      | 1 atau 2, unik per node di antara kunci yang belum dicabut: paling banyak dua kunci hidup                 |
| `ciphertext`, `ring_key_id`                                 | `src/lib/security/field-encryption.ts`, terikat pada tujuan, tenant, dan id kunci. `NULL` setelah dicabut |
| `overlap_days`                                              | Berapa lama kunci sebelumnya tetap berlaku (bagian 4)                                                     |
| `created_at`, `created_by`, `first_used_at`, `last_used_at` | `last_used_at` ditulis paling banyak sekali per jam                                                       |
| `retire_at`, `revoked_at`, `revoked_by`, `revoke_reason`    | Akhir masa kunci                                                                                          |

- Row level security `ENABLE` dan `FORCE`, dengan kebijakan tenant dalam bentuk aturan migrasi 15.
- **`awcms_app` tidak bisa `SELECT` `ciphertext`.** Peran itu membaca kunci hidup satu node lewat satu fungsi `SECURITY DEFINER`, yang terikat pada tenant transaksi dan pada satu kode node. Ini arah yang diambil #2352 untuk kredensial kanal. Tabelnya baru, jadi hak yang sempit berlaku sejak hari pertama.
- `awcms_app` boleh `INSERT`, dan boleh `UPDATE` hanya pada kolom yang mencatat pemakaian dan akhir masa. Tidak ada `DELETE`.
- `awcms_worker` tidak mendapat hak apa pun di tabel ini.
- Sebuah trigger menolak perubahan tenant, node, id kunci, atau pembuatan, menolak menghidupkan kunci yang sudah dicabut atau memundurkan `retire_at`, dan mengizinkan `awcms_app` mengubah `ciphertext` hanya menjadi `NULL`.
- **Batasnya:** proses web memeriksa tanda tangan, jadi ia dapat mendekripsi kunci. Setelannya dan ring ini perlu dijaga seperti ring kunci yang lain.

Ring-nya `AWCMS_SYNC_NODE_ENCRYPTION_KEYS`, dalam bentuk ring yang lain: `keyId:base64`, kunci pertama menulis, semua kunci membaca, masing-masing 32 byte acak, tanpa bawaan. Ring ini harus berbeda dari setiap ring lain. Ia diberikan ke proses web dan ke job enkripsi ulang, tidak ke job lain. Tanpa ring tidak ada kunci yang diterbitkan dan tidak ada kunci node yang diterima, dan rahasia bersama tetap jalan seperti hari ini.

### 3. Permintaannya: node mana, kunci mana, apa yang ditandatangani

Versi tanda tangan baru, v3. Header v2 tetap, dan dua ditambahkan:

| Header                      | v3                                                                                |
| --------------------------- | --------------------------------------------------------------------------------- |
| `X-AWCMS-Tenant-ID`         | Seperti hari ini                                                                  |
| `X-AWCMS-Node-ID`           | Seperti hari ini, kode node                                                       |
| `X-AWCMS-Key-ID`            | Baru: id kunci. Server memakai kunci itu dan tidak mencoba yang lain              |
| `X-AWCMS-Timestamp`         | Hanya `YYYY-MM-DDTHH:MM:SSZ`                                                      |
| `X-AWCMS-Nonce`             | Baru: 16 sampai 128 karakter dari `A-Z a-z 0-9 _ . : -`, yang baru tiap percobaan |
| `X-AWCMS-Signature-Version` | `3`                                                                               |
| `X-AWCMS-Signature`         | HMAC-SHA256 dalam heksadesimal atas baris di bawah                                |

Sembilan baris, disambung dengan line feed, tanpa line feed di akhir:

```text
AWCMS-SYNC-V3
<METHOD>
<path>
<tenantId>
<nodeCode>
<keyId>
<timestamp>
<nonce>
<SHA-256 of the received body bytes, lower-case hex>
```

- **Metode dan path terikat.** Path-nya konstanta milik rute, misalnya `/api/v1/sync/push`, sesuai aturan ADR-0177. Proxy harus meneruskannya tanpa perubahan. Tidak ada rute sinkronisasi yang membaca query string, jadi permintaan v3 yang membawanya ditolak.
- **Body di-hash seperti diterima**, sebelum didekode.
- Nilai header tidak bisa memuat line feed, jadi barisnya tidak bisa bergeser. Baris pertama memisahkan pemakaian ini dari HMAC lain.

v2 dengan kunci milik node tetap boleh selama peralihan (keputusan 3). v2 tidak punya id kunci, jadi server mencoba kunci hidup node itu, paling banyak dua.

**Urutan pemeriksaan:** saklar dan bentuk header, jendela waktu, batas untuk sumber yang gagal, lalu satu transaksi: baca kunci, bandingkan dalam waktu tetap, simpan nonce, periksa status node, kerjakan. Node yang tidak dikenal, kunci yang tidak ada, kunci yang dicabut, dan tanda tangan yang salah mendapat `401` yang sama. Alasannya masuk ke log server. Tanda tangan sah dari node yang tidak aktif tetap mendapat `403`.

Memeriksa tanda tangan memerlukan satu pembacaan berindeks. Batas untuk sumber yang gagal di bagian 7 membatasinya.

### 4. Rotasi, pencabutan, dan penyambungan kembali

**Rotasi dengan masa tumpang tindih.** Administrator menerbitkan kunci kedua sementara yang pertama masih berlaku. Masa tumpang tindih dimulai **saat kunci baru pertama kali dipakai**, bukan saat diterbitkan. Sejak itu kunci lama berlaku selama `overlap_days`: bawaan 7, dari 0 sampai 30. Node yang offline berbulan-bulan tetap memegang kunci lamanya, karena belum pernah memakai yang baru. Layar menandai kunci yang belum dipakai 30 hari setelah diterbitkan.

**Pencabutan satu node.** Dua tindakan:

| Tindakan                | Akibat                                                                                | Bisa dibatalkan            |
| ----------------------- | ------------------------------------------------------------------------------------- | -------------------------- |
| Nonaktifkan (sudah ada) | Node mendapat `403` sejak permintaan berikutnya; kuncinya tetap                       | Ya                         |
| Cabut kunci (baru)      | Kunci itu mendapat `401` sejak permintaan berikutnya; ciphertext-nya langsung dihapus | Tidak, terbitkan yang baru |

Node lain tidak merasakan keduanya. Permintaan yang sudah berjalan diselesaikan.

**Node yang kembali terlambat.** Tidak ada yang hilang dari isinya: node menyimpan batch-nya dan mengirimnya lagi dengan `batchId` yang sama.

| Node kembali dengan                                                 | Jawaban                                                                                                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Rahasia bersama, sebelum tanggal akhir                              | Diterima                                                                                                      |
| Rahasia bersama, setelah tanggal akhir atau setelah node ini pindah | `401 SYNC_NODE_KEY_REQUIRED`, hanya bila tanda tangannya benar. Layar menampilkan percobaan itu (keputusan 4) |
| Kunci lamanya, kunci baru belum pernah dipakai                      | Diterima                                                                                                      |
| Kunci yang dicabut atau lewat masa tumpang tindihnya                | `401`. Administrator menerbitkan kunci baru                                                                   |
| Jam yang salah                                                      | `401` seperti hari ini. Node membetulkan jamnya dari header `Date` di jawaban, lalu mencoba lagi              |

### 5. Masa peralihan

**Setiap node punya skema**, disimpan di `awcms_sync_nodes.auth_scheme`:

| Skema     | Yang diterima dari node ini                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `shared`  | Rahasia bersama, atau kunci milik node itu. v1 hanya selama `SYNC_HMAC_ALLOW_LEGACY=true`. Ini nilai setiap node yang sudah ada |
| `node-v2` | Hanya kunci milik node itu, dengan v2 atau v3                                                                                   |
| `node-v3` | Hanya kunci milik node itu, dengan v3                                                                                           |

- **Perpindahannya per node dan naik dengan sendirinya.** Permintaan sah pertama dengan kunci sendiri memindahkan node ke `node-v2` atau `node-v3`. Sejak itu rahasia bersama tidak berlaku lagi untuk kode node itu. Perubahannya diaudit.
- **Skema tidak pernah turun karena sebuah permintaan.** Administrator dapat mengembalikan node ke `shared` selama masa peralihan terbuka, dengan alasan, dan diaudit.
- Bila dua instalasi memakai kode node yang sama, yang kedua berhenti saat yang pertama memakai kuncinya. Operator sebaiknya memberi masing-masing kodenya sendiri lebih dulu.

**Tanggal akhir** adalah setelan deployment, `AWCMS_SYNC_TRANSITION_UNTIL` (sebuah tanggal, akhir hari UTC). Setelahnya hanya `node-v3` yang diterima, `SYNC_HMAC_ALLOW_LEGACY` tidak berpengaruh, dan pendaftaran sendiri berhenti. Tanggal itu milik operator. Tenant tidak bisa mengubahnya. Tanpa tanggal, skema lama tetap diterima dan readiness memperingatkan (keputusan 2). Bila tanggalnya lewat dan laporannya kosong, operator menghapus `AWCMS_SYNC_HMAC_SECRET`. Sejak perubahan ini ketiadaannya bukan lagi galat selama ring terpasang.

**Laporannya** menjawab "siapa yang belum selesai?": per tenant, node aktif di `shared` dan di `node-v2`, masing-masing dengan kontak terakhirnya. Untuk itu `awcms_sync_nodes` mendapat `last_contact_at`, ditulis kelima rute paling banyak sekali per jam, dan `old_scheme_refused_at`. Laporan ini berupa penyaring di `/admin/sync` untuk administrator tenant, dan `bun run sync:nodes:key-report` atas semua tenant untuk operator. Node tanpa kontak selama 30 hari didaftar terpisah, karena merekalah yang menentukan apakah tanggalnya aman.

**Langkah operator:** pasang ring; terbitkan kunci per node; ganti rahasia di konfigurasi node; pantau laporan; perbarui program node ke v3; tetapkan tanggal; hapus rahasia bersama.

### 6. Permintaan berulang

v3 menyimpan setiap nonce di `awcms_sync_node_nonces`, unik per tenant, node, dan nonce, dalam transaksi yang sama dengan pekerjaannya. Bila pekerjaannya dibatalkan, nonce-nya ikut batal. Permintaan kedua dengan nonce yang sama mendapat `401`. Sebuah baris kedaluwarsa setelah 30 menit, lebih dari dua kali jendela waktu terbesar, karena sebuah timestamp boleh mendahului sebesar itu. Pembersihan generik yang sudah ada menghapus baris lama, seperti pada nonce OMES (`sql/159`).

Percobaan ulang setelah jawaban hilang memakai nonce dan timestamp baru dan `batchId` yang sama, jadi idempotensi bekerja seperti hari ini. v2 tidak berubah.

### 7. Batas laju

- **Sumber yang gagal.** Aturan `src/lib/auth/presented-credential.ts`: setelah 30 pemeriksaan gagal dalam satu menit, permintaan berikutnya yang belum terbukti dari alamat itu dilayani satu per satu, sebelum mengambil koneksi. Beberapa node di balik satu alamat tidak saling mengunci.
- **Per node, setelah pemeriksaan.** Anggaran per tenant dan node, `429` dengan `Retry-After`, penghitung dalam proses bila Redis gagal. Dimulai hanya sebagai laporan, karena node yang mengejar ketinggalan memang cepat. Angkanya ditetapkan dari lalu lintas yang diukur, seperti syarat ADR-0193.
- **Node yang menunggu.** 50 per tenant (bagian 1).

### 8. Izin, layar, dan audit

- Izin baru `sync_storage.node_management.create`, `sync_storage.node_keys.create`, dan `sync_storage.node_keys.revoke` (keputusan 6). `node_keys.create` menyatakan `requiresMfaEnrolment`, dan rutenya meminta step-up bila orangnya punya faktor. Mencabut tidak meminta keduanya, supaya tidak melambat saat insiden. Metadata kunci termasuk `node_management.read`.
- **Layar.** Tabel node di `/admin/sync` mendapat skema, umur kunci, kontak terakhir, dan penyaring laporan. Penerbitan membuka dialog yang menampilkan kunci satu kali, dengan tombol salin dan kalimat bahwa kunci itu tidak bisa ditampilkan lagi. Pencabutan menyebut nama node dan apa yang berhenti. Teks dalam dua bahasa; papan ketik dan layar sempit termasuk syarat penerimaan.
- **Audit.** Node dibuat, kunci diterbitkan, kunci dicabut, masa tumpang tindih dimulai, skema berubah karena permintaan (pelaku sistem), skema dikembalikan. Atributnya memuat id node, id kunci, dan alasan, tidak pernah kuncinya. Permintaan satu per satu tidak diaudit. Pemeriksaan yang gagal dicatat di log dengan kode node dan alasannya, paling banyak sekali per jam per node.

### 9. Retensi, cadangan, dan pemeriksaan

- **Kunci.** Ciphertext dihapus saat pencabutan. Barisnya tetap ada sebagai catatan siapa memegang kunci mana dan kapan; jumlahnya sedikit. Tabel ini dinyatakan terbatas menurut rancangan, dan `created_by` serta `revoked_by` masuk daftar data subjek.
- **Nonce.** Pembersihan harian menghapus baris satu hari setelah kedaluwarsa.
- **Cadangan.** Isinya ciphertext, tidak pernah ring-nya. Ring butuh cadangannya sendiri; tanpanya setiap node butuh kunci baru. **Pemulihan menghidupkan lagi kunci yang dicabut setelah cadangan itu dibuat.** Karena itu runbook pemulihan mendapat satu langkah: bandingkan dengan jejak audit atau catatan operator, lalu cabut lagi sebelum sinkronisasi dinyalakan.
- **Enkripsi ulang.** `bun run sync:node-keys:rekey` memindahkan setiap kunci hidup ke kunci ring pertama, dengan peran basis data sendiri, dan hanya mencatat jumlah (ADR-0182 §9). Node tidak merasakan apa pun.

`security:readiness` mendapat:

| Pemeriksaan                                                                              | Hasil                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------ |
| Node punya kunci sendiri dan ring tidak ada, tidak sah, atau dipakai juga di tempat lain | Gagal                                |
| Kunci hidup tidak terdekripsi dengan ring                                                | Gagal                                |
| Hak, kebijakan, fungsi, dan trigger kedua tabel                                          | Dipatok; gagal bila berbeda          |
| Node aktif di `shared` atau `node-v2`                                                    | Peringatan, dengan jumlah per tenant |
| Peralihan terbuka tanpa tanggal                                                          | Peringatan (keputusan 2)             |
| Tanggal lewat dan `AWCMS_SYNC_HMAC_SECRET` masih terpasang                               | Peringatan: hapus                    |
| Kunci berumur lebih dari 365 hari                                                        | Peringatan (keputusan 5)             |

`config:validate` menerima sinkronisasi dengan ring, dengan rahasia bersama, atau dengan keduanya, dan menolaknya tanpa keduanya.

### 10. Rollback

Migrasinya hanya menambah. Rilis sebelumnya mengabaikan tabel dan kolom baru.

- **Sebelum ada node yang punya kunci sendiri:** pasang lagi rilis sebelumnya. Tidak ada langkah lain.
- **Satu node bermasalah dengan kuncinya:** kembalikan ke `shared` dan pulihkan nilai lama di node, selama masa peralihan terbuka.
- **Seluruh rilis ditarik setelah ada node yang pindah:** rilis sebelumnya hanya mengenal rahasia bersama, jadi node yang sudah pindah ditolak sampai nilai lamanya dipulihkan. Simpan rahasia bersama di server dan siapkan untuk setiap node sampai tanggal akhir.
- **Setelah tanggal akhir:** mundurkan tanggalnya, selama rahasia bersama masih ada. Setelah dihapus tidak ada jalan kembali kecuali rahasia bersama baru di setiap node.
- **`security:readiness` setelah `sql/1560`:** rilis sebelumnya tidak mengenal hak `awcms_sync_node_keys` yang dipersempit, jadi pemeriksaan hak peran runtime-nya gagal dan menyebut tabel itu. Itu wajar pada rollback; aplikasi yang berjalan tidak membaca tabel tersebut. Jangan melebarkan hak agar pemeriksaan lama lolos.

## Konsekuensi

- **Positif:** setiap node dikenali dari kuncinya sendiri, yang diterbitkan, diganti, dan dicabut hanya untuk node itu. v3 mengikat metode, path, kunci, dan nonce. Operator melihat node mana yang masih harus pindah.
- **Negatif / trade-off:** satu ring baru untuk disimpan dan dicadangkan, satu job enkripsi ulang, dua tabel, satu pembacaan basis data dan satu penulisan lagi per permintaan, dan pembaruan setiap program node sebelum tanggal akhir.
- **Netral:** protokol push, pull, konflik, dan objek tidak berubah. Tidak ada event baru. ADR-0006 tetap berlaku; "sync HMAC" di dalamnya mendapat satu kunci per node.

## Alternatif yang dipertimbangkan

- **Kunci turunan (B) dan kunci asimetris (C)** — lihat bagian 1.
- **Menyimpan hash dari kunci** — server tidak bisa memeriksa HMAC dengannya. Mengirim kuncinya sendiri di setiap permintaan memungkinkan hash, tetapi setiap permintaan lalu membawa kunci itu dan body tidak lagi dilindungi olehnya.
- **Satu rahasia per tenant** — tetap satu nilai untuk beberapa node.
- **Mutual TLS** — memindahkan identitas ke proxy, butuh otoritas sertifikat, dan tidak cocok untuk deployment yang TLS-nya berakhir di proxy, atau jaringan lokal tanpa TLS.
- **Memakai kredensial mesin (ADR-0049)** — nilainya dikirim di setiap permintaan dan tidak mengikat body, dan berakhir setelah paling lama 365 hari, yang tidak cocok untuk node yang bisa offline.
- **Menerima rahasia bersama dan kunci sendiri berdampingan tanpa perpindahan per node** — node dengan kunci sendiri tidak mendapat apa pun sampai node terakhir pindah.
- **Satu tanggal pindah untuk semua node, tanpa peralihan** — bertentangan dengan keputusan pemilik 2026-12-27.
- **Membiarkan permintaan memilih skema** — permintaan lalu bisa meminta yang lebih lemah. ADR-0177 menolak hal yang sama.

## Keputusan pemilik

Diputuskan 2026-12-27. Pilihan yang tidak diambil dicantumkan dengan alasannya.

1. **Jenis kunci: kunci HMAC acak per node, disimpan terenkripsi.**
   - Pasangan kunci Ed25519: setiap program node butuh kode penandatanganan baru sebelum bisa meninggalkan rahasia bersama. Pilihan ini lebih baik hanya bila hari ini tidak ada node yang berjalan, dan itu tidak diketahui.
   - Kunci turunan dari satu kunci induk: satu nilai mewakili semua node, dan menggantinya berarti kunci baru untuk semuanya.
2. **Tanggal akhir belum ditetapkan: skema lama tetap diterima, dan `security:readiness` memperingatkan.**
   - `config:validate` meminta tanggal: pembaruan berhenti sampai operator memilih satu.
   - Tanggal ditetapkan rilis: node bisa terputus tanpa keputusan di deployment itu.
3. **Kunci sendiri dengan tanda tangan v2: boleh sampai tanggal akhir.**
   - Boleh tanpa akhir: v3 tidak akan pernah diwajibkan.
   - Tidak boleh: tidak ada node yang bisa meninggalkan rahasia bersama sebelum programnya diperbarui.
4. **Node yang kembali dengan skema lama setelah tanggal akhir: ditolak dengan kode yang jelas; administrator menerbitkan kunci.**
   - Paling lama 30 hari lagi untuk satu node itu: rahasia bersama harus tetap terpasang untuknya.
5. **Umur kunci: tidak berakhir sendiri; layar dan `security:readiness` memperingatkan setelah 365 hari.**
   - Berakhir setelah 365 hari: node yang sedang offline pada hari itu butuh bantuan di tempat.
   - Tanggal akhir opsional per kunci: aturan campuran di dalam satu tenant.
6. **Yang menerbitkan dan mencabut: izin baru yang terpisah; menerbitkan butuh faktor kedua yang terdaftar.** Peran owner tenant yang sudah ada mendapatkannya lewat `identity-access:permissions:backfill`.
   - `node_management.update`: setiap orang yang boleh mengganti nama node juga bisa menerbitkan kunci.
   - Hanya operator platform: setiap tenant bergantung pada operator, juga untuk pencabutan.

Tiga angka ikut di dialog: tumpang tindih 7 hari, paling lama 30, dan peringatan sesudah 365 hari. Yang lain adalah usulan ADR ini dan tidak diajukan ke pemilik: 30 hari tanpa kontak, 50 node menunggu per tenant, 30 pemeriksaan gagal per menit, 30 menit untuk nonce. Slice yang membangunnya boleh mengubahnya dengan alasan. Anggaran per node dimulai hanya sebagai laporan dan angkanya diambil dari lalu lintas yang diukur.

## Slice

Setiap slice satu pull request dengan tinjauan keamanannya sendiri. Nomor migrasi dimulai dari 1120; semua migrasi berbagi satu ruang nomor, jadi periksa lagi saat sebuah slice dimulai.

| Slice | Isi                                                                                                                                                                                                              | Migrasi                                     | Ukuran |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------ |
| 1     | Tabel, kolom node, trigger, fungsi pembaca, setelan ring, fungsi tanda tangan v3 dengan vektor uji tetap, patokan readiness. Tidak ada rute yang berubah                                                         | `1120_awcms_sync_node_keys_schema.sql`      | M      |
| 2     | Satu pemeriksaan untuk kelima rute: kunci sendiri dengan v2 dan v3, nonce, perpindahan skema, kontak terakhir, batas laju, OpenAPI. Belum ada node yang punya kunci, jadi deployment yang berjalan tidak berubah | `1121_awcms_sync_node_nonces.sql`           | L      |
| 3     | Membuat node, menerbitkan, mendaftar, dan mencabut kunci, mengembalikan node; izin, audit, OpenAPI                                                                                                               | `1122_awcms_sync_node_keys_permissions.sql` | M      |
| 4     | `/admin/sync`: kolom, penyaring laporan, kedua dialog                                                                                                                                                            | Tidak ada                                   | M      |
| 5     | Tanggal akhir, perintah laporan, peringatan readiness, runbook operator dan pemulihan, contoh penanda tangan untuk pembuat node                                                                                  | Tidak ada                                   | S      |
| 6     | Job enkripsi ulang dengan perannya sendiri.                                                                                                                                                                      | `1123_awcms_sync_node_keys_rekey_role.sql`  | M      |
| 7     | Rilis kemudian, setelah persetujuannya sendiri: skema lama ditolak secara bawaan, v1 dihapus                                                                                                                     | Tidak ada                                   | S      |

Slice 1 sampai 3 berurutan. Slice 5 harus terbit sebelum ada operator yang diminta menetapkan tanggal, dan slice 6 sebelum rotasi ring yang pertama. Uji slice 2 mematok apa yang diminta pemeriksaan baru: kunci milik node itu, metode dan path sesuai yang ditandatangani, nonce-nya baru, kunci belum dicabut dan belum lewat masa tumpang tindihnya, dan node yang sudah pindah memakai kuncinya sendiri. Uji itu juga mematok bahwa node di rahasia bersama tidak merasakan apa pun.

## Slice 1 sebagaimana dibangun (Issue #2569)

Keputusan di atas tidak berubah. Yang ditetapkan atau digeser oleh slice pertama:

- **Migrasi** `1560_awcms_sync_node_keys_schema.sql`; 1120 sudah terpakai. Nomor yang disebut untuk slice berikutnya juga sudah terpakai, jadi masing-masing mengambil nomor kosong berikutnya.
- **`INSERT` menunggu slice 3** (bagian 2 menyebutnya). Belum ada yang menerbitkan kunci, jadi `awcms_app` belum mendapatkannya. Slice 3 memberikannya lewat migrasinya sebagai `INSERT` tingkat kolom pada kolom yang dibutuhkan kunci baru, bukan pada tabel, bersama kode yang menulis dan deklarasi `boundedByDesign` bagian 9 di deskriptor modul (deskriptor hanya boleh mendeklarasikan tabel yang ditulis kodenya).
- **Id kunci di kabel dan di baris yang ditandatangani:** 32 digit heksadesimal huruf kecil yang dibawa teks kunci, tanpa tanda hubung. Node membacanya dari kuncinya sendiri.
- **Fungsi pembaca:** `awcms_sync_node_keys_live(tenant, node_code)`, milik peran NOLOGIN `awcms_sync_node_key_reader`.
- **`config:validate`** memeriksa ring yang diisi. Menerima ring tanpa rahasia bersama (bagian 9) digeser ke slice 2, slice pertama yang rutenya menerima kunci node; sebelum itu, deployment seperti itu tidak bisa sinkron.
- **`security:readiness`** mematok hak, fungsi, trigger, dan peran pemilik, serta persis kolom yang boleh di-update `awcms_app`. Dua pemeriksaan yang butuh kunci hidup (ring hilang atau dipakai bersama, kunci yang tidak terdekripsi) digeser ke slice 3, slice pertama yang menerbitkan kunci.
- **Bentuk tersimpan:** database hanya menerima amplop `field-encryption.ts` (`v2:…`, paling banyak 1024 karakter) untuk kunci yang belum dicabut, jadi kunci yang tidak pernah dienkripsi tidak bisa disimpan. Versi amplop berikutnya membutuhkan migrasi pada check itu.
- **Terikat juga pada node:** associated data-nya adalah tujuan `sync_storage.node_key`, tenant, dan `<id node>:<id kunci>` sebagai id baris (`syncNodeKeyFieldContext`), bukan id kunci saja seperti bagian 2. Ciphertext atau baris yang dipindah ke node lain tidak dapat didekripsi.
- **Pelaku dan akhir masa:** `created_by` dan `revoked_by` adalah tenant user dari tenant yang sama (kunci asing gabungan), dan pencabutan wajib beralasan. Baris yang sudah dicabut final di semua kolom, `first_used_at` ditulis sekali dan `overlap_days` tidak berubah setelah dibuat.
- **Yang diterima fungsi v3:** kode node yang hanya ASCII tercetak (node dengan karakter lain pada kodenya harus diganti nama sebelum bisa menandatangani versi 3), teks kunci persis `awcmsn_<id kunci>_<43 karakter base64url>` dengan id kunci dari baris yang ditandatangani, dan tanda tangan 64 digit heksadesimal huruf kecil.

## Slice 2 sebagaimana dibangun (Issue #2568)

Kelima rute kini berbagi satu pemeriksaan (`application/sync-request.ts`). Belum ada node yang punya kunci, jadi deployment yang berjalan tidak merasakan perubahan.

- **Migrasi** `1710_awcms_sync_node_nonces_schema.sql`.
- **Nonce** disimpan hanya untuk versi 3, karena versi 2 tidak membawanya.
- **Versi lebih rendah sesudah `node-v3`:** versi 2 dengan kunci milik node itu, dengan tanda tangan yang benar, dijawab `401 SYNC_NODE_KEY_REQUIRED` dan mengisi `old_scheme_refused_at`. Begitu juga rahasia bersama sesudah node berpindah.
- **Anggaran per node** hanya laporan dan dimulai pada 600 permintaan per menit, angka `machine_bulk` ADR-0193. Ia mencatat log dan tidak pernah menolak. Tanda tangan yang gagal dihitung terhadap sumbernya.
- **Node menunggu** berstatus tidak aktif, belum pernah push, pull, atau berkontak, dan tidak pernah diubah sejak mendaftar (`updated_at = created_at`). Satu tenant punya paling banyak 50. Kontak pertama yang dipalsukan bisa memenuhi daftar itu dan tidak ada yang mengosongkannya sendiri; administrator membebaskan tempat dengan menyimpan sebuah node lewat `PATCH /api/v1/sync/nodes/{id}` (misalnya `{"status":"inactive"}`).
- **Upgrade:** node yang mendaftar sendiri dan belum pernah diubah atau dilayani ikut dihitung dalam 50 sejak upgrade, setua apa pun. Tenant dengan 50 atau lebih node seperti itu menolak pendaftaran baru sampai administrator menyimpan sebagian.
- **Ring tanpa rahasia bersama** diterima oleh `config:validate` dan `security:readiness`.

### Digeser ke slice 3: aktivasi hanya dengan kunci sendiri

**Keputusan pemilik, 2027-01-02** (dialog pilihan di sesi koordinator). Aturan bagian 1, "node yang mendaftar dengan cara ini sesudah perubahan ini baru bisa diaktifkan setelah punya kunci sendiri", tidak termasuk slice 2. Tidak ada yang bisa menerbitkan kunci sebelum slice 3, jadi menerapkannya sekarang mengunci setiap node baru.

**Kewajiban slice 3:** tegakkan aturan itu dalam perubahan yang sama yang bisa menerbitkan kunci, dengan uji negatif. Sampai saat itu administrator masih bisa mengaktifkan node baru yang tidak punya kunci, dan node itu memakai rahasia bersama.

**Selesai di slice 3** (lihat di bawah).

## Slice 3 sebagaimana dibangun (Issue #2568)

- **Migrasi** `1910_awcms_sync_node_keys_issue.sql` (kolom `awcms_sync_nodes.registration`, `INSERT` tingkat kolom pada tabel kunci) dan `1911_awcms_sync_node_keys_permissions.sql`.
- **Rute:** `POST /api/v1/sync/nodes` (`node_management.create`), `GET` dan `POST /api/v1/sync/nodes/{id}/keys` (`node_management.read`, `node_keys.create`), `POST .../keys/{keyId}/revoke` (`node_keys.revoke`), `POST /api/v1/sync/nodes/{id}/shared-scheme` (`node_keys.create`).
- **Penerbitan** menuntut pendaftaran MFA dan step-up bagi orang yang punya faktor, tidak menerima `Idempotency-Key`, dan menjawab kuncinya satu kali. **Pencabutan** tidak menuntut faktor maupun step-up, dan menerima `Idempotency-Key`.
- **Aturan aktivasi:** `registration` bernilai `legacy` untuk baris yang sudah ada, `self` untuk node yang didaftarkan oleh permintaan, `admin` untuk yang dibuat. Node `self` yang belum aktif hanya diaktifkan bila punya kunci yang tidak dicabut dan belum melewati masa tumpang tindih (`409 SYNC_NODE_HAS_NO_KEY`). Check basis data menjaga node `admin` tidak pernah `shared`, dan readiness memaku default `self`.
- **Aktivasi mengakhiri rahasia bersama** (keputusan pemilik, 2027-01-02, dialog pilihan): mengaktifkan node `self` yang masih `shared` menetapkan `node-v2` dalam pembaruan yang sama dan diaudit. Tanpa ini, siapa pun pemegang rahasia bersama, termasuk pihak dari tenant lain dalam deployment yang sama, dapat berbicara atas nama node itu sampai kuncinya pertama dipakai. Karena itu mencabut kunci yang belum dipakai tidak mengembalikan rahasia bersama.
- **Prasyarat** (diterima pemilik, 2027-01-02): mengaktifkan node yang baru mendaftar memerlukan ring kunci, `AUTH_MFA_ENABLED=true`, faktor MFA yang terdaftar bagi orang yang menerbitkan kunci, dan backfill izin. Deployment tanpa itu tidak bisa mengaktifkan node baru.
- **Mengembalikan node:** ADR ini tidak menyebut izinnya. Slice ini memakai yang paling ketat, `node_keys.create` dengan step-up, dan sebuah alasan (diterima pemilik, 2027-01-02). Node yang dibuat administrator ditolak (`409 SYNC_NODE_NEVER_SHARED`). Menonaktifkan lalu mengaktifkan lagi node `self` yang dikembalikan memindahkannya ke `node-v2` lagi.
- **Kode node yang tidak bisa menandatangani versi 3** (di luar ASCII tercetak) bisa diganti sekali menjadi kode yang bisa, lewat `PATCH` dan `nodeCode`. Kode lain tidak bisa diubah. Node baru hanya menerima ASCII tercetak.
- **Kunci kedaluwarsa** dicabut dan dihapus isinya saat kunci berikutnya diterbitkan, sehingga tempatnya di antara dua kunci bebas.
- **Pendaftaran yang kalah balapan** dengan node yang dibuat diperiksa menurut skema node itu, bukan sebagai node rahasia bersama.
- **Readiness** memeriksa bahwa kunci hidup punya ring dan bisa didekripsi dengannya.
- **Tersisa:** mengembalikan node tidak memeriksa bahwa rahasia bersama ada; slice 5 juga harus menolaknya sesudah tanggal akhir.
