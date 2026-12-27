🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](website-engagement.md)

<!-- i18n-source-hash: sha256:0bcec035eba614024a883dc33bf21f4db2ae16697a165c40e185bf69b4a2257b -->

# Website engagement — intake lead dan kontak (Issue #1153, ADR-0155)

Mengimplementasikan [ADR-0155](../adr/0155-website-engagement-is-an-intake-only-system-module-with-token-and-origin-provenance.id.md) (Accepted). Modulnya `website_engagement`, tipe `system`, status `experimental`, di [`src/modules/website-engagement/`](../../src/modules/website-engagement/README.id.md). Migrasi `sql/325` (skema), `sql/326` (izin), `sql/327` (penjaga integritas). Fragmen OpenAPI-nya `openapi/modules/website-engagement.openapi.yaml`; kontrak event ada di `asyncapi/awcms-domain-events.asyncapi.yaml`.

## Apa ini, dan apa yang bukan

Situs web milik tenant mengirim **permintaan kontak**, **lead**, atau **interaksi** ke satu endpoint publik. Modul menyimpannya beserta **provenance**-nya (sumber mana, host terverifikasi mana, tantangan apa yang melindunginya) dan **persetujuan**-nya (apa yang dicentang pengunjung secara eksplisit, terhadap versi teks persis yang mana, di halaman mana), lalu mengumumkannya lewat event outbox. Adapter CRM hilir (`awcms-one`) mengonsumsi event itu.

Modul ini **hanya intake**. Bukan CRM, bukan pipeline lead, bukan mesin formulir, bukan widget obrolan. Ia **tidak membuat, mencocokkan, atau menggabungkan orang** (ADR-0148 I7), **tidak menyimpulkan identitas pengunjung** (tidak ada sidik jari, cookie, IP, atau user agent yang disimpan), **tidak melakukan konversi CRM**, **tidak menerima HTML maupun unggahan**, dan **tidak membuat permintaan keluar saat menerima data** (jadi tidak ada permukaan SSRF). Tahap, pemilik, penilaian, dan deduplikasi adalah urusan hilir (ADR-0153).

## Audit apa yang sudah ada

| Modul           | Mengapa bukan rumahnya                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `form_drafts`   | Penyimpan draf multi-langkah yang terautentikasi, bukan intake publik.                                                            |
| `newsletter`    | Anonim, tetapi objeknya daftar pelanggan dengan double opt-in dan jawaban netral identik (ADR-0103).                              |
| `comments`      | Konten publik bermoderasi dengan token waktu dan Turnstile.                                                                       |
| `site_profile`  | Pengaturan per situs. Tidak ada entitas "situs web" kelas satu; situs web adalah **source** di sini.                              |
| `tenant_domain` | Resolusi host ke tenant. **Dipakai ulang**: source mendaftar baris `awcms_tenant_domains`, dan bootstrap host menjawab preflight. |
| proteksi bot    | `src/lib/security/{rate-limit,request-body-limit,request-origin,turnstile,field-encryption}` **dipakai ulang**, tidak disalin.    |

## Kontrak publik (v1)

`POST /api/v1/website-engagement/submissions`, `Content-Type: application/json`, tanpa `Authorization`, tanpa header tenant. Himpunan field **tertutup**; kunci tak dikenal menghasilkan `400` dan tidak pernah dipantulkan.

| Field                                  | Catatan                                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `sourceToken`                          | `wes1.<tenantId>.<sourceId>.<secret>`; tenant dibuka **dari token**                                                                     |
| `tenantId`, `sourceId`                 | opsional, **tidak pernah dipercaya**; ditolak bila berbeda dari token                                                                   |
| `eventId`                              | 8 sampai 64 karakter, kunci idempotensi klien; `(source, eventId)` yang sama disimpan sekali                                            |
| `kind`                                 | `contact` (butuh `contact.message` dan email atau telepon), `lead` (email atau telepon), `interaction` (`interaction.type` tertutup)    |
| `contact`                              | `name`, `email`, `phone`, `company`, `subject`, `message`; hanya teks                                                                   |
| `consent`                              | `purposes` (`respond_to_inquiry`, `marketing_follow_up`), `copyVersion`, `pagePath`                                                     |
| `attribution`                          | `landingPath` dan `referrerHost` (dicek bentuknya, disimpan, **tidak pernah diambil**), lima field `utm*`; tanpa URL penuh, tanpa query |
| `locale`, `topic`, `occurredAt`        | tag bahasa `en` / `id`; kode topik; waktu dalam 7 hari terakhir                                                                         |
| `challengeToken`, `honeypot`, `fillMs` | respons Turnstile; honeypot (biarkan kosong); waktu pengisian yang dilaporkan klien                                                     |

### Urutan keputusan (termurah dulu, sebelum pekerjaan database)

1. rate limit per IP (`WEBSITE_ENGAGEMENT_RATE_LIMIT_*`), 2. `Content-Type`, 3. body dibatasi **16 KiB**, 4. validasi **bentuk**, 5. key ring ada (gagal tertutup), 6. parse token dan id tenant/source, 7. **bukti**: tenant, saklar modul, status source, pembandingan hash berkunci di dalam konteks tenant milik token, dan host Origin terverifikasi terhadap domain aktif milik source, 8. aturan source itu sendiri (jenis yang diterima, persetujuan), 9. honeypot dan waktu pengisian (tanpa memakai jatah), 10. tantangan (di luar transaksi mana pun; **tidak ada untuk `interaction`**), 11. **baru kemudian** jatah per source (interaksi punya jatah sendiri yang lebih rendah), 12. satu transaksi: insert, `ON CONFLICT DO NOTHING`, event outbox.

Keputusan tercatat dari audit independen: **H1** jatah per source dipakai hanya setelah tantangan berhasil, sehingga token asli yang dicuri dengan Origin palsu (ditolak di langkah 7) atau tantangan yang gagal (ditolak di langkah 10) tidak memakai jatah source asli; kunci per alamat adalah prefiks **IPv6 /64**. **M1** interaksi (`form_view`, `cta_click` ...) tidak pernah membuat data kontak, jadi tanpa tantangan per event (solve widget per klik tidak praktis), dengan jatah terpisah yang lebih rendah (`WEBSITE_ENGAGEMENT_INTERACTION_RATE_LIMIT_MAX`, bawaan 120) dan tidak dapat menghabiskan jatah lead. **M2** tidak ada probe duplikat sebelum tantangan (dulu menjadi oracle `eventId` bagi pemegang token): duplikat diputuskan oleh insert dan dijawab seperti kiriman baru. Biayanya, klik ganda pada formulir bertantangan dapat gagal di tantangan kedua (token Turnstile sekali pakai); widget dirender ulang per submit.

### Satu penolakan sebelum bukti

Token yang tak bisa di-parse, tenant atau source tak dikenal, secret salah, source dijeda atau dicabut, tenant ditangguhkan, modul nonaktif, dan Origin tak terdaftar semuanya menjawab **`403 SUBMISSION_REFUSED` yang sama** tanpa pemberian CORS, serta membayar putaran database dan komputasi hash berkunci yang sama. Kiriman baru, duplikat, dan tangkapan honeypot menjawab **`200` yang sama**. Setelah bukti, jawabannya spesifik (`CONSENT_REQUIRED`, `CONSENT_COPY_MISMATCH`, `KIND_NOT_ACCEPTED`, `429`).

## Provenance: token dan Origin (ADR-0155 bagian 3)

- **Token** buram, 256-bit, disimpan hanya sebagai HMAC di bawah key ring modul, ditampilkan sekali saat pembuatan atau rotasi, dapat dirotasi (yang lama berhenti seketika) dan dicabut. Ia **rahasia pembawa yang ada di sumber halaman**, jadi bukan bukti bahwa pemanggil adalah situs web itu.
- **Origin** (atau, hanya bila tidak ada header `Origin`, host `Referer`) harus **`https`** (`http` biasa hanya diterima untuk host dev localhost eksplisit: `localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, sehingga CORS tidak pernah memantulkan `http` untuk source produksi; **L2**) dan harus cocok dengan domain **aktif dan tidak terhapus** yang didaftarkan untuk source itu. `Origin` yang ada tetapi tak dapat dipakai (`null`, ekstensi) ditolak, tidak pernah diturunkan menjadi `Referer`. `Origin` palsu dari klien non-browser mungkin terjadi, sehingga pengecekan Origin adalah **pertahanan berlapis**, setara dengan tantangan dan rate limit. Mode server-ke-server bertanda tangan di luar cakupan.
- **Tiga situs web dalam satu tenant adalah tiga source; dua domain tenant dipetakan ke satu atau lebih source** (`awcms_engagement_source_domains`). Sebuah source menerima tepat host miliknya sendiri.
- CORS hanya memantulkan origin terverifikasi, tidak pernah `*`, tidak pernah berkredensial, `Vary: Origin` pada setiap jawaban. Preflight (`OPTIONS`, selalu `204`) memberi akses untuk domain tenant aktif terverifikasi mana pun, berbagi jatah per-IP dengan POST, dan hanya mengizinkan header `content-type`; POST lalu memverifikasi ulang token dan host per source.
- **Substitusi tenant-id** ditutup tiga cara: `tenantId`/`sourceId` di body atau query yang berbeda ditolak, `tenant_code` di query ditolak sepenuhnya, dan token yang menyebut tenant yang bukan pemilik source tidak menemukan baris apa pun (pencarian terjadi di dalam konteks RLS tenant itu). Tidak ada jalur bootstrap `SECURITY DEFINER` yang ditambahkan.

## Tantangan anti-penyalahgunaan (pertanyaan ADR-0155 bagian 7)

**Turnstile**, yang direkomendasikan ADR, memakai ulang `src/lib/security/turnstile.ts`, **diverifikasi terhadap host Origin terverifikasi milik permintaan itu sendiri** (bukan satu hostname global, sehingga tenant multi-domain bekerja) dengan action `website_engagement`. Per source: `challengeMode` `turnstile` atau `none`. Bila deployment tidak menjalankan Turnstile (offline/LAN, atau `TURNSTILE_ENABLED` mati), source berjalan hanya dengan kontrol non-pihak-ketiga (token, Origin, rate limit, honeypot, waktu pengisian); tiap kiriman tersimpan mencatat `challenge_outcome` (`turnstile_verified`, `not_required`, `source_none`) dan daftar source menampilkan `challengeEffective`, sehingga **"none" tidak pernah dikira "terverifikasi"**. Bila wajib, token hilang, secret hilang, gangguan, dan ketidakcocokan semuanya gagal **tertutup** dengan penolakan yang sama. Penerimaan ADR-0155 oleh maintainer tetap menjadi jawaban bagian 7; mode proof-of-work dapat ditambahkan nanti sebagai `challengeMode` kedua tanpa mengubah kontrak.

## Persetujuan, opt-out, dan minimisasi (UU PDP)

- `contact`/`lead` yang disimpan butuh `copyVersion` yang sama dengan versi source saat ini **dan**, kecuali source-nya menampilkan pemberitahuan (di bawah), `respond_to_inquiry`; `marketing_follow_up` adalah tujuan terpisah, tidak pernah tersirat. `interaction` tidak membawa detail kontak dan tidak ada persetujuan. Database menolak kombinasi lain (`awcms_engagement_submissions_shape_check`).
- **Penarikan** adalah tindakan terkontrol-audit oleh pengendali (`submissions.withdraw`): menandai, **menghapus** (blob kontak terenkripsi, hash berkunci, dan nilai tersamar di-NULL-kan dalam pernyataan yang sama dan tidak pernah dapat ditulis kembali; hanya bukti persetujuan dan atribusi yang tersisa; **M3**), satu event `submission.withdrawn` (idempoten saat konkuren), dan reveal ditolak sesudahnya. Selama legal hold mencakup kiriman, kiriman yang masih hidup ditolak dengan `409 LEGAL_HOLD_ACTIVE`, tidak ada yang dihapus, dan penolakannya diaudit (Issue #2355). Kanal milik pengunjung sendiri adalah issue hak subjek data berikutnya (ADR-0094) dan merupakan keterbatasan tercatat.
- **Penarikan tanpa orang** (Issue #2340, adendum ADR-0155 tanggal 26 Desember 2026): modul lain boleh menarik SATU kiriman menurut id lewat port `website_submission`, dengan alasan `consent_not_confirmed` atau `erasure_request_executed`. Penghapusan dan event-nya sama; baris audit menyebut modulnya. Legal hold menang (`held`).
- **Pencarian menurut kontak** (port yang sama): id kiriman yang memuat salah satu dari paling banyak sepuluh alamat atau nomor. Yang dibandingkan hash berkunci; tidak ada yang didekripsi. Pemanggil memberikan setiap bentuk tulisan sebuah nomor. `found_incomplete` berarti mungkin masih ada yang lain; hanya `found` dengan daftar kosong yang berarti tidak ada. Baris audit memuat jumlah, tidak pernah nilai atau id.
- **Terenkripsi saat disimpan**: nama, email, telepon, perusahaan, subjek, dan pesan adalah satu amplop AES-256-GCM yang terikat pada tujuan, tenant, dan id baris; hash berkunci email dan telepon tersedia untuk pencarian; daftar menampilkan nilai tersamar. Tidak ada yang mendekripsi kecuali endpoint **reveal** teraudit di bawah izinnya sendiri.
- **Retensi** dideklarasikan sejak hari pertama lewat `data_lifecycle` (`awcms_engagement_submissions`, kursor `received_at`, **bawaan 180 hari**, batas 30-730, hard delete, sadar legal hold). Bawaan itu untuk dikonfirmasi maintainer dan tenant menentukan jendela akhir. Role worker dapat menemukan dan menghapus baris usang, dan menarik satu baris yang masih hidup dengan alasan milik sistem (hak per kolom dan policy RESTRICTIVE, `sql/1025`). Ia **tidak** dapat membaca identifier, hash, atau ciphertext apa pun, jadi job tidak bisa mencari menurut kontak.
- **DPIA**, teks persetujuan, dan jendela retensi adalah persetujuan manusia yang tidak dapat diberikan perubahan ini.

### Persetujuan atau pemberitahuan (Issue #2379)

`consentMode` sebuah source menyatakan apa yang ditampilkan situs web.

| `consentMode`      | Yang wajib ada pada contact atau lead                 | Yang disimpan                                                                        |
| ------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `consent` (bawaan) | `respond_to_inquiry` dan `copyVersion` yang berlaku   | mode `consent`, tujuan yang dicentang, versinya, dan `consentAt`                     |
| `notice`           | `copyVersion` yang berlaku, yaitu versi pemberitahuan | mode `notice`, versinya, dan `marketing_follow_up` dengan `consentAt` bila dicentang |

- `respond_to_inquiry` tidak pernah disimpan untuk kiriman `notice`, juga bila formulirnya masih mengirimnya. Database menolaknya.
- Perubahan mode, di kedua arah, atau perubahan dasar hukum butuh `consentCopyVersion` baru di permintaan yang sama (`422 CONSENT_COPY_VERSION_UNCHANGED`). Pasang juga versi baru itu di situs webnya: sebelum itu formulirnya mendapat `409 CONSENT_COPY_MISMATCH`. Jangan memakai lagi label versi yang lama.
- **Perbarui konsumen lebih dulu.** Event contact atau lead dari source `notice` bisa membawa `purposes: []` dan `consentAt: null`. Konsumen `submission.received` yang dibuat sebelum `consent.mode` harus diperbarui sebelum tenant-nya mengubah sebuah source ke `notice`.
- Kiriman menyimpan salinan modenya sendiri. Perubahan source diaudit pada tingkat warning dan tidak menyentuh catatan lama.
- Aturan intake lead di `crm_leads` yang dasar hukumnya `consent` tidak membuat lead dari kiriman `notice`. Peringatannya dicatat di log dan di log audit. Beri aturan itu dasar yang berlaku sebelum mengubah source yang memasoknya: membetulkan aturannya kemudian tidak mengembalikan kiriman itu sebagai lead.
- **Source `notice` wajib menyatakan dasar hukumnya** di `noticeLawfulBasis`. Tidak ada nilai bawaan: tanpa dasar, perubahannya ditolak (`422 NOTICE_LAWFUL_BASIS_REQUIRED`).
  - `pre_contract_request`: pengunjung bertanya tentang sesuatu yang bisa Anda sepakati, misalnya harga atau pesanan. Pasal 42 PP 33/2026, yang berlaku mulai 16 Januari 2027, mencakup permintaan hanya bila ada perjanjian yang dituju, jadi pertanyaan umum butuh dasar lain.
  - `legitimate_interest`: juga butuh `noticeLawfulBasisReference`, nomor atau judul analisis Anda sendiri (paling panjang 200 karakter, tanpa data pribadi).
  - `public_task`: untuk badan publik yang menjawab sebagai bagian dari tugasnya.
- Setiap kiriman menyimpan dasar dan rujukan pada saatnya. Perubahan salah satunya diaudit dengan nilai lama dan baru. Pemberitahuan di situs web harus menyebut dasar yang dinyatakan source. Perubahan rujukan saja tidak butuh versi baru.

## Sambungan keluar: event CRM

`awcms.website_engagement.submission.received` (versi `1.0`, kontrak `1`) dan `...submission.withdrawn`, lewat outbox dalam transaksi yang sama dengan penulisan (konsumen yang dideklarasikan lewat deskriptor ADR-0134 dapat berlangganan). Payload (skema `WebsiteEngagementSubmissionReceived` di AsyncAPI) membawa `submissionId` buram, `sourceId`/`sourceCode`, `clientEventId` (padanan provider-event-id), `kind`, `provenance` terautentikasi, `consent`, `attribution`, jenis `identifiers` yang dimilikinya, dan `privacyClass` — **tidak pernah** nama, alamat, nomor telepon, atau pesan. Konsumen membaca detail dari `POST /submissions/{id}/reveal` di bawah `submissions.reveal` (kredensial mesin boleh), yang diaudit. Apa pun hasil ADR-0153 berlangganan event ini; bila butuh bentuk berbeda, ADR-0155 harus diamandemen dulu (ADR-0155 bagian 6).

## Catatan keamanan

| Aspek            | Kontrol                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Isolasi tenant   | RLS `FORCE` pada ketiga tabel dengan `WITH CHECK`; tenant datang dari token; foreign key komposit; trigger menolak domain tenant lain                                     |
| Default-deny     | Setiap rute admin di balik izin yang di-seed; POST publik satu-satunya handler tanpa autentikasi; kredensial mesin tidak boleh tindakan akuntabel                         |
| SSRF             | Tidak ada: tidak ada permintaan keluar saat menerima data; `referrerHost` hanya string yang dicek bentuknya; `verifyUrl` Turnstile adalah konfigurasi, bukan input        |
| Pemalsuan Origin | Origin satu dari empat kontrol setara; `null` dan host mirip ditolak; tanpa penurunan ke `Referer`                                                                        |
| Kebocoran token  | HMAC saat disimpan, ditampilkan sekali, tidak pernah didaftar, tidak pernah ada di baris audit, baris idempotensi, event, atau log; replay create/rotate menghilangkannya |
| Enumerasi        | satu penolakan sebelum bukti, biaya sama; id admin menjawab satu 404 lintas tenant; tidak ada probe duplikat sebelum tantangan                                            |
| Redaksi log      | body, token, alamat, dan token tantangan tidak pernah dilog; hanya metrik hasil berkode (`website_engagement_submission_total`)                                           |
| Replay           | `(tenant, source, eventId)` unik; `occurredAt` dibatasi 7 hari terakhir; Turnstile sekali pakai dan tidak dipakai untuk duplikat yang sudah dikenal                       |
| XSS tersimpan    | hanya teks, markup dan karakter kontrol ditolak, di-escape saat keluaran oleh yang merendernya                                                                            |

## Keputusan widget (cakupan issue: hanya bila kendala CSP, SSRF, dan multi-domain lolos)

**Tidak dibangun.** Widget tertanam akan menjadi skrip pihak ketiga yang berjalan di halaman milik tenant sendiri, yang membutuhkan tinjauan CSP per domain tenant (pembukaan `script-src` di setiap situs pelanggan), cerita aset-ter-hosting dan versi, keputusan apakah widget boleh memuat Turnstile di halaman yang tidak dikuasai tenant, dan tinjauan multi-domain atas batas `postMessage`/iframe-nya. Tidak ada yang terbukti di sini, kontrak di atas lengkap tanpanya, dan situs web merender formulirnya sendiri (ADR-0155 bagian 1 menolak mesin formulir kedua). Tinjau ulang sebagai ADR tersendiri bila tenant membutuhkannya. **Live chat di luar cakupan** dan butuh persetujuan sendiri.

## Layar admin dan kontrak UX-nya

**Telah hadir (Issue #1153, tindak lanjut): separuh baca dan penarikan/pencabutan.** `/admin/website-engagement` (kiriman), `/admin/website-engagement/{id}` dan `/admin/website-engagement/sources` hadir bersama entri navigasinya; modul berstatus `active`. Layar menampilkan nilai tersamar saja, menampilkan tantangan efektif sebagai teks (dan menyebut bila `turnstile` sebuah sumber tidak dijalankan pada deployment ini), hanya mencantumkan **awalan** token, dan menawarkan dua aksi di balik izin masing-masing: penarikan yang dikonfirmasi dan membawa `Idempotency-Key`, serta pencabutan yang dikonfirmasi. `sources.read`, `sources.manage`, `submissions.read`, dan `submissions.withdraw` keluar dari `NOT_YET_SCREENED`.

**Manajemen sumber telah rilis (Issue #1477):** `/admin/website-engagement/sources` kini membuat, mengubah, menjeda/melanjutkan, dan memutar sumber (dan tetap mencabut), di balik `sources.manage`, pada endpoint yang sudah ada. Token ditampilkan **sekali**, di panel yang diisi klien dari respons buat/putar (`Cache-Control: no-store` pada respons itu dan pada halaman; tidak pernah dirender server, tidak pernah ada di penyimpanan, URL, log, atribut, atau baris audit), dengan tombol salin dan "Sudah saya simpan" eksplisit yang menghapusnya; juga dihapus saat `pagehide` dan pemulihan bfcache. Pemutaran ulang idempoten menjawab tanpa token, dan layar menyuruh memutar lagi. Mematikan tantangan meminta konfirmasi dan mengirim `Idempotency-Key`. Pemilih host hanya mendaftar domain aktif tenant ini (nama host saja), dan hanya untuk pemanggil yang boleh mengelola sumber.

**Mendarat (Issue #1477, bagian 2): reveal.** Layar detail menawarkan tombol eksplisit yang dikonfirmasi **Ungkap detail kontak** kepada pemegang `submissions.reveal` untuk kontak atau lead berstatus `received`; ia melakukan POST sekali ke endpoint reveal yang diaudit dan merender respons sebagai teks dalam satu panel yang dikosongkan saat Sembunyikan, setelah semenit, dan saat `pagehide` (tidak pernah disimpan, tidak pernah dibaca ulang, tanpa markup). Penolakan karena tidak berizin dan karena kiriman tidak dikenal atau milik tenant lain terbaca sebagai kalimat yang sama. Tanpa `Idempotency-Key`: satu-satunya tulisannya adalah baris audit yang harus ditambah tiap reveal, dan memutar ulang jawaban tersimpan akan melewatkan baris itu atau menyimpan data pribadi saat diam. `submissions.reveal` keluar dari `NOT_YET_SCREENED`. Intake publik kini memverifikasi tantangannya lewat seam tantangan pra-sesi (`enforcePublicFormCaptcha`) dan tidak lagi mengimpor Turnstile langsung; `challengeMode` per source dan hostname Origin per permintaan tidak berubah. **Terbuka (pemilik):** masa tenggang rotasi (tidak ada versus N menit); tidak ada yang diimplementasikan, token lama berhenti seketika.

**Masih ditunda:** tidak ada dari layar #1477. Kontrak yang harus mereka penuhi, dipertahankan untuk layar sejenis berikutnya: tampilkan token **sekali** di area salin dengan konfirmasi eksplisit "sudah saya simpan" dan jangan render ulang; tampilkan `challengeEffective` sebagai teks yang terlihat, bukan hanya warna, dan tandai `none`; tampilkan nilai tersamar saja dan taruh reveal di balik aksi eksplisit; dan penuhi aturan WCAG 2.2 AA di `docs/awcms/14_ui_ux_design_system.md` (label, urutan fokus, pengumuman status, tanpa makna hanya-warna). Layar yang dikirim memakai primitif halaman-data ADR-0149 bersama, pil status berteks (tidak pernah hanya warna), kontrol berlabel, dan tabel bertumpuk 360 px.

## Keterbatasan (tercatat)

Tidak ada kanal penarikan publik; tidak ada mode server-ke-server bertanda tangan; tidak ada widget; tidak ada live chat; tidak ada deduplikasi atau pencocokan orang; tidak ada filter rentang tanggal pada daftar; tidak ada masa tenggang token saat rotasi (token lama berhenti seketika); limiter per-IP berjalan di dalam proses kecuali Redis dikonfigurasi; pencocokan host berdasarkan hostname (port diabaikan); tidak ada batas laju khusus reveal (sesi operator yang dicuri dapat membaca kiriman satu per satu, setiap bacaan diaudit).

## Pengoperasian

Setel dua cincin kunci `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS` dan `WEBSITE_ENGAGEMENT_HASH_KEYS` yang tidak berbagi kunci (lihat `.env.example`; deployment yang memakai cincin tunggal pensiunan `WEBSITE_ENGAGEMENT_KEYS` mengikuti runbook transisi di README modul, Issue #1262), aktifkan modul untuk tenant di Module Management (aktif secara bawaan), buat source dengan `POST /sources` yang mendaftar id domain tenant, berikan ke situs web token sekali-tampil, versi teks persetujuan yang ditampilkannya, dan `eventId` yang dibuat per render formulir. Rotasi dengan `POST /sources/{id}/rotate`; hentikan situs dengan `POST /sources/{id}/revoke`.

## Keputusan audit lanjutan

**L4** Nilai atribusi memakai set karakter tertutup (`utm*`: huruf, angka, spasi, `_`, `.`, `-`; path dan `consent.pagePath` menolak `%` dan `@`, query, dan fragmen), dicerminkan oleh CHECK database, sehingga alamat atau nomor telepon tidak dapat menumpang ke event outbox lewat field itu. Nilai yang tampak teks bebas seperti `john.doe` tetap lolos: set karakter mempersempit pembawa, tidak dapat membuktikan nilai itu bukan nama. **L1** penjaga domain-tenant-sama berlaku pada `INSERT` dan pada `UPDATE` apa pun atas tautan. **L6** mengubah `challengeMode` menjadi `none` membutuhkan `Idempotency-Key` dan setiap perubahan mode menulis baris audit warning yang menyebut mode lama dan baru (kode tetap, tanpa rahasia).
