🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:32d7d572938b7987170e7cc0e68e4d5e8bce9bd6ce2e87fd5bccf8e2dee696fc -->

# media_library

Tenant-scoped media object registry and upload flow — a System Foundation module
reusable by every website module ([ADR-0036](../../../docs/adr/0036-media-library-module-admission-ownership-inversion.md),
adapting awcms-micro ADR-0026).

## Origin — an ownership inversion, not a fresh port

This module was created by **extracting the media registry out of `news_portal`**.
Before ADR-0036, `news_portal` owned the registry (because the epic that needed
media happened to be the news portal) and exposed it as the `news_media`
capability; a brochure-site tenant (`blog_content` + `tenant_domain`, no news
portal) therefore had no managed media at all.

The coupling lived in the port contract itself
(`NewsMediaPort.isFullOnlineR2ModeActiveForTenant` — a `news_portal` editorial
question), so the port was **split**, not just renamed. `media_library` now owns:

- the registry table `awcms_news_media_objects` (kept its name deliberately — §3
  of the ADR: a hard composite FK from `awcms_news_portal_ad_placements` plus
  three migrations reference it), migrations `041`/`042`/`045`;
- the presigned direct-to-R2 upload/finalize/cancel flow
  (`/api/v1/media/news-images/upload-sessions/*`) with real magic-byte MIME
  sniffing and server-side SHA-256 verification;
- the `news-media:reconcile` background job (command name kept);
- the `media_library` capability (`_shared/ports/media-library-port.ts`,
  `MediaLibraryPort`), consumed by `blog_content` (optional) and `news_portal`
  (required — ad placements FK a media object).

`news_portal` keeps homepage sections + ad placements (and, where ported, the
R2-only editorial preset); it now **consumes** `media_library`.

## Managed-media enforcement (ADR-0036 step 5a) — one-way by construction

"Must this tenant's media references be registry-backed?" is answered by two
halves that both must hold:

1. **Deployment readiness** — `domain/managed-media-readiness.ts`
   (`evaluateManagedMediaReadiness`), pure: R2 enabled, config complete, and
   separated from `sync-storage`'s own `R2_*` credentials. Reason-code strings
   are identical to `news-portal-preset-readiness.ts`'s (the media half was
   carved out of it, and it now composes this).
2. **Per-tenant opt-in** — `application/media-library-tenant-state.ts`
   (`awcms_media_library_tenant_state`, migration `053`, RLS FORCE). The only
   writer is `markManagedMediaEnforced`, called only from the sanctioned entry
   point `application/enable-managed-media-enforcement.ts`, exposed as
   `POST /api/v1/media/enforcement` (permission `media_library.enforcement.enable`).

**Enforcement is one-way.** There is no `disable` action, no unmark function, and
no DELETE against the state table anywhere — a tenant able to switch its own media
validation off is the exploit `sql/043`'s header records as
confirmed-exploitable. The only rollback is a deployment-level `NEWS_MEDIA_R2_*`
change (fail-closed via readiness). Guarded by
`tests/media-enforcement-one-way.test.ts`.

## Batas ukuran upload dan kompresi di peramban (Issue #1221)

**Ukuran maksimum default satu gambar yang diunggah adalah 2 MiB (2.097.152
byte).** Sebelumnya 10 MiB. Atur `NEWS_MEDIA_R2_MAX_UPLOAD_BYTES` (bilangan bulat
positif dalam byte; nilai yang salah bentuk kembali ke default) untuk
mengubahnya per deployment — misalnya `10485760` untuk mempertahankan batas lama.
Deployment yang sudah mengatur variabel ini tidak terpengaruh. Batas yang sama
berlaku untuk semua tipe gambar yang diizinkan; tidak ada batas per tipe.

**Server tetap sumber kebenaran, dan itu tidak berubah.** `byteSize` yang
diklaim diperiksa saat sesi upload dibuat (`domain/media-upload-session-validation.ts`,
`400 VALIDATION_ERROR` bila melebihi batas), dan objek yang sebenarnya diukur lagi
saat finalize (`application/media-r2-verification.ts`, yang menghentikan
pembacaan begitu melewati batas). Klien yang melewati kompresi, misalnya skrip
yang memanggil API langsung, ditolak bila melebihi batas. Tidak ada pustaka
gambar di sisi server dan alur presigned-upload tidak disentuh: server tidak
pernah men-decode gambar untuk mengecilkannya.

**Yang dilakukan pengunggah admin (`/admin/media`) sebelum mengirim apa pun:**

| Berkas yang dipilih                       | Yang terjadi                                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dalam batas (tipe apa pun yang diizinkan) | Diunggah **apa adanya**. Tanpa penurunan kualitas, dan metadatanya (EXIF, GPS) tetap ada.                                                                                                                         |
| JPEG, PNG, atau WebP melebihi batas       | Di-encode ulang di peramban sampai muat, lalu diunggah. Sesi mengklaim ukuran dan tipe **byte hasil kompresi**, bukan milik berkas asli.                                                                          |
| GIF melebihi batas                        | **Ditolak**, dengan pesan yang menyebut batasnya. GIF tidak pernah di-encode ulang: canvas hanya menggambar satu frame, sehingga animasinya akan hilang tanpa pemberitahuan. GIF dalam batas diunggah apa adanya. |
| WebP atau APNG beranimasi melebihi batas  | **Ditolak**, seperti GIF: dideteksi dari byte header (bukan tipe yang diklaim), karena canvas hanya menggambar satu frame. Di bawah batas, diunggah apa adanya.                                                   |
| SVG, atau tipe lain melebihi batas        | Ditolak. SVG tetap dikecualikan dari daftar izin default (lihat §Keamanan upload SVG).                                                                                                                            |

Cara JPEG, PNG, atau WebP dikompres (`src/lib/ui/media-image-compression-plan.ts`,
perencana murni; `media-image-compression.ts` menjalankan rencananya;
`media-image-compression-browser.ts` adalah adaptor tipis `createImageBitmap` +
canvas):

- **Decode dengan orientasi EXIF diterapkan** (`createImageBitmap(file,
{ imageOrientation: "from-image" })`), sehingga foto ponsel potret tidak
  terunggah miring.
- **Tipe keluaran.** WebP, atau JPEG, mana yang lebih kecil. Gambar dengan
  transparansi hanya WebP, sehingga logo PNG transparan tetap transparan dan
  tidak mendapat kotak hitam. JPEG opak di-encode sebagai keduanya dan yang lebih
  kecil dipakai. Bila peramban tidak bisa meng-encode WebP (ia menjawab PNG),
  gambar opak jatuh ke JPEG, dan gambar bertransparansi ditolak, bukan diratakan.
- **Urutan percobaan:** sisi terpanjang dimulai dari **2560 px** (tidak pernah
  lebih besar dari gambarnya sendiri; **tidak pernah diperbesar**) dan untuk
  tiap sisi terpanjang kualitas turun **0,85, 0,75, 0,65, 0,55, 0,5**; bila masih
  melebihi batas, sisi terpanjang turun ke **1920, 1600, lalu 1280 px** dan
  kualitas diulang. Percobaan pertama yang muat dipakai. **Batas bawahnya 1280
  px pada kualitas 0,5**; gambar yang sudah lebih kecil dari satu langkah tidak
  diperkecil di bawah ukurannya sendiri.
- **Nama berkas mengikuti isinya:** `holiday.png` yang di-encode ulang sebagai
  WebP dikirim sebagai `holiday.webp`.

**EXIF dan GPS dibuang saat di-encode ulang, dengan sengaja.** Menggambar ke
canvas lalu meng-encode-nya menulis berkas baru tanpa metadata, sehingga gambar
hasil kompresi tidak membawa data kamera maupun lokasi. Ini manfaat privasi, dan
hanya berlaku untuk berkas yang dikompres; berkas yang diunggah apa adanya
mempertahankan apa pun yang dimilikinya.

**Kegagalan bersifat eksplisit.** Tidak ada berkas berukuran berlebih yang pernah
dikirim "siapa tahu server mengizinkan". Pengguna diberi tahu, dalam bahasanya dan
dengan menyebut batas, ketika:

- gambar **masih melebihi batas pada batas bawah** (pesan menampilkan ukuran
  terkecil yang tercapai);
- peramban **tidak punya `createImageBitmap` atau encoder canvas** (peramban
  lama tetap bisa mengunggah berkas yang sudah dalam batas);
- gambar **bertransparansi dan peramban tidak bisa meng-encode WebP**;
- berkas **tidak bisa di-decode**, atau memiliki **lebih dari 100 juta piksel**
  (bitmap hasil decode sebesar itu tidak muat di memori tab ponsel).

Berkas yang ditolak tidak pernah membuat sesi upload, sehingga tidak
meninggalkan baris `pending_upload`. Status kompresi ("Mengompres gambar di
peramban Anda (4,2 MiB)…") dan hasilnya ("Dikompres dari 4,2 MiB menjadi 1,6
MiB…") diumumkan lewat region `aria-live="polite"` yang ruangnya sudah
dicadangkan di tata letak.

**Di luar cakupan:** thumbnail atau varian di sisi server, upload video dan
dokumen, batas per tipe, dan perubahan daftar tipe yang diizinkan. Klien API lain
(misalnya `awcms-astro`) harus menjaga unggahannya dalam batas sendiri; hanya
layar media admin yang mengompres. Pengujian: perencana, orkestrasi, dan adaptor
diuji unit dengan fake (`tests/media-image-compression*.test.ts`); perilaku di
peramban sungguhan adalah spec Playwright
`tests/e2e/media-upload-compression.e2e.ts`, yang membutuhkan server dengan
`NEWS_MEDIA_R2_ENABLED=true` dan dilewati bila tidak ada.

## Masa berlaku URL unggah

URL unggah yang ditandatangani berlaku untuk satu kunci objek dan satu tipe konten, dan tetap sah sampai TTL-nya habis. URL itu tidak sekali pakai: pemegangnya dapat mengirim objek lagi selama jendela itu, juga setelah finalize. Hal itu tidak mengubah apa yang disajikan baris terverifikasi, karena **baris terverifikasi tidak pernah menyebut kunci unggah**:

1. Finalize membaca objek yang diunggah satu kali, memeriksa byte itu, lalu menulis byte yang sama (buffer-nya, bukan pembacaan kedua) ke kunci baru di bucket yang sama. Tidak pernah ada URL unggah yang ditandatangani untuk kunci itu.
2. Transaksi yang menandai baris `verified` mengalihkan `object_key` dan `public_url` ke kunci baru. Bila salinan tidak dapat ditulis, jawabannya `502 PROVIDER_ERROR` dan sesinya tetap terbuka untuk dicoba lagi.
3. Objek unggahan dihapus setelah commit. Bila itu gagal (`news-portal.upload-session.finalize.cleanup_deferred` di log), atau bila sesuatu dikirim ke kunci unggah belakangan, objek itu tidak punya baris dan `news-media:reconcile` menghapusnya sebagai `orphanInR2` setelah umurnya melewati `NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS`. Jadi objek yang tiba di kunci unggah setelah finalize dapat bertahan selama itu (bawaan 30 hari, `security:readiness` memberi peringatan di bawah itu) dan sampai run reconcile berikutnya sesudahnya; tanpa `news-media:reconcile` yang terjadwal, objek itu tetap ada.

Jadi `objectKey` di respons pembuatan sesi adalah kunci UNGGAH. Peristiwa audit `news_media.object.verified` menyebut keduanya (`objectKey` dan `uploadObjectKey`). Ambil `objectKey` dan `publicUrl` final dari respons finalize atau pembacaan sesudahnya, jangan dari respons pembuatan. Pengulangan dengan `Idempotency-Key` yang sama mengembalikan kunci final yang sama. Objek privat bekerja dengan cara yang sama di dalam bucket privat, tanpa URL. Objek yang terverifikasi sebelum aturan ini tetap memakai kuncinya; URL unggahnya sudah kedaluwarsa. Penulisan memakai pasangan kunci bucket yang sudah ada, yang juga menandatangani unggahan, jadi tidak ada izin yang ditambahkan.

- `NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS` (bawaan 300) menentukan jendelanya, di bawah batas atas `NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS` (bawaan dan maksimum 3600).
- Biarkan TTL rendah. 300 detik cukup untuk satu unggahan interaktif; naikkan hanya untuk klien yang benar-benar butuh lebih lama, dan tetap jauh di bawah batas atas.
- Yang tersisa: di bucket PUBLIK, objek pada kunci unggah dapat diambil oleh siapa pun yang tahu kunci itu, sebelum diverifikasi dan sampai dihapus. Tidak ada bagian aplikasi yang menautkannya. Jendela untuk menulisnya dibatasi oleh TTL dan oleh izin membuka sesi unggah, dan kunci objek berawalan tenant.

## Layout

```
media-library/
  module.ts                                  # descriptor: system, provides media_library, 12 permissions, reconcile job
  domain/
    media-permissions.ts                     # MEDIA_PERMISSIONS (10) + MEDIA_ENFORCEMENT_PERMISSIONS (2)
    media-r2-config.ts                        # NEWS_MEDIA_R2_* config (names kept), separation-from-sync-storage checks
    managed-media-readiness.ts               # evaluateManagedMediaReadiness (media half of preset readiness)
    media-mime-sniffer.ts | media-svg-safety.ts | media-object-key.ts | media-finalize-decision.ts
    media-upload-session-validation.ts | media-reconciliation-categorization.ts
    media-registry-retention.ts              # MEDIA_REGISTRY_RETENTION_DAYS (180), the purge batch limit
  application/
    media-object-directory.ts                # registry data layer (internal symbols kept: fetchNewsMediaObjectById, ...)
    media-finalize-upload-session.ts | media-r2-verification.ts | media-reconciliation.ts
    media-registry-purge.ts                  # purgeMediaRegistryForAllTenants (Issue #1819, step of news-media:reconcile)
    media-registry-tombstones.ts             # isObjectKeyPurgedWithinGrace: the R2 step's 30-day question
    media-library-port-adapter.ts            # mediaLibraryPortAdapter (imports ONLY media_library)
    media-library-tenant-state.ts            # markManagedMediaEnforced (only writer) + isManagedMediaEnforcedForTenant
    enable-managed-media-enforcement.ts      # sanctioned enforcement-enable entry point (readiness-gated + audited)
  infrastructure/
    media-r2-client.ts
```

## Migrations

| Migration | What                                                                                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `052`     | Repoint permission ownership `news_portal.media.*` → `media_library.media.*` (INSERT → repoint role grants → DELETE; order load-bearing)                                                                                      |
| `053`     | `awcms_media_library_tenant_state` (RLS ENABLE+FORCE + tenant_isolation) + backfill from `awcms_news_portal_tenant_state`                                                                                                     |
| `054`     | `media_library.enforcement.{read,enable}` permission catalog rows                                                                                                                                                             |
| `087`     | REVOKE `media_library.media.{attach,detach}` — grants first, then catalog rows (ADR-0056 §A)                                                                                                                                  |
| `870`     | Retensi 180 hari baris ter-soft-delete yang tak dirujuk (Issue #1819): dua fungsi rujukan, indeks kolom rujukan, UPDATE worker dipersempit, guard status, lantai DELETE, tombstone purge (jendela byte 30 hari)               |
| `890`     | Kelas `visibility`, `public_url` boleh null dan diikat ke kelas oleh satu CHECK, indeks parsial privat (Isu #1745, ADR-0186). IDENTIK BYTE dengan `880` hilir (sha256 `d45f7131...7116`)                                      |
| `891`     | Baris katalog izin `media_library.media.download` (cakupan tenant, tanpa backfill, seperti `sql/152`). IDENTIK BYTE dengan `881` hilir (sha256 `94a2dafa...45fb`)                                                             |
| `892`     | Trigger `visibility` set-sekali (semua role), `CHECK (visibility = 'public' OR status <> 'attached')`, deskripsi katalog `891` diluruskan ke ADR-0186. PRASYARAT untuk DB hilir: tak boleh ada baris `private` DAN `attached` |
| `893`     | Cek-ulang dispatch sosial (`awcms_social_source_media_state`, `sql/386`) menjawab `MEDIA_UNAVAILABLE` untuk objek non-publik; `GRANT SELECT (visibility)` ke pemiliknya                                                       |
| `920`     | Guard status worker kini juga mengikat UMUR sesi unggah: hanya baris berumur lebih dari satu jam yang boleh di-fail-kan (Issue #1841)                                                                                         |

Registry/upload/homepage/ad-placement tables (`041`–`045`) were created before
the inversion and are unchanged.

## Object lifecycle ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md) §B)

Three of this module's permissions sat in the catalog since `sql/052`, granted
to every tenant owner, and enforced by **nothing** — no route, no function, no
job. The functions behind them were written and had zero callers. So an object
uploaded by mistake, orphaned, or violating policy disappeared only if the
reconciliation job happened to categorise it that way, on the job's schedule.
There was no way for an administrator to remove one, and no way to undo it.

| Endpoint                                  | Permission                    | Notes                                                               |
| ----------------------------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `DELETE /api/v1/media/objects/{id}`       | `media_library.media.delete`  | Body `{ reason }`, required and bounded. Soft delete; R2 untouched. |
| `POST /api/v1/media/objects/{id}/restore` | `media_library.media.restore` | Undo. A live object answers 404, not a silent success.              |
| `POST /api/v1/media/objects/{id}/purge`   | `media_library.media.purge`   | Hard-deletes the REGISTRY ROW only. Cannot be undone.               |

All three are high-risk actions and require `Idempotency-Key`.

**Soft delete breaks live references, deliberately.** `resolveMediaReferences`
filters `deleted_at IS NULL`, so a post whose `featured_media_id` points at a
deleted object resolves to nothing immediately. That is the intended outcome for
the case this exists to serve — a policy-violating image must stop being served
— and `restore` is why it is recoverable. None of these endpoints scans for
referencing rows first: that would make this module know its own consumers.

**`purge` clears the registry, not the bucket.** The `news-media:reconcile` job
owns R2 and has the ordering discipline for deleting from it; a second writer
here would mean two processes with different ideas of what is safe to remove.
Accepted, stated cost: a window where the R2 object outlives its registry row,
closed by the next reconciliation tick, which sees a key with no row and treats
it as an orphan-in-R2.

**`purge` menghormati legal hold (Issue #2107).** Endpoint menanyakan guard legal hold untuk `media_library.news_media_objects` di transaksi yang sama dengan penghapusan, setelah lock retensi tenant mode shared. Hold aktif (bercakupan descriptor itu atau tenant-wide) dijawab `409 LEGAL_HOLD_ACTIVE`, tidak ada yang dihapus, dan penolakan diaudit pada `warning` tanpa kunci objek; penolakan tidak disimpan untuk replay idempoten. Tidak ada panggilan penyimpanan, sehingga byte objek tidak tersentuh dalam kedua kasus.

**Retensi: baris mengikuti objeknya, kecuali 180 hari setelah soft delete (Issue #1691 dan #1819, keputusan pemilik 6 dan 7 Des 2026).**
`awcms_news_media_objects`, termasuk metadata hak cipta (`credit_line`,
`source_name`, `rights_notes`, `original_filename`), tidak punya jam sendiri
selama objeknya hidup: baris yang tidak pernah dihapus tidak pernah di-purge
berdasarkan umur. Sebuah baris keluar lewat tiga jalan: `news-media:reconcile`
menghapus permanen unggahan yang tidak pernah selesai (`failed`) setelah melewati
TTL-nya; administrator mem-purge SATU objek ter-soft-delete (`media.purge`, ditolak
selama penempatan iklan memegangnya); dan **purge retensi** (Issue #1819) menghapus
permanen baris yang di-soft-delete (`media.delete`) lebih dari **180 hari** lalu,
menurut jam database, dan tidak lagi dirujuk apa pun. Purge `generic` berbasis umur
akan menghapus media hidup yang terlampir, jadi deskriptor
(`media_library.news_media_objects`, `delegated`) menunjuk
`purgeMediaRegistryForAllTenants`, satu langkah `news-media:reconcile`.

- **Di mana berjalan.** Langkah pertama `news-media:reconcile`, sebelum rekonsiliasi
  R2, dan tidak bergantung pada `NEWS_MEDIA_R2_ENABLED` (langkah murni database).
  Satu cutoff (`now() - 180 hari`, jam database) diambil per tenant dan dipakai
  bersama oleh pemindaian dokumen dan setiap putaran hapus, sehingga baris yang
  melewati 180 hari saat pemindaian berjalan tidak dapat dihapus putaran
  berikutnya (ia belum pernah dipindai). Putaran terbatas per tenant (200 baris,
  `deleted_at` tertua dulu); batch dipilih di SQL dari baris yang AKAN dihapus,
  jadi baris yang dirujuk tak pernah memakai slot dan tidak ada yang kelaparan.
  Antrean melewati batas putaran mengakhiri job `partial`; run berikutnya
  melanjutkan. Langkah ini punya anggaran waktu sendiri (5 menit) dan batas waktu
  per pernyataan (pemindaian 120 dtk, putaran 30 dtk): anggaran habis mengakhiri
  langkah `partial` dan rekonsiliasi R2 tetap berjalan. Pemindaian dokumen hanya
  berjalan untuk tenant yang punya baris eligible tanpa rujukan kolom uuid, sekali
  per run (tenant yang semua baris eligible-nya ditahan dokumen dipindai lagi
  malam berikutnya: biayanya dibatasi timeout, tidak dihilangkan). `--dry-run`
  memberi hitungan persis, menghormati legal hold, dan melapor dengan kunci
  telemetri sendiri (`registryWouldPurge`).
- **"Dirujuk" punya satu definisi**, di dua fungsi database (`sql/870`):
  `awcms_media_object_has_column_reference` (kolom uuid: penempatan iklan, tulisan
  dan halaman blog, logo institusi, pengaturan seo, profil situs, publikasi sosial,
  STATUS APA PUN) dan `awcms_media_registry_document_referenced_ids` (id media yang
  disebut di dalam dokumen jsonb: isi tulisan dan halaman blog, seksi beranda,
  pengaturan blog, versi konfigurasi tema, status apa pun, kunci apa pun). Rujukan
  menahan baris tanpa batas waktu: itu jawaban fail-closed.
  `tests/media-registry-reference-catalogue.test.ts` memerah bila migrasi menambah
  kolom uuid berbau rujukan media yang tidak dibaca fungsi itu. Baris `awcms_blog_ads`
  lama yang `image_url`-nya sama dengan `public_url` baris itu juga menahannya;
  indeks parsial `sql/870` pada kolom rujukan membuat tiap kandidat menjadi satu
  probe indeks. **Sengaja tidak diperiksa:** revisi tulisan (riwayat, ukurannya
  tak terbatas: memulihkan revisi lama yang menunjuk id yang sudah di-purge
  ditolak saat tulis di mode terkelola, `422 NEWS_MEDIA_REFERENCE_INVALID`,
  persis seperti untuk objek ter-soft-delete mana pun, jadi tak ada yang rusak
  diam-diam) dan sesi pratinjau tema (singkat). Iklan lama yang merujuk objek
  dengan selain `public_url` persis tidak dicocokkan. Fungsi dokumen menyebut
  `awcms_blog_ads`: migrasi yang memensiunkan tabel itu harus mengganti fungsinya
  dalam berkas yang sama.
- **Byte** tidak disentuh di sini (ADR-0006), dan tidak diserahkan pada aturan
  orphan-in-R2 saja: aturan itu menghitung umur objek dari `lastModified`-nya
  sendiri, dan objek yang barisnya baru di-purge lebih tua dari masa tenggang
  mana pun, sehingga langkah R2 pada run yang sama akan langsung menghapusnya.
  Karena itu purge menulis **tombstone** (`awcms_news_media_purge_tombstones`:
  kunci objek dan saat purge) dalam pernyataan YANG SAMA dengan penghapusan baris,
  dan langkah R2 menolak menghapus kunci yang di-purge kurang dari **30 hari**
  lalu (`MEDIA_PURGED_BYTES_GRACE_DAYS`, jam database). Sesudahnya aturan
  orphan-in-R2 yang ada menghapusnya. Job yang sama menyapu tombstone lebih tua
  dari 30 hari (deskriptor `media_library.news_media_purge_tombstones`,
  delegated). Backup database yang dipulihkan dalam 30 hari sesudah purge
  menemukan objeknya; yang dipulihkan lebih lambat mengembalikan baris tanpa
  byte, itulah harga purge yang dinyatakan. `media.purge` manual satu objek tidak
  menulis tombstone (tidak berubah: byte-nya mengikuti aturan orphan).
- **Legal hold.** Hold aktif pada `media_library.news_media_objects`, atau satu
  tenant penuh, melewati tenant itu, dry-run termasuk; hold pada
  `media_library.news_media_purge_tombstones` menghentikan sapuan tombstone
  (`LegalHoldGuardPort`). Tenant yang purge-nya
  melempar dihitung dan disebut namanya; yang lain tetap berjalan.
- **Lantainya di database, bukan hanya di job** (`sql/870`, di-pin dan di-probe
  `security:readiness`). `awcms_worker` hanya boleh menghapus baris bila ia
  ter-soft-delete 180 hari dan tidak ada kolom uuid yang merujuknya (kebijakan
  RESTRICTIVE pada `deleted_at`), atau unggahan `failed` yang tidak ter-soft-delete.
  UPDATE-nya dipersempit ke `status` dan `updated_at`, jadi ia tak dapat menggeser
  `deleted_at`, dan trigger guard hanya membolehkan `status` pindah dari
  `pending_upload`/`uploaded` ke `failed` pada baris yang dibuat LEBIH DARI SATU JAM
  lalu (`sql/920`, Issue #1841: waktu terlama sebuah unggahan presigned bisa
  berjalan), sehingga objek hidup atau sesi unggah yang sedang berjalan tak dapat
  dijadikan kasus kedua. `NEWS_MEDIA_R2_PENDING_TTL_MINUTES` karena itu dibaca
  paling sedikit 65 menit (`effectivePendingTtlMinutes`: satu jam ditambah lima
  menit selisih jam). Tabel tombstone punya lantai sendiri: worker hanya boleh menghapus
  tombstone 30 hari setelah `purged_at`, hanya boleh menyisipkan kunci dan tenant
  (tak dapat memberinya tanggal), dan tak dapat meng-UPDATE. Pemeriksaan jsonb hanya milik job: pemindaian per baris atas setiap
  isi tulisan membuat DELETE berlantai tak terpakai. `media.purge` administrator dan
  `awcms_app` tidak terikat lantai.
- **Tidak ada legal hold di lantai database (Issue #1841, LOW-9, hanya dicatat).**
  Lantai mengenal umur dan rujukan, bukan hold: hold dihormati job
  (`LegalHoldGuardPort`), bukan kebijakan DELETE `awcms_worker`. Ini konsisten
  dengan lantai saudara (`sql/610`); worker terkompromi dibatasi lantai, bukan hold.
- **"Dirujuk" diperiksa dari dua sisi** (Issue #1841): heuristik nama pada
  `tests/media-registry-reference-catalogue.test.ts` (diperluas ke `image`, `logo`,
  `hero`, `attachment`, ...) dan `tests/media-reference-callers-gate.test.ts`, yang
  menemukan setiap berkas pemanggil `isMediaReferenceSafe`/`resolveMediaReferences`
  dan menuntutnya menyebut di mana id disimpan, di tempat yang dibaca fungsi purge.
- **Keputusan terbuka.** Jendelanya tetap 180 hari (konstanta, bukan pengaturan:
  memperpendek butuh migrasi, memperpanjang adalah keputusan lain). Baris yang
  objeknya masih dipakai konten selamanya disimpan selamanya. Perencana dry-run
  `data_lifecycle` menghitung hanya menurut `deleted_at` sehingga menghitung
  berlebih baris yang ditahan rujukan.

`tests/media-objects-retention.test.ts` memerah bila muncul `DELETE` keempat pada
tabel itu atau jalur TTL dan manual mendapat predikat umur saja.

`awcms_news_portal_ad_placements.media_object_id` is a hard NOT NULL FK here, so
purging a still-referenced object answers `409 MEDIA_OBJECT_REFERENCED`. That
path runs inside a **savepoint**: in PostgreSQL a `23503` aborts the whole
transaction, so catching it without one turns a caller-actionable 409 into a 500
at COMMIT. The SQLSTATE is read from `error.errno` — Bun puts its own constant
on `error.code`, so comparing `code` to `"23503"` can never be true
(`tests/postgres-sqlstate-detection.test.ts` now gates this repo-wide).

## Browse listing ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md) §C)

`GET /api/v1/media/objects/list` — gated on `media_library.media.read`, keyset
paginated (50/page), newest first. Filters: `status`, `mimeType`, `deletion`
(`live` | `deleted` | `all`, default `live`), `cursor`.

Before this, the application layer had only point lookups
(`fetchNewsMediaObjectById`, `...ByIds`, `...ByObjectKey`). There was no way to
ask "what media does this tenant have", so a browse screen could not be built on
the existing surface at all, whatever the permissions said.

**A separate path from `GET /api/v1/media/objects`, deliberately.** That
endpoint demands `?ids=` — it is a batch RESOLVER for the `awcms-astro` build.
Teaching it a no-`ids` mode would turn a request that is a **400 today** into a
dump of the whole registry: a contract change wearing the clothes of an
addition. `list` can never be read as an object id, because the `/{id}` routes
require a uuid and answer 400 otherwise — so the static/dynamic precedence rule
is not the only thing keeping the two paths apart.

**It deliberately outgrows the resolver's safety rule**, returning rows in ANY
status and, on request, soft-deleted ones. `isNewsMediaObjectSafeForPublicReference`
admits only `verified`/`attached`; an administrator opens this list precisely
because of the objects that are NOT healthy, and §B's lifecycle endpoints would
otherwise have no way to find their targets. Nothing returned here may be used
as a public reference — that is what the resolver is for.

The cursor carries full-precision `created_at` text, never a JS `Date`. A batch
upload writes many rows inside one millisecond, which is the exact shape of
Issue #158; `tests/integration/media-object-list.integration.test.ts` inserts
107 rows in ONE statement and walks every page, and reverting the cursor to a
`Date` loses 57 of them.

## `/admin/media` ([ADR-0056](../../../docs/adr/0056-media-library-admin-surface.md), ADR-0051)

The object lifecycle console: browse with the §C filters, then delete, restore,
or purge. Four permissions — `media.read`, `.delete`, `.restore`, `.purge`.
Every mutation posts to the guarded endpoint with a fresh `Idempotency-Key`
(unlike `/admin/sync`, where no endpoint wants one, all three here require it).

Pengunggah membutuhkan TIGA izin sekaligus — `media.create` (membuka
sesi), `media.verify` (finalisasi) dan `media.cancel` (membersihkan setelah
gagal). Ketiganya kunci terpisah di balik endpoint terpisah, sehingga peran
kustom bisa memegang `create` saja, dan setiap unggahan yang dimulainya akan
403 saat finalisasi dan saat pembatalan lalu meninggalkan baris
`pending_upload`. Karena itu halaman hanya menampilkan pengunggah bagi pemanggil
yang memegang ketiganya, dan menampilkan pesan yang menyebut kunci yang hilang
bagi pemanggil yang memegang sebagian. Hanya UX: endpoint tetap yang memutuskan.
Sisi seed dipaku oleh `tests/media-upload-permission-seed.test.ts` (tidak ada
migrasi yang memberi `create` tanpa dua lainnya).

Dua ketiadaan yang disengaja (form unggah BUKAN salah satunya lagi — Issue #595
menambahkannya, dan Issue #1221 menambahkan kompresi di browser; lihat
§Upload size cap di atas), masing-masing dipaku oleh
`tests/admin-media-page-contract.test.ts` agar tetap menjadi keputusan, bukan
celah:

- **`enforcement.*`** — a tenant-wide ONE-WAY policy switch, not an object
  action. It lives on `/admin/security` with the other policy controls.
- **No `<img>` preview.** A row can be `pending_upload` or `failed`: the bytes
  may be absent, unverified, or the very thing the operator came to remove.
  Rendering them shows a policy-violating image one more time, to the person
  removing it.

### Objek privat di layar ini (ADR-0186 irisan S4)

- **Kolom visibilitas** (`Publik` / `Privat`) pada setiap baris, sebagai teks di
  samping warna pil, dengan label tabel bertumpuk untuk tata letak sempit. Kelas
  baris yang sudah ada tetap ditampilkan walau deployment ini tidak dapat
  melayani media privat.
- **Tidak ada yang bisa disalin.** Baris privat tidak punya `publicUrl`, dan
  halaman tidak mencetak URL maupun nama bucket untuk baris MANA PUN, sehingga
  tidak ada kontrol salin-URL yang perlu disembunyikan. Penghitung "Tidak bisa
  dirujuk secara publik" memakai `isNewsMediaObjectSafeForPublicReference`,
  sehingga objek privat ikut dihitung.
- **Aksi Unduh** pada baris privat yang hidup dan `verified`. Ia hanya dirender
  bila pemanggil memegang `media_library.media.download` (diputuskan oleh
  chokepoint, `can(...)`, seperti setiap flag lain di layar) DAN deployment punya
  bucket privat yang siap (`evaluatePrivateMediaReadiness`). Ia petunjuk, bukan
  gerbang: endpoint pencetak yang memutuskan, dan penolakan (403, 404, 409, 429, 503) diungkapkan sebagai penolakan lewat satu kalimat tetap yang diterjemahkan
  server per kategori. Separuh browser (`src/lib/ui/media-download-client.ts`)
  mencetak tautan, mengikutinya hanya bila `https:`, memakainya sekali pada
  anchor sekali-pakai (diklik dan dilepas dalam tick yang sama; tanda tangan
  menetapkan `Content-Disposition: attachment`) dan tidak pernah menuliskannya ke
  halaman, penyimpanan, pesan, atau konsol. Panggilan ini **tanpa
  `Idempotency-Key`** (tidak mengubah state resource; pengulangan mencetak
  tautan baru, seperti dinyatakan operasi OpenAPI endpoint). Pemanggil yang satu-
  satunya aksinya Unduh tetap mendapat kolom Aksi.
- **Pilihan visibilitas unggah** di samping input berkas, hanya bila media privat
  siap. Defaultnya Publik, menyatakan bahwa pilihan tidak dapat diubah, dan 503
  `MEDIA_PRIVATE_UNAVAILABLE` dari server diungkapkan (diterjemahkan) sebagai
  "bukan untuk diulang". Selain nilai persis `private` dikirim sebagai `public`.
- **i18n.** Setiap string baru ada di `locales/en.po` dan `id.po`; pesan klien
  sampai ke skrip sebagai atribut `data-msg-*` (skrip klien tidak dapat
  menerjemahkan).
- **Tidak dibangun di sini:** filter visibilitas pada daftar, dan "salin tautan"
  per baris untuk objek publik (halaman ini tidak pernah punya).

## Not ported to this base (deferred, additive)

Responsive `srcset` render (micro step 5b) and the PDF media type (step 5c).
The allowed MIME set defaults to the four raster types; `image/svg+xml`
adalah opt-in operator (lihat §Keamanan upload SVG di bawah), bukan default
kelima. Step 5d — the lifecycle API and `/admin/media` — is now ported in
full.

## Keamanan upload SVG (Issue #806)

`NEWS_MEDIA_R2_ALLOWED_MIME_TYPES` (`domain/media-r2-config.ts`) sejak Issue
#635 sudah mencantumkan `image/svg+xml` di `NEWS_MEDIA_R2_KNOWN_MIME_TYPES` —
dikecualikan dari allow-list _default_, tapi opt-in nyata yang sudah bisa
dikonfigurasi operator. Sebelum issue ini opt-in itu jalan buntu:
`media-mime-sniffer.ts`'s `sniffNewsMediaMimeType` sama sekali tidak
mengenali magic bytes SVG, jadi setiap upload SVG ter-sniff ke `undefined`
dan ditolak keras sebagai `mime_not_recognized` terlepas dari allow-list —
aman karena kebetulan, bukan karena cek konten sungguhan, dan tidak bisa
dipakai untuk use case sesungguhnya (logo/lambang institusi/kabupaten, yang
sangat sering berupa SVG — `blog_content` Issue #806).

Dua penambahan menutup celah itu, keduanya murni/tanpa I/O:

- `sniffNewsMediaMimeType` sekarang mengenali BENTUK SVG — BOM/`<?xml ... ?>`
  prolog/`<!DOCTYPE ...>`/komentar opsional, lalu elemen root `<svg` dalam
  prefix byte terbatas — mengembalikan `"image/svg+xml"`. Ini hanya cocok
  bentuk; tidak bicara soal apakah SVG-nya aman disajikan.
- `domain/media-svg-safety.ts`'s `findSvgSafetyViolations`/`isSvgContentSafe`
  memindai seluruh byte yang sudah di-decode untuk vektor yang memang dibawa
  format XML-executable ini: elemen `<script>`, atribut event-handler `on*=`,
  URI `javascript:` (di `href`/`xlink:href`/atribut mana pun), URI `data:`
  (di `href`/`xlink:href`/`src`), external entity/DOCTYPE
  (`<!DOCTYPE`/`<!ENTITY ... SYSTEM|PUBLIC` — vektor XXE), atau deklarasi
  `<!ENTITY` APA PUN. Denylist terarah, bukan sanitizer general-purpose: file
  yang kena salah satu ditolak mentah-mentah, tidak pernah
  di-strip/ditulis-ulang — logo/lambang institusi tidak punya alasan sah
  butuh konstruksi mana pun di atas.

**Tiga penutup celah ditambahkan di atas denylist pola-literal** (review PR
#807 — denylist atas pola literal hanya sekuat resistensinya terhadap
semantik yang sama diekspresikan ulang dalam bentuk yang tidak cocok literal
dengan pola-pola itu):

1. **URI `data:`** (`data_uri`) — `<use xlink:href="data:image/svg+xml;
base64,...">`/`<image href="data:image/svg+xml,...">` bisa membawa
   SELURUH dokumen SVG bersarang (dengan `<script>`/`on*=` sendiri, tak
   terlihat oleh cek lain di sini) yang dievaluasi sebagai dokumennya sendiri
   oleh renderer yang meng-inline referensi `<use>`/`<image>`. Daripada
   mencoba decode-lalu-rekursi ke setiap kemungkinan encoding data-URI
   (base64, percent-encoded, ...), SEMUA skema `data:` di
   `href`/`xlink:href`/`src` ditolak tanpa syarat.
2. **Obfuskasi character-reference / karakter kontrol** —
   `&#106;avascript&#58;...` (desimal), `&#x6A;avascript&#x3A;...` (hex), dan
   TAB/LF/CR polos yang disisipkan ke dalam skema itu sendiri
   (`jav&#x09;ascript:...`, yang diperlakukan URL parser identik dengan
   `javascript:` karena mereka strip TAB/LF/CR dari seluruh string sebelum
   membaca skema) semuanya decode/normalize jadi URI yang tidak pernah
   terlihat pola literal di byte mentah. `normalizeForUriChecks` men-decode
   character reference numerik/hex/lima named reference standar XML, lalu
   strip TAB/LF/CR, sebelum cek `javascript:`/`data:`/`on*=` berjalan — cek
   `<script>`/entity sengaja tetap berjalan atas teks MENTAH, karena
   character reference hanya pernah di-expand di dalam nilai
   atribut/isi-teks oleh parser XML, tidak pernah di dalam sintaks markup itu
   sendiri (decode duluan berisiko salah-tersandung pada teks ter-escape
   yang inert seperti `&lt;script&gt;`).
3. **Parameter-entity splitting** (`entity_declaration`) —
   `<!ENTITY % p1 "SYST"><!ENTITY % p2 "EM \"file:///...\"">` tidak pernah
   menaruh kata kunci literal `SYSTEM`/`PUBLIC` di dalam SATU deklarasi mana
   pun, jadi pola XXE yang berpatokan kata kunci sendirian melewatkannya
   (menelusuri ekspansi parameter-entity adalah pekerjaan parser XML
   sungguhan, bukan regex). Deklarasi `<!ENTITY` APA PUN — parameter atau
   general, ada kata kunci atau tidak — sekarang ditolak tanpa syarat.

Ketiga penutup celah ini mengikuti filosofi "tolak bentuknya langsung" yang
sama seperti empat cek awal, dan disiplin linear-scan aman-ReDoS yang sama
seperti yang `media-mime-sniffer.ts`'s `looksLikeSvg` sudah tetapkan (setiap
regex tambahan adalah satu kelas terkuantifikasi terbatas atau literal tetap
— CodeQL js/redos adalah temuan nyata pada versi awal `looksLikeSvg`, jadi
modul ini ditulis dengan standar yang sama sejak awal dan dijaga test timing
input-adversarial-besar dengan gaya yang sama).

`application/media-r2-verification.ts` menjalankan safety scan HANYA saat
sniff sudah mengenali `image/svg+xml`, atas byte yang sama yang sudah dibaca
`GET` bertopi-ukuran — upload raster tidak pernah membayar atau terpengaruh
cek ini. `domain/media-finalize-decision.ts`'s `decideNewsMediaFinalizeOutcome`
mendapat input baru `svgUnsafe` dan reason penolakan `svg_unsafe_content`,
dicek setelah cek allow-list/claimed-mime-type dan sebelum klaim checksum —
SVG yang belum di-opt-in sebuah deployment tetap ditolak `mime_not_allowed`
lebih dulu, terlepas hasil safety-scan-nya.

Tests: `tests/media-mime-sniffer.test.ts` (pengenalan bentuk + regression
guard ReDoS), `tests/media-svg-safety.test.ts` (setiap vektor di atas,
masing-masing dari tiga penutup celah dengan kasus adversarial berbentuk
bypass-yang-direproduksi, guard linear-time untuk decoder character-reference,
dan kasus kontrol logo aman), `tests/media-finalize-decision.test.ts`/
`tests/media-r2-verification.test.ts` (pengkabelan end-to-end).

## Resolusi referensi media (`GET /api/v1/media/objects`)

Registry ini sebelumnya **tidak punya permukaan baca sama sekali** — hanya
upload session dan flag enforcement. Akibatnya konsumen di luar proses bisa
melihat bahwa sebuah post PUNYA gambar (`featured_media_id`,
`seo_image_media_id`) tanpa cara apa pun mengetahui URL-nya; `article-images.ts`
di `awcms-astro` mengembalikan `src: undefined` justru karena itu, dan setiap
artikel terbit tanpa gambarnya sementara tak ada yang gagal.

`GET /api/v1/media/objects?ids=<uuid>,<uuid>` me-resolve maksimal 100 id sekali
jalan (gerbang `media_library.media.read` — permission yang sudah diseed sejak
`sql/052` sambil menunggu permukaannya, ADR-0026 langkah 5d). Logikanya BUKAN
baru: `MediaLibraryPort.resolveMediaReferences` sudah melakukan hal yang sama
untuk konsumen in-process. Ini panggilan yang sama, lewat HTTP, dengan aturan
keamanan yang sama — hanya objek `verified`/`attached`, satu tenant, tidak
soft-deleted, yang resolve.

Id yang tidak resolve **dilaporkan** di `unresolved`, tidak dibuang: mengembalikan
hanya yang berhasil membuat "resource ini tidak punya gambar" dan "referensi
gambarnya rusak" jadi respons yang sama — ambiguitas yang membuat celah gambar
hilang ini bertahan tanpa disadari. Id yang bukan uuid ditolak 400, karena
"Anda mengirim sampah" dan "objek itu tak boleh dirujuk" adalah dua fakta
berbeda.

Read-only, jadi kredensial mesin ([ADR-0049](../../../docs/adr/0049-machine-credentials-and-session-introspection.md))
boleh memegangnya.

### Field kredit/rights pada DTO publik (Issue #782)

`sql/137` (Issue #615) memberi setiap objek media tujuh field rights:
`creditLine`, `sourceName`, `rightsNotes`, `copyrightStatus`,
`rightsVerificationStatus`, `rightsVerifiedBy`, `rightsVerifiedAt`. Sampai
Issue #782, tidak satu pun menyeberangi batas `GET /api/v1/media/objects` —
sebuah situs berita turunan bisa merender alt text sebuah foto tanpa kredit
fotografernya, padahal kreditnya sudah ada di baris itu sejak awal.

`ResolvedMediaReferenceDTO` (`_shared/ports/media-library-port.ts`) kini juga
membawa `creditLine`, `sourceName`, dan `copyrightStatus` — tetapi **hanya
tiga dari tujuh, dan hanya bersyarat**:

- **`rightsVerifiedBy`/`rightsVerifiedAt` tidak pernah menyeberang sama
  sekali.** Keduanya menyebut seorang reviewer internal dan momen review.
  Postur yang sama dengan yang sudah diambil
  [ADR-0109](../../../docs/adr/0109-a-byline-is-opted-into-and-it-is-not-your-account-name.md)
  untuk `awcms_tenant_users.public_byline_name`: identitas internal tidak
  boleh mencapai permukaan publik ber-kredensial sebagai efek samping field
  lain yang diterbitkan.
- **`rightsNotes` juga tidak pernah menyeberang.** Ia bisa memuat syarat
  lisensi dan kontak — editorial-internal, bukan kredit.
- **`creditLine`/`sourceName`/`copyrightStatus` menyeberang HANYA ketika
  `rightsVerificationStatus === 'verified'`.** Pada keadaan lain — default
  `'unverified'`, atau eksplisit `'rejected'` — ketiganya kembali sebagai
  `null`, bahkan ketika baris di baliknya sudah terisi. Fail-closed: belum
  ada yang mengonfirmasi ruang redaksi boleh mencetak kredit ini, jadi
  endpoint pun tidak mencetaknya. Lihat
  `domain/media-rights-policy.ts#resolvePublicMediaRightsFields` untuk fungsi
  gerbang murni dan alasan lengkapnya, dan `resolveMediaReferences` di
  `application/media-library-port-adapter.ts` untuk tempat ia diterapkan.

Ini adalah pelebaran data yang sudah dikembalikan oleh rute yang ada,
ber-gerbang `media_library.media.read` — tanpa endpoint baru, tanpa
permission baru.

### `media_library.media.adjudicate_rights` — membelah sisi TULIS (Issue #794)

Issue #782/PR #791 (di atas) adalah yang mengubah `rightsVerificationStatus`
dari sekadar flag editorial internal menjadi saklar yang menentukan apakah
`creditLine`/`sourceName`/`copyrightStatus` menjadi publik. Sampai Issue #794,
`PATCH /api/v1/media/objects/{id}` menggerbangi SELURUH form metadata rights —
`creditLine`, `sourceName`, `copyrightStatus`, `rightsNotes`, DAN
`rightsVerificationStatus` — di balik satu permission,
`media_library.media.update` (`sql/137`, Issue #615). Artinya siapa pun yang
bisa mengetik kredit foto juga bisa, dalam permintaan yang sama,
men-self-attest-nya `'verified'` dan memicu disclosure publik di atas — tanpa
reviewer kedua, tanpa otoritas terpisah, tanpa langkah workflow. Sebuah tenant
yang memberi `media.update` ke peran content-editor rutin untuk tugas
sehari-hari mengetik kredit, tanpa ada yang memutuskannya, juga memberi
otoritas menerbitkan sebuah nama — mungkin milik pihak ketiga, mis. fotografer
lepas.

`sql/152` menambah permission media kesembilan,
`media_library.media.adjudicate_rights`, dan
`PATCH /api/v1/media/objects/{id}` kini mensyaratkan permission yang cocok
dengan BENTUK isi request body:

- Request yang **tidak** menyertakan `rightsVerificationStatus` hanya butuh
  `media.update`, persis seperti sebelumnya — tanpa regresi untuk kasus rutin.
- Request yang menyertakan `rightsVerificationStatus` **dan tidak ada field
  lain** hanya butuh `media.adjudicate_rights` SENDIRI. `media.update`
  sengaja TIDAK ikut disyaratkan: tugas seorang rights reviewer sepenuhnya
  adalah adjudikasi, bukan menyunting kredit yang diadjudikasinya, dan
  mensyaratkan keduanya akan memaksa tenant juga memberi peran reviewer hak
  sunting atas field yang bukan urusannya — menghadirkan kembali, satu
  tingkat lebih tinggi, kopling yang justru ingin dihapus pemisahan ini.
- Request yang menyertakan `rightsVerificationStatus` **bersama** field rutin
  butuh **kedua** permission. Salah satu permission yang tidak ada menolak
  SELURUH request; tidak ada tulis sebagian.

Tidak ada satu permission pun yang sama untuk SEMUA bentuk yang diterima rute
ini (reviewer status-only tidak pernah butuh `update`), jadi gerbang utama
`authorize` memakai bentuk ARRAY any-of (`tenant-route.ts`) — diizinkan begitu
pemanggil memegang SETIDAKNYA SATU dari keduanya, lewat chokepoint
`authorizeInTransaction` yang sesungguhnya, untuk setiap pemanggil, baik body
valid maupun tidak. `handler` kemudian membuat panggilan
`authorizeInTransaction` per kelompok field — satu untuk `update` saat body
menyentuh field rutin, satu untuk `adjudicate_rights` saat body menyentuh
`rightsVerificationStatus`, dijalankan independen — yang memutuskan apa yang
BENAR-BENAR dibutuhkan body tersebut. (Revisi rute ini sebelumnya memilih
permission lewat fungsi dari body yang sudah di-parse; itu tanpa sengaja
cocok dengan satu carve-out di `tenant-route.ts` yang dimaksudkan untuk PERSIS
dua rute LAIN, membuat pemanggil dengan body tidak valid bisa melewati
otorisasi sepenuhnya. Lihat PR #797.)

`media_library.media.adjudicate_rights` di-seed (`sql/152`) tanpa grant default
di luar inklusi katalog standar tenant-baru yang didapat setiap permission
ber-scope tenant — postur yang sama yang sudah dimiliki `media.update` sejak
`sql/137`. TIDAK ADA peran lain, dan TIDAK ADA `owner` tenant yang SUDAH ADA,
menerimanya tanpa grant yang disengaja (lewat editor peran, atau
`bun run identity-access:permissions:backfill --tenant <code>`): ini dimaksudkan
sebagai grant opt-in yang secara sadar diberikan tenant ke peran "rights
reviewer" yang ditunjuk, bukan sesuatu yang ikut menumpang di setiap grant
content-editor. Header `sql/152` sendiri memuat alasan seeding lengkapnya,
termasuk kenapa `scope = 'platform'` (alat ADR-0052/0053 untuk
`idn_admin_regions.dataset.*`) bukan yang cocok di sini — permission ini tidak
pernah melintasi batas tenant.

**Batas cakupan yang diketahui, bukan cacat:** peran `owner` default sebuah
tenant menerima SETIAP permission ber-scope tenant, `media.update` maupun
`media.adjudicate_rights` sekaligus — invariant "owner = semua permission"
yang sama yang selalu dimiliki grant `owner` modul lain. Jadi pemisahan ini
melindungi terhadap peran KUSTOM yang sengaja dibuat tenant dengan hanya salah
satu dari keduanya; ia tidak, dan tidak dimaksudkan untuk, mencegah akun owner
itu sendiri melakukan keduanya.

Form rights-editor `/admin/media` masih mengirim setiap field rutin tanpa
syarat (desain awal Issue #615), tetapi kini meniadakan
`rightsVerificationStatus` dari body kecuali nilainya benar-benar berubah dari
yang dirender halaman — kalau tidak, setiap simpan lewat form itu, termasuk
yang cuma membetulkan salah ketik pada kredit, akan ikut mensyaratkan
`media.adjudicate_rights`. `<select>` rights-verification itu sendiri
di-disable untuk pemanggil yang tidak punya `adjudicate_rights`, jadi tidak
ada yang diundang mengubah keputusan yang akan ditolak endpoint.

## Objek privat ([ADR-0186](../../../docs/adr/0186-private-media-objects-are-a-visibility-class-of-the-registry-served-only-by-a-bounded-presigned-get-under-a-separate-download-permission.id.md), Isu #1745) — irisan S1, S2, S3 dan S4

Registri punya dua kelas objek, dipilih saat baris dibuat dan **tidak pernah
berubah** (trigger `sql/892` menolak setiap perubahan `visibility`, untuk semua
role): `public` (dilayani di `publicUrl`) dan `private` (tanpa URL apa pun di
baris; byte tinggal di bucket privat terpisah).

Yang dikirim S1, dan yang tidak:

- **Dikirim:** `sql/890`-`892`; `visibility` pada `NewsMediaObjectView`;
  `publicUrl` kini `string | null`, sehingga setiap konsumen yang membacanya dari
  baris registri adalah keputusan saat kompilasi;
  `isNewsMediaObjectSafeForPublicReference` menerima `{ status, visibility }`
  baris dan hanya benar untuk objek **publik** berstatus aman. Port
  (`resolveMediaReferences`), `isMediaReferenceSafe`, gerbang tulis penempatan
  iklan dan seksi beranda, kueri render iklan, dan impor iklan lama semuanya
  melewatinya, sehingga objek privat tidak pernah menjadi rujukan publik.
  `GET /api/v1/media/objects/list` melaporkan `visibility` dan `publicUrl` yang
  boleh null; kontrak resolver publik yang beku tidak berubah (objek privat
  tidak pernah sampai ke sana). `security:readiness` mem-pin kolom, tiga CHECK,
  dan trigger secara persis, dan memprobenya dalam transaksi yang di-rollback.
- **Berikutnya:** sesi unggah dengan `visibility`, reconcile dan purge lintas dua
  bucket (S3, di bawah); lencana dan aksi unduh `/admin/media` (S4, di bagian
  `/admin/media` di atas).

### Irisan S2 — tautan unduh

`POST /api/v1/media/objects/{id}/download-url` (`src/pages/api/v1/media/objects/
[id]/download-url.ts`) mencetak presigned GET berumur pendek untuk objek
**privat** di bawah `media_library.media.download` (kunci `media.*` kesepuluh;
HIGH-RISK; tidak ada kredensial mesin yang dapat melakukannya, karena `download`
tidak ada di kedua himpunan tempat mesin boleh bertindak). Body `{ "ttlSeconds"?:
integer }`; respons `{ url, expiresAt, ttlSeconds }` dengan `Cache-Control:
no-store`. Respons ini adalah **tautan pembawa**: siapa pun yang memegang `url`
dapat membaca objek sampai tautannya habis, dan tidak dapat dicabut.

- **Urutan.** Otorisasi (`defineTenantRoute`, tolak-bawaan) -> dua rate limit ->
  kesiapan -> pencarian kelayakan -> baris audit dalam transaksi YANG SAMA ->
  commit -> **baru kemudian** menandatangani (`presignDownloadUrl`, HMAC lokal).
  Jadi tautan tanpa baris audit tidak mungkin ada; baris audit tanpa tautan yang
  terkirim mungkin (audit-berlebih, disengaja). Handler tidak pernah
  menandatangani: ia menyerahkan rencana ke pembungkus lewat `WeakMap` berkunci
  respons placeholder miliknya sendiri.
- **TTL.** `NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS` (bawaan 300) di bawah
  batas atas `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` (bawaan 900).
  Permintaan di atas batas diturunkan ke batas dan ditandai `clamped` di baris
  audit; kosong, nol, negatif, pecahan, atau bukan angka memakai bawaan. Keduanya
  bukan error, jadi respons menyatakan TTL yang benar-benar diberikan.
  900 dtk juga batas atas MUTLAK di kode
  (`NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`): variabel lingkungan
  hanya dapat menurunkannya (batas efektif `min(env, 900)`); `config:validate`
  menolak nilai di atas 900 dan `security:readiness` melaporkannya (critical).
  `isPresignedDownloadTtlTooLong` adalah peringatan bila bawaan di atas batas
  efektif (endpoint tetap menahannya di bawah batas).
- **Rate limit** (keputusan pemilik 3): 30 per menit per principal dan tenant, 10
  per menit per objek, lewat `checkSharedRateLimit`. Berjalan sesudah otorisasi
  (principal baru diketahui saat itu, sehingga tak ada kunci yang berupa nilai
  pilihan pemanggil) dan sebelum pencarian (429 sama untuk id nyata dan id tak ada).
  Bila Redis terkonfigurasi tetapi tak terjangkau, limiter menghitung dalam-proses
  (`onBackendError: "local"`) alih-alih gagal-terbuka (audit MEDIUM-2); per
  instance, jadi hingga N kali batas dengan N replika sampai Redis pulih.
  Pemanggil lain tetap memakai default gagal-terbuka. Bucket per-objek dipakai bersama semua principal tenant, jadi satu pemegang dapat menghabiskan 10 per menit sebuah objek bagi yang lain sampai menit itu berakhir; itu keputusan pemilik 3, dicatat di sini (audit LOW-2), tidak diubah.
- **Satu jawaban untuk "tidak".** Tidak ada, milik tenant lain, soft-deleted,
  objek privat yang belum `verified`, dan baris privat yang tercatat di bucket
  selain yang dikonfigurasi, semuanya dijawab 404 yang sama dengan isi yang sama.
  Objek PUBLIK yang `verified` atau `attached` dijawab 409 `MEDIA_NOT_PRIVATE` (objek publik berstatus lain dijawab 404 yang sama). Pemanggil tanpa `media.download`
  mendapat 403 biasa sebelum objek apa pun dicari, sehingga penolakan sama untuk id
  yang ada maupun yang tidak.
- **Bucket privat (gagal-tertutup).** `NEWS_MEDIA_R2_PRIVATE_BUCKET`,
  `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` dan `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY`
  (ditambah `NEWS_MEDIA_R2_ACCOUNT_ID` bersama), dengan blok media R2 aktif.
  `evaluatePrivateMediaReadiness` menolak (endpoint menjawab 503
  `MEDIA_PRIVATE_UNAVAILABLE` untuk setiap id, tidak pernah tautan, tidak pernah
  kembali ke bucket publik) bila ada yang hilang, bila bucket privat sama dengan
  bucket publik atau `R2_BUCKET` milik `sync-storage`, atau bila pasangan kunci
  privat sama dengan pasangan publik atau milik `sync-storage`. Kredensial hanya
  dibaca oleh `resolveNewsMediaR2PrivateConfig` (`media-r2-config.ts`) dan hanya
  dibandingkan oleh `private-media-readiness.ts`; tidak ada job yang mengimpor
  keduanya (job tunggal yang memegang pasangan itu sejak irisan S3 membacanya
  di berkasnya sendiri, di bawah), dan allow-list memberikannya hanya kepada job
  itu. NAMA bucket adalah pengaturan biasa
  (`media-r2-public-config.ts`), jadi perbandingan bucket dapat tinggal di
  `media-r2-separation.ts` tanpa menyerahkan rahasia ke job.
- **Yang ditandatangani.** `method: GET` terhadap bucket privat, MIME tersimpan
  sebagai `response-content-type`, dan `response-content-disposition: attachment`
  yang ditetapkan server; keduanya bagian dari tanda tangan.
- **Yang tidak pernah disimpan.** URL, tanda tangannya, kunci objek, bucket, dan
  nama berkas tidak pernah masuk ke baris audit, baris log, atau penyimpanan
  idempotensi. Endpoint tidak menerima `Idempotency-Key`: pengulangan mencetak
  tautan baru dan menulis baris audit baru (`media.download_url.minted`: id objek,
  TTL yang diberikan, `clamped`, `actorKind`).
- **`security:readiness`.** `checkPrivateMediaConfigCoherent` lulus bila tak ada
  variabel privat yang diset (media privat sekadar tidak tersedia) dan gagal pada
  keadaan setengah jalan: sebagian terkonfigurasi, bucket dipakai bersama,
  pasangan kunci dipakai bersama (`critical`), bawaan TTL unduh di atas batas
  (`warning`).

**Metadata objek privat (diterima, Konteks ADR-0186).**
`GET /api/v1/media/objects/list` (gerbang `media.read`) juga mendaftar objek
privat dan mengembalikan `objectKey`, `originalFilename`, `checksumSha256`,
`altText` dan `caption`, tidak pernah URL atau byte. Pemegang `media.read` jadi
tidak terkunci dari metadata objek privat. Ini batas yang diterima ADR-0186; dicatat
di sini, tidak diubah, untuk audit keamanan S2.

**Langkah operator (tidak terlihat oleh cek kesiapan).**

1. Buat bucket R2 terpisah **tanpa domain publik, tanpa alamat r2.dev, dan tanpa
   aturan cache Cloudflare** di depannya.
2. Buat token API R2 yang dibatasi ke bucket itu saja (Object Read untuk irisan
   ini; S3 butuh Object Read, Write **dan Delete**, plus listing) dan taruh
   pasangan kuncinya di kedua variabel `NEWS_MEDIA_R2_PRIVATE_*` pada proses web
   **dan** pada `news-media:reconcile` (allow-list env job memberikannya hanya
   kepada job itu; lihat irisan S3).
3. Jalankan `bun run security:readiness` dan pastikan `private media (ADR-0186)
configuration is coherent` lulus.

**Keputusan terbuka (pilihan gagal-tertutup yang diambil, bukan ditanyakan).**
`ttlSeconds` dikembalikan di samping `url` dan `expiresAt` (kerangka ADR memuat
dua field; prosanya menyebut respons menyatakan TTL yang diberikan). Baris privat
yang tercatat di bucket selain bucket privat terkonfigurasi ditolak dengan 404
seragam, bukan ditandatangani.

### Irisan S3 — sesi unggah dan siklus hidup dua bucket

`POST /api/v1/media/news-images/upload-sessions` menerima `visibility: "public" |
"private"` opsional (tidak ada atau `null` berarti `public`, sehingga setiap klien
yang ditulis sebelum ADR-0186 berperilaku seperti semula; nilai lain, termasuk
`Private`, adalah 400 dan tidak pernah dipaksa menjadi publik). Kelas dipilih di
sini dan tidak pernah berubah (`sql/892`). Tidak ada migrasi baru: `sql/890`-`893`
memuat semua yang dibutuhkan S3.

- **Pembuatan privat.** Baris ditulis dengan **nama bucket privat** dan **tanpa
  `public_url`**, dan PUT presigned ditandatangani dengan **pasangan kunci
  privat** untuk bucket privat. URL basis publik tidak pernah dipakai pada kunci
  privat dan pasangan publik tidak pernah menandatanganinya. Deployment tanpa
  bucket privat yang siap (`evaluatePrivateMediaReadiness`: variabel hilang,
  bucket sama dengan bucket publik atau `sync-storage`, pasangan kunci dipakai
  bersama) menjawab **503 `MEDIA_PRIVATE_UNAVAILABLE`** dan tidak menulis apa
  pun; ia tidak pernah kembali ke bucket publik. Penolakan itu DITAHAN sampai
  otorisasi menjawab, sehingga pemanggil tanpa `media.create` mendapat 403 biasa
  dan tidak tahu apa-apa tentang deployment. Respons dan baris audit pembuatan
  membawa `visibility` (tidak pernah URL). Pembuatan belum punya
  `Idempotency-Key` (percobaan ulang membuat baris `pending_upload` kedua yang
  dikedaluwarsakan job rekonsiliasi); "visibility ikut sidik jari permintaan" di
  ADR karena itu tidak punya sidik jari untuk diikuti.
- **Finalize mengikuti kelas saat baris dibuat.** `finalizeNewsMediaUploadSession`
  memverifikasi baris privat (HEAD, GET terbatas, sniff MIME, checksum) lewat
  **klien privat** dan baris publik lewat klien publik. Baris privat ditolak 503
  SEBELUM klaim bila bucket privat tidak tersedia atau baris tercatat di bucket
  selain bucket privat terkonfigurasi, sehingga sesi tetap `pending_upload` dan
  dapat dicoba ulang; bila konfigurasi privat hilang di antara klaim dan
  pembacaan, klaim dikembalikan dan jawabannya 503 yang sama. Kunci privat tidak
  pernah dibaca lewat klien publik.
- **Tidak pernah rujukan publik.** Objek privat yang sudah difinalisasi berstatus
  `verified`, tanpa URL, tidak dapat `attached` (`sql/892`), dan dilaporkan
  `unresolved` oleh resolver (S1).
- **Reconcile mengikuti bucket (`news-media:reconcile`).** Job kini menjalankan
  satu putaran per bucket, masing-masing dengan klien sendiri: baris publik
  terhadap bucket publik, baris privat terhadap bucket privat dengan klien privat
  (`reconcileBucket` di `media-reconciliation.ts`). Unggahan pending kedaluwarsa
  dan yatim dihapus lewat klien bucket tempat keduanya didaftar. Tiap bucket
  dikategorikan terhadap daftarnya SENDIRI (baris privat yang objeknya hanya ada
  di bucket publik adalah orphan-in-DB, bukan sehat). Objek yang tampil di bawah
  kunci yang dinamai baris bucket lain tidak pernah yatim (arah konservatif).
  Gangguan satu bucket (`r2ListFailed`) tidak menghentikan putaran bucket lain.
  Bucket privat hanya dijangkau bila job memegangnya:
  `resolvePrivateMediaJobStorage` (`private-media-job-storage.ts`) mensyaratkan
  blok aktif, keempat pengaturan, bucket privat berbeda dari bucket publik dan
  dari bucket `sync-storage` (hanya nama, nama bukan rahasia), dan pasangan kunci
  berbeda dari pasangan publik. Bila tidak, baris privat
  **dilewati dan dihitung** (`privateRowsSkipped`, dicetak, dan masuk
  `itemCounts` job), tidak ada yang didaftar di bucket privat, dan klien publik
  tidak pernah menghapus atas namanya. Baris privat yang tercatat di bucket
  selain bucket privat terkonfigurasi dilewati dengan cara yang sama.
- **Purge.** Purge registri (#1819) menghapus baris dan memberi tombstone pada
  kunci objek (tak bergantung bucket, kunci uuid); ia tidak pernah memanggil R2.
  Byte baris privat yang di-purge karena itu menjadi yatim di bucket PRIVAT,
  ditahan 30 hari sejak purge oleh tombstone, lalu dihapus oleh klien privat.
  Tanpa penyimpanan privat yang diberikan ke job, byte itu dibiarkan.
- **Kredensial dan lingkungan job.** `news-media:reconcile` adalah SATU-SATUNYA job
  yang diberi `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` / `..._SECRET_ACCESS_KEY`
  (dipindah dari `WEB_ONLY` ke `JOB_SCOPED` pada irisan ini, seperti diumumkan
  S2). Job membacanya di `private-media-job-storage.ts`, yang hanya diimpor oleh
  `application/private-reconcile-storage.ts` (dan itu hanya oleh skrip job:
  fungsi yang membangun klien privat dari pasangan dan bucket privat, sehingga
  pertukaran dengan pasangan publik adalah tes yang gagal) dan yang tidak
  menyebut variabel kredensial `sync-storage`: job karena itu tidak menerima
  `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` dan tidak dapat mengulang
  perbandingan PASANGAN kunci dengan `sync-storage`. Perbandingan itu tetap milik
  proses web dan `security:readiness`; perbandingan NAMA bucket dilakukan di job. `blog:publish:scheduled` dan job lain
  tetap tidak menerima kredensial privat (`tests/jobs-env-scoped-reach.test.ts`,
  kedua arah; `tests/media-private-download-route.test.ts` mem-pin ketiga
  pembaca dan satu-satunya pengimpor).
- **Worker tidak dapat mengubah kelas.** `awcms_worker` hanya punya `UPDATE
(status, updated_at)`, sehingga tidak dapat menulis `visibility`; suite
  integrasi membuktikannya sebagai login sungguhan.

**Keputusan terbuka (pilihan gagal-tertutup yang diambil, bukan ditanyakan).**
(1) Cek milik job sendiri tidak membandingkan pasangan kunci dengan pasangan
`sync-storage` (itu akan menuntut dua secret lagi diberikan ke job); nama bucket
dibandingkan; dijelaskan di atas. (2)
Baris privat yang tercatat di bucket lain dilewati, bukan direkonsiliasi, jadi
bucket privat yang diganti nama membiarkan baris lama alih-alih mendaftar atau
menghapus di tempat yang salah; operator yang mengganti nama bucket harus
mengarahkan ulang atau membuat ulang baris itu. (3) Putaran publik tidak berubah
untuk baris publik yang `bucket_name`-nya berbeda dari bucket publik terkonfigurasi
(seperti sebelum S3).

**Identik byte (terverifikasi).** `sql/890` dan `sql/891` adalah salinan
byte-per-byte berkas hilir (hanya nama berkas yang berbeda): `cmp` bersih, sha256
`d45f7131712ca7cdd137e8bcc8d42fb68bf097453120d3aa2858426cdfda7116` dan
`94a2dafac7a36d936e79d8b5e86b23394026454d9252b95a0c0130f235b245fb`, di-pin oleh
`tests/media-private-visibility.test.ts` karena runner migrasi membandingkan
checksum (baris ledger yang di-rename dengan berkas berbeda = `Checksum
mismatch`). Koreksi masuk ke `892` atau lebih baru, tidak pernah di tempat.
Berkas hilir juga membuat `idx_awcms_news_media_objects_tenant_private`;
`security:readiness` mem-pin-nya. Cek-ulang sosial (`sql/893`) kini menolak objek
non-publik, sehingga menjadi pertahanan berlapis di belakang port.
