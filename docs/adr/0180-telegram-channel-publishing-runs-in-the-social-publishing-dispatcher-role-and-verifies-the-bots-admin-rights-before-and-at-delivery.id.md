🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0180-telegram-channel-publishing-runs-in-the-social-publishing-dispatcher-role-and-verifies-the-bots-admin-rights-before-and-at-delivery.md)

<!-- i18n-source-hash: sha256:69c3fe2788dd6aa3f1befbcbd789d3f2615b1e87d858bd78b21c021560d53e7c -->

# ADR-0180 — Penerbitan kanal Telegram berjalan di peran dispatcher `social_publishing` dan memverifikasi hak admin bot sebelum kanal bisa dijadwalkan dan lagi saat pengiriman

- **Status:** Diusulkan
- **Tanggal:** 2026-12-02
- **Pengambil keputusan:** ahliweb (pemilik). Pemilik memutuskan pada 2026-12-02 (isu #1157, "Kerjakan, flag OFF") bahwa konektor dibangun sekarang dengan flag-nya MATI, mendahului #1147, dan bahwa audit keamanan wajib sebelum merge. ADR ini mencatat pilihan desain yang tidak dijawab keputusan itu; statusnya **Diusulkan** sampai maintainer menerimanya, dan tidak ada yang dinyalakan olehnya.
- **Menyelesaikan:** titik desain terbuka Issue #1157.
- **Memperluas:** [ADR-0152](0152-customer-telegram-engagement-is-a-separate-admitted-context-telegram-delivery-stays-staff-only.id.md) (E3 dan TG9: hak administrator bot diverifikasi sebelum penjadwalan dan saat pengiriman, dan penerbitan milik `social_publishing`), [ADR-0157](0157-social-publishing-is-an-account-scoped-publication-intent-and-per-account-job-module.id.md) (bagian 3 dan 6: adapter adalah plug-in, kredensial sampai ke dispatcher hanya di bawah peran DB-nya sendiri; syarat bahwa konektor kedua memperluas peran itu di migrasinya sendiri), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md), [ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.id.md).

## Konteks

ADR-0152 mengakui pengiriman ke kanal Telegram oleh bot dan menaruh tindakan menerbitkan di `social_publishing`, dengan separuh sisi-bot ("bolehkah bot ini mengirim ke tujuan ini") sebagai "E3". Teksnya menyebut `telegram_engagement` "menawarkan port sempit ke `social_publishing`". Saat dibangun terlihat tiga fakta:

- Kiriman dikirim dengan token bot, dan dispatcher sosial harus mendekripsinya saat pengiriman apa pun keputusan lainnya. Tidak ada cara mengirim tanpa proses yang memegang token.
- Peran dispatcher `telegram_engagement` (`awcms_telegram_engagement_dispatch`) hanya bisa melihat token bot yang punya endpoint webhook hidup, dan job-nya memiliki percakapan, consent, dan antrean pelanggan. Bot yang hanya menerbitkan tidak punya endpoint.
- Bot API menaruh token di path URL. Dua modul (percakapan dan penerbitan) akan membawa dua pembangun URL itu.

## Keputusan

1. **Verifikasi berjalan di job dispatcher sosial, bukan di `telegram_engagement`.** `social-publishing:dispatch` memverifikasi tiap kanal Telegram `pending` atau `degraded` (`getChat`, `getChatMember`) sebelum pass klaimnya, di luar transaksi apa pun, dan mencatat SATU vonis tertutup lewat fungsi SECURITY DEFINER berbadan tetap (`awcms_social_report_telegram_channel_check`, `sql/570`). Itu satu-satunya job yang memang harus memegang token bot untuk menerbitkan; menambah job pendekripsi kedua memperluas himpunan proses yang bisa membaca token bot tanpa manfaat. Perilaku `telegram_engagement` tidak berubah: peran dispatcher, kebijakan, tabel, dan izinnya tidak disentuh (hanya pembangun URL-nya yang pindah, lihat 5).
2. **Kanal adalah akun anak dari botnya.** `channel_accounts` memodelkan `channel` Telegram dengan `parentKind: "bot"` (ADR-0152 O7, model akun anak yang direkomendasikan). Kanal tidak menyimpan token; ia meminjam token botnya hanya selama bot itu `connected` dan cakupan bisnisnya memuat cakupan kanal, ditegakkan saat enqueue, di setiap klaim, dan saat dekripsi oleh `loadLendingParent` yang sama yang diikuti nomor WhatsApp dan pengirim Mailketing. Bot bukan penerbit: jenisnya membawa `denied: ["publish"]`, sehingga ia tidak bisa menjadi target maupun memegang kapabilitas `publish`.
3. **Peran `awcms_social_dispatch` diperluas, tidak digandakan** (jalur ADR-0157 bagian 6). Kini ia boleh membaca akun `telegram` dan, dari secret kanal, selain token Facebook, hanya `bot_token` yang menjadi kredensial milik bot `connected` yang menjadi induk kanal hidup berstatus `pending`, `connected` atau `degraded` (pemeriksaan hak adalah cara kanal menjadi connected, sehingga tak bisa mensyaratkan connected). Tulisannya tetap dibatasi pada kosakata tertutup (kode galat Telegram, kunci provider, bentuk id pesan, URL kiriman hanya untuk kanal publik dan terikat pada id job itu sendiri, dua aksi audit tentang kanal). Ia tidak menulis baris akun, health, atau kapabilitas secara langsung. Pemilik fungsi baru adalah `awcms_social_credential_report` (sql/426), yang hak kolomnya bertambah persis sebanyak yang disentuh badan fungsi.
4. **Hak diperiksa juga saat pengiriman.** Adapter membaca `getChatMember` sebelum tiap kiriman dan tidak pernah mengirim tanpa administrator yang memegang `can_post_messages === true` (field yang hilang adalah hak yang hilang). Kehilangan hak menggagalkan job `NEEDS_REAUTH`, men-degraded akun lewat fungsi laporan yang sudah ada (diperluas ke kanal Telegram), dan menahan saudaranya. BACA yang gagal dilaporkan sebagai `rate_limited`, bukan `retryable`, karena dispatcher membaca `retryable` setelah permintaan ambigu sebagai hasil tak diketahui, yang akan memarkir kiriman yang tak pernah terkirim.
5. **Satu pembangun dan pengurai URL Bot API untuk kode Telegram sisi pelanggan.** `_shared/telegram-bot-api.ts` memegang satu-satunya templat URL dan pengurai jawaban; `telegram_engagement` dan `social_publishing` memakainya. `telegram_delivery` (hanya staf) tetap memegang salinannya sendiri (ADR-0152 TG1). Tes batas memegang bahwa templat itu ada di tepat satu berkas kode sisi pelanggan.
6. **Telegram tidak punya kunci idempotensi**, sehingga `supportsIdempotencyKey` bernilai `false` dan setiap hasil tak diketahui menjadi `needs_reconciliation` (status per target adalah `published` = terkirim, `failed`, `needs_reconciliation` = tidak pasti).
7. **Flag, mati secara default.** `SOCIAL_PUBLISHING_TELEGRAM_ENABLED` (membutuhkan `SOCIAL_PUBLISHING_ENABLED`). Mati: tanpa adapter, tanpa verifikasi, dan kecuali Facebook menyala tanpa port kredensial yang mendekripsi apa pun.

## Opsi yang dipertimbangkan

| Kriteria            | **A. Verifikasi dan terbitkan di peran dispatcher sosial (dipilih)**         | B. Verifikasi di `telegram_engagement`, terbitkan di social                          | C. Peran dan job kedua untuk penerbitan Telegram              |
| ------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Keamanan            | Satu proses pendekripsi untuk penerbitan; satu peran untuk dipin dan diprobe | Dua proses memegang token bot; peran engagement juga harus melihat bot penerbit saja | Dua himpunan pin, dua login, key ring diberikan ke job ketiga |
| Perawatan           | Satu job, satu urutan antrean, satu kosakata                                 | Port lintas-modul untuk satu panggilan, dua migrasi                                  | Langkah klaim harus menyaring per provider                    |
| Radius dampak       | Dispatcher yang diretas membaca token bot penerbit (dinyatakan)              | Job engagement yang diretas juga membacanya                                          | Lebih kecil per peran, lebih besar total                      |
| Kesesuaian ADR-0152 | Menyimpang dari kata "port sempit"; semua invarian (TG9) terjaga             | Sesuai kata-katanya                                                                  | Netral                                                        |

## Konsekuensi

- **Positif:** kanal baru bisa dipakai setelah Telegram mengonfirmasi hak; hak dibaca lagi di setiap kiriman; peran tidak mendapat tulis langsung; token punya satu pembangun URL dan satu jalur redaksi.
- **Negatif / trade-off:** token bot dari bot yang juga dipakai untuk percakapan bisa dibaca dispatcher sosial selama bot itu mengotorisasi kanal penerbit. Mitigasi yang dikendalikan tenant: bot tersendiri untuk kiriman kanal.
- **Terbuka (tidak diputuskan di sini):** klaim `(provider, external id)` kanal tetap berbasis `registration` (ADR-0170); memindahkannya ke `verification` membutuhkan id kanonik dari `getChat` disimpan lebih dulu. Grup dan setiap perubahan atau penghapusan kiriman adalah lingkup terpisah.
- **Sign-off manusia masih dibutuhkan:** penerimaan ADR ini oleh maintainer, audit keamanan `sql/570`, dan bukti dari bot hidup sebelum flag dinyalakan di mana pun.
