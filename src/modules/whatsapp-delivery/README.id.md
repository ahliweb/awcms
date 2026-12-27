🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:aa93f444372f46d26a9c0603f61dfefa6bc3841289e7de2c40b3b4812c1533c4 -->

# `whatsapp_delivery`

Kapabilitas pengiriman WhatsApp generik (Issue #963, [ADR-0133](../../../docs/adr/0133-generic-delivery-capability-whatsapp-promotion.id.md) fase 1).

Modul ini **mengirimkan** pesan WhatsApp yang diputuskan modul lain untuk dikirim — pengingat booking, pemberitahuan hr_payroll, adapter commerce di hilir. Ia tidak punya pendapat tentang apa yang layak dikirim dan tidak membawa redaksi bisnis selain templat netral `system.notice`. Ia khusus WhatsApp dengan sengaja: `WhatsappDeliveryPort` **bukan** fasad multi-kanal (itu akan menjadi orkestrasi notifikasi, yang tidak diterima ADR-0133 bagian 7).

## "Tanpa outbox kedua", dinyatakan dengan tepat

ADR-0074 sudah menjadikan `push_delivery` outbox kedua, sehingga batasan di issue tidak bisa dibaca harfiah. Yang dilakukan modul ini, dan yang diikat ADR-0133 bagian 3:

- Ia adalah **tabel antrean kanal** (`awcms_whatsapp_messages`), yang ketiga di repo ini setelah `awcms_email_messages` dan `awcms_push_messages`. Ia **tidak** bergabung ke `awcms_domain_events` (panggilan provider di dalam transaksi klaim melanggar ADR-0006) dan **tidak** memperluas tabel e-mail (tabel berbentuk campuran dengan dua dispatcher yang berebut).
- Ia memakai ulang **mekanisme lease**, bukan yang baru: klaim dengan `FOR UPDATE SKIP LOCKED`, `next_attempt_at` merangkap kedaluwarsa lease, kirim **di luar** transaksi mana pun, finalisasi per baris.
- **Satu antrean per kanal per deployment, tidak pernah satu per domain.** Booking, hr_payroll, commerce, dan setiap konsumen berikutnya mengantre ke antrean tunggal ini lewat port. Konsumen tidak pernah menambah tabel, dispatcher, atau panggilan provider WhatsApp miliknya sendiri. Yang ditolak aturan ini adalah **antrean WhatsApp kedua**.

## Port

`_shared/ports/whatsapp-delivery-port.ts`, adapter `whatsappDeliveryPortAdapter` di `application/whatsapp-enqueue.ts`:

- `enqueue(tx, input)` adalah **satu INSERT di transaksi pemanggil** (sehingga booking yang di-rollback tidak mengirim pengingat). Tidak ada `send`: provider dipanggil hanya oleh dispatcher, di luar transaksi. Pemanggil tidak pernah tahu jawaban provider secara sinkron.
- Penolakan dan penekanan **dikembalikan**, tidak dilempar: `refused` (`CONSENT_REQUIRED`, `CONSENT_SCOPE_REQUIRED`, `BUSINESS_SCOPE_UNRESOLVED`, `TEMPLATE_UNKNOWN`, `DISABLED`, `RATE_LIMITED`, ditambah `RECIPIENT_INVALID`, `RECIPIENT_UNRESOLVED`, `RECIPIENT_NOT_SUPPORTED`, `EXPIRY_REQUIRED`, `TEXT_TOO_LONG`) dan `suppressed` (`hard_failure`, `opt_out`). Kunci idempotensi wajib dan unik per tenant; pengulangan dijawab `duplicate`.
- `getStatusByCorrelation` membaca kembali status lewat id rekaman milik pemanggil sendiri (penerima disamarkan, tidak pernah nomornya); `cancelByCorrelation` membatalkan pesan yang masih menunggu dan tidak berbuat apa-apa setelah terkirim.
- Port **tidak melakukan pemeriksaan akses dan tidak menulis baris audit**: konsumen mengotorisasi dan mengaudit aksi bisnisnya sendiri.

Konsumen mendeklarasikan templat di descriptor modulnya (`whatsappTemplates`, ADR-0164; kunci berawalan modul, mis. `booking.reminder`); registry memuatnya pada pencarian pertama di setiap proses, termasuk `whatsapp:dispatch`. Sebuah templat punya **tepat satu tujuan** dan daftar variabel yang diizinkan; variabel yang tidak ada dalam daftar **dibuang** oleh renderer, itulah yang menjaga pemberitahuan gaji bebas dari data gaji.

## Kelas tujuan dan persetujuan

| Tujuan          | Persetujuan                                                         | Penekanan yang dihormati                   |
| --------------- | ------------------------------------------------------------------- | ------------------------------------------ |
| `transactional` | tidak ada                                                           | semua alasan                               |
| `security`      | tidak ada; `expiresAt` wajib; tidak pernah diblok opt-out pemasaran | hanya kegagalan permanen                   |
| `marketing`     | eksplisit, per penerima, dicatat beserta sumbernya                  | semua alasan, dan persetujuan yang dicabut |

**Persetujuan tidak bergantung pada keanggotaan segmen.** Keputusan (`domain/whatsapp-eligibility.ts`) hanya menerima baris penekanan dan baris persetujuan; berada dalam segmen, daftar, atau audiens kampanye tidak pernah berarti setuju. Ia dijalankan saat enqueue **dan lagi saat dispatch**, sehingga pencabutan berlaku dalam hitungan menit bahkan untuk baris yang baru saja diklaim. Mencabut persetujuan, atau menekan sebuah nomor, membatalkan pesan penerima yang masih menunggu dalam transaksi yang sama.

Pesan `security` yang melewati `expires_at` menjadi `expired`, **tidak dicoba ulang terlambat**. Baris yang membawa rahasia (OTP) dikosongkan body dan variabelnya saat mencapai status akhir apa pun, dan rahasia itu tidak pernah sampai ke baris percobaan, baris audit, log, maupun event.

## Nomor telepon

Dinormalisasi ke E.164 atau **ditolak, tidak pernah ditebak** (nomor nasional `08…` dibaca hanya bila `WHATSAPP_DEFAULT_COUNTRY_CODE` diatur). Disimpan mentah di **satu kolom** (`awcms_whatsapp_messages.recipient`) karena tidak ada adapter yang bisa mengirim ke sebuah hash; `recipient_hash` (HMAC berkunci, lihat di bawah) menggerakkan persetujuan, penekanan, dan pembatasan laju; `recipient_masked` adalah yang dibawa setiap daftar, baris log, baris audit, dan event. Tabel persetujuan dan penekanan hanya menyimpan hash dan bentuk yang disamarkan.

### Orang tanpa nomor (Issue #2347)

Orang yang memakai username bisa menulis tanpa nomornya; Meta lalu memberikan **business-scoped user id** seperti `US.13491208655302741918`. Konsumen membalas dengan penerima `{ kind: "user_id", userId }` dan menyebut pengirim yang dihubungi orang itu.

- Id disimpan di kolom yang sama, dengan `recipient_kind = 'user_id'`. Di semua tempat lain terbaca `US.****1918`. Hash-nya berjenis sendiri dan tidak pernah sama dengan hash nomor.
- **Bawaan mati** (`WHATSAPP_USER_ID_RECIPIENTS_ENABLED`). Dibaca saat pesan diantrekan. Urutannya: `bun run db:migrate` (`sql/1065`), lalu aplikasi web dan job versi baru, lalu saklarnya. Dispatcher versi lama akan menganggap id itu nomor. Mematikannya menghentikan pesan baru; yang menunggu tetap dikirim. Larangan dan penghapusan tidak bergantung padanya.
- **Hanya lewat nomor Meta milik tenant, dan hanya template `transactional`**: selain itu `RECIPIENT_NOT_SUPPORTED`, dan pengirim lain tidak dicoba. Meta tidak menerima kode sekali pakai untuk sebuah id, dan opt-in pemasaran tidak bisa dicatat di bawahnya. Parent id (`US.ENT.…`) atau bentuk lain adalah `RECIPIENT_INVALID`.
- Larangan, jendela 24 jam, batas laju, utas, berkas, dan template yang disetujui bekerja seperti untuk nomor. `POST /api/v1/whatsapp/suppressions` menerima `userId` sebagai ganti `phone`. Formulir admin hanya menerima nomor, karena tidak ada yang bisa melihat id utuh di sini.
- **Larangan tidak menjangkau dari nomor ke id atau sebaliknya**: nomor mana yang dimiliki sebuah id tidak dicatat di mana pun. Orang yang mengganti nomornya mendapat id baru, dan larangan lama tidak mengikutinya. Modul yang mengetahui keduanya melarang dan menghapus keduanya. Modul yang mengirim ke sebuah id wajib menghapus dengan id itu: permintaan subjek data tidak menemukan pesan ini.
- Galat Meta `131062` mengakhiri pesan sebagai `recipient_not_supported` dan tidak melarang siapa pun.
- **Sebelum dipakai pertama kali**, kirim satu balasan ke pengguna uji yang memakai username: ini belum pernah dijalankan terhadap Meta.

## Provider

**Pengirim deployment** (`senderAccountId = null`) dipilih per **deployment** dari environment, tidak pernah per permintaan (token yang dikirim dalam permintaan akan membuat admin satu tenant bisa membuat deployment berbicara sebagai pihak lain). Tidak pernah di database, log, atau teks galat. **Pengirim milik tenant** adalah jalur yang berbeda: lihat [Perutean pengirim](#perutean-pengirim-issue-1141) di bawah.

- `WHATSAPP_PROVIDER=log` — mencatat "akan dikirim", tidak memanggil apa pun.
- `fonnte` (`WHATSAPP_FONNTE_TOKEN`) — teks bebas lewat API HTTP Fonnte.
- `meta` (`WHATSAPP_META_ACCESS_TOKEN`, `WHATSAPP_META_PHONE_NUMBER_ID`) — pesan **templat** WhatsApp Cloud API. Templat tanpa `providerTemplate` yang disetujui gagal secara final; ia tidak pernah jatuh kembali ke teks bebas.
  - **Versi Graph API.** Bawaannya `v27.0` (Issue #2380). `WHATSAPP_META_API_VERSION` menggantikannya. Deployment yang mengisi nilainya sendiri harus menaikkannya sebelum Meta mengakhiri versi itu; `v21.0` berakhir 21 Januari 2027.
  - **Yang berubah sejak `v21.0`**, dibaca di changelog Meta pada 2026-12-27. `v23.0` menambah galat `132018` untuk templat dengan parameter yang salah: ditangani sebagai penolakan yang tidak diulang. `v24.0` menghapus objek `conversation` dari sebagian besar webhook status, mengubah `messaging_limit_tier` pada `GET /{phone-number-id}`, dan menambah galat `131059` pada daftar templat: tidak satu pun dibaca di sini. Belum ada akun Meta nyata yang dipanggil dengan `v27.0`, jadi kirim satu pesan uji sesudah upgrade.

Provider yang hilang atau tidak dikenal tidak membuat dispatcher crash dan tidak diam-diam menjadi `log`: ia menjadi provider yang menggagalkan setiap pengiriman **tanpa coba ulang**, dan `config:validate` menolak `WHATSAPP_ENABLED=true` tanpa provider. Setiap panggilan melewati `ssrfSafeFetch` dengan batas waktu total; hanya **adapter** yang mengisi circuit breaker, sehingga penolakan per pesan (nomor buruk, templat buruk) tidak pernah memicunya. Provider yang melaporkan sebuah nomor tidak bisa menerima WhatsApp membuat dispatcher mencatat penekanan `hard_failure`.

## Perilaku saat nonaktif

Tanpa `WHATSAPP_ENABLED=true`, `enqueue` menjawab `refused: DISABLED` dan tidak menulis apa pun, dan `bun run whatsapp:dispatch` tidak mengklaim satu baris pun. `bun run whatsapp:queue:purge` berjalan **terlepas dari itu** (untuk setiap tenant): deployment yang mematikan WhatsApp masih punya baris dari saat ia menyala.

## Retensi: `delegated`

Purge lebih dulu mengedaluwarsakan baris non-terminal yang basi (mengosongkan OTP), lalu hanya menghapus baris terminal. DELETE-nya menyebut status akhir (`sent`, `failed`, `cancelled`, `expired`) dan memakai `updated_at` sebagai kursor, sehingga pesan yang menunggu gangguan provider berlalu — atau pengingat yang dijadwalkan berhari-hari ke depan — tidak pernah dihapus. Percobaan dihapus sebelum pesan (urutan FK). Persetujuan dan penekanan tidak pernah dipurge: keduanya adalah keputusan privasi, dan menghapus penekanan akan melanjutkan pengiriman ke orang yang meminta berhenti. Permintaan berkas yang dikirim orang ([di bawah](#berkas-yang-dikirim-seseorang-issue-2359)) juga dihapus setelah delapan hari, apa pun statusnya.

## Permukaan admin

`/admin/whatsapp` (entri navigasi dikunci pada `whatsapp_delivery.messages.read`): status pengiriman, pesan terbaru beserta pembatalan, percobaan terbaru, penyimpanan persetujuan, daftar penekanan, dan templat terdaftar. Setiap panel dikunci pada izinnya sendiri. Kesepuluh izin di-seed oleh `sql/179`; dua izin perutean pengirim (`senders.read`, `sender_policy.configure`, hanya API, belum ada layar) oleh `sql/323`.

## Catatan keamanan dan batas yang diketahui (audit PR #975)

- **Hash penerima berkunci.** `HMAC-SHA256(key, tenantId 0x00 "whatsapp:recipient" 0x00 e164)` di bawah ring rahasia `WHATSAPP_RECIPIENT_HASH_KEYS` (pasangan `keyId:base64`, yang pertama menulis, semuanya dibaca, id kunci disimpan di dalam nilai sebagai `k1:<hex>`; bentuk ADR-0137 bagian 2). Hash yang hanya digarami dengan id tenant dapat dibalik dalam sekitar satu milidetik (ruang nomor kecil dan mask membocorkan empat digit terakhir), dan baris persetujuan serta penekanan tidak menyimpan plaintext, sehingga ini tidak akan pernah bisa dimigrasikan kemudian. Tanpa ring yang dapat dipakai, enqueue, persetujuan, dan penekanan **menolak** dan dispatcher tidak mengklaim apa pun (gagal-tertutup); `config:validate` mewajibkan ring saat `WHATSAPP_ENABLED=true`. **Id kunci tidak boleh dihentikan selama masih ada baris persetujuan atau penekanan, atau backup yang dapat dipulihkan, yang membawanya**: baris itu tidak dapat di-hash ulang. Rotasi adalah "tambahkan kunci baru di depan"; sengaja tidak ada job hash ulang.
- **Satu pemilik per baris.** Lease klaim disesuaikan dengan seluruh batch (`limit` kali batas waktu provider), lease diperbarui dan diverifikasi tepat sebelum tiap baris, dan finalisasi mencocokkan nilai lease persis yang ditulis oleh pass ini, sehingga lease yang kedaluwarsa di tengah batch dilewati, bukan dikirim dua kali. Klaim ulang atas baris `sending` yang kedaluwarsa dihitung sebagai percobaan, baris yang melewati batas retry digagalkan, dan lemparan saat memproses satu baris hanya menggagalkan baris itu. Sisa risiko: at-least-once ke provider tetap menjadi bawaan (crash setelah provider menerima dan sebelum finalisasi dapat mengirim ulang); template dapat memilih `at_most_once` (Issue #2324, di bawah).
- **Opt-out dilindungi.** Memberi persetujuan ulang di atas baris yang dicabut ditolak kecuali permintaan menyatakan `reinstateWithdrawn`, membawa `evidenceRef`, bukan `source: "import"`, dan pemanggil memegang `consents.restore` yang berisiko tinggi sebagai ganti `consents.create`. Pencabutan tetap ada di `withdrawal_history`, dan pemulihan diaudit dengan severity warning serta dipancarkan sebagai event.
- **Kedaluwarsa tidak bergantung pada dispatcher.** `whatsapp:queue:purge` menandai setiap baris non-terminal yang melewati `expires_at` sebagai `expired` dan mengosongkan OTP, untuk setiap tenant, terlepas dari flag, breaker, dan keadaan tenant. Satu pengecualian: baris `at_most_once` yang kirimannya sudah dimulai berakhir `failed` dengan `outcome_unknown`, karena mungkin sudah tiba (Issue #2324).
- **Teks provider disunting sebelum disimpan.** Baris yang membawa rahasia tidak menyimpan detail provider (`Provider reported <code>.`); baris lain dibuang nilai persis body dan variabelnya sendiri. Adapter Fonnte tidak punya sinyal "penerima tidak valid" terstruktur, sehingga tidak pernah membuat penekanan hard-failure dari teks bebas; kode Meta 131026 dan 131021 tetap mempertahankan vonis itu. 131009 (parameter tidak valid) tidak: itu kesalahan pada permintaan kita, dan larangan karenanya akan mengunci orang dari kodenya sendiri (Issue #2254).
- **Pembatasan laju.** Pesan `security` punya bucket per penerima sendiri (`WHATSAPP_RATE_SECURITY_PER_RECIPIENT_PER_HOUR`, default 5), sehingga pemberitahuan tidak dapat menghabiskannya dan banjir OTP tidak dapat diarahkan ke satu nomor. Hitungannya sengaja bersifat racy saat konkurensi.
- **Pengulangan idempoten mengabaikan payload.** `enqueue` kedua dengan `(tenant, idempotencyKey)` yang sama mengembalikan `duplicate` apa pun templat, variabel, atau penerimanya; pemanggil yang memakai ulang kunci untuk pesan lain kehilangannya secara diam-diam. Kunci harus diturunkan dari id rekaman pemanggil sendiri.
- **Opt-out versus pesan yang sedang berjalan.** Pencabutan membatalkan baris `queued` dan `retry_wait` dan dispatcher memeriksa ulang persetujuan sebelum setiap pengiriman, tetapi baris yang sudah `sending` sedang dalam panggilan provider dan tidak dapat ditarik; jendela itu dibatasi oleh batas waktu provider.
- **Penerima dapat dihapus; larangan mengirim kepadanya tetap berlaku (Issue #2341).** Lihat bagian berikutnya.

## Menghapus penerima (Issue #2341)

| Jalan masuk                                                       | Yang terjangkau                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `WhatsappDeliveryPort.eraseRecipient(tx, { phone, ... })`         | semua hal tentang nomor itu, untuk siapa pun pesannya dikirim; bagi konsumen yang menghapus lead atau tamu               |
| `WhatsappDeliveryPort.eraseRecipient(tx, { userId, ... })`        | hal yang sama untuk satu business-scoped user id (Issue #2347); permintaan subjek data tidak menemukan pesan seperti itu |
| permintaan subjek data yang disetujui (`/admin/subject-requests`) | pesan milik profil orang itu, dan pesan ke nomornya yang tidak menyebut profil; usulan retensi tidak menjangkaunya       |

- **Dikosongkan:** nomor, hash, bentuk tersamar, isi, variabel, teks penyedia, dan id pesan penyedia. Status, waktu, template, dan pengirim tetap.
- **Dihentikan:** pesan yang menunggu menjadi `cancelled` dengan `recipient_erased`. Pesan yang sedang dikirim menjadi `failed` dengan `outcome_unknown`.
- **Berkas yang dikirim orang itu:** permintaan yang menunggu dibatalkan (`sender_erased`), yang lain dilepas tautannya. Berkas yang sudah diserahkan harus dihapus oleh modulnya. Modul memanggil `eraseRecipient` dulu dan menghapus berkasnya sendiri sesudahnya, dalam transaksi yang sama: panggilan itu menunggu berkas yang sedang dicatat saat itu. Permintaan subjek data yang disetujui tidak menjaga urutan itu; lihat "Berkas yang dikirim seseorang".
- **Disimpan:** hash berkunci dari supresi atau persetujuan yang ditarik, sehingga nomor itu tetap ditolak. Daftar admin menampilkan baris seperti itu sebagai `[erased]`. Menghapus barisnya mencabut larangan, dan tidak ada lagi yang dapat melihat milik siapa baris itu.
- **Dilepas tautannya:** persetujuan yang masih berlaku. Pemasaran butuh persetujuan baru.
- **Ditolak:** saat ada penahanan hukum atas pesan, percobaan kirim, jendela balasan, atau permintaan media (`held`, atau `409 ERASURE_BLOCKED`), dan oleh port bila `WHATSAPP_RECIPIENT_HASH_KEYS` tidak dapat dipakai (`misconfigured`). Pada keduanya tidak ada yang ditulis.
- **Jangan mencabut kunci dari ring** selama larangan yang dibuat dengannya harus berlaku: setelah penghapusan, hash-nya tidak dapat dihitung ulang.

Port hanya berjalan sebagai `awcms_app`, tidak memeriksa akses, dan menulis satu baris audit berisi hitungan. Panggil sebelum Anda melupakan nomornya, di transaksi yang sama, dan hentikan dulu pengantrean untuk orang itu. Yang tidak terjangkau (salinan di penyedia, cadangan, log dengan nomor tersamar) tercantum di [ADR-0133](../../../docs/adr/0133-generic-delivery-capability-whatsapp-promotion.id.md).

**`clearContentAtEnd: true`** pada template mengosongkan isi dan variabel begitu pesan terkirim, gagal, dibatalkan, atau kedaluwarsa. Pakai untuk teks yang tidak dibutuhkan lagi sesudahnya, misalnya balasan yang diketik orang. Pesan dengan rahasia selalu melakukannya.

## Pesan yang tidak boleh tiba dua kali, dan teks yang harus tiba utuh (Issue #2324)

Template menyatakan keduanya di deskriptornya; nilai bawaannya sama dengan perilaku semua template sebelumnya.

**`deliveryPolicy`** menentukan apa yang terjadi bila kiriman MUNGKIN sudah sampai ke penyedia dan tidak ada yang tahu pasti (batas waktu habis, koneksi putus, HTTP 5xx, worker mati di tengah panggilan). Nilainya disalin ke baris saat enqueue.

| Nilai                    | Hasil tidak diketahui                                                                 | Dipakai untuk                                |
| ------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------- |
| `at_least_once` (bawaan) | kiriman diulang; orang itu bisa menerima pesan dua kali                               | pengingat, kode                              |
| `at_most_once`           | tidak pernah diulang: baris berakhir `failed` dengan kode kegagalan `outcome_unknown` | balasan yang diketik orang, pesan percakapan |

Untuk `at_most_once`:

- `send_started_at` di-commit tepat sebelum penyedia dipanggil. Baris bertanda yang ditinggalkan worker mati tidak dikirim lagi; baris tanpa tanda dikirim seperti biasa.
- Hanya kegagalan yang membuktikan penyedia tidak memegang pesan itu yang diulang: HTTP 429, kredensial pengirim milik tenant yang ditolak, nama host yang tidak ter-resolve, atau alamat yang ditolak penjaga koneksi keluar. Adapter melaporkannya sebagai `outcome`; `outcome` yang kosong dihitung tidak diketahui.
- **`outcome_unknown` berarti "orang itu mungkin sudah menerimanya".** Pemanggil tidak boleh mengantrekan teks itu lagi atas inisiatif sendiri; tanyakan ke orang.
- Nomor Meta milik tenant masih dapat mengetahuinya: id baris ikut dikirim sebagai `biz_opaque_callback_data`, dan status bertanda tangan yang mengembalikannya mengubah baris menjadi `sent` (diaudit sebagai `whatsapp_meta_webhook.message_settled`, dengan event `message.sent`). Status itu wajib untuk nomor, tenant, dan penerima yang sama, dan kiriman baris itu wajib sudah dimulai. Status `failed` juga dihitung: Meta sudah memegang pesannya, jadi status antrean menjadi `sent` dan `provider_status` menjadi `failed`. **Untuk pengirim deployment, Fonnte, dan StarSender, `outcome_unknown` bersifat final.**

Dokumentasi Meta (dibaca 26 Desember 2026) menyebut field ini di changelog Cloud API ("free-form messages", maksimal 512 karakter) dan di webhook status, tetapi tidak menampilkan contoh permintaan kirim yang memuatnya dan tidak menyebut apakah status `failed` mengembalikannya. Karena itu field ini hanya dikirim untuk pesan `at_most_once`. Kirim satu pesan lewat nomor uji sebelum template semacam itu pertama kali dipakai, dan mulai ulang `whatsapp:dispatch` dengan versi ini lebih dulu: dispatcher lama mengabaikan kebijakan ini.

**Panjang teks.** Tidak ada yang dipotong. Satu variabel boleh 1.000 karakter dan teks utuh 4.096; lebih dari itu ditolak saat enqueue sebagai `TEXT_TOO_LONG` dan tidak ada yang diantrekan. **`multilineVariables`** menyebut variabel yang mempertahankan ganti baris dan boleh memakai seluruh 4.096 karakter. Ini tidak dapat digabung dengan `providerTemplate`, yang parameternya satu baris di sini.

## Balasan dengan satu berkas (Issue #2342)

Satu PDF (maksimal 16 MB), JPEG, atau PNG (maksimal 5 MB) dengan teks opsional maksimal 1.024 karakter. Hanya lewat nomor Meta milik tenant, hanya di dalam jendela 24 jam, hanya dengan `WHATSAPP_ATTACHMENTS_ENABLED=true` (bawaan mati). Fonnte, StarSender, dan pengirim deployment menjawab `ATTACHMENT_NOT_SUPPORTED`.

**Yang dikerjakan modul pemilik berkas:**

1. Mendeklarasikan template dengan key sendiri, `attachment: "required"`, dan `deliveryPolicy: "at_most_once"`. Isinya menjadi teks di bawah berkas.
2. Mendeklarasikan sumber di `whatsappAttachmentSources`. Kewajibannya tertulis pada `ModuleWhatsappAttachmentSource` di [`whatsapp-attachment-contract.ts`](../_shared/whatsapp-attachment-contract.ts).
3. Memindai berkas dari malware. `scannedClean: true` adalah pernyataan modul itu; di sini tidak ada pemindaian.
4. Memanggil `enqueue` dengan `attachment`, dan menyimpan berkas sampai pesan berakhir.

**Yang dikerjakan dispatcher**, sesudah teks semua tenant, satu berkas setiap kali (tidak ada yang baru dimulai sesudah 30 detik dari satu run): memeriksa pengirim, persetujuan, dan jendela; meminta berkas ke sumber (20 detik); membandingkan ukuran, jenis menurut isi, dan SHA-256; mengunggah ke Meta (60 detik); memeriksa pengirim, persetujuan, dan jendela **sekali lagi**; mengirim satu pesan. Pembacaan dan pengunggahan diulang setelah gagal, karena keduanya bukan pesan. Pesannya sendiri tidak pernah dikirim dua kali.

| Kode kegagalan            | Artinya                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `attachment_unavailable`  | sumber menjawab `null`, tidak lagi dideklarasikan, atau modulnya dimatikan             |
| `attachment_mismatch`     | berkas bukan yang diantrekan                                                           |
| `attachment_rejected`     | Meta menolak berkas                                                                    |
| `attachment_unsupported`  | penyedia pengirim ini, atau kini templatenya, tidak menerima berkas                    |
| `attachment_source_error` | sumber melempar galat atau terlalu lama; dicoba lagi, tetapi tidak dalam run yang sama |

- **Yang disimpan:** referensi, hash, dan nama berkas hilang pada setiap akhir pesan, untuk setiap role (trigger, `sql/1004`). Sumber, jenis, dan ukuran tetap ada. Meta menerima nama berkas hanya bersama pesan, tidak saat unggahan.
- **Di Meta:** berkas yang pesannya tidak jadi dikirim dihapus di sana, sejauh Meta menjawab. Selain itu Meta menghapusnya setelah 30 hari.
- **Unggahan punya circuit breaker sendiri**, sehingga gangguan penyimpanan berkas Meta tidak menghentikan teks.
- **Teks bisa menunggu berkas.** Run berikutnya dimulai setelah run ini selesai. Berkas biasa butuh beberapa detik; satu berkas yang lambat bisa menunda teks berikutnya, termasuk kode sekali pakai, sampai sekitar dua menit.
- **Kedaluwarsa 24 jam sesudah jatuh tempo** kecuali pemanggil mengisi `expiresAt`: jendelanya sudah tertutup saat itu.
- **Sumber adalah kode di dalam job yang memegang ring kunci kredensial pengirim semua tenant.** `runInTenant` adalah jalan yang disepakati ke database, bukan sandbox. Modul yang mendeklarasikan sumber butuh tinjauan keamanan.
- **Unggahan yang gagal untuk seterusnya** berakhir dengan kode unggahannya (`provider_error`, `network_error`, `rate_limited`, `unauthorized`), dan `last_error` menyebut bahwa penyebabnya berkas.
- **Menyalakan:** migrasi, deploy web dan job, lalu nyalakan sakelarnya. Dispatcher lama mengirim teks tanpa berkas. **Kembali:** matikan sakelar, tunggu sampai hitungan ini 0, lalu deploy versi lama (paling lama 24 jam, kecuali pemanggil mengisi kedaluwarsa yang lebih jauh):

  ```sql
  SELECT count(*) FROM awcms_whatsapp_messages
  WHERE attachment_source IS NOT NULL
    AND status NOT IN ('sent', 'failed', 'cancelled', 'expired');
  ```

- Pesan yang berkasnya sedang diunggah dapat dihapus tetapi tidak dapat dibatalkan, sama seperti teks yang sedang dikirim.

## Perutean pengirim (Issue #1141)

[ADR-0148](../../../docs/adr/0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) bagian 4. Satu tenant dapat memiliki beberapa pengirim WhatsApp (satu nomor Meta Cloud API per brand, kelak perangkat StarSender) di [`channel_accounts`](../channel-accounts/README.id.md), dan sebuah pesan dapat dikirim lewat salah satunya. **Satu antrean, satu dispatcher, tanpa dual write**: pengirim adalah **kunci pada antrean yang sudah ada**, bukan antrean kedua.

### Apa yang berubah pada port, dan siapa yang terdampak

`WhatsappDeliveryPort` naik dari `1.0.0` ke **`1.1.0`, secara aditif** (`capability-contract-versions.ts`, `awcms-family-compatibility.yaml`):

| Ditambahkan (semuanya opsional) | Arti                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `senderAccountId`               | Akun milik tenant yang seharusnya mengirim. Bukan token, bukan id nomor telepon, bukan id perangkat.            |
| `inReplyToMessageId`            | Afinitas utas: pesan ini melanjutkan pesan sebelumnya ke penerima yang sama dan **memakai pengirim yang sama**. |
| `businessScope`                 | `{ type, id }`: brand atau unit; kunci kebijakan pengirim bawaan.                                               |
| penolakan                       | `SENDER_UNAVAILABLE`, `SENDER_AFFINITY_CONFLICT`, `REPLY_TARGET_UNKNOWN`.                                       |

**Kompatibilitas (dinyatakan, dan diuji).** Tidak ada field, tanda tangan, atau penolakan yang sudah ada yang berubah. Panggilan yang tidak mengisi field baru apa pun, untuk tenant tanpa kebijakan pengirim, diantre dengan `senderAccountId = null` (**pengirim deployment**) dan menempuh jalur yang sama, provider yang sama, kredensial yang sama, dan payload event yang sama seperti di `1.0.0`. Karena itu `booking`, dan adapter commerce di balik router mode `legacy`/`upstream` per tenant milik `awcms-one` (ADR-0047 hilir; [ADR-0133](../../../docs/adr/0133-generic-delivery-capability-whatsapp-promotion.id.md) bagian 6), dapat dikompilasi dan berperilaku **tanpa perubahan**. Tenant dalam mode `legacy` tidak pernah mencapai port ini, sehingga perutean pengirim tidak berlaku baginya sampai cutover (tenant berada tepat di satu mode, jadi tetap tidak ada antrean kedua dan tidak ada dual write); `awcms-one` mengadopsi input baru setelah subtree sync sebagai merge commit, dan default StarSender sebuah produk turunan adalah **konfigurasi kebijakan**, diterapkan per tenant, tidak pernah perubahan kode. Konsumen yang melakukan `switch` lengkap atas alasan penolakan (tidak ada di repositori ini: booking memetakan alasan yang tak dikenal ke kode kasar) harus menambah ketiga anggota itu sebelum meneruskan pengirim. Konsumen yang menerima id pengirim dari **pengguna** harus memberi otorisasi atas pilihan itu sendiri: port menegakkan otoritas tenant, ia tidak melakukan pemeriksaan akses (konsumen mengotorisasi aksi bisnisnya sendiri, ADR-0011).

### Pengirim mana yang didapat sebuah pesan

Berurutan, sekali, saat enqueue, **di-snapshot pada baris dan tak dapat diubah** (`sender_account_id`, `sender_selection`, `sender_policy_version`, lingkup bisnis; database menolak UPDATE atas salah satunya, untuk setiap peran):

1. pengirim utas, bila `inReplyToMessageId` menyebut pesan sebelumnya ke penerima yang sama (pengirim eksplisit yang berbeda adalah `SENDER_AFFINITY_CONFLICT`; target yang tak dikenal, milik tenant lain, atau untuk penerima lain adalah `REPLY_TARGET_UNKNOWN`);
2. jika tidak, `senderAccountId` eksplisit;
3. jika tidak, **bawaan lingkup bisnis** (`awcms_whatsapp_sender_policies`), lalu bawaan seluruh tenant;
4. jika tidak, pengirim deployment (`null`).

Bawaan itu adalah **kebijakan prospektif dengan versi konfigurasi**: `PUT /api/v1/whatsapp/sender-policy` (berisiko tinggi, `whatsapp_delivery.sender_policy.configure`, `Idempotency-Key`, diaudit pada `warning`) mengubah apa yang didapat pesan **berikutnya**; pesan yang sudah diantre tetap memegang pengirim dan versi yang diberikan kepadanya. `defaultSenderAccountId: null` adalah keputusan eksplisit memakai pengirim deployment untuk suatu lingkup. **Tidak ada default provider di kode**: produk turunan yang ingin StarSender (atau Meta) sebagai bawaannya mengonfigurasi kebijakan.

### Pengirim yang tidak bisa mengirim tidak pernah mengirim lewat yang lain

Pengirim dapat dipakai hanya bila `channel_accounts` menyatakannya **saat ini**: akun milik **tenant ini** (id tenant lain dan id tak dikenal adalah satu jawaban yang sama), identitas pengirim WhatsApp, `connected`, grant koneksinya aktif, dan kapabilitas (`dm`, `reply`, atau `broadcast` untuk pemasaran) diberikan beserta bukti terhadap matriks saat ini (`ChannelAccountPort`). Selain itu:

| Saat     | Keadaan pengirim                                                                                                                                     | Hasil                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| enqueue  | tidak dapat dipakai karena alasan apa pun, atau provider tak punya adapter di deployment ini (StarSender kecuali `WHATSAPP_STARSENDER_ENABLED=true`) | `refused: SENDER_UNAVAILABLE`, tidak ada yang diantre, **tidak pernah** pengirim, nomor, atau provider lain    |
| dispatch | tak dikenal, dicabut, dinonaktifkan, koneksi tidak aktif, kapabilitas ditarik, tanpa adapter                                                         | `failed` terminal dengan `sender_unavailable`; provider tidak pernah dipanggil                                 |
| dispatch | degraded, pending, grant kedaluwarsa atau token menunggu refresh, tanpa key ring, control plane mati                                                 | jalur **ditahan**: baris tetap menunggu, tidak ada yang diklaim, anggaran retry tidak terpakai                 |
| dispatch | provider menolak kredensial pengirim (`unauthorized`)                                                                                                | baris itu dan sisa jalur **ditahan** dengan backoff (dihitung, terbatas), **tanpa panggilan lagi** putaran ini |

Tidak ada rotasi ke nomor lain untuk menghindari batas provider, rating kualitas, atau kegagalan (ADR-0148 I4, I5); pengalihan eksplisit adalah enqueue **baru**.

### Adapter dan rahasia: dari rekaman tenant, tidak pernah dari permintaan

Adapter Meta dibangun **per jalur, per pass** dari rekaman pengirim itu sendiri (`external_id` adalah `phone_number_id`) dan kredensialnya sendiri, didekripsi **di memori** untuk tenant dari baris yang diklaim oleh `ChannelSenderCredentialPort` (key ring aplikasi, AES-256-GCM, associated data yang mengikat tujuan, tenant, dan baris). Tipe input port tidak punya field tempat token bisa menumpang, dan endpoint kebijakan menolak body yang menyelundupkannya. Adapter resolusi pengirim (`channel-account-port-adapter.ts`, dipakai di jalur enqueue) **tidak pernah mengimpor secret store**; hanya `scripts/whatsapp-dispatch.ts` yang menyusun adapter kredensial, itulah sebabnya `CHANNEL_SECRETS_ENCRYPTION_KEYS` diberikan kepada `whatsapp:dispatch` saja di antara job yang menjangkau modul ini. Pengirim yang dicabut karena itu berlaku pada **klaim berikutnya**, dan di dalam pass yang sedang berjalan paling lama dalam `WHATSAPP_SENDER_REVALIDATE_EVERY_ROWS` baris (default 10; Issue #1231 L1): putusan dan provider yang sudah dibangun (token terdekripsi di memori) dibuang dan diselesaikan ulang setiap N baris sebuah jalur, sehingga pengirim yang dicabut di tengah pass gagal-tertutup sejak pemeriksaan ulang berikutnya (terminal atau ditahan, sesuai kebijakan di atas) dan kredensial basi tidak pernah dipakai lagi. **Jendela yang tersisa:** baris yang terkirim di antara dua pemeriksaan ulang (paling banyak N, masing-masing dibatasi timeout kirim) dan satu baris yang sedang berjalan saat pencabutan terjadi, yang tidak dapat ditarik. `1` memeriksa ulang sebelum setiap baris dengan biaya satu pembacaan akun dan satu pembacaan secret per baris.

### Kesehatan, kuota, throttle, breaker, dan klaim adil per pengirim

- **Jalur dan klaim adil.** Satu pass melayani setiap pengirim yang punya baris jatuh tempo sebagai jalurnya sendiri, yang paling lama menunggu lebih dulu, paling banyak `limit / jalur` baris per jalur, sehingga satu nomor yang macet atau ter-throttle tidak dapat membuat yang lain kelaparan. Pengirim yang **sudah mencapai batasnya** dilaporkan sebagai `quota_reached` tetapi tidak mengambil bagian adil maupun salah satu dari 64 slot penemuan dari jalur yang sehat (Issue #1231 L5); konsekuensinya, pengirim yang dicabut **dan** sudah di batasnya baru menggagalkan baris antriannya setelah jendelanya bebas, bukan seketika (ia tidak mengirim apa pun selama itu).
- **Breaker.** Satu circuit breaker per pengirim (`whatsapp-delivery:sender:<id akun>`); pengirim deployment tetap `whatsapp-delivery`. Satu nomor yang gagal tidak menghentikan nomor lain.
- **Kuota dan throttle.** `WHATSAPP_SENDER_RATE_PER_HOUR` (default 1000) dan `WHATSAPP_SENDER_RATE_PER_DAY` (default 10000), dihitung dari apa yang benar-benar **dikirim** pengirim ditambah yang sedang berjalan. Batas yang tercapai membuat jalur menunggu; baris tidak pernah dialihkan. Jatah dihitung **dan diklaim dalam satu transaksi di bawah kunci advisory per pengirim** (`pg_advisory_xact_lock`, berkunci tenant dan pengirim; tidak pernah ditahan selama pengiriman), sehingga pass atau worker yang tumpang tindih tidak dapat masing-masing mengklaim hingga bagiannya terhadap jatah yang sama (Issue #1231 M2). Breaker per pengirim tetap **di dalam proses**: dengan beberapa worker masing-masing punya sendiri. Ini batas atas seluruh deployment, bukan pengaturan per pengirim.
- **Diagnostik.** `GET /api/v1/whatsapp/senders` (`whatsapp_delivery.senders.read`): per pengirim, ketersediaan (kode alasan kasar), antrean, kuota, dan apakah ter-throttle. Tidak ada kredensial, referensi rahasia, nomor telepon, atau id perangkat yang pernah diproyeksikan; daftar pesan mendapat `senderAccountId` dan `senderSelection`. Event `awcms.whatsapp.message.*` mendapat `senderAccountId` (tidak ada untuk pengirim deployment, sehingga payload itu tidak berubah); "diterima" provider tidak pernah berarti "terkirim".

### Persetujuan dan penekanan: penerima, bukan pengirim

Persetujuan, penekanan, kedaluwarsa, kelas tujuan, kunci idempotensi, dan batas laju penerima dikunci pada **penerima** (dan diperiksa saat enqueue serta sekali lagi saat dispatch), tidak pernah pada pengirim: mengganti pengirim tidak mengubah siapa yang sudah setuju, dan opt-out atau alamat yang ditekan menghentikan setiap pengirim milik tenant. Pemasaran lewat pengirim membutuhkan kapabilitas `broadcast` (terbatas untuk provider tak resmi, sehingga di sana membutuhkan bukti kontrak).

### Persetujuan pemasaran per brand (Issue #1231 M4, keputusan pemilik 2026-11-11: opsi (c))

Keputusannya, diterapkan apa adanya: persetujuan **tetap dikunci per tenant dan penerima** (`awcms_whatsapp_consents_recipient_unique` tidak berubah), tetapi setiap opt-in **mencatat lingkup bisnis (brand) tempat ia dikumpulkan**, dan pesan pemasaran brand B ditolak kecuali ada opt-in untuk brand B. Penarikan dan penekanan tetap **berlaku di seluruh tenant**. Pesan transaksional dan keamanan tidak berubah.

_Kolom:_ Apa — Aturan

- **Mencatat opt-in:** `POST /api/v1/whatsapp/consents` menerima `businessScope` opsional. Brand **ditambahkan** ke `business_scopes` baris itu (`sql/354`; pengulangan memperbarui cap waktu brand itu) dengan `source` dan `grantedAt`-nya sendiri; tanpa brand mengisi `unscopedGranted` (opt-in untuk tenant itu sendiri). Grant brand tidak pernah menulis ulang `source`/`grantedAt` tingkat baris (keduanya menggambarkan pencatatan pertama atau grant tanpa lingkup terakhir) dan tidak pernah menghapus brand lain.
- **Brand sebuah pesan:** Lingkup bisnis yang **dinyatakan pemanggil** (`businessScope`, atau milik thread untuk balasan), di-snapshot pada baris. Untuk PEMASARAN lingkup itu wajib me-resolve ke lingkup nyata tenant, bila tidak `refused: BUSINESS_SCOPE_UNRESOLVED`. Lingkup itu **terikat ke nomor pengirim hanya bila pengirimnya sendiri berlingkup** (pengirim berlingkup hanya boleh mengirim untuk lingkupnya). Dengan pengirim tingkat tenant atau pengirim deployment, tidak ada yang mengikat brand yang dinyatakan ke nomornya: opt-in brand X mengizinkan nomor tingkat tenant mengirim untuk brand X.
- **Pemasaran brand B:** Layak hanya bila baris yang granted mencantumkan **persis** `(type, id)` B. Tanpa hierarki, tanpa "brand mana pun". Selain itu `refused: CONSENT_SCOPE_REQUIRED` saat enqueue (tidak ada yang diantrekan) dan `cancelled` terminal dengan `consent_scope_required` saat dispatch. Tidak pernah diturunkan.
- **Pemasaran tanpa brand:** Layak hanya dengan opt-in tanpa lingkup (atau legacy). Opt-in brand tidak pernah mencakupnya.
- **Penarikan (opt-out):** **Seluruh tenant**: satu penarikan mengakhiri setiap brand dan opt-in tanpa lingkup dalam pernyataan yang sama dan membatalkan setiap pesan pemasaran yang menunggu. Tidak ada penarikan per brand (mempersempit opt-out adalah arah yang tidak aman). Brand yang diakhiri disimpan di catatan audit.
- **Pemulihan:** Mencakup **hanya** brand (atau opt-in tanpa lingkup) yang disebut permintaan pemulihan: penarikan mengakhiri setiap brand sebelumnya, jadi tidak ada yang dihidupkan kembali. Tetap `consents.restore` + `evidenceRef`, tidak pernah `import`.
- **Penekanan:** Seluruh tenant, tidak berubah: menghentikan setiap brand apa pun opt-in-nya.
- **Tempat ditegakkan:** Saat **enqueue** dan sekali lagi **tepat sebelum setiap pengiriman** (aturan murni yang sama, `decideEligibility`). CHECK database (`sql/354`) menolak baris yang ditarik tetapi masih mencakup brand atau opt-in tanpa lingkup, untuk setiap peran dan jalur kode.
- **Siapa boleh mencatat opt-in brand:** Pemanggil harus memegang lingkup itu lewat chokepoint akses (pembatasan lingkup bisnis `channel_accounts`, sama seperti kebijakan pengirim: lingkup yang tidak dipegang, termasuk yang tak dikenal, dijawab `403`), dan lingkup harus ada di tenant ini (`422 SCOPE_UNRESOLVED`). Pemanggil yang dibatasi ke brand tidak dapat mencatat opt-in tanpa lingkup. Hanya `office` yang dapat di-resolve hari ini (hierarki `tenant_admin`, ADR-0060), jadi dalam praktik brand adalah office.

| Membaca persetujuan | `GET /consents` dan respons grant hanya mencantumkan brand yang **dipegang pemanggil** (tiap lingkup diputuskan sekali per permintaan lewat chokepoint); bila modul channel tidak tersedia, tidak ada. Nomor tersamar dan status tidak berubah. |
| Menarik | Hanya `consents.withdraw`, **tidak** dibatasi lingkup (keputusan pemilik: opt-out berlaku di seluruh tenant dan hanya dapat menghentikan pesan), sehingga pemanggil yang dibatasi ke brand A boleh mencatat opt-out orang yang juga memberi opt-in untuk brand B. Keputusan izinnya ditulis ke `awcms_abac_decision_logs` seperti setiap guard rute. |
| Balapan | Grant yang kalah dari penarikan bersamaan dijawab `409 CONSENT_WITHDRAWN` (UPDATE grant dijaga `status = 'granted'`), tidak pernah CHECK sebagai 500; penarikan di belakang grant tetap mengakhiri setiap brand, termasuk yang baru di-grant. |

**Baris yang tercatat sebelum `sql/354` (legacy).** Baris itu tidak membawa brand, dan **tidak ada yang di-backfill**: tidak ada yang tahu untuk brand mana opt-in lama dikumpulkan, dan mengarangnya berarti memalsukan persetujuan. `unscoped_granted` bernilai `NULL` pada baris itu dan dibaca persis seperti opt-in tanpa lingkup: tetap mengizinkan pemasaran yang **tidak menyebut brand** (perilaku tenant satu brand hari ini) dan **tidak mengizinkan pemasaran berbrand** sampai opt-in brand itu dicatat (`POST /consents` dengan `businessScope`, yang mempertahankan penanda legacy). Ini lebih ketat daripada alternatif yang dipertimbangkan, "anggap baris legacy berlaku seluruh tenant selama tenant punya paling banyak satu lingkup bisnis dengan pengirim aktif": aturan itu bergantung pada konfigurasi pengirim modul lain yang hidup, sehingga menambah pengirim atau kebijakan kelak akan diam-diam mengubah apa yang diizinkan persetujuan lama, dan "satu brand hari ini" tidak menunjukkan brand mana yang disetujui orang itu. Biayanya, dinyatakan: tenant yang sudah mengirim pemasaran **berbrand** dengan persetujuan legacy ditolak (`CONSENT_SCOPE_REQUIRED`, jelas, tidak ada yang terkirim) sampai opt-in brand itu dicatat.

**Bukan guard database, dengan sengaja:** trigger yang menolak baris pemasaran tanpa persetujuan yang cocok. Hash penerima dikunci oleh ring di luar database, sehingga persetujuan yang dicatat di bawah kunci ring lama punya hash berbeda; trigger hanya dapat mencocokkan kunci aktif, akan menolak pengiriman sah setelah rotasi, dan trigger yang menoleransi ketidakcocokan tidak menjaga apa pun. Aplikasi membaca ulang persetujuan di bawah setiap kunci ring saat enqueue dan saat dispatch. Jendela yang tersisa sama dengan setiap opt-out: baris yang sudah `sending` tidak dapat ditarik kembali.

### Batas perubahan ini (terbuka, dinyatakan)

- **Pengerasan dari audit keamanan independen (`sql/324`, `sql/328`).** Pandangan worker atas `awcms_channel_secrets` dibatasi policy RESTRICTIVE dua lapis: ke tiga tujuan yang di-resolusi pengiriman (`provider_access_token`, `api_token`, `device_key`; `sql/324`) DAN, sejak `sql/328` (Issue #1233 H1), ke baris yang benar-benar dirujuk **akun** `whatsapp_cloud` atau `starsender`, atau **koneksi** `whatsapp_cloud`. Worker yang dikompromikan karenanya tidak lagi dapat membaca ciphertext refresh token, bot token, rahasia webhook, PKCE, atau kode otorisasi, **maupun token Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, atau Mailketing** yang memakai tujuan yang sama. `security:readiness` gagal bila policy dihapus atau tidak lagi menyebut uji provider. **Risiko residual, dinyatakan terus terang (ADR-0148 bagian 5):** worker tetap membaca, dan dengan key ring job dapat mendekripsi, kredensial pengirim WhatsApp **tenant mana pun**, karena ia yang memilih konteks tenant. Associated data AES-GCM mencegah pemberian label ulang dan bukan mitigasi terhadap worker yang dikompromikan; **penghitung dekripsi dalam proses tidak membatasi apa pun** (ia telemetri di proses yang sama, yang dapat dilewati atau direset proses yang dikompromikan, dan `scripts/whatsapp-dispatch.ts` hanya mencetaknya). Yang berlaku: grant hanya-kolom dan hanya-baca, policy baris yang sadar provider, key ring di luar database dan backup-nya serta hanya diberikan kepada job ini, dan pencabutan cepat. Batas per pengirim berlaku juga bagi pengirim yang hanya `broadcast` atau `reply`. Nomor anak me-resolusi koneksi **induk**-nya dan meminjam kredensial induk hanya dari wadah `connected` dengan provider dan jenis yang benar; grant kedaluwarsa **ditahan**, grant yang dicabut atau induk yang dinonaktifkan terminal. Kebijakan pengirim tidak dapat dihapus, dan baris auditnya mencatat bawaan dan versi sebelumnya.
- **Sisa temuan audit yang ditutup Issue #1233 (`sql/328` dan kode).** (M1) `PUT /sender-policy` dan `GET /senders` menerapkan penugasan per akun dan pembatasan lingkup bisnis `channel_accounts` (loader akses rute: `infrastructure/channel-account-access-loader.ts`): pemanggil yang dibatasi ke satu brand tidak dapat menetapkan bawaan brand lain atau bawaan seluruh tenant, tidak dapat mengikat pengirim yang tidak dapat ia lihat (penolakannya `422 SENDER_UNAVAILABLE` yang sama dengan id tak dikenal; pengikatan butuh penugasan `operator` sekurangnya), dan `GET` hanya mengembalikan pengirim dan kebijakan yang boleh ia lihat (pemanggil terbatas tidak mendapat jalur deployment seluruh tenant maupun kebijakan seluruh tenant); tolak-bawaan bila modul channel tidak dapat dimuat. (L1) `401` provider atau `WHATSAPP_META_API_VERSION` yang salah bentuk **menahan** baris (coba ulang dengan backoff, tiap percobaan dihitung terhadap `WHATSAPP_SEND_MAX_RETRIES`, lalu `failed` terminal), bukan menggagalkannya seketika; pengirim yang dicabut, diputus, tidak disetujui, atau milik tenant lain tetap terminal; tidak ada fallback ke pengirim atau provider lain. (L2) Kebijakan untuk lingkup pesan dan baris seluruh tenant dibaca langsung, bukan disaring dari jendela 500 baris, sehingga baris milik lingkup itu (termasuk pengirim deployment `NULL` yang eksplisit) tidak pernah hilang oleh bawaan seluruh tenant. (L3) Pesan marketing selalu butuh `broadcast`, juga bila tertaut ke pesan sebelumnya: afinitas mengunci pengirim, tidak pernah melonggarkan kapabilitas.
- **Risiko residual dan tindak lanjut yang diketahui:** (Issue #1231 menutup balapan batas (M2), jendela pencabutan di tengah pass (L1, dibatasi, lihat di atas), keadilan jalur saat banyak jalur macet (L5), redaksi urutan rute (L4: `prepare` berjalan lebih dulu, sehingga `Idempotency-Key` yang hilang, body terlalu besar, atau JSON rusak dijawab `400`/`413` kepada pemegang bearer mana pun sebelum pemeriksaan izin; hanya validasi skema tingkat field yang mengikuti otorisasi) dan guard database (L6, `sql/329`: guard insert pesan kini juga mensyaratkan bentuk nomor WhatsApp, dan default kebijakan harus `connected` dengan bentuk itu; kapabilitas, yang butuh bukti matriks penyedia, tetap pemeriksaan aplikasi).) Pembacaan yang lebih sempit daripada "kredensial WhatsApp tenant mana pun" membutuhkan fungsi definer berkunci pesan yang di-lease; tidak dibangun (ia tidak membatasi worker yang dapat mengklaim baris sendiri). Temuan M4 sudah diputuskan (pemilik, 2026-11-11, opsi (c)) dan diterapkan: lihat [Persetujuan pemasaran per brand](#persetujuan-pemasaran-per-brand-issue-1231-m4-keputusan-pemilik-2026-11-11-opsi-c).
- **`whatsapp_cloud` selalu punya adapter; `starsender` hanya di balik flag-nya.** Dengan `WHATSAPP_STARSENDER_ENABLED` mati (bawaan) pengirim StarSender ditolak saat enqueue dan gagal-tertutup saat dispatch; adapter dan gerbangnya ada di [StarSender (Issue #1142)](#starsender-issue-1142).
- **Keputusan yang diterapkan (M4, Issue #1231): persetujuan pemasaran mencatat brand-nya.** Keputusan pemilik 2026-11-11, opsi (c), diterapkan oleh `sql/354` serta pemeriksaan enqueue dan dispatch: lihat [Persetujuan pemasaran per brand](#persetujuan-pemasaran-per-brand-issue-1231-m4-keputusan-pemilik-2026-11-11-opsi-c). Tidak dikerjakan di perubahan ini: formulir persetujuan `/admin/whatsapp` hanya mencatat opt-in **tanpa lingkup** (opt-in brand dicatat lewat API), dan tabel yang dirender server-nya sama sekali tidak menampilkan brand. **Tidak diikat: brand sebuah TEMPLATE pemasaran.** Template membawa tujuan tetapi tidak membawa lingkup bisnis, sehingga tidak ada yang mencegah pemanggil menyatakan brand X untuk pesan berisi konten brand Y; mengikat lingkup ke metadata template akan mengubah registri template bagi setiap konsumen dan ditinggalkan sebagai tindak lanjut. Office yang dihapus atau dinonaktifkan ditolak saat enqueue, tetapi baris yang sudah antre untuknya tidak di-resolve ulang saat dispatch.
- **Tanpa override pengirim per tujuan** dalam kebijakan (pack menyebutnya opsional) dan **tanpa override batas per pengirim** (batas berlaku seluruh deployment).
- **Breaker dan kesehatan per pengirim ada di dalam proses**, seperti breaker deployment: ia direset saat proses dispatcher dimulai ulang; kuota dihitung dari antrean dan bertahan melewati restart. Dispatcher tidak menulis baris kesehatan.
- **Tidak ada layar admin** untuk pengirim atau kebijakan (pengelola koneksi adalah #1154); API-nya lengkap.
- **Penugasan akun per orang** diterapkan oleh dua RUTE pengirim (Issue #1233 M1), bukan oleh `ChannelAccountPort` sendiri, yang menjawab "boleh akun ini mengirim" juga untuk dispatcher; konsumen lain yang membiarkan pengguna memilih pengirim harus menerapkan pemeriksaan yang sama.
- **Jendela balapan satu transaksi:** akun yang dicabut di antara pemeriksaan enqueue dan INSERT ditangkap oleh guard database, yang melempar di dalam transaksi pemanggil (nyaring, gagal-tertutup); pencabutan setelah INSERT ditangkap saat dispatch.

## StarSender (Issue #1142)

Adapter **opsional dan tidak resmi** untuk perangkat StarSender milik tenant, di bawah antrean dan dispatcher yang **sama** (tanpa antrean kedua, tanpa fork milik commerce). [ADR-0148](../../../docs/adr/0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) bagian 7 menetapkan sikapnya, dan butir-butir di mana implementasi ini melampauinya (status perangkat diatestasi operator, lane ditahan, hasil tak diketahui) adalah [ADR-0158](../../../docs/adr/0158-starsender-adapter-conditions-that-differ-from-adr-0148-operator-attested-device-state-held-lanes-and-an-unapproved-acknowledgement-text.id.md) yang **Diusulkan** dan butuh keputusan pemilik. Kode mati secara bawaan dan gagal-tertutup, sehingga aman di-merge sebelum keputusan itu; runbook operasinya adalah [`starsender-adapter-runbook.id.md`](../../../docs/awcms/starsender-adapter-runbook.id.md).

**Yang bukan ia:** antarmuka yang diizinkan Meta. StarSender adalah gateway tidak resmi; tidak ada di sini yang mengklaim persetujuan Meta, pengiriman bebas blokir, atau status pengiriman yang andal. Jawaban `success` adalah **"diterima StarSender"**: baris menjadi `sent`, **tanpa id pesan penyedia** (dokumentasi tidak menunjukkannya), dan tidak ada yang di hilir pernah melaporkan terkirim atau terbaca.

### Gerbang (masing-masing independen, masing-masing gagal-tertutup)

1. `WHATSAPP_STARSENDER_ENABLED=true`, **mati secara bawaan** (`isStarsenderAdapterEnabled`, `_shared/unofficial-provider-flags.ts`). Mati: enqueue `refused: SENDER_UNAVAILABLE`, baris yang diklaim `failed` terminal, penyedia tidak pernah dipanggil.
2. **Pernyataan risiko** atas teks terkini (menyatakan dan mengatestasi butuh step-up segar dari orang yang punya faktor MFA, bersyarat seperti rute kredensial), per operator, disimpan di `channel_accounts` (`awcms_channel_provider_risk_acknowledgements`, `sql/340`): penyedia, orang, waktu, versi teks, dan SHA-256 dari kata-kata persisnya, dapat dicabut dengan stempel, tidak pernah diubah atau dihapus. **Teks yang dikirim adalah draf tanpa persetujuan**, jadi tidak ada yang dapat dicatat sampai pemilik bisnis menyetujuinya lewat perubahan yang ditinjau (langkah manusia, kondisi 4 ADR-0148).
3. Perangkat dapat `connected` hanya dengan pernyataan aktif (trigger database, `sql/340`), dan hanya lewat `POST .../attest-device`: **diatestasi operator, bukan diverifikasi**, karena StarSender tidak mendokumentasikan panggilan status.
4. Keputusan pengiriman (`ChannelAccountPort`) dan dekripsi kredensial (`ChannelSenderCredentialPort`) sama-sama memeriksa ulang pernyataan pada setiap panggilan dan menjawab `RISK_ACKNOWLEDGEMENT_REQUIRED` (terminal); port kredensial juga memeriksa flag adapter SEBELUM membaca secret apa pun (`PROVIDER_ADAPTER_DISABLED`, terminal), sehingga key perangkat tidak pernah didekripsi saat adapter mati. Perangkat terikat pada pernyataan tempat ia diatestasi: mencabut pernyataan ITU mendegradasinya meski tenant masih memegang yang lain, dan mencabut yang terakhir mendegradasi setiap perangkat penyedia itu (pencabutan bersamaan diserialkan, sehingga dua pencabutan tidak dapat meninggalkan perangkat terhubung tanpa pernyataan aktif). Mengganti key perangkat memindahkan perangkat kembali ke `pending` dan ia harus diatestasi lagi.
5. Kapabilitas `dm` butuh bukti; pemasaran (`broadcast`) berstatus `restricted` untuk StarSender dan butuh bukti kontrak.

### Adapter (`domain/starsender-contract.ts`, `infrastructure/starsender-provider.ts`)

- **Endpoint:** `POST https://api.starsender.online/api/send`, sebuah konstanta (tidak pernah dibaca dari record, permintaan, atau environment), `Authorization: <key perangkat>`, `{messageType: "text", to, body}`. **Redirect ditolak** (`maxRedirects: 0`), jadi header key perangkat tidak pernah diteruskan ke host lain.
- **Per perangkat:** dibangun per lane, per pass, dari record perangkat itu sendiri dan key-nya sendiri yang didekripsi; circuit breaker sendiri (`whatsapp-delivery:sender:<id>`); satu perangkat gagal tidak membuka milik perangkat lain.
- **Timeout terbatas** dari seam outbound bersama (`WHATSAPP_SEND_TIMEOUT_MS`).
- **HTTP 200 bukan sukses.** `success` boolean di badan yang menentukan; `success:false` adalah kegagalan semantik; badan yang bukan JSON, bukan objek, atau tanpa `success` boolean adalah `malformed_response`, **tidak pernah dianggap diterima**.
- **Klasifikasi percobaan ulang** (`failureCode` kasar, SATU kalimat TETAP per kode; teks penyedia, key, nomor, dan badan tidak pernah disalin ke galat, baris, log, atau event): `network_error` (DNS: tidak pernah terkirim, dapat dicoba ulang), `rate_limited` (429 atau pesan batas, dapat dicoba ulang), `device_disconnected` (dapat dicoba ulang, dan **menahan lane perangkat**: satu panggilan, tidak lebih, dibatasi `WHATSAPP_SEND_MAX_RETRIES`), `unauthorized` (401/403, lane ditahan), `rejected` (terminal), `malformed_response` (terminal), `endpoint_refused` dan `unexpected_redirect` (terminal), dan **`outcome_unknown`** (timeout, reset, atau **5xx APA PUN**: permintaan mungkin sudah diproses, gateway yang gagal mungkin sudah meneruskan pesan, sehingga **tidak dicoba ulang**: StarSender tidak mendokumentasikan kunci idempotensi dan percobaan ulang bisa mengirim pesan dua kali; tetap dihitung terhadap breaker perangkat). Kecocokan teks bebas tidak pernah menghasilkan supresi tingkat penerima.
- **`healthCheck`** hanya melaporkan breaker: StarSender tidak mendokumentasikan panggilan status tanpa efek samping, dan pengiriman akan mengirim pesan ke seseorang.

### Masuk dan status: tidak ada, dengan sengaja

Dokumentasi publik StarSender menjelaskan webhook tetapi **tanpa autentikasi permintaan**. **Tidak ada rute webhook StarSender**, tidak ada skema tanda tangan yang dikarang, dan tidak ada status atau kontak yang diserap (ADR-0148 I9; matriks menjaga `inbound` tetap `unverified`). Adapter berjalan dalam **mode status-tidak-diketahui**; mekanisme kompensasi apa pun butuh adendum ADR sendiri dan bukti.

### API (`channel_accounts`, OpenAPI `openapi/modules/channel-accounts.openapi.yaml`)

`GET/POST /api/v1/channel-accounts/risk-acknowledgements`, `POST .../risk-acknowledgements/{id}/revoke` (berisiko tinggi) dan `POST .../accounts/{id}/attest-device`: lihat [README `channel_accounts`](../channel-accounts/README.id.md).

### Belum diverifikasi, dinyatakan terus terang

Field permintaan dan respons diambil dari satu halaman dokumentasi publik (dibaca 3 November 2026) dan **belum diverifikasi terhadap API live**: hanya badan sukses yang terdokumentasi, setiap fixture kegagalan adalah asumsi (`tests/fixtures/starsender/contract-fixtures.ts`). Runbook mendaftar apa yang harus dikonfirmasi dengan perangkat uji sebelum produksi. Teks pernyataan belum disetujui siapa pun.

## Pengirim Meta Cloud API multi-WABA (Issue #1143)

[ADR-0148](../../../docs/adr/0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) bagian 4 dan I9, serta syarat komentar pemilik pada issue. Satu tenant dapat menjalankan **beberapa nomor Meta di beberapa WABA**, masing-masing baris `channel_accounts` berjenis `waba_phone_number` yang induknya adalah container `waba`-nya (`external_id` = WABA id). **Satu antrean, satu dispatcher**: tidak ada yang di sini menjadi antrean kedua, dan tidak ada yang dikirim dari jalur webhook.

### Aturan yang diverifikasi ulang terhadap dokumentasi Meta (11 November 2026)

| Aturan                                                                                                                                                                                                                                                       | Halaman sumber (developers.facebook.com/documentation/business-messaging/whatsapp/…) |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Webhook ditandatangani: `X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 atas body request dengan **app secret**                                                                                                                                             | `webhooks/create-webhook-endpoint`                                                   |
| Handshake: `GET` dengan `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`; jawab `200` berisi challenge                                                                                                                                              | sama                                                                                 |
| Pengiriman yang gagal diulang "dengan frekuensi menurun" hingga **7 hari**; pengulangan dapat menggandakan notifikasi                                                                                                                                        | `webhooks/overview`                                                                  |
| URL callback dapat **di-override per WABA atau per nomor telepon bisnis**                                                                                                                                                                                    | `webhooks/overview`                                                                  |
| `entry[].id` adalah WABA id; `value.metadata.phone_number_id` adalah nomornya; nilai status `sent`, `delivered`, `read`, `played`, `failed`                                                                                                                  | `webhooks/reference/messages/status`                                                 |
| **Jendela layanan pelanggan 24 jam** terbuka (dan direset) saat pengguna menulis; di luarnya hanya **template** yang sudah disetujui yang boleh dikirim                                                                                                      | `messages/send-messages`                                                             |
| Event status template: `APPROVED`, `ARCHIVED`, `UNARCHIVED`, `DELETED`, `DISABLED`, `FLAGGED`, `IN_APPEAL`, `LIMIT_EXCEEDED`, `LOCKED`, `PAUSED`, `PENDING`, `REINSTATED`, `PENDING_DELETION`, `REJECTED`; kategori `MARKETING`, `UTILITY`, `AUTHENTICATION` | `webhooks/reference/message_template_status_update`                                  |
| `phone_number_quality_update` membawa tier batas pesan (`max_daily_conversations_per_business`) dan **tanpa phone_number_id**                                                                                                                                | `webhooks/reference/phone_number_quality_update`                                     |
| `account_update`: `DISABLED_UPDATE` (`waba_ban_state` `DISABLE`/`SCHEDULE_FOR_DISABLE`/`REINSTATE`), `ACCOUNT_RESTRICTION`, `ACCOUNT_DELETED`, `ACCOUNT_OFFBOARDED`/`ACCOUNT_RECONNECTED`, `PARTNER_APP_UNINSTALLED`                                         | `webhooks/reference/account_update`                                                  |

**Tidak dapat diverifikasi dari halaman di atas, sehingga fail-closed:** apakah template `FLAGGED` masih aman dikirim (ditolak sampai Meta melaporkannya disetujui lagi); masa berlaku `ACCOUNT_RESTRICTION` (ditahan sampai operator menghapusnya); dan daftar field override persis untuk URL callback per nomor (tiap nomor mendapat tokennya sendiri; event yang menyebut WABA atau nomor lain pada token itu dibuang, tidak pernah diterapkan). Apakah `entry.id` selalu WABA id untuk event partner tidak konsisten dalam contoh Meta sendiri, sehingga event partner yang `entry.id`-nya bukan WABA terikat dibuang.

### Pengikatan: identitas pengirim terverifikasi ada di baris

- Nomor Meta hanya dapat dipakai dengan **container `waba` hidup dari provider yang sama** (`ChannelAccountPort` 1.2.0, `CONTAINER_BINDING_INVALID`, terminal). Nomor API-token tanpa induk ditolak: ia tidak punya WABA yang dapat diverifikasi.
- Saat enqueue, guard database (`sql/365`) **mengisi dan memeriksa** `sender_external_id` (`phone_number_id`) dan `sender_container_external_id` (WABA id) dari rekaman, dan membuat keduanya immutable. Request tidak pernah dapat memasoknya (input port tidak punya field itu).
- Saat dispatch, rekaman hidup dibandingkan dengan snapshot: nomor yang dipindah ke WABA lain (atau pergeseran identitas apa pun) menjadi terminal `sender_unavailable` (`SENDER_BINDING_CHANGED`), tidak pernah dikirim dari pengikatan baru. Panggilan provider memakai `phone_number_id` dan token milik nomor itu sendiri, seperti sejak #1141.
- **Baris lama** yang diantrekan sebelum `sql/365` memiliki snapshot NULL dan diikat oleh rekaman saat ini, yang tetap wajib punya WABA yang valid.

### Template disetujui per WABA; teks bebas hanya di dalam jendela

`awcms_whatsapp_meta_templates` mencatat status Meta untuk satu template (nama, bahasa, kategori) pada satu WABA. Persetujuan dan pembatasan dikunci dengan **WABA id** (id milik Meta), bukan id rekaman container, sehingga menghapus lalu mendaftarkan ulang container tidak menghilangkan persetujuan maupun mencabut pembatasan (tinjauan keamanan L-3). Untuk **nomor Meta milik tenant** (bukan pengirim deployment, bukan StarSender):

| Pesan                                | Aturan                                                                                                                                                      | Penolakan (enqueue) / kegagalan (dispatch)          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| registrasi dengan `providerTemplate` | baris pada WABA **nomor itu**, status `APPROVED` atau `REINSTATED`, kategori = tujuan (marketing MARKETING, transactional UTILITY, security AUTHENTICATION) | `TEMPLATE_NOT_APPROVED` / `template_not_approved`   |
| registrasi tanpa `providerTemplate`  | pesan layanan teks bebas, hanya selama **jendela 24 jam penerima dengan nomor itu** terbuka (dibuka oleh pesan masuk terverifikasi)                         | `OUTSIDE_SERVICE_WINDOW` / `outside_service_window` |
| marketing tanpa `providerTemplate`   | tidak pernah: konten marketing adalah template MARKETING yang disetujui (opt-in perlu, tetapi tidak cukup)                                                  | `TEMPLATE_NOT_APPROVED`                             |
| security tanpa `providerTemplate`    | tidak pernah, juga tidak di dalam jendela yang terbuka: kode sekali pakai hanya dikirim dengan template AUTHENTICATION yang disetujui (Issue #2254)         | `TEMPLATE_NOT_APPROVED` / `template_not_approved`   |

Diperiksa saat enqueue dan **lagi tepat sebelum pengiriman** (webhook mungkin menjeda template, jendela mungkin tertutup). Tidak pernah teks bebas sebagai pengganti template, tidak pernah nomor lain. Persetujuan marketing (per brand, #1231 M4) tidak berubah dan tetap wajib.

**Kode sekali pakai (Issue #2254).** Meta menulis sendiri teks template AUTHENTICATION dan menerima satu nilai, yaitu kodenya, yang dibawa permintaan dua kali: di body dan di tombol yang menyalinnya. Karena itu template `security` dengan `providerTemplate` punya tepat satu variabel rahasia. Variabel lainnya tidak dikirim ke Meta; provider yang mengirim teks bebas tetap memakainya. `bun run extension-points:check` melaporkan template dengan beberapa rahasia. Kode boleh sampai 15 karakter: yang lebih panjang ditolak saat enqueue (`TEXT_TOO_LONG`), atau berakhir `authentication_code_invalid` tanpa panggilan bila nomor Meta milik deployment yang mengirimnya. Kode yang kosong atau tidak ada tidak ditolak saat enqueue: ia masuk antrean dan berakhir `authentication_code_invalid` tanpa panggilan. Bentuk permintaannya dari [halaman copy code](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/authentication-templates/copy-code-button-authentication-templates) Meta, dibaca 27 Desember 2026; tidak ada akun Meta yang dipakai, jadi kirim dulu satu kode ke nomor Anda sendiri.

**Nama per WABA (Issue #2254).** Di mana bagian ini menyebut `providerTemplate`, operator bisa sudah menetapkan nama dan bahasa lain untuk satu template pada satu WABA: `PUT /api/v1/whatsapp/meta-template-identities`, disimpan di `awcms_whatsapp_meta_template_identities` (`sql/1060`), dengan izin, `Idempotency-Key`, dan audit `warning` yang sama dengan persetujuan. Ini hanya berlaku untuk nomor di WABA itu, juga untuk template yang tidak menyatakan nama. Nama itu perlu baris persetujuannya sendiri pada WABA itu. Bila tidak ada, pesannya ditolak; nama yang dinyatakan modul **tidak** dipakai sebagai gantinya. Enqueue, dispatcher, dan preflight bertanya pada satu fungsi (`resolveMetaTemplateIdentity`), dan dispatcher mengirim nama yang ditemukan disetujui. Template dengan berkas atau teks multi-baris tidak bisa punya nama (`422 TEMPLATE_NOT_SUPPORTED`). `DELETE` kembali ke nama yang dinyatakan modul. Nama tetap tersimpan saat akun WABA dihapus, dan berlaku lagi saat WABA yang sama didaftarkan lagi di tenant itu; di antaranya ia tidak tampil di daftar. Nomor Meta milik deployment selalu memakai nama yang dinyatakan modul. Sebelum `sql/1060` dijalankan, nama yang dinyatakan modul yang berlaku dan pesan tetap terkirim.

Persetujuan ditulis dua cara: `PUT /api/v1/whatsapp/meta-templates` (operator, `meta_templates.configure`, `Idempotency-Key`, audit `warning`; `APPROVED`/`REINSTATED` memerlukan `evidenceRef`, ditegakkan CHECK database), karena Meta mengirim webhook status hanya ketika status **berubah**; dan webhook `message_template_status_update` bertanda tangan dari nomor di WABA itu. Urutannya adalah `entry.time` Meta, dibatasi ke saat webhook terverifikasi tiba (yang di masa depan akan mengalahkan setiap event asli berikutnya dan membekukan state; yang melewati rentang Date tidak terbaca; audit #1267 M3): event lebih lama tidak pernah menimpa yang lebih baru, dan saat seri, status yang tidak dapat dikirim menang. **Pemanggil yang terkurung business scope** tidak melihat persetujuan dan sinyal WABA **tenant-wide** (`GET`), tidak dapat mencatat atau menghapusnya (`PUT` dijawab `422 CONTAINER_NOT_FOUND` yang sama, `clear-restriction` `404` yang sama dengan id tak dikenal), dan tidak dapat membuat langganan webhook untuk salah satu nomornya (`404` yang sama): state tenant-wide bukan miliknya (audit #1267 M2).

### Webhook: tenant dan akun berasal dari token, tidak pernah dari payload

`channel_accounts` mencetak **token callback opak** per nomor (`POST /api/v1/channel-accounts/accounts/{id}/webhook-subscription`, step-up kondisional, `Idempotency-Key`, audit `warning`). App secret Meta disimpan write-only (purpose `webhook_signing_secret`); token ditampilkan **sekali** dan hanya SHA-256-nya yang disimpan. Membuat langganan baru mencabut yang lama dan menghapus secret-nya (rotasi); demikian pula **memutus dan menghapus** nomor (tinjauan keamanan M-3). Operator mengatur `https://<host>/api/v1/whatsapp/webhooks/meta/<token>` sebagai override URL callback nomor itu di Meta, dengan token yang sama sebagai verify token.

**Siapa yang boleh membuatnya (tinjauan keamanan M-1).** Siapa pun yang memegang app secret sebuah langganan dapat memasok keadaan TINGKAT WABA (persetujuan template, pembatasan yang menghentikan setiap nomor saudara, jendela 24 jam). Maka membuat atau merotasinya memerlukan `channel_accounts.webhooks.configure` **dan** `whatsapp_delivery.meta_templates.configure` **dan** `whatsapp_delivery.meta_signals.configure`, penugasan `owner` pada nomor **dan pada container WABA-nya**. Setiap perubahan tingkat WABA yang dibuat webhook (status template, pembatasan dipasang atau dicabut, jendela tertutup yang dibuka) **diaudit** (`whatsapp_meta_webhook.*`, hanya id dan kode tetap, tanpa orang, dengan langganan dan nomornya disebut). **App secret tidak diverifikasi ke Meta** (ia pernyataan operator tentang secret mana yang menandatangani webhook nomor ini; secret yang salah hanya membuat setiap pengiriman ditolak), karena itulah izin di atas, bukan secret-nya, yang membatasi apa yang dapat dilakukan sebuah langganan.

`GET`/`POST /api/v1/whatsapp/webhooks/meta/{token}` publik secara sengaja (terdaftar di `SESSION_FREE_BODY_ENDPOINTS` beserta alasannya) dan berurutan: `404` bila `WHATSAPP_ENABLED` mati; dua bucket **sebelum kerja database apa pun**: satu berkunci **alamat saja** yang menghitung request yang token callback-nya belum cocok (request terverifikasi dikembalikan, begitu pula penolakan yang terjadi setelah token cocok: app secret yang salah atau basi, langganan yang dicabut, pengikatan yang rusak dibebankan ke bucket penolakan tenant itu sendiri, sehingga satu tenant yang salah konfigurasi tidak dapat membuat alamat Meta menerima `429` untuk pengiriman asli tenant lain; audit #1267 M1), sehingga pemanggil tidak dapat menghindarinya dengan memilih uuid tenant pada token palsu (tinjauan keamanan M-2: 300 tenant acak dari satu alamat kini bertemu `429` setelah 120), dan satu per (tenant dari token, alamat) agar volume asli satu tenant tidak menghabiskan jatah tenant lain (`429`; Meta mengulang, sehingga status atau pesan masuk **tertunda, tidak pernah dibuang**); body sebagai **byte mentah**, dibatasi dalam dua tahap ([Webhook besar dan webhook penuh](#webhook-besar-dan-webhook-penuh-issue-2323)), yang di atasnya HMAC dihitung sebelum apa pun di-decode (tinjauan L-5; body bertanda tangan yang bukan JSON UTF-8 diterima sebagai malformed dan tidak diterapkan ke mana pun); lalu, dalam transaksi tenant milik token, verifikasi oleh `ChannelWebhookVerifierPort` (hash token dan HMAC dibandingkan constant-time; setiap penolakan satu `401`, dihitung pada bucket penolakan yang lebih kecil); **dedupe hash body** (`awcms_whatsapp_webhook_receipts`, 8 hari); dan aksinya, dibaca hanya **di dalam pengikatan**:

- `messages.statuses[]` merekonsiliasi hanya baris **pengirim terikat** dengan provider message id itu, dan, bila Meta menyebut penerima, hanya bila hash-nya cocok dengan penerima baris. Hanya maju (`sent` < `delivered` < `read`; `failed` hanya sebelum terkirim): status berulang atau terlambat tidak mengubah apa pun dan tidak memancarkan apa pun. Perpindahan memancarkan `awcms.whatsapp.message.provider_status_changed`. Baris yang hasilnya tidak diketahui juga dapat ditemukan lewat id-nya sendiri ([Issue #2324](#pesan-yang-tidak-boleh-tiba-dua-kali-dan-teks-yang-harus-tiba-utuh-issue-2324)) lalu menjadi `sent`; selain itu status antrean tetap `sent`: diterima provider tidak pernah berarti "delivered", dan "delivered" adalah fakta terpisah.
- `messages.messages[]` membuka jendela 24 jam untuk (nomor itu, hash berkunci nomor pengirim pesan, atau user id-nya bila Meta tidak mengirim nomor). **Tidak ada konten yang dibaca atau disimpan**, dan tidak ada balasan yang dikirim.
- `message_template_status_update` memperbarui baris template WABA terikat; `phone_number_quality_update` mencatat tier batas pesannya; `account_update` membatasi atau membersihkan WABA terikat (di bawah).
- Entry WABA lain, atau perubahan `messages` dari phone number id lain, **dibuang dan dihitung**, tidak pernah diterapkan ke "baris mana pun yang cocok".

### Webhook besar dan webhook penuh (Issue #2323)

Meta mendokumentasikan body sampai 3 MB (`webhooks/overview`) dan sampai 1.000 pembaruan dalam satu `POST` (`webhooks/create-webhook-endpoint`), keduanya dibaca 25 Desember 2026. Meta mengulang webhook yang ditolak sampai 7 hari dan tidak pernah mengulang yang dijawab `200`. Karena itu sebuah webhook diterapkan **seluruhnya atau ditolak seluruhnya**. Tidak ada yang dipotong, dan yang sengaja dilewati (WABA lain, jenis yang tidak dikenal) dihitung di log.

| Batas                                                                        | Nilai        | Bila terlampaui                                                                                             |
| ---------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------- |
| Body yang dibaca untuk pemanggil mana pun                                    | 128 KiB      | dibaca terus hanya bila token menunjuk langganan yang hidup dan bertanda tangan (`ChannelWebhookTokenPort`) |
| Body yang dibaca untuk token yang sah                                        | 3 MiB        | `413`, log `BODY_TOO_LARGE`                                                                                 |
| Body di atas 128 KiB milik satu tenant yang bukan webhook baru terverifikasi | 30 per menit | `429`, log `TOO_MANY_LARGE_BODIES`                                                                          |
| Waktu sampai seluruh body tiba                                               | 30 detik     | `408`, log `BODY_INCOMPLETE`                                                                                |
| Pembaruan dalam satu webhook                                                 | 5.000        | `413`, log galat `whatsapp.meta_webhook.too_many_updates`; tidak ada yang diterapkan atau dicatat darinya   |

- **Jatah body besar milik tenant, bukan milik alamat.** Token ada di URL callback, jadi log sebuah proxy bisa memuatnya. Token yang bocor saja tidak menerapkan apa pun, tetapi setiap body besar yang dikirim dengannya berada di memori sampai tanda tangannya diperiksa, dan batas per alamat tidak membatasi itu. Harganya: siapa pun yang memegang token itu bisa menghabiskan jatahnya, lalu webhook besar tenant ini tertunda sampai URL callback-nya dirotasi. Webhook kecil dan tenant lain berjalan terus. Jatahnya per menit, bukan serentak: di pergantian menit bisa ada 60 body yang sedang tiba, sekitar 180 MiB selama paling lama 30 detik.
- **Webhook sah juga bisa menghabiskannya**, bila banyak yang besar tiba serentak dan tidak ada slot basis data yang kosong: yang dijawab `503` tetap terhitung. Meta mengulangnya, jadi terlambat, bukan hilang.
- **5.000 pembaruan** adalah lima kali yang didokumentasikan Meta. Webhook yang memuat lebih dari itu tidak akan pernah bisa diterapkan dan hilang begitu Meta berhenti mengulang, jadi baris lognya berupa galat.
- **Webhook penuh tidak menahan layar orang.** Pengolahannya makan beberapa detik. Karena itu webhook berjalan di kelas kerja `background_sync` dan menyisakan slot `interactive` untuk orang. Keempat slotnya dipakai bersama sinkronisasi node, pengumpul analitik pengunjung, dan webhook lain, yang harus menunggu atau ditolak selama empat webhook penuh sedang diterapkan. Tidak ada webhook yang menunggu webhook lain hanya untuk mencatat `last_event_at`, dan baris dikunci dalam satu urutan tetap sehingga dua webhook tentang pesan yang sama tidak saling mengunci. Bila tidak ada slot kosong, jawabannya `503` dengan `Retry-After`.
- **Jawaban yang diberikan sebelum seluruh body tiba menutup koneksinya**, sehingga sisanya tidak pernah dibaca sebagai permintaan berikutnya.
- **Reverse proxy harus meloloskan 3 MB** di jalur ini (nginx berhenti di 1 MB bila tidak diatur).
- **Pengirim tanpa nomor telepon.** Meta bisa tidak menyertakan nomor orang yang memakai username, dan menyebutnya dengan business-scoped user id (`from_user_id`, misalnya `US.13491208655302741918`). Jendelanya disimpan di bawah hash berkunci atas id itu, di kolom yang sama dengan hash nomor dan tidak pernah sama dengannya. Id-nya sendiri tidak disimpan, dan tidak ada catatan nomor mana miliknya. Bila Meta mengirim keduanya, nomor yang dipakai. Balasan untuk orang itu dikirim ke id-nya ([di atas](#orang-tanpa-nomor-issue-2347)). Pesan yang pengirimnya tidak berbentuk salah satu dari keduanya dihitung sebagai `unreadableSenders`, dan baris log `whatsapp.meta_webhook.accepted` menjadi peringatan: mungkin Meta mengubah bentuk id-nya.
- **Pemberitahuan dari WhatsApp sendiri** (`type: "system"`, misalnya tentang nomor yang berganti) tidak ditulis siapa pun dan tidak membuka jendela.

### Pemantauan, batas laju, pembatasan

- **Pembatasan.** `DISABLED_UPDATE` (ban atau ban terjadwal, atau status ban tak dikenal), `ACCOUNT_RESTRICTION`, `ACCOUNT_DELETED`, `ACCOUNT_OFFBOARDED`, `PARTNER_APP_UNINSTALLED` membatasi WABA: nomornya ditolak saat enqueue (`SENDER_UNAVAILABLE`) dan **ditahan** saat dispatch (`SENDER_RESTRICTED`, dihitung pada anggaran retry, lalu terminal). `REINSTATE` dan `ACCOUNT_RECONNECTED` hanya mencabut pembatasan yang dibaliknya, dan hanya bila lebih baru. Selebihnya dibersihkan operator (`POST /api/v1/whatsapp/meta-signals/{id}/clear-restriction`, `meta_signals.configure`, audit `warning`) setelah memeriksa di Meta. WABA lain milik tenant tidak terpengaruh; tidak ada perutean ulang.
- **Batas laju.** Jawaban `rate_limited` dari Meta (`429`, kode 4, 80007, 130429, 131056) mengulang baris itu dengan backoff dan menahan **sisa lajur pengirim itu** selama 60 detik, tanpa dihitung; pengirim lain berlanjut. Batas per jam dan per hari per pengirim dari #1141 tetap berlaku. Riwayat batas laju dibaca dari antrean itu sendiri (`failure_code`), sehingga tidak ada tulisan worker baru.
- **Kedaluwarsa kredensial dan perubahan izin.** `401`/kode 190 tetap menahan lajur dengan retry terbatas (#1233 L1); grant yang dicabut atau akun yang diputus bersifat terminal (#1141).
- `GET /api/v1/whatsapp/meta-template-identities` mengembalikan nama yang ditetapkan per WABA, masing-masing dengan apa yang tercatat untuknya dan `sendable` (Issue #2254); visibilitas dan batasnya sama dengan baris berikut.
- `GET /api/v1/whatsapp/meta-templates` mengembalikan persetujuan dan sinyal tiap WABA (pembatasan, tier batas pesan) untuk WABA yang boleh dilihat pemanggil, paling banyak 500 masing-masing, dengan `itemsTruncated`/`signalsTruncated` yang menyatakan bila ada lebih banyak (tinjauan L-6).

### Kompatibilitas mundur (deployment satu pengirim)

Pengirim deployment (`WHATSAPP_PROVIDER=meta`, `WHATSAPP_META_ACCESS_TOKEN`, `WHATSAPP_META_PHONE_NUMBER_ID`) **tidak berubah**: jalur sama, adapter template-saja yang sama, kegagalan yang sama (Meta sendiri menolak template yang belum disetujui). Ia tidak punya rekaman WABA, sehingga aturan per-WABA tidak berlaku baginya, ia tidak dapat menerima webhook (tidak ada langganan untuk mengikatnya), dan barisnya tidak membawa snapshot. Pindah ke nomor milik tenant adalah langkah **konfigurasi**: daftarkan WABA dan nomornya, catat persetujuan templatenya, buat langganan webhook tiap nomor, lalu arahkan kebijakan pengirim ke sana (prospektif). Tidak ada baris yang berganti pengirim setelah enqueue.

### Catatan keamanan

- Secret penandatangan webhook didekripsi oleh role **aplikasi** dalam request. Kebijakan `awcms_channel_secrets` untuk worker (`sql/328`) **tidak berubah** dan tetap mengecualikan `webhook_signing_secret`; `sql/365` hanya memberi worker `SELECT` atas persetujuan dan sinyal serta `SELECT, DELETE` atas jendela dan receipt (purge), dipin di `security:readiness`.
- Token callback ada di path URL. Repo ini tidak mencatat path request, tetapi reverse proxy atau CDN di depannya mungkin mencatat: atur agar tidak mencatat `/api/v1/whatsapp/webhooks/`. Token yang bocor saja tidak cukup: setiap body juga wajib membawa HMAC valid dengan app secret.
- `whatsapp:queue:purge` menghapus jendela dua hari setelah tertutup dan receipt setelah delapan hari (deskriptor ber-gerbang legal hold). `DELETE` milik worker pada kedua tabel itu sendiri dibatasi kebijakan RESTRICTIVE tepat pada umur tersebut (tinjauan L-2), dipin dengan ekspresi persisnya di `security:readiness`: worker yang disusupi tidak dapat menghapus receipt baru (membuka kembali replay) atau jendela yang terbuka.
- Snapshot identitas terverifikasi (`sender_external_id`, `sender_container_external_id`) immutable bagi owner, role aplikasi, dan role worker sekaligus (tinjauan L-1, diuji per role).

### Tindak lanjut audit (Issue #1298, temuan Low audit #1267)

- **L1, clear oleh operator memajukan jam event.** `clearMetaRestriction` kini mengisi `restriction_event_at` tepat melewati event yang memasang pembatasan dan saat clear itu, sehingga `ACCOUNT_RESTRICTION` yang sama (atau yang lebih lama) yang tiba belakangan, di body lain atau lewat subscription lain, tidak lagi membatasi ulang WABA. Hanya event yang dicap Meta setelah clear yang bisa. (Meta mencap detik utuh: event pada detik yang sama dengan clear dianggap lebih lama. Diterima: operator bisa melihat dan meng-clear lagi.)
- **L2, replay.** `replay_window_seconds` (`sql/318`, ditulis 300) **sengaja tidak dibaca** untuk Meta: `X-Hub-Signature-256` adalah HMAC atas body saja, jadi tidak ada timestamp bertanda tangan yang bisa dibatasi; kolomnya tetap untuk provider yang menandatangani timestamp, dan `sql/393` mencatatnya pada kolom. Kendali replay jalur ini: (1) receipt hash body dicari **per tenant**, bukan per subscription, sehingga merotasi token sebuah nomor (subscription baru, app secret sama) tidak membuka kembali body yang tertangkap; (2) perubahan tingkat WABA (status template, batas pesan, pembatasan) memerlukan **`entry.time` yang dinyatakan dalam tujuh hari** (`META_ENTRY_MAX_AGE_MS`, tegas di bawah retensi receipt delapan hari), sehingga body yang receipt-nya sudah dipurge tidak bisa berlaku, dan body yang waktunya dilucuti ditolak, bukan dianggap "sekarang"; (3) aturan maju-saja dan urutan yang sudah membatasi status, template, dan pembatasan. Pengiriman pertama yang sah yang tertunda lebih dari tujuh hari oleh Meta dibuang (dihitung `ignored`); status atau event berikutnya memperbaiki keadaan.
- **L3, hak tulis dispatcher dipersempit ke kolom dan nilai** (`sql/392`). `awcms_worker` kehilangan `UPDATE` tingkat-tabel pada `awcms_whatsapp_messages` dan memegangnya hanya pada sebelas kolom yang ditulis call site-nya (`WORKER_COLUMN_GRANTS`; `provider_status*`, penerima, template, purpose, pengirim, dan `contains_secret` tidak termasuk). Trigger `BEFORE UPDATE` yang mengikat **hanya** `awcms_worker` mengizinkan persis transisi yang dibuat kode (klaim, retry, sent, failed, cancelled, expired), membekukan pesan terminal, hanya membolehkan `body`/`variables` dikosongkan pada pesan berisi rahasia, mengikat penulisan penerimaan provider ke `sending -> sent`, dan menolak retry count yang lebih rendah. Badan trigger dipin persis oleh `security:readiness` (`WHATSAPP_META_AUDIT_TRIGGERS`), dan tes login sebagai role worker sungguhan.
- **L4, jam database** (`sql/393`). Trigger `BEFORE INSERT` mengisi `awcms_whatsapp_webhook_receipts.received_at := now()` untuk semua role; `awcms_app` kehilangan `UPDATE` dan `DELETE` pada receipt serta `DELETE` pada service window (purge milik worker, di bawah floor restriktifnya). `last_inbound_at` adalah waktu milik provider, bukan cap kita, jadi nilai aplikasi dipertahankan tetapi trigger membatasinya pada `now()` untuk semua role. Readiness mem-pin tiga badan trigger dan hak app yang dipersempit (`RETIRED_TENANT_TABLE_PRIVILEGES`).
- **L5, preflight pengaktifan.** `bun run whatsapp:meta:preflight` (read-only, sebagai `awcms_worker`) mendaftar, sebelum jalur Meta dinyalakan, nomor tanpa induk WABA hidup dan baris antrean yang akan gagal terminal (tanpa persetujuan yang dapat dikirim dengan kategori benar pada WABA nomor itu, atau teks bebas di luar jendela 24 jam), baris OTP dihitung terpisah. Ia memakai `decideMetaSend` milik dispatcher sendiri. Runbook: [`docs/awcms/whatsapp-meta-enable-runbook.id.md`](../../../docs/awcms/whatsapp-meta-enable-runbook.id.md). Backfill persetujuan otomatis **tidak** disediakan: persetujuan adalah fakta Meta dan butuh bukti, dan mengarangnya akan mengizinkan pengiriman yang akan ditolak Meta.
- **L6, bucket percobaan per-(tenant, alamat) dikembalikan untuk pengiriman baru yang terverifikasi.** Tenant dengan volume nyata dari alamat Meta tidak lagi dijawab `429` oleh keberhasilannya sendiri. Penolakan, body cacat, dan duplikat terverifikasi (replay atau retry provider, yang tetap memakan satu transaksi) tetap dikenai biaya, dan permintaan yang tidak pernah terverifikasi tidak pernah mendapat pengembalian.

### Tindak lanjut audit atas perubahan L1-L6 (Issue #1298, audit independen: PASS dengan tiga Low, semuanya diperbaiki)

- **LOW-1, INSERT dan DELETE worker pada antrean** (`sql/394`). `sql/392` hanya membatasi `UPDATE` worker; sebagai `awcms_worker`, `INSERT` masih bisa membuat baris `sent`/`read` palsu atau `queued` tanpa pemeriksaan, dan `DELETE` bisa menghapus bukti yang masih baru. Trigger `BEFORE INSERT` yang hanya mengikat `awcms_worker` kini mensyaratkan baris `queued` baru (tanpa provider name/id/`sent_at`, tanpa provider status, rank 0, tanpa teks gagal, `retry_count = 0`: persis yang ditulis enqueue job pengingat booking lewat port). Policy RESTRICTIVE `FOR DELETE TO awcms_worker` hanya mengizinkan baris terminal yang terakhir diubah lebih dari tujuh hari lalu (default purge 30; retensi di bawah 7 hari dijepit oleh floor). Floor tidak bergantung pada kolom yang dapat ditulis worker: baris terminal dibekukan terhadap worker oleh guard `sql/392`. `security:readiness` mem-pin badan trigger secara persis (`WHATSAPP_META_AUDIT_TRIGGERS[3]`), ekspresi policy secara persis (`WORKER_PURGE_POLICIES`), dan floor DELETE lewat probe perilaku ber-rollback (`probeWorkerPurgeDeleteFloors`, kini juga menyemai pesan sent baru, queued lama, dan failed usang).
- **LOW-2, preflight memakai aturan binding dispatcher sendiri.** Preflight tidak lagi menurunkan "punya parent WABA hidup" dengan JOIN tiruan: untuk tiap nomor Meta yang connected ia bertanya ke port sender (`resolveWhatsappSender`, kapabilitas `dm`, putusan lane yang diambil dispatcher) dan mengklasifikasikan jawabannya dengan `classifySenderUnavailable` milik dispatcher. Parent revoked/disabled, parent yang scope bisnisnya tidak memuat scope nomor (`CONTAINER_BINDING_INVALID`), atau kapabilitas yang hilang menjadi temuan `number_unusable` **terminal**; yang degraded atau pending dilaporkan sebagai **hold** (baris menunggu; tidak dihitung terblokir). Temuan "nomor tanpa parent WABA" dipertahankan. Preflight butuh control plane channel-accounts menyala di lingkungannya, seperti dispatcher: bila mati, setiap nomor terbaca hold (`CHANNEL_ACCOUNTS_DISABLED`), sama seperti dispatcher.
- **LOW-3, dedupe receipt atomik.** `recordWebhookReceipt` mengambil `pg_advisory_xact_lock(hashtextextended(tenant, hash body))` sebelum `NOT EXISTS`, sehingga body bertanda tangan yang sama yang tiba serentak di dua subscription satu tenant diterapkan sekali (yang kedua menunggu yang pertama commit lalu melihat receipt-nya). Indeks unik `(tenant_id, payload_sha256)` **tidak** dipilih: tabel dipurge dengan jam 8 hari, data yang ada perlu didedupe dulu, dan kunci itu mencapai hasil yang sama tanpa constraint yang tidak dibutuhkan hitungan jendela replay.

### Isi pesan masuk untuk modul aplikasi (Issue #2323)

Modul ini tidak membaca dan tidak menyimpan isi pesan. Modul yang menginginkannya mendeklarasikan handler, dan tidak ada berkas hulu yang perlu diubah (ADR-0164, addendum ADR-0150 tanggal 26 Desember 2026):

```ts
// module.ts of the module that wants the messages
dependencies: ["whatsapp_delivery"],
whatsappInboundHandlers: [
  {
    key: "helpdesk.inbox",
    description: "Stores what customers write in the helpdesk inbox.",
    handle: storeInboundMessages // (tx, input) => Promise<void>
  }
]
```

Apa yang diterima handler, yang wajib dilakukan, dan yang dilarang tertulis di tipenya, `src/modules/_shared/whatsapp-inbound-contract.ts`. Ringkasnya:

- Handler dipanggil sekali untuk setiap webhook baru yang berisi pesan, di transaksi webhook itu sendiri, setelah tanda tangannya diverifikasi.
- Handler menerima setiap pesan ke nomor yang terikat, juga yang tidak membuka jendela balas, seperti pemberitahuan `system` atau pengirim dengan bentuk yang tidak dikenal. Bagian yang diperiksa modul ini bertipe; `raw` dan `contacts` adalah objek asli Meta dan merupakan **masukan tidak tepercaya**.
- Handler menyimpan secara idempoten berdasarkan `providerMessageId`, dengan satu pernyataan untuk semua pesan. Resi mengenali webhook yang sama, bukan pesan yang sama di webhook lain.
- Handler tidak pernah gagal karena satu pesan. Yang tidak bisa dipakainya (tanpa id, bentuk lain, karakter NUL) dilewati atau disimpan sebagai tidak terbaca: Meta mengulang webhook yang sama, jadi ia akan gagal selama tujuh hari lalu hilang bersama isi webhook lainnya.
- Bila handler melempar galat, menyembunyikan pernyataan yang gagal, atau memakan lebih dari dua detik, seluruh webhook dibatalkan dan Meta mengulangnya sampai tujuh hari. Cari `whatsapp.meta_webhook.handler_failed` di log: ia menyebut handlernya, tidak pernah isinya. Sampai handler diperbaiki, status dan jendela balas tenant itu di webhook yang sama ikut menunggu.
- Tenant yang menonaktifkan modul itu tidak memberinya apa pun, dan pesan-pesan itu tidak dikirim lagi kemudian. `handlersSkipped` di `whatsapp.meta_webhook.accepted` menghitungnya.

`bun run extension-points:check` memeriksa deklarasinya.

### Berkas yang dikirim seseorang (Issue #2359)

Penangan menerima id berkas, bukan berkasnya. Modul yang menginginkan berkasnya mendeklarasikan penerima dan memintanya satu per satu (ADR-0133 dan ADR-0150, adendum 27 Desember 2026):

```ts
// module.ts of the module that wants the file
dependencies: ["whatsapp_delivery"],
whatsappMediaReceivers: [
  {
    key: "helpdesk.files",
    description: "Stores files customers send to the helpdesk.",
    receive: storeCustomerFile // (input) => Promise<void>
  }
]

// in its own job, or when a member of staff opens the message
await whatsapp.requestInboundMedia(tx, {
  tenantId, receiver: "helpdesk.files", reference: attachment.id,
  accountId, mediaId, sha256, // of the inbound message
  sender, sentAt // `sender` and `at` of the inbound message
});
```

Apa yang wajib dan dilarang bagi penerima tertulis pada tipenya, [`whatsapp-media-contract.ts`](../_shared/whatsapp-media-contract.ts). Ringkasnya: simpan byte-nya, lalu catat berkasnya dengan `runInTenant`, dan buang byte-nya bila itu melempar `WhatsappMediaWithdrawnError`; jangan buka apa pun, terima `requestId` yang sama dua kali, pindai malware sendiri, hapus berkasnya ketika orangnya dihapus.

| Jawaban                 | Artinya                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `requested`             | berkasnya datang belakangan                                                                                         |
| `duplicate`             | sudah pernah diminta dengan rujukan ini; `getInboundMediaStatus` menyebut hasilnya                                  |
| `DISABLED`              | `WHATSAPP_ENABLED` atau `WHATSAPP_MEDIA_FETCH_ENABLED` tidak menyala, atau tenant itu mematikan `whatsapp_delivery` |
| `INPUT_INVALID`         | nilai dalam bentuk lain, atau kunci yang tidak dikenal                                                              |
| `RECEIVER_UNKNOWN`      | tidak ada modul yang mendeklarasikannya                                                                             |
| `ACCOUNT_NOT_SUPPORTED` | bukan nomor Meta aktif milik tenant ini                                                                             |
| `EXPIRED`               | lebih dari tujuh hari; Meta sudah menghapusnya                                                                      |
| `RATE_LIMITED`          | sudah 1.000 berkas milik tenant yang menunggu                                                                       |
| `MISCONFIGURED`         | `WHATSAPP_RECIPIENT_HASH_KEYS` tidak ada: penghapusan tidak akan menemukan permintaannya                            |

- **Jangan meminta dari penangan pesan masuk**: ia hanya boleh menulis tabelnya sendiri, dan cara itu akan mengambil semua yang dikirim orang asing.
- **Teruskan `sender` dan `accountId` persis seperti diterima.** Tidak ada yang mengikat berkas itu padanya: dengan pengirim lain, penghapusan melewatkan permintaan itu, atau membatalkan milik orang lain.
- **Periksa bahwa staf itu boleh melihat pesannya sebelum Anda meminta.** Modul ini tidak tahu siapa yang membukanya.
- **Yang disimpan** ada di `sql/1070`: id, hash yang diumumkan, rujukan Anda, dan hash berkunci dari pengirim. Tidak pernah berkasnya, namanya, atau alamatnya.
- **Jawaban `failed` bisa datang setelah berkasnya sudah dicatat** dengan `requestId` yang sama, bila job berhenti tepat setelah pencatatan. Pertahankan berkasnya.
- **Permintaan subjek data yang disetujui bisa menghapus baris milik modul lebih dulu**, dan membatalkan permintaan hanya lewat nomor yang diketahui milik orang itu dan bukan milik orang lain. Karena itu modul mencatat berkasnya dengan satu pembaruan pada barisnya sendiri yang disebut `reference`, dan membuang byte-nya bila pembaruan itu tidak menemukan baris atau gagal karena sebab apa pun. Penghapusnya mengambil kunci berkas yang tersimpan dari baris yang ia kunci. Tinjauan keamanan sebuah penerima memeriksa ini.
- **Modul penerima membersihkan sisanya sendiri.** Bila sebuah run berhenti di antara menyimpan byte dan mencatat berkasnya, tertinggal byte tanpa catatan. Modul ini tidak tahu letaknya: job modul itu sendiri yang menghapus sisa yang lebih tua dari satu hari.
- **Jalankan `bun run db:migrate` (`sql/1070`) sebelum aplikasi web dan job versi baru.** Tanpa tabelnya pesan tetap terkirim, tetapi penghapusan penerima gagal, begitu juga seluruh purge antrean sebuah tenant, termasuk pesan lama: keduanya tidak boleh melewati sebuah tabel diam-diam.

`bun run whatsapp:media:fetch` mengambil berkasnya, setiap dua menit, satu per satu, terpisah dari `whatsapp:dispatch` supaya berkas yang lambat tidak pernah menahan pesan:

| Yang terjadi                                                                                                                | Permintaannya                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| berkasnya datang, sama dengan yang diumumkan webhook, dan jenisnya dikenal                                                  | `delivered`; penerima mendapat byte-nya, jenis yang ditemukan di dalamnya, dan hash-nya              |
| `expired`, `too_large`, `account_unavailable`, `type_not_supported`, `hash_mismatch`, `refused`                             | `failed`, dan penerima diberi tahu. `refused`: Meta menyebut alamat yang bukan host berkasnya        |
| Meta tidak menjawab, atau penerima melempar galat atau memakan lebih dari satu menit                                        | lima percobaan, setelah 2, 20, 180, dan 720 menit; lalu `failed` dengan `not_fetched`                |
| nomornya sedang tidak bisa dipakai, Meta menolak tokennya, ring kunci tidak ada, atau saklar modul tenant itu tidak terbaca | semua berkas nomor itu menunggu 15 menit, tanpa menghabiskan percobaan, sampai tujuh hari Meta habis |
| modul penerima tidak ada lagi, atau modul itu atau `whatsapp_delivery` dimatikan untuk tenant itu                           | `cancelled` (`receiver_unavailable`); tidak ada yang diambil                                         |
| orangnya dihapus sementara itu                                                                                              | `cancelled` (`sender_erased`); tidak ada yang diserahkan, atau modul tidak bisa mencatatnya          |

Akhirnya baru ditulis setelah penerima menerima jawabannya, kegagalan juga. Penerima tidak dipanggil untuk permintaan `cancelled`: hanya `getInboundMediaStatus` yang memberi tahu. Legal hold menghentikan purge dan penghapusan baris ini, bukan pengakhirannya, seperti pada antrean pesan. `getInboundMediaStatus` tidak mengatakan mengapa sebuah permintaan menunggu; log mengatakannya (`whatsapp.media.held`, `whatsapp.media.retried`).

Untuk menyalakannya: jadwalkan job-nya, izinkan akses keluar ke `lookaside.fbsbx.com`, setel `WHATSAPP_MEDIA_FETCH_ENABLED=true` untuk proses web dan job, lalu kirim satu berkas dari ponsel Anda sendiri. Halaman Meta menyebut host itu hanya dalam sebuah contoh; bila berubah, setiap berkas berakhir sebagai `refused` dan log menyebut `whatsapp.media.address_refused`. Mematikannya menghentikan permintaan dan job; pesan tidak terpengaruh.

### Belum dikerjakan di sini (langkah manusia dan tindak lanjut)

- **Bukti bisnis adalah langkah manusia dan TIDAK disediakan perubahan ini:** aplikasi Meta, verifikasi bisnis, dan kepemilikan WABA untuk tenant uji (issue tetap terbuka sampai dibuktikan). Setiap id, token, dan secret dalam tes adalah fixture.
- Belum ada layar admin untuk langganan webhook, persetujuan template, atau pembersihan pembatasan (API lengkap; tercantum di `NOT_YET_SCREENED`).
- Tidak ada sinkronisasi dari API template Meta (operator mencatat keadaan awal; webhook menjaganya mutakhir) dan tidak ada penanganan `template_category_update` (template yang dikategorikan ulang mempertahankan kategori tercatat sampai dicatat lagi).
- "STOP" yang masuk **tidak** diubah menjadi opt-out di sini: modul ini sengaja tidak membaca konten masuk. Opt-out tetap berupa penarikan persetujuan eksplisit.
- **Keputusan terbuka (fail-closed sampai diputuskan):** apakah template `FLAGGED` boleh dikirim; saat ini ditolak.

## Bukan bagian fase ini

Webhook masuk untuk pengirim deployment dan untuk StarSender (StarSender tidak punya secara sengaja; nomor Meta milik tenant punya webhook bertanda tangan sejak [Issue #1143](#pengirim-meta-cloud-api-multi-waba-issue-1143)), balasan "stop" (ADR-0133 bagian 10, Q2), pengungkapan nomor mentah untuk admin (Q7), Telegram, dan orkestrasi notifikasi belum dibangun. Pemilihan pengirim per tenant (Q3) **sudah dibangun sejak Issue #1141**: lihat [Perutean pengirim](#perutean-pengirim-issue-1141). Adapter kompatibilitas commerce dan cutover per tenant (ADR-0133 bagian 6, fase 2 sampai 4) adalah pull request terpisah yang lebih belakangan.

## Runtime Bun WhatsApp / status UI terencana

`bun run whatsapp:dispatch` sudah mengirim melalui API provider dari antrean Bun tunggal. Perutean Meta multi-pengirim ([#1141](https://github.com/ahliweb/awcms/issues/1141)) memakainya, dan pekerjaan StarSender serta webhook [#1142–#1143](https://github.com/ahliweb/awcms/issues/1142) wajib memakainya juga, tanpa worker Node.js/Socket.IO. SSE/WS Bun nanti hanya menampilkan status; diterima provider bukan delivered. [Standar runtime](../../../docs/awcms/bun-delivery-realtime-runtime.id.md).

## Progres pengirim real-time (Issue #1171, ADR-0154)

Progres pengiriman satu pengirim, secara langsung, sebagai Server-Sent Events dari proses Bun yang sudah ada: `GET /api/v1/whatsapp/senders/{id}/progress/stream`, dengan snapshot REST dan fallback polling `GET /api/v1/whatsapp/senders/{id}/progress`, di bawah permission yang dapat diberikan terpisah `whatsapp_delivery.progress.read` (`sql/360`, yang juga menambah indeks keyset `(tenant_id, sender_account_id, updated_at, id)`). Implementasi: `application/whatsapp-sender-progress.ts` (topik) di atas `_shared/progress-sse-route.ts` (factory).

- **Proyeksi, bukan jalur kirim.** Frame dibaca dari `awcms_whatsapp_messages`; tidak ada yang di stream mengantrekan, mengirim, atau mengubah status (ADR-0148 I10). "Terkirim" berarti provider menerima pesan, sama seperti di bagian lain modul ini.
- **Visibilitas sama dengan `GET /senders`.** Pengirim harus akun `channel_accounts` yang boleh dilihat pemanggil (penugasan, business scope); akun tak dikenal, milik tenant lain, dan tersembunyi adalah satu `404`. Diputuskan ulang setiap tick 5 dtk bersama permission: peran, penugasan, atau brand yang dicabut saat stream berjalan mengakhiri stream dengan `authorization-revoked` dan baris audit `realtime_stream.revoked`.
- **Baris, bukan hanya akun (audit keamanan M-1).** Pengirim seluruh tenant membawa pesan setiap brand. Pemanggil yang terkurung business scope hanya melihat lewatnya pesan yang business scope-nya SENDIRI ia pegang (diputuskan per tick lewat chokepoint, termasuk turunan): jumlah, daftar perubahan, daftar terbaru, dan cursor sekaligus, di snapshot maupun stream. Pesan tanpa scope tidak terlihat oleh pemanggil terkurung; cursor yang menunjuk baris yang tak boleh ia lihat mendapat `snapshot-required`. Pemanggil tak terkurung melihat semua baris.
- **Biaya terbatas (audit M-2).** Jumlah mencakup pesan yang DIBUAT dalam 7 hari terakhir (`countWindowDays`), dilayani `awcms_whatsapp_messages_sender_window_idx`; setiap pembacaan satu statement (`tests/integration/whatsapp-sender-progress-query-budget.integration.test.ts`). Tick berjalan di work class kecilnya sendiri `realtime_stream`, dan slot koneksi diambil sebelum query topik apa pun, sehingga `429` hanya membayar satu rantai guard.
- **Teredaksi.** Jumlah per status, dan per pesan yang berubah hanya id, status, dan waktunya. Tidak pernah nomor (mentah, masked, atau hash), isi, variabel, template, respons provider, atau teks error.
- **Cursor.** `wsp1.<akun>.<updated_at µs>.<id pesan>`, dihitung PostgreSQL; `Last-Event-ID` melanjutkan; cursor asing, salah bentuk, atau sudah dipurge, atau lebih dari 50 perubahan sekaligus, menghasilkan `snapshot-required`.
- **Layar.** Panel progres di `/admin/channel-accounts/{id}` merender jumlah di server, punya tombol muat ulang manual, melakukan polling saat stream tak tersedia, menyatakan koneksi sebagai teks, dan mengumumkan secara sopan dengan laju terbatas.
- **Keputusan terbuka (fail-closed untuk sekarang):** pengirim deployment (`sender_account_id` NULL) tidak punya stream: ia tidak punya id akun untuk diputuskan visibilitasnya. **Catatan deploy:** `sql/360` membangun dua indeks tanpa `CONCURRENTLY` (runner membungkus tiap migrasi dalam transaksi), yang menahan tulisan ke `awcms_whatsapp_messages` sampai selesai; jalankan di jendela sepi untuk antrean besar. **Ditutup oleh #1265:** `POST /whatsapp/messages/{id}/cancel` dan `GET /whatsapp/diagnostics` (serta `/admin/whatsapp`) mengurung BARIS pesan menurut business scope-nya sendiri; pesan brand lain atau yang tanpa scope menghasilkan `409` yang sama dengan id tak dikenal, dan diagnostics menyembunyikan baris tanpa scope serta mengosongkan (`null`) total suppression/consent tenant-wide bagi pemanggil yang terkurung. Operasional: [stream progres real-time](../../../docs/awcms/realtime-progress-streams.id.md).
