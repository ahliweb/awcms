🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0177-omes-worker-request-signature-format-is-reconciled-with-the-control-center-envelope.md)

<!-- i18n-source-hash: sha256:87972590feb3de73a549bb65b27da4247bab103b8894946fa505370c2b5614d5 -->

# ADR-0177 — Format tanda tangan request worker OMES direkonsiliasi dengan envelope Control Center

- **Status:** Diterima (Accepted)
- **Tanggal:** 2026-12-01 (diusulkan dan diterima pada hari yang sama)
- **Pengambil keputusan:** ahliweb (pemilik). Diputuskan pemilik pada 2026-12-01 lewat dialog pilihan: **opsi C**. Tanggal sunset `v1`: terbuka, ditetapkan pada irisan implementasi (belum diputuskan pemilik).
- **Tinjauan keamanan:** audit keamanan independen atas verifier hari ini menyatakan tidak dapat dieksploitasi (PASS). Pengerasan yang tidak dapat dieksploitasi dilacak di [#1657](https://github.com/ahliweb/awcms/issues/1657).
- **Terkait:** Issue [#1630](https://github.com/ahliweb/awcms/issues/1630) (ADR ini, dipecah dari [#1185](https://github.com/ahliweb/awcms/issues/1185), dicatat di [#1308](https://github.com/ahliweb/awcms/issues/1308)); [ADR-0122](0122-omes-control-center-domain-module-admission.id.md) (penerimaan modul dan identitas worker yang diamandemen ADR ini); [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.id.md) tidak disentuh (chokepoint `verifyWorkerEnvelope` tetap); `src/modules/omes-control/domain/worker-identity.ts` (`buildCanonicalEnvelope`), `src/modules/omes-control/application/worker-envelope-guard.ts`; sisi produsen: `ahliweb/omes` `lib/omes/py/jobs/worker_signing.py` dan `contracts/README.md` ("Request signature headers"), catatan perubahan `changes/362-worker-request-signing.md`.

## Konteks

Enam rute worker tanpa sesi (`poll`, `result`, `heartbeat`, `ai-privacy-posture`, `hermes-orchestration-tree`, `hermes-orchestration-event`) mengautentikasi pemanggil dengan tanda tangan Ed25519. Konsumen (repositori ini) dan produsen (pull worker OMES pada `main`-nya, protokol `request_signing: "ed25519-v1"`) dibangun terpisah dan **tidak interoperabel**. Worker dari produsen itu akan ditolak. Karena itu `DECLARED_WORKER_RANGE.maxExclusive` tidak dinaikkan, dan bukti worker `v0.6.0` tidak boleh dibaca sebagai kemampuan enroll (README modul, "Open decisions").

Kedua bentuk, dibandingkan per field (kolom produsen dibaca dari sumber dan README kontrak produsen, bukan dari repositori ini; konfirmasi terhadap commit produsen yang dipin saat penerimaan):

| Aspek                                | Konsumen hari ini (`buildCanonicalEnvelope`)                                                                                                                                                                                                            | Produsen (`OMES-WORKER-SIG-V1`)                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baris yang ditandatangani, berurutan | method, path, id tenant, id server, id worker, timestamp, nonce, hash body (8)                                                                                                                                                                          | tag versi `OMES-WORKER-SIG-V1`, method, path, hash body, nonce, timestamp (6)                                                                                  |
| Pemisah / akhiran                    | `\n`, tanpa newline akhir                                                                                                                                                                                                                               | `\n`, tanpa newline akhir                                                                                                                                      |
| Pemisahan domain                     | tidak ada (tanpa baris versi)                                                                                                                                                                                                                           | baris versi di awal                                                                                                                                            |
| Method                               | di-huruf-besar-kan oleh builder                                                                                                                                                                                                                         | huruf besar; penanda tangan menolak line break pada method, path, nonce, timestamp                                                                             |
| Path                                 | konstanta per rute (`PATH` di tiap berkas rute), mis. `/api/v1/omes/worker/poll`; URL request dan query-nya tidak pernah dibaca maupun ditandatangani                                                                                                   | hanya path URL, tanpa skema, host, atau query; contoh kontrak `/api/v1/worker/poll` (prefiks berbeda)                                                          |
| Hash body                            | SHA-256 hex huruf kecil dari encoding UTF-8 **string** body yang dibaca rute                                                                                                                                                                            | SHA-256 hex huruf kecil dari byte request persis seperti dikirim                                                                                               |
| Tenant / server / worker             | ditandatangani eksplisit                                                                                                                                                                                                                                | tidak eksplisit; hanya ada di dalam body (lihat Analisis)                                                                                                      |
| Timestamp                            | string apa pun yang diterima `Date.parse`, dalam 300 dtk; sumber per rute pada daftar di bawah                                                                                                                                                          | ketat `YYYY-MM-DDTHH:MM:SSZ`; batas verifier terdokumentasi 300 dtk                                                                                            |
| Nonce                                | `^[A-Za-z0-9_.:-]{16,128}$`, sumber per rute pada daftar di bawah; disimpan 900 dtk, dikunci pada (tenant, worker): unique index `(tenant_id, worker_id, nonce)`, `sql/159` (setara dengan (tenant, server, worker) karena `worker_id` unik per tenant) | pola sama, header (sama dengan nonce body pada `poll`); simpan setidaknya selama jendela skew                                                                  |
| Algoritme                            | Ed25519                                                                                                                                                                                                                                                 | Ed25519                                                                                                                                                        |
| Encoding tanda tangan                | base64 dari tanda tangan mentah                                                                                                                                                                                                                         | base64 dari tanda tangan mentah 64 byte                                                                                                                        |
| Header tanda tangan                  | `X-Omes-Worker-Signature`                                                                                                                                                                                                                               | `X-OMES-Signature`                                                                                                                                             |
| Header lain                          | `X-Omes-Nonce`, `X-Omes-Timestamp`, `X-Omes-Contract-Version`                                                                                                                                                                                           | `X-OMES-Worker-Id`, `X-OMES-Timestamp`, `X-OMES-Nonce`                                                                                                         |
| Kunci publik tersimpan / saat enroll | PEM SPKI (`-----BEGIN PUBLIC KEY-----`), lainnya ditolak                                                                                                                                                                                                | base64 dari 32 byte mentah, dengan `public_key_algorithm: "ed25519"` dan `challenge_signature` atas `OMES-WORKER-ENROLL-V1` (challenge, tenant, server, kunci) |

Salah satu perbedaan itu saja sudah membuat setiap request gagal verifikasi: byte yang ditandatangani berbeda, header tempat tanda tangan dibaca berbeda, dan encoding kunci berbeda.

Sumber timestamp dan nonce per rute (timestamp / nonce): `poll` body / body; `result` header / header; `heartbeat` body / header; `ai-privacy-posture`, `hermes-orchestration-tree`, dan `hermes-orchestration-event` body / header, dengan nonce jatuh ke body bila header tidak ada. Sumber mana pun yang dipakai, nilainya masuk baris 6 dan 7 string kanonik sehingga tercakup tanda tangan.

Bentuk hari ini dipatok oleh `tests/omes-control-worker-envelope-canonical-form.test.ts` (string emas, tanda tangan Ed25519 emas, urutan field, nama header, jendela, dan bentuk nonce). Tes itu mematok bentuk yang berlaku, bukan yang dipilih; ia harus ditulis ulang dalam PR yang sama dengan implementasi opsi yang diterima.

## Analisis

**Apa yang sebenarnya diberikan ikatan eksplisit konsumen.** README modul menyatakan bahwa mengadopsi skema produsen "tidak mengikat tenant/server/worker". Itu benar untuk baris yang ditandatangani, tetapi tidak untuk byte yang ditandatangani: produsen menandatangani SHA-256 seluruh body, dan setiap skema request worker yang dipin (`worker-poll`, `worker-result`, `worker-heartbeat`, dan request proyeksi) **mewajibkan** `tenant_id`, `server_id`, dan `worker_id` di body dengan `additionalProperties: false`. Rute mengambil ketiga identitas dari body itu (`parsed.tenant_id` dan seterusnya) dan mencari kunci terdaftar dengannya. Jadi tanda tangan sudah mengikat identitas yang dipakai verifier, asalkan verifier (a) hanya memakai identitas dari body, (b) menghash byte yang persis diterima, dan (c) menolak request yang `X-OMES-Worker-Id`-nya berbeda dari `worker_id` body. Yang benar-benar lebih lemah hanyalah pertahanan berlapis: ikatan menjadi invarian skema, bukan string yang ditandatangani, sehingga skema request mendatang yang membuang atau menjadikan salah satu identitas opsional akan menghilangkannya tanpa suara. Baris eksplisit konsumen menghapus ketergantungan itu.

**Cacat konsumen lain yang terungkap oleh perbandingan, terlepas dari pilihan** (diperbaiki di bawah opsi mana pun yang diterima, bukan oleh ADR ini):

1. Konsumen menghash **string** body yang sudah didekode, bukan byte yang diterima. Ini tidak dapat dieksploitasi: hash, validasi skema, dan parsing semuanya membaca string ter-decode yang sama, sehingga tidak ada pembacaan kedua yang bisa menyimpang. Tetap direkomendasikan, konsisten dengan aturan HMAC #1143 (L-5): baca byte berbatas (`readCappedBytes`), decode dengan `TextDecoder({ fatal: true, ignoreBOM: true })`, dan hash byte-nya.
2. Timestamp dan nonce dibaca dari body pada sebagian rute dan dari header pada rute lain (daftar di atas), sehingga envelope dirakit dari tempat berbeda menurut rute. Tidak dapat dieksploitasi karena kedua sumber tertandatangani, tetapi satu aturan per field lebih mudah diaudit.
3. Prefiks path berbeda antara kontrak produsen (`/api/v1/worker/...`) dan rute (`/api/v1/omes/worker/...`); yang ditandatangani harus path yang benar-benar dilihat verifier di belakang reverse proxy, yang butuh satu aturan terdokumentasi.
4. Konsumen tidak punya baris versi, sehingga string yang ditandatangani tidak terpisah domainnya dari pemakaian Ed25519 lain dengan kunci yang sama (bukti enrollment produsen dipisahkan oleh `OMES-WORKER-ENROLL-V1`).

## Opsi

### A. Konsumen mengadopsi skema produsen (`OMES-WORKER-SIG-V1`)

Verifier membangun ulang enam baris produsen, membaca `X-OMES-Signature`, `X-OMES-Worker-Id`, `X-OMES-Timestamp`, `X-OMES-Nonce`, menerima kunci base64 mentah (`enroll` juga memverifikasi `challenge_signature` atas `OMES-WORKER-ENROLL-V1`), dan menyimpan kunci dalam bentuk yang bisa dipakai keduanya.

- Keamanan: mendapat baris versi (pemisahan domain) dan hashing byte persis. Kehilangan baris tenant/server/worker eksplisit, digantikan argumen hash body di atas ditambah tiga kompensasi wajib (header worker-id sama dengan `worker_id` body; identitas hanya dari body; tes drift skema yang gagal bila skema request worker berhenti mewajibkan ketiga identitas). Format timestamp ketat adalah pengetatan.
- Kompatibilitas: produsen yang ada berfungsi setelah kontrak enrollment yang di-vendor di-sync ulang. Setiap kunci worker yang sudah terdaftar (PEM) tetap berfungsi hanya bila verifier menerima kedua encoding kunci. Perlu re-vendor `contracts:omes:sync`; bentuk `worker-enrollment.request` berubah.
- Biaya: sedang, seluruhnya di sisi ini; tanpa rilis produsen.

### B. Produsen mengadopsi envelope konsumen

Worker menandatangani delapan baris, mengirim `X-Omes-Worker-Signature` / `X-Omes-Nonce` / `X-Omes-Timestamp`, dan enroll dengan kunci PEM.

- Keamanan: mempertahankan ikatan eksplisit dan tes hari ini; membawa cacat konsumen pada "Analisis" kecuali ikut diperbaiki, dan tetap tanpa baris versi.
- Kompatibilitas: memutus protokol produsen yang sudah dirilis `ed25519-v1`; kontrak, fixture, manifes kompatibilitas, dan desain `challenge_signature` berubah semua; worker yang sudah dibangun harus dibangun ulang.
- Biaya: rendah di sini, tinggi di produsen, dan keputusan tingkat pemilik atas produsen yang sudah merilis formatnya.

### C. Skema berversi yang dipatok per enrollment, dengan batas akhir

Identitas skema ditetapkan saat enrollment, bukan per request: catatan enrollment menyimpan `signature_scheme`, diisi saat worker enroll dan tidak pernah diubah oleh request. Dua nilai: `omes-worker-sig-v1` (bentuk produsen, opsi A beserta kompensasinya) dan `omes-worker-sig-v2` yang baru, yaitu kerangka produsen ditambah baris eksplisit `tenant_id`, `server_id`, `worker_id` (satu baris versi, lalu method, path, tenant, server, worker, hash body, nonce, timestamp). Verifier memilih skema dari enrollment tersimpan, sehingga penyerang tidak bisa memilih yang lebih lemah dengan mengedit header. `v1` diterima hanya sampai batas akhir yang ditetapkan, setelah itu enrollment worker `v1` baru ditolak dan yang ada di-enroll ulang.

- Keamanan: tidak ada downgrade oleh request; skema target punya baris versi dan ikatan eksplisit; `v1` membawa kompensasi A selama ia hidup. Biayanya dua jalur verifikasi selama jendela dan satu field baru pada catatan enrollment (migrasi, RLS, dan pembaruan deskriptor data-lifecycle).
- Kompatibilitas: produsen yang sudah dirilis langsung berfungsi (sebagai `v1`); produsen pindah ke `v2` sesuai jadwalnya sendiri; tanpa flag day.
- Biaya: tertinggi di sisi ini, dibagi dengan produsen.

## Keputusan

Pemilik memilih **opsi C** (alasan di bawah adalah rekomendasi yang diajukan kepada pemilik).

**Opsi C**, dengan batasan: skema dipatok di catatan enrollment dan tidak pernah dinegosiasikan per request; `v1` diterima dengan ketiga kompensasi A dan batas akhir yang dipilih pemilik; `v2` adalah kerangka produsen ditambah baris identitas eksplisit; verifier menghash byte yang diterima; satu aturan terdokumentasi menetapkan path mana yang ditandatangani. Bila pemilik memilih perubahan terkecil dan menerima ikatan hash body setelah tinjauan keamanan, **Opsi A** saja adalah cadangan yang dapat dipertanggungjawabkan. Opsi B tidak direkomendasikan: ia memutus protokol produsen yang sudah dirilis demi sifat yang bisa dijaga A dan C dengan tes drift skema atau baris eksplisit.

## Migrasi dan jendela kompatibilitas (berlaku untuk opsi C)

1. Tidak ada yang berubah saat runtime sampai irisan implementasi mendarat; ADR ini mengesahkannya dan tidak mengimplementasikan apa pun. `DECLARED_WORKER_RANGE.maxExclusive` tidak dinaikkan.
2. Irisan implementasi (belum dijadwalkan): implementasikan perubahan verifier, tes drift skema, kontrak enrollment yang di-vendor ulang, dan tes pin yang ditulis ulang dalam satu irisan yang ditinjau; irisan itu butuh tinjauan keamanan tambahan yang diwajibkan untuk modul `auth`/`access`/`sync`.
3. Jendela (opsi A dan C): bentuk konsumen lama tetap memverifikasi worker yang sudah terdaftar paling lama selama masa batas akhir yang ditetapkan pemilik; tidak pernah diterima untuk worker yang baru terdaftar setelah skema baru dirilis. Tidak diketahui ada worker produksi buatan `main` produsen yang terdaftar; pemilik mengonfirmasi sebelum batas akhir ditetapkan.
4. Setelah jendela: hapus bentuk lama, penerimaan dua encoding kunci, dan literal pin yang digantikan; perbarui keputusan terbuka di README modul dan naikkan `DECLARED_WORKER_RANGE` dalam perubahan yang sama.

## Konsekuensi

- Menerima ADR ini tidak mengubah perilaku dengan sendirinya; ia mengesahkan irisan implementasi. Tanggal sunset `v1` terbuka dan ditetapkan pada irisan itu.
- Tes pin membuat setiap perubahan tak sengaja pada bentuk wire gagal di CI sebelum sampai ke worker.
- Masih terbuka: tanggal sunset `v1`; konfirmasi tidak ada worker buatan produsen yang terdaftar di produksi; konfirmasi detail produsen terhadap commit produsen yang dipin. Tes pin ditulis ulang pada irisan implementasi, bukan sebelumnya.
- Tindak lanjut untuk opsi A dan C: (1) bukti kepemilikan kunci saat enrollment hari ini hanya menandatangani challenge mentah (`worker-enrollment-exchange.ts`, `verifyEd25519Signature(publicKeyPem, rawChallenge, ...)`); sebaiknya menandatangani (versi, challenge, tenant, server, kunci) seperti `OMES-WORKER-ENROLL-V1` produsen. (2) Header `X-Omes-Contract-Version` tidak ditandatangani; untuk `v2` versi harus diikat di string kanonik atau di catatan enrollment.
