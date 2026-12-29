🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](email-recipient-hash-rotation-runbook.md)

<!-- i18n-source-hash: sha256:800d56b4008e4ae4c260a7f2731049ba0d858e10508e93064745571967e044d6 -->

# Cincin hash penerima surel: runbook rotasi

> **Status (Issue #1829, tindak lanjut #1828, ADR-0179 irisan 2b):** prosedur operator untuk merotasi `EMAIL_RECIPIENT_HASH_KEYS` (dan untuk deploy satu kali yang memperkenalkan cincin) pada deployment yang menggulirkan proses satu per satu. Dokumen ini menggambarkan perilaku yang ada di kode; tidak menambah pengaturan.

## 1. Mengapa urutan penting

`awcms_email_messages.to_address_hash`, `awcms_email_suppression_list.recipient_hash` dan `awcms_email_provider_events.recipient_hash` berisi `keyId:hex` di bawah cincin. Dispatcher (`email:dispatch`) **tidak** memegang cincin dan memutuskan "apakah pesan antrean ini boleh keluar" lewat **kesetaraan** antara hash yang dibawa pesan dan hash yang dibawa suppression. Kesetaraan hanya membuktikan "alamat sama" selama sebuah alamat punya satu bentuk. Dua hal menjaganya selama rotasi:

- setiap proses yang **menulis** (aplikasi web dan tujuh job yang mengantre surel: `crm-follow-up:dispatch`, `omnichannel-inbox:sla`, `channel-accounts:authorization-notice`, `domain-events:dispatch-email`, `data-lifecycle:erasure-notices:queue`, `data-lifecycle:account-erasure-notices:queue`, `data-lifecycle:retained-profile-anonymization:run`) harus **membaca** setiap kunci cincin, agar pencariannya, penjaga cancel-on-suppress, dan pemeriksaan enqueue melihat setiap bentuk;
- sebuah proses tidak boleh menjadi satu-satunya yang memegang kunci yang ditulis proses lain.

Kunci yang belum dipegang suatu proses membuatnya buta pada baris yang ditulis di bawahnya. Penjaga cancel milik proses yang menambah suppression lalu melewatkan surel antrean di bentuk yang tak dikenal, dan kesetaraan dispatcher akan mengirimnya.

Bukan bagian cincin dan tidak terpengaruh: `email:dispatch` (tidak pernah diberi), `domain-events:dispatch` (dispatcher untuk setiap konsumer yang tidak mengantrekan surel; sejak Issue #1869 konsumer yang mengantrekan berjalan di `domain-events:dispatch-email`, satu-satunya dispatcher yang memegang cincin), hash request idempotency (HMAC di bawah `IDEMPOTENCY_HMAC_SECRET`).

## 2. Merotasi ke kunci baru (`k1` aktif, tambah `k2`)

Jalankan berurutan. Setiap fase **tuntas** (semua proses, web dan job, sudah di nilai baru) sebelum fase berikutnya.

1. **Preflight.** `bun run config:validate` atas nilai baru (32 byte acak, base64 kanonik, tidak berbagi kunci dengan rahasia lain; `openssl rand -base64 32`). `bun run security:readiness` menampilkan "Email recipient hashes are all under a key id in the ring" sebagai PASS. Cadangkan kunci baru bersama cincin lain.
2. **Kosongkan antrean.** Jeda yang mengantre (pengumuman, ketiga job di atas), jalankan `email:dispatch` sampai kedalaman pending `email` `0` (`queue_pending_count{queue="email"}`, atau `email:dispatch` mencetak `pending=0`), termasuk `retry_wait` dan baris `sending` yang lease-nya lewat. Ini menutup satu jendela yang tak dapat ditutup kode: surel antrean di bentuk lama yang tak terlihat proses baru.
3. **Fase A: `k1` aktif, `k2` dibaca.** Setel `EMAIL_RECIPIENT_HASH_KEYS=k1:<K1>,k2:<K2>` di **setiap** lingkungan pembawa cincin: lingkungan web dan `ops/awcms-jobs.env-global` / `ops/awcms-jobs.env-scoped` untuk tiga job pengantre. Restart atau gulirkan replika web dan biarkan setiap job mengambil berkasnya (satu run job memulai prosesnya sendiri, jadi run berikutnya cukup). Pastikan tak ada proses yang masih memakai nilai lama (daftar replika, log run job). Belum ada yang ditulis di bawah `k2`; fase ini hanya mengajari setiap proses membacanya.
4. **Fase B: balik.** Setel `EMAIL_RECIPIENT_HASH_KEYS=k2:<K2>,k1:<K1>` di mana-mana, dengan cara sama. Baris baru memakai `k2`; setiap pencarian tetap cocok dengan `k1`. Armada campuran saat penggulirannya aman karena setiap proses sudah membaca keduanya.
5. **Lanjutkan** pengantre yang dijeda.
6. **Pensiunkan `k1`** hanya bila `security:readiness` menunjukkan **tak ada baris di `k1`** di basis data maupun cadangan yang disimpan (ADR-0137 bagian 2). Suppression tak punya nilai mentah untuk di-key ulang: ia pindah ke `k2` hanya saat operator menambah ulang alamat atau event provider untuknya dikonfirmasi (upgrade saat disentuh), sehingga `k1` mungkin harus tetap selama daftar suppression punya baris di dalamnya. Hal yang sama berlaku untuk alamat newsletter yang ditahan lalu dihapus (`awcms_newsletter_subscribers.email_hash`, Issue #2449): tak ada yang bisa meng-key ulangnya. Membuang kunci yang masih dipakai baris membuat suppression itu berhenti menekan; cek readiness GAGAL pada kasus itu.

**Rollback** di fase mana pun dengan memulihkan nilai sebelumnya dalam urutan yang sama (di mana-mana, web dan job). Baris yang ditulis di bawah `k2` membutuhkan `k2` tetap di cincin sampai ia hilang; buang hanya setelah cek readiness yang sama menyatakan tak ada baris di sana.

## 3. Deploy yang memperkenalkan hash berkunci (sekali)

Rilis **sebelum** ADR-0179 irisan 2b menulis suppression dalam bentuk `sha256` tak berkunci. Proses baru membacanya (dual-read) tetapi kesetaraan dispatcher baru tak melihat suppression bentuk lama terhadap pesan bentuk baru. Saat deploy bergulir:

1. Kosongkan antrean persis seperti langkah 2 di atas.
2. Deploy rilis **dan** cincin dalam satu langkah, atau gulirkan rilis lama sampai habis sebelum enqueue dilanjutkan. Jangan biarkan proses web lama dan baru menerima tulis bersamaan.

`config:validate` gagal di produksi saat `EMAIL_ENABLED=true` tanpa cincin; tiga job pengantre keluar non-nol sebelum memproses apa pun bila cincin tak dapat dipakai.

## 4. Yang masih dijaga kode, dan batasnya

- **Cancel-on-suppress** menandai surel antrean alamat itu `suppressed` di setiap bentuk yang diketahui proses penulis. Mengonfirmasi event provider yang pesannya sudah dipurge menurunkan bentuk dari hash event hanya bila dikunci di bawah kunci **aktif**; sejak #1829 ia juga memindai surel antrean tenant (paling banyak 5000 baris) dan menambah setiap bentuk lama yang dibawa alamat antrean. Antrean lebih panjang dari itu ditolak sebagai `409 ADDRESS_UNAVAILABLE` (operator menambah alamat manual, `POST /email/suppressions`, yang melihat setiap bentuk).
- **Dedupe event provider.** Klik atau unsubscribe yang dilaporkan dua kali dalam satu hari UTC melintasi rotasi adalah satu baris: intake memeriksa setiap bentuk hash penerima sebelum menyisipkan.
- **Daftar penerima uji** ditulis ulang di bawah kunci aktif saat bentuk non-aktif disentuh; tabelnya kecil dan baris ditambah atau dihapus administrator.

## 5. Residu yang diterima

Hash request idempotency `POST /email/test-recipients` dan test send membawa **alamat ternormalisasi** di dalam HMAC di bawah `IDEMPOTENCY_HMAC_SECRET`. Rahasia itu dipegang setiap job (`ops/awcms-jobs.env-global`), jadi pemegang salinan basis data **dan** env job dapat menguji kamus alamat terhadap `request_hash` selama retensi baris idempotency (keanggotaan biner saja, tanpa pemulihan tanpa kandidat). Alternatifnya, mengikat request ke hash turunan cincin, berubah di setiap rotasi dan mengubah replay kunci lama menjadi 409 (audit F-4 #1775). **Diterima pemilik pada 2026-12-09 (Issue #1829)** sebagai risiko tercatat: keterpaparannya hanya keanggotaan biner, dan hanya selama baris idempotency dipertahankan; tanpa perubahan kode. Daftar izin penerima uji sendiri hilang setelah 180 hari (`sql/735`), sehingga barisnya pun tak melampaui jendela itu.

## 6. Deploy yang memecah dispatcher domain-event (sekali, Issue #1869)

`domain-events:dispatch` tidak lagi memegang cincin; konsumer yang mengantrekan surel (saat ini `hr_workforce.attendance_correction_settler`) berjalan di `domain-events:dispatch-email`. Deploy dengan urutan ini dan jangan lewati pemeriksaannya, karena job yang tak pernah dijadwalkan tidak memberi galat sendiri:

1. Deploy rilisnya.
2. Jadwalkan `domain-events:dispatch-email` dengan irama sama seperti `domain-events:dispatch` (`ops/awcms-jobs.crontab`, atau `deploy/cron/awcms.crontab` dengan `AWCMS_RUN_EMAIL_RING` dan `/etc/awcms/email-ring.env`). Ganti salinan host `ops/awcms-jobs.env-scoped` dan `ops/run-job.sh` (pemeriksaan drift image membandingkannya).
3. Keluarkan cincin dari lingkungan `domain-events:dispatch` (biasanya `worker.env` bersama). Bila tertinggal, job tetap jalan dan mencatat `domain_events.dispatch.ring_in_environment` sekali per run, tanpa nilainya; job tak dapat memakainya (ia memasang source yang melempar galat).
4. **Verifikasi** semuanya, bukan hanya yang pertama:
   - `domain-events:dispatch --dry-run` dan `domain-events:dispatch-email --dry-run` sama-sama keluar 0;
   - job baru muncul di log penjadwal dengan baris `domain-events:dispatch-email complete` yang baru (baris yang hilang adalah kegagalannya: tak ada yang lain melaporkannya);
   - gauge `domain_event_delivery_oldest_pending_seconds{consumerName="hr_workforce.attendance_correction_settler"}` terbit dan turun ke `0` setelah run; ia juga diterbitkan oleh `domain-events:dispatch`, jadi nilai yang menetap berarti job email tidak berjalan, bukan gauge-nya hilang;
   - tidak ada baris `domain_events.dispatch.ring_in_environment` di log `domain-events:dispatch`.
5. Sebelum langkah 2 selesai, delivery konsumer bertanda tetap pending (penyelesaian koreksi absensi menunggu); tidak ada yang hilang. Konsumer yang menjangkau cincin tanpa dideklarasikan `requiresEmailRing` gagal dengan `RingForbiddenInRingFreeJob`, di-retry dan berakhir di `dead_letter` yang terlihat di konsol: perbaiki descriptor-nya, lalu replay.
