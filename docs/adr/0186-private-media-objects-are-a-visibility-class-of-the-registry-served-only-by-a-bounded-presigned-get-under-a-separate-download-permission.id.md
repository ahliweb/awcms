🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.md)

<!-- i18n-source-hash: sha256:990a7430bc69badba68949c7b9848c92d90b676e8083dc2ea0a87070f086c064 -->

# ADR-0186 — Objek media privat adalah kelas `visibility` dari registry, hanya dilayani oleh presigned GET berbatas di bawah permission download yang terpisah

- **Status:** Diterima
- **Tinjauan:** diterima pemilik pada 2026-12-08 dengan rekomendasi pada tiap pertanyaan terbuka; jawabannya ada di bagian Keputusan pemilik. Perubahan ini sendiri tanpa kode dan tanpa migrasi.
- **Tanggal:** 2026-12-08
- **Pengambil keputusan:** ahliweb (pemilik). Diputuskan 2026-12-08 00:16 WIB, tercatat di Issue #1745: kelas objek privat diadmisi sebagai kapabilitas repo ini, "ADR admission dulu". ADR ini adalah admisi itu; rinciannya diterima pemilik secara terpisah.
- **Terkait:** Issue [#1745](https://github.com/ahliweb/awcms/issues/1745) (keputusan ini; pelacak hilir ahliweb/awcms-one#420 butir A), [ADR-0036](0036-media-library-module-admission-ownership-inversion.md) (media_library memiliki registry dan kapabilitasnya), [ADR-0056](0056-media-library-admin-surface.md) (siklus hidup objek dan `/admin/media`), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md) (otorisasi lewat `authorizeInTransaction`), [ADR-0006](0006-offline-first-sync-outbox.md) (outbox; provider di luar transaksi), Issue #1120/#1132 (job menerima secret yang dapat dijangkau graf impornya), `sql/152` (preseden permission media high-risk yang dapat diberikan terpisah).

## Konteks

Embed hilir repo ini membutuhkan media yang **tidak punya URL publik permanen** dan hanya dilayani lewat tautan berumur pendek yang membawa kredensial. Ia menyimpannya sebagai divergensi lokal tetap dalam pita migrasi yang terurut setelah semua berkas upstream (migrations `880`, `881`) ditambah empat berkas yang diedit. Setiap berkas itu dapat berkonflik pada subtree pull berikutnya (Issue #1745). Pemilik memutuskan mengadopsi kapabilitas ini di sini.

Yang dilakukan kode hari ini, diverifikasi pada `origin/main`:

- **Registry hanya punya satu kelas objek: publik.** `awcms_news_media_objects.public_url` adalah `text NOT NULL` (`sql/041`) dan dibangun saat baris dibuat dari `NEWS_MEDIA_R2_PUBLIC_BASE_URL` ditambah kunci objek. Setiap objek ditulis ke satu bucket yang dilayani deployment lewat base URL itu.
- **"Aman direferensikan" hanyalah fungsi dari `status`.** `isNewsMediaObjectSafeForPublicReference(status)` (`media-object-directory.ts`) bernilai benar untuk `verified` dan `attached`. Ia tak mengenal visibilitas, dan ia aturan di balik `media-reference-safety.ts`, `media-library-port-adapter.ts`, serta gerbang referensi `blog_content` (post, halaman, seksi beranda, penempatan iklan, thumbnail video, logo institusi, gambar SEO), `seo_distribution`, `social_publishing` dan `theming`.
- **Membaca metadata adalah ambang rendah.** `media_library.media.read` menggerbangi `GET /api/v1/media/objects`, yang me-resolve referensi dan dapat dipenuhi kredensial mesin (header `sql/152` sudah mencatat bahwa permukaan baca ini menghadap publik). Permission yang aman diberikan ke mesin untuk _membaca metadata_ tidak boleh sekaligus mencetak tautan yang melayani byte privat.
- **Tidak ada presigned GET.** `media-r2-client.ts` punya `presignUploadUrl` (komputasi HMAC lokal, tanpa panggilan jaringan) dan `getObject` streaming berbatas untuk verifikasi sisi server. Tak ada yang menyerahkan byte ke browser.
- **Bucket adalah batas publik.** Bucket yang diekspos lewat custom domain melayani setiap kunci di dalamnya. Objek privat tidak boleh sekadar baris berbendera di bucket itu: satu aturan routing, aturan cache, atau ACL yang keliru membuatnya publik.
- **Job dan impor.** `media-reference-safety.ts` harus tetap bebas dari berkas konfigurasi pembawa kredensial karena `blog:legacy:import` mengimpornya, dan `ops/run-job.sh` memberi job setiap secret yang dijangkau graf impornya (`tests/jobs-env-scoped-reach.test.ts` menjaganya).

## Keputusan

### 1. Kelas `visibility` pada baris registry yang ada

`awcms_news_media_objects` mendapat `visibility text NOT NULL DEFAULT 'public'` dengan `CHECK (visibility IN ('public','private'))`. Baris yang ada menjadi `public` (perubahan metadata saja). Ia **bukan** boolean (kelas ketiga dapat ditambah lewat CHECK yang dilebarkan) dan **bukan** tabel kedua: siklus hidup, rekonsiliasi orphan, purge, RLS, kolom `owner_*`, dan FK komposit keras dari penempatan iklan tetap di satu tempat.

### 2. `public_url` menjadi nullable, diikat oleh CHECK

`public_url` melepas `NOT NULL`, dan satu CHECK mengikatnya ke kelas: `(visibility = 'public' AND public_url IS NOT NULL) OR (visibility = 'private' AND public_url IS NULL)`. Objek privat **tidak punya** URL apa pun di baris: tak ada placeholder yang tidak boleh dilayani, tak ada URL "internal" yang bisa dirender konsumen secara keliru. Base URL publik tidak pernah dipakai pada kunci privat.

### 3. Byte privat tinggal di bucket privat terpisah

Objek privat ditulis ke **bucket R2 terpisah** tanpa domain publik (`NEWS_MEDIA_R2_PRIVATE_BUCKET`, dengan pasangan access key sendiri yang dibatasi ke bucket itu). `bucket_name` pada baris mencatat bucket mana yang menyimpannya; bentuk kunci (`news-media/{tenantId}/{yyyy}/{mm}/{uuid}.{ext}`) tidak berubah, sehingga CHECK kunci yang ada tetap berlaku. Kredensial privat dibaca **hanya** di `media-r2-config.ts`; `media-r2-public-config.ts` hanya membawa angka (di bawah). `media-r2-separation.ts` mendapat pelanggaran baru: bucket privat sama dengan bucket publik, dan bucket privat sama dengan bucket R2 `sync-storage`. Kesiapan gagal-tertutup: deployment tanpa bucket privat melaporkan media privat **tidak tersedia**, dan sesi unggah yang meminta `private` ditolak.

### 4. Visibilitas ditetapkan sekali, saat pembuatan

`visibility` dipilih ketika sesi unggah membuat baris dan **tidak dapat berubah sesudahnya**. Sebuah trigger menolak UPDATE kolom itu. Menjadikan objek privat publik memerlukan salinan ke bucket publik dan baris baru; menjadikan objek publik privat tidak dapat menarik kembali URL yang sudah dilayani atau di-cache. Keduanya adalah objek baru, bukan membalik bendera. Objek privat juga **tidak dapat `attached`** (`owner_consistency_check` yang ada mengikat `attached` ke konsumen publik): `CHECK (visibility = 'public' OR status <> 'attached')`, sehingga konsumen yang bug pun tak bisa mengaitkannya.

### 5. Permission terpisah: `media_library.media.download`

Permission baru bercakupan tenant, action `download`, activity `media`, dideklarasikan di `module.ts`, di-seed migrasi, dicantumkan HIGH-RISK di `access-control.ts` di samping `adjudicate_rights`. `media.read` **tidak** cukup, karena alasan di Konteks: ia ambang metadata dan dapat dipenuhi kredensial mesin pada permukaan baca yang menghadap publik. Mencetak tautan yang melayani byte privat adalah kapabilitas yang berbeda dan lebih bernilai, sehingga kredensial mesin hanya memilikinya bila seseorang sengaja memberikannya. Ia mengikuti preseden seed `sql/152` (baris bercakupan tenant; `owner` tenant baru menerimanya lewat grant blanket; tak ada peran lain yang menerimanya secara default).

### 6. Presigned GET berbatas, dicetak oleh satu endpoint

`POST /api/v1/media/objects/{id}/download-url`, body `{ "ttlSeconds"?: integer }`, respons `{ "url": string, "expiresAt": string }` dengan `Cache-Control: no-store`.

- Otorisasi memakai `authorizeInTransaction` dengan `media_library.media.download` (default-deny, ABAC, konteks tenant, RLS FORCE pada pembacaan).
- Objek yang layak: tenant sama, `visibility = 'private'`, `status = 'verified'` (objek privat tidak pernah `attached`, bagian 4), tidak soft-deleted. Tidak ditemukan, tenant lain, soft-deleted, dan belum terverifikasi semuanya dijawab satu `404` seragam (tanpa oracle keberadaan). Objek **publik** dijawab `409 MEDIA_NOT_PRIVATE` (pemanggil sudah memegang `public_url`-nya, tak ada yang terungkap).
- URL ditandatangani terhadap bucket **privat** dengan `method: GET`, `mime_type` tersimpan sebagai `response-content-type`, dan `response-content-disposition: attachment` ditetapkan server (klien tak dapat memilih render inline atas byte tersimpan).
- **TTL.** Konfigurasi `presignedDownloadTtlSeconds` (default 300) berada di `media-r2-public-config.ts` di samping TTL lain (angka, bukan secret) dengan batas atas `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` (default 900). `media-r2-config.ts` membawa `boundPresignedDownloadTtlSeconds` (nilai permintaan di-clamp ke batas atas; kosong, nol, negatif, atau bukan bilangan bulat memakai default) dan `isPresignedDownloadTtlTooLong` (peringatan `security:readiness` bila nilai deployment melebihi batas atas). Respons menyebut TTL yang diberikan, sehingga permintaan yang di-clamp terlihat, bukan galat. **Catatan implementasi (audit S2, PR #1875):** 900 dtk juga batas atas MUTLAK di kode (`NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`): variabel lingkungan hanya dapat menurunkannya, batas efektif adalah `min(env, 900)`, dan `security:readiness` serta `config:validate` melaporkan nilai di atas 900.
- **Urutan.** Penandatanganan adalah HMAC lokal (tanpa jaringan, jadi ADR-0006 tidak terlibat). Handler mengotorisasi dan menulis baris audit dalam satu transaksi, commit, dan **baru setelah itu** menandatangani dan mengembalikan. Kegagalan setelah commit meninggalkan baris audit tanpa tautan (audit berlebih); kebalikannya (tautan tanpa baris audit) tidak mungkin.
- **Audit.** Satu baris per pencetakan, action `media.download_url.minted`, berisi id objek, TTL yang diberikan, jenis aktor (orang atau kredensial mesin) dan penanda clamp. Tidak pernah URL, tanda tangannya, kunci, atau nama berkas. Penolakan menulis baris decision-log otorisasi yang biasa.
- **Rate limit.** Per principal dan tenant, serta per objek, lewat `src/lib/security/rate-limit.ts`, berkunci pada principal terautentikasi dan bukan nilai yang dipilih pemanggil. Default di Keputusan pemilik 3. **Catatan implementasi (audit S2, PR #1875):** limiter bersama gagal-TERBUKA saat Redis terkonfigurasi tetapi tak terjangkau (ADR-0066, benar untuk login). Endpoint ini memilih `onBackendError: "local"` dan jatuh ke penghitung dalam-proses, sehingga gangguan Redis tidak pernah menghapus satu-satunya rem pencetakan tautan pembawa (per instance, jadi hingga N kali batas dengan N replika sampai Redis pulih). Default untuk pemanggil lain tidak berubah.
- **Idempotency.** Tanpa `Idempotency-Key`: panggilan tidak mengubah state resource, dan pengulangan mencetak tautan berumur pendek baru dan baris audit baru secara sengaja. Ini dinyatakan di operasi OpenAPI agar klien tidak mengharapkan semantik replay. Pembuatan sesi unggah mempertahankan idempotency-nya, dan `visibility` masuk ke fingerprint permintaannya.

### 7. Keamanan referensi memperhitungkan visibilitas, dan objek privat tidak pernah menjadi referensi publik

`isNewsMediaObjectSafeForPublicReference` menerima `{status, visibility}` baris dan benar hanya untuk `visibility = 'public'` dengan status aman. `fetchNewsMediaObjectById` dan saudara-saudaranya mengembalikan `publicUrl: string | null`, sehingga perubahan tipe memaksa setiap konsumen mengambil keputusan saat kompilasi, bukan kejutan saat runtime. `resolveMediaReferences` tidak pernah mengembalikan objek privat (`publicUrl` pada DTO tetap `string` non-null, karena hanya objek publik yang sampai ke sana). Perubahan menjangkau setiap call site yang tercantum di Konteks: adapter port, `blog_content` (gerbang referensi, seksi beranda, penempatan iklan, `institution-logo-reference-gate`, `video-news-thumbnail-reference-gate`, `news-media-reference-gate`, rendering SEO), `seo_distribution`, `social_publishing` dan `theming`. `media-reference-safety.ts` tetap tidak mengimpor `managed-media-readiness`, `media-r2-config`, maupun `media-r2-separation`. Database mengulang aturan itu di tempat yang bisa: `status <> 'attached'` untuk baris privat (bagian 4).

### 8. Rekonsiliasi, purge, dan siklus hidup mengikuti bucket baris

`news-media:reconcile`, sapuan orphan, dan purge registry memilih bucket dan klien dari `visibility` baris. Listing prefiks tenant untuk deteksi orphan-in-R2 berjalan terhadap **kedua** bucket. Deployment dengan bucket privat tak diset melewati baris privat dan melaporkannya, tidak pernah menghapus lewat bucket yang salah. Soft delete, restore, dan purge mempertahankan permission-nya; `media.download` tidak mengimplikasikan satu pun. **Catatan implementasi (S3):** job memegang pasangan kunci privat (dipindah dari `WEB_ONLY` ke `JOB_SCOPED` hanya untuk `news-media:reconcile`) dan membacanya di `private-media-job-storage.ts`, yang memuat pemeriksaan yang bisa dilakukan job dengan apa yang dipegangnya (blok aktif, empat pengaturan, bucket dan pasangan kunci privat masing-masing berbeda dari yang publik) dan sengaja tidak membandingkan dengan pasangan `sync-storage`, yang akan menyerahkan dua secret lagi ke job; perbandingan itu tetap milik proses web dan `security:readiness`. Baris privat hanya direkonsiliasi terhadap bucket tempat ia dicatat; sisanya dilewati dan dihitung (`privateRowsSkipped`). Purge registri tidak perlu diubah: tombstone-nya berkunci kunci objek (uuid), sehingga ia melindungi byte privat 30 hari juga. Tidak perlu migrasi. Pembuatan sesi unggah belum punya `Idempotency-Key`, sehingga "`visibility` ikut sidik jari permintaan" di bagian 6 tidak punya sidik jari untuk diikuti.

### 9. Migrasi, dalam rentang `890`-`899`

Issue #1745 mencadangkan `890`-`899` (`880`/`881` dipakai Issue #1842). Baris ledger hilir **diganti nama** saat sync yang mengadopsi ini, dan isi berkas **identik byte** dengan berkas hilir (kriteria penerimaan), sehingga dua berkas pertama membawa persis yang dibawa pasangan hilir dan semua yang baru masuk ke berkas ketiga:

- migration `890` kolom `visibility`, `public_url` nullable, CHECK pengikat (identik byte dengan `880` hilir).
- migration `891` permission `media_library.media.download` (identik byte dengan `881` hilir).
- migration `892` pengerasan yang ditambah ADR ini: trigger set-once (bagian 4) dan `CHECK (visibility = 'public' OR status <> 'attached')`.
- migrations `893`-`899` dicadangkan.

Pelaksana harus membaca byte hilir sebelum menulis `890`/`891`. Bila berbeda dari bagian 1-2 dan 5, **byte hilir menang untuk 890/891** dan perbedaannya direkonsiliasi di `892`. Database yang sudah menerapkan berkas hilir hanya perlu penggantian nama ledger (`880` ke `890`, `881` ke `891`); `892` lalu diterapkan seperti biasa. Migrasi terapan tetap immutable.

### 10. Rollout, tes, dan audit keamanan

Slice, masing-masing PR sendiri: **S0** ADR ini. **S1** migrasi `890`-`892`, tipe directory, keamanan referensi yang sadar visibilitas, dan setiap call site konsumen. **S2** konfigurasi dan pemisahan bucket privat, metode klien presigned GET, permission, endpoint, audit dan rate limit, OpenAPI. **S3** sesi unggah dengan `visibility`, reconcile dan purge lintas kedua bucket. **S4** `/admin/media` (lencana visibilitas, tanpa salin-URL pada baris privat, aksi unduh hanya dengan permission) dan dokumen. Tes berbasis mutasi: rusak kontrolnya, lihat tes gagal, pulihkan. Masing-masing harus memerah:

- hapus pemeriksaan visibilitas di `isNewsMediaObjectSafeForPublicReference`: objek privat ter-resolve lewat port dan setiap gerbang konsumen;
- hapus CHECK bagian 2, trigger set-once, atau CHECK `attached`: penulisan SQL langsung berhasil;
- jaga endpoint dengan `media.read` bukan `media.download`: kredensial baca-saja mencetak tautan;
- hapus clamp, atau terima TTL di atas batas: TTL yang diberikan melampauinya;
- lebarkan penolakan seragam (badan atau kelas waktu berbeda untuk tidak ada, asing, soft-deleted, belum terverifikasi): muncul oracle;
- tandatangani terhadap bucket publik, atau biarkan base URL publik berlaku pada kunci privat;
- masukkan URL atau tanda tangannya ke baris audit, baris log, atau galat;
- biarkan jalur impor job menjangkau kredensial privat (`jobs-env-scoped-reach`);
- arahkan purge baris privat lewat bucket publik.

Tes terikat role login sebagai role sungguhan, bukan superuser. `awcms-security-auditor` meninjau S2 sebelum merge (kredensial baru, tautan bearer baru, permission high-risk baru).

## Opsi yang ditolak

- **Prefiks kunci privat di dalam bucket publik.** Satu kesalahan aturan custom-domain, aturan cache, atau ACL membuat semua objek privat publik, dan base URL publik dapat dipakai jalur kode yang lupa prefiks. Pemisahan per bucket menjadikan "publik" sifat bucket, bukan sebuah string.
- **Menggerbangi unduhan dengan `media.read`.** Ditolak: `media.read` dapat dipenuhi kredensial mesin pada permukaan baca yang menghadap publik (`sql/152`). Ia membuat "boleh membaca metadata" sama dengan "boleh mengambil byte privat".
- **Streaming byte lewat aplikasi** alih-alih presigned GET. Ia menghabiskan bandwidth dan memori aplikasi pada setiap unduhan, perlu batas ukuran dan anti-abuse sendiri, dan menggandakan yang sudah dilakukan R2 dengan URL bertanda tangan. Ia tetap menjadi cadangan bila suatu deployment tak dapat menjangkau R2 dari browser.
- **Tabel terpisah untuk objek privat.** Menggandakan siklus hidup, rekonsiliasi, purge, RLS, dan FK komposit, dan setiap konsumen harus mengenal dua tabel.
- **Boolean `is_private`.** Tidak dapat tumbuh ke kelas ketiga tanpa perubahan kolom; kelas teks dengan CHECK bisa.
- **Visibilitas yang dapat diubah.** Pembalikan publik-ke-privat tak dapat menarik URL yang sudah dilayani atau di-cache; pembalikan privat-ke-publik tetap perlu salinan bucket.
- **`public_url` placeholder untuk baris privat.** Desain hilir menolaknya dengan alasan yang benar: nilai yang "tidak boleh dilayani" akhirnya dilayani.
- **Mempertahankan divergensi hilir.** Setiap subtree pull berisiko konflik di pita migrasi dan empat berkas yang diedit; pemilik memilih adopsi.
- **Tautan bertanda tangan berumur panjang atau tak kedaluwarsa.** Tautan bearer adalah kredensial; semakin pendek jendelanya, semakin kecil nilai tautan yang bocor.

## Konsekuensi

- Positif: embed hilir melepas pita migrasi dan empat berkas yang diedit; objek privat tak dapat direferensikan permukaan publik mana pun, ditegakkan di sistem tipe, aturan referensi, dan database; tautan hanya dicetak di bawah permission yang tidak dipegang mesin secara default; setiap pencetakan diaudit; TTL punya batas atas dan peringatan kesiapan.
- Biaya: satu bucket dan pasangan kredensial baru per deployment yang menginginkan media privat; perubahan signature pada fungsi keamanan referensi yang menyentuh setiap konsumen; reconcile dan purge sadar-dua-bucket; satu permission high-risk baru.
- Negatif: media privat **tidak tersedia** pada deployment tanpa bucket privat (gagal-tertutup, disengaja). Tautan yang bocor berlaku hingga TTL-nya habis; tak ada pencabutan URL bertanda tangan, hanya jendela pendek.
- Netral: kontrak resolusi publik yang beku (`GET /api/v1/media/objects`) tidak berubah, karena objek privat tak pernah sampai ke sana; respons daftar dan detail admin mendapat `visibility` dan `publicUrl` nullable, dikonfirmasi terhadap fragmen OpenAPI di S1.

## Risiko

- **Identik byte dengan berkas hilir** tidak dapat diverifikasi dari repo ini. S1 dimulai dengan membacanya; perbedaan dilaporkan, tidak ditebak.
- **CHECK `attached` terhadap alur yang ada.** Konsumen yang menandai objek privat `attached` kini mendapat pelanggaran check; S1 memetakannya ke penolakan yang jelas dan rencana tes mencakupnya.
- **Tautan basi.** Soft delete atau purge objek tidak membatalkan tautan yang sudah dicetak; ia lapuk pada TTL-nya.
- **Satu pasangan kredensial per bucket.** Pasangan privat harus dibatasi ke bucket privat saja; pemeriksaan kesiapan tak dapat melihat kebijakan R2, sehingga runbook menyatakannya dan S2 mencatatnya sebagai langkah operator.
- **Urutan ketergantungan.** Purge registry (Issue #1819, PR #1840) terbuka dan menyentuh baris yang sama; S3 di-rebase di atasnya dan tidak menyalin penanganan bucket-nya.

## Keputusan pemilik (2026-12-08)

Pemilik menerima ADR ini pada 2026-12-08 dengan rekomendasi pada masing-masing dari empat pertanyaan (tercatat di Issue #1745):

1. **Keputusan pemilik 1.** TTL default 300 dtk, batas atas 900 dtk (bagian 6).
2. **Keputusan pemilik 2.** Bucket R2 privat terpisah, bukan prefiks kunci (bagian 3).
3. **Keputusan pemilik 3.** Rate limit 30 pencetakan per menit per principal dan tenant, dan 10 per menit per objek (bagian 6).
4. **Keputusan pemilik 4.** Tenant yang ada mengikuti perlakuan `sql/152`, tanpa backfill (bagian 5).

## Amendemen

- **2026-12-26: finalize menyimpan salinan.** Untuk kedua kelas, byte yang diverifikasi finalize ditulis ke kunci baru di bucket milik baris itu sendiri, baris dialihkan ke kunci itu dalam transaksi yang menandainya `verified`, dan unggahannya dihapus sesudahnya (atau belakangan oleh rekonsiliasi). URL unggah tetap sah selama TTL-nya, jadi sebuah baris tidak boleh terus menyebut kunci yang bisa ditulis URL itu. Ditolak: unggahan bersyarat atau sekali pakai (PUT yang ditandatangani tidak punya sifat itu), dan job belakangan yang membandingkan checksum (ia menemukan penggantian setelah sempat disajikan). Pasangan kunci privat sudah menandatangani unggahan, jadi tidak perlu izin baru. Tanpa migrasi: baris yang terverifikasi sebelumnya tetap memakai kuncinya.
