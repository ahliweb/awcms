🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0178-per-message-delivery-status-topics-are-one-per-channel-each-a-projection-of-that-channels-own-outbox.md)

<!-- i18n-source-hash: sha256:c2fa7f155997cd16175cb7fa5476f860b741ff393c75ca94dcec49fb1b1874f5 -->

# ADR-0178 — Topik status pengiriman per pesan adalah satu per kanal, masing-masing proyeksi outbox kanal itu sendiri

- **Status:** Diterima
- **Tanggal:** 2026-12-01
- **Pengambil keputusan:** ahliweb (pemilik, 2026-12-01, dicatat di Issue #1597: satu topik per kanal, mengikuti `whatsapp.sender.progress` yang sudah ada).
- **Mengamandemen:** [ADR-0154](0154-realtime-progress-is-sse-first-on-the-existing-bun-process-reading-durable-state-websocket-not-admitted.id.md) (bagian 1 dan "tugas 3" yang ditundanya: status per pesan lintas kanal). Tidak melonggarkan invarian apa pun dari ADR-0154 atau [ADR-0075](0075-sse-reauthorizes-every-tick.md).
- **Terkait:** Issue [#1597](https://github.com/ahliweb/awcms/issues/1597) (pecahan #1171), [ADR-0074](0074-push-delivery-is-a-second-outbox.md) (outbox push), [ADR-0133](0133-generic-delivery-capability-whatsapp-promotion.md) (satu antrean per kanal).

## Konteks

Hanya jalur sender WhatsApp yang menyiarkan progres per pesan. Email, push dan Telegram masing-masing menyimpan outbox sendiri sebagai sistem pencatat, dan operator tidak punya tampilan langsung atasnya. Issue #1597 menanyakan apakah jawabannya satu topik per kanal atau satu topik generik per modul.

## Keputusan

**Satu topik per kanal**, bernama `<kanal>.<kata benda>.progress`, masing-masing diadmisi dalam perubahannya sendiri dengan menambah entri `REALTIME_TOPICS` bersama proyeksinya, izinnya dan kedua rutenya (aturan yang sudah ditetapkan ADR-0154).

Mengapa bukan topik generik per modul:

- Tiap outbox punya status sendiri, aturan visibilitas sendiri (baris WhatsApp membawa business scope dan sender; baris push tidak membawa keduanya) dan indeks hitung sendiri. Topik generik akan membutuhkan gabungan semuanya, atau penyebut terkecil yang menyembunyikan kebutuhan tiap kanal.
- Izinnya per modul (`<modul>.progress.read`). Topik generik butuh keluarga izin kedua atau membiarkan pemegang izin satu modul membaca antrean modul lain.
- Sebuah topik menamai baris yang diproyeksikannya, sehingga gerbang registry, tes anggaran query per topik (untuk push: `tests/integration/push-delivery-progress-query-budget.integration.test.ts`) dan trigger wake-hint tetap per tabel.

Biayanya satu topik kecil per kanal. Diterima karena masing-masing salinan pola yang sudah punya rangkaian tes, dan irisannya tetap dapat ditinjau.

## Diadmisi oleh ADR ini

- **`push.delivery.progress`** (`push_delivery.progress.read`), atas `awcms_push_messages`. Satu resource per tenant, tanpa id di path (seperti `inbox.status.progress`), karena antrean push milik tenant dan `push_delivery.diagnostics.read` sudah menampilkan seluruh barisnya; pesan push tidak punya business scope, jadi tidak ada filter baris. Rute: `GET /api/v1/push/progress` dan `GET /api/v1/push/progress/stream`. Hitungan per status dalam jendela tujuh hari, masing-masing dibatasi (1000; sama dengan batas berarti "setidaknya") agar fan-out tidak membuat satu tick mahal; per pesan yang berubah hanya id, status dan waktunya. Tidak pernah subscription, endpoint atau token (mentah, tersamar atau hash), penerima, judul, isi, target path, data, nama atau id provider, maupun teks galat. Trigger wake-hint hanya menyala pada INSERT dan perubahan STATUS, tidak pernah pada pembaruan lease atau pembukuan (`sql/495`).

## Belum diadmisi

`email` dan `telegram` menyusul masing-masing dalam perubahannya sendiri, dengan amandemen ADR sendiri hanya bila aturan visibilitasnya berbeda dari di atas.

## Konsekuensi

- `REALTIME_TOPICS` bertambah satu entri per kanal; `tests/realtime-topics-registry.test.ts` memeriksa izin, seed, rute dan OpenAPI tiap entri.
- `GET /api/v1/push/stream` yang sudah ada (ADR-0075, ringkasan antrean di bawah `diagnostics.read`) tidak berubah; stream baru juga menyebut pesan mana yang berubah dan punya izin sendiri.
- Tenant yang dibuat sebelum `sql/495` perlu `bun run identity-access:permissions:backfill` agar peran `owner`-nya menerima izin baru, seperti setiap seed izin.
