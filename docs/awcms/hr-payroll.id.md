🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](hr-payroll.md)

<!-- i18n-source-hash: sha256:af8ea7d1bc7ff3fec3dc1ef232f1cf9ba71ad2496cf6f81bd8848068b8e9c3ba -->

# HR dan payroll — workforce, komisi, payroll (paket desain)

> **Status:** diterima oleh [ADR-0132](../adr/0132-hr-payroll-module-family-admission.id.md)
> (Issue #916). **Desain, ditambah satu irisan yang sudah mendarat:** _fondasi_
> fase 1 (modul `hr_workforce`, `experimental`, `sql/176`–`sql/177`: employment,
> terms berlaku-efektif, settings, karyawan-melihat-miliknya; Issue #945) dan
> _irisan shift_ (`sql/184`–`sql/185`: template shift, penugasan shift dengan aturan
> tumpang-tindih yang ditegakkan database, dan adapter `StaffAvailabilityPort`;
> Issue #946), _irisan kehadiran_ (`sql/198`–`sql/199`: event kehadiran hanya-tambah
> dan koreksi dengan persetujuan; Issue #947), serta _fondasi aturan_ fase 2 (modul
> `hr_commission`, `experimental`, `sql/182`–`sql/183`: aturan komisi berversi dan
> evaluasinya yang murni; Issue #950) sudah ada. Buku besar akrual komisi juga
> sudah ada (`sql/188`, Issue #951). Fase 3 (`hr_payroll`) sudah dibangun sebagian dan
> **dimatikan** (#1449); §7 menyebut per bagian apa yang sudah ada.
>
> **Hukum:** pernyataan tentang hukum di paket ini adalah pembacaan proyek, bukan nasihat
> hukum. Pasal dan kutipannya ada di
> [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md).
>
> Paket ini memuat PRD-lite per fase, state machine, ERD dan kamus data, matriks
> izin/RLS, matriks masking, audit dan idempotensi, skenario penerimaan
> RBAC/ABAC, analisis ancaman dan privasi, event sementara, dan keputusan
> pemilik yang masih terbuka. Keputusan dan alternatif yang ditolak ada di ADR.
> Polanya mengikuti [`procurement.md`](procurement.id.md),
> [`inventory-ledger.md`](inventory-ledger.id.md) dan
> [`tax-calculation.md`](tax-calculation.id.md). Nama tabel, izin, dan route di
> bawah adalah **usulan untuk isu implementasi** dan baru nyata ketika migrasi,
> OpenAPI, dan tes mendarat; bila paket ini menulis "harus", itu adalah
> persyaratan bagi isu-isu tersebut.

## 1. Keluarga, fase, dan gerbangnya

_Kolom:_ Fase — Kunci modul — Cakupan — Bergantung pada — Dapat dibangun ketika

- **1**
  - Kunci modul: `hr_workforce`
  - Cakupan: konteks kepegawaian, kehadiran, koreksi, shift, **port ketersediaan staf**
  - Bergantung pada: `tenant_admin`, `profile_identity`
  - Dapat dibangun ketika: sekarang (DoD biasa, tinjauan keamanan port baru dan jalur kepemilikan)
- **2**
  - Kunci modul: `hr_commission`
  - Cakupan: aturan komisi dan ledger akrual
  - Bergantung pada: `hr_workforce`
  - Dapat dibangun ketika: fase 1 mendarat
- **3**
  - Kunci modul: `hr_payroll`
  - Cakupan: kompensasi, rekening pembayaran, periode, run, baris, slip gaji, versi aturan payroll
  - Bergantung pada: `hr_workforce`, `hr_commission` (lunak)
  - Dapat dibangun ketika: **O4 dan O7 terjawab (2026-10-10); mode SoD yang dapat dikonfigurasi diputuskan ADR-0136, mengamandemen ADR-0132 (§7.5); enkripsi-saat-diam rekening pembayaran diputuskan (**selesai: [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md), dibangun oleh #959, [x]**); tinjauan keamanan (**tercatat: [§17.2](#172-hasil-per-area), [x]; temuan pemblokirnya sudah ditulis ke desain, [§17.5](#175-status-temuan-yang-memblokir-pernyataan-desain-ditulis-28-oktober-2026)**); pertanyaan hukum (**dijawab proyek dari teks undang-undang, [§17.3](#173-pertanyaan-hukum-dijawab-dari-teks-undang-undang), [x]**)**. Pembangunan boleh dimulai dengan modul mati dan tanpa data nyata (pemilik, 27 Desember 2026, ADR-0201)
  - Diaktifkan untuk tenant ketika: pengendali sudah mengadopsi DPIA (#976) dan adendumnya (#1449), ketentuannya ditandatangani, dan gladi restore selesai

**Di luar cakupan untuk seluruh keluarga:** buku besar dan entri akuntansi apa
pun; dokumen fiskal (SPT tahunan, bukti potong); pembuatan berkas bank dan
panggilan penyedia pembayaran apa pun (isu berikutnya, lewat outbox, tidak
pernah di dalam transaksi database); saldo dan akrual cuti; pinjaman dan
tunjangan; pelacakan pelamar; penilaian kinerja; **komisi afiliasi** (penerima
berbeda, bukan pegawai); bukti kehadiran foto, biometrik, dan sidik-jari perangkat (tidak pernah, O6); bukti geolokasi-saja diputuskan di ADR-0138 dan dibangun oleh Issue #970, mati untuk setiap tenant secara default (§4.3).

## 2. PRD-lite

### 2.1 Fase 1 — Workforce

**Masalah.** Bisnis yang menjadwalkan orang membutuhkan satu jawaban untuk
"siapa bekerja di sini, di mana, di bawah siapa, dan kapan", yang dapat
ditanyakan modul booking atau POS tanpa mengetahui apa pun tentang gaji, dan
tanpa tabel `employees` pribadi yang menyalin nama dan nomor identitas nasional.

**Tujuan.** Konteks kepegawaian yang **merujuk** profil `profile_identity`,
kehadiran append-only dengan koreksi yang disetujui, template dan penugasan shift
dengan deteksi konflik, dan port sempit yang mengekspos interval kerja.

**Pengguna.** Pegawai (clock-in, melihat kehadiran dan jadwal sendiri);
supervisor (menyetujui koreksi dan melihat lingkup kantornya); penjadwal
(menugaskan shift; tidak dapat membaca gaji); administrator HR (kepegawaian,
tautan akun); modul Booking (membaca ketersediaan lewat port); auditor.

| Kriteria penerimaan (dari isu)                                                                                                | Di mana                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Kepegawaian menyimpan referensi `profile_identity` dan tidak pernah menyalin nama, kontak, identitas nasional                 | §3, `profile_id` FK komposit; tak ada kolom pribadi di tabel HR mana pun |
| Unit organisasi, atasan, status berlaku-efektif                                                                               | §4.1 `employment_terms`                                                  |
| Event kehadiran, koreksi, persetujuan lewat `workflow_approval`                                                               | §4.2                                                                     |
| Bukti geolokasi-saja adalah fitur terpisah, mati secara default per tenant; bukti foto, biometrik, dan perangkat tidak pernah | §4.3 (ADR-0138, dibangun #970; mati default)                             |
| Template dan penugasan shift dengan deteksi konflik                                                                           | §4.4                                                                     |
| Port ketersediaan staf untuk Booking                                                                                          | §5                                                                       |

### 2.2 Fase 2 — Komisi

**Masalah.** Staf dibayar bagian dari apa yang dijual atau diserahkannya. Dihitung
di spreadsheet atau di tiap konsumen, penjualan yang sama bisa dibayar dua kali,
pengembalian tidak pernah ditarik kembali, dan tarif yang berubah diam-diam
menulis ulang bulan lalu.

**Tujuan.** Aturan berversi, ledger akrual yang memposting setiap sumber tepat
sekali dan mengompensasi alih-alih mengubah, dan siklus hidup sampai payable dan
paid.

**Pengguna.** Administrator komisi (aturan), manajer penjualan atau layanan
(menyetujui akrual), pegawai (melihat akrual sendiri), payroll (fase 3 memakai
akrual payable), adapter hilir (memposting akrual).

| Kriteria penerimaan                                                                 | Di mana  |
| ----------------------------------------------------------------------------------- | -------- |
| Aturan berversi + ledger akrual pending → approved → payable → paid/voided/reversed | §6.1, §8 |
| Referensi sumber unik, akrual tepat-sekali                                          | §6.2     |
| Reversal mengompensasi, tidak pernah mengubah                                       | §6.3     |
| Bukan komisi afiliasi; konsumen sumber adalah adapter hilir                         | §6.4     |

### 2.3 Fase 3 — Payroll (diterima, digerbangi)

**Masalah.** Gaji adalah perhitungan berkonsekuensi paling tinggi dan paling
teregulasi yang dilakukan tenant: salah sekali adalah peristiwa hukum dan
manusiawi, perubahan regulasi adalah perubahan data bukan perubahan kode, dan
orang yang berwenang menghitung, menyetujui, dan mencairkan tidak boleh satu
orang.

**Tujuan.** Periode dan run dengan tugas terpisah, aturan sebagai data
berlaku-efektif, run finalized immutable yang dikoreksi dengan reversal, dan slip
gaji yang hanya terlihat oleh pemiliknya.

**Pengguna.** Penyusun payroll (menghitung), penyetuju payroll (menyetujui dan
memfinalisasi), pencair (mencatat pembayaran), pegawai (slip sendiri), auditor,
pembaca keuangan (total, lewat pembacaan terotorisasi).

| Kriteria penerimaan                                                  | Di mana             |
| -------------------------------------------------------------------- | ------------------- |
| Periode, run, baris, slip gaji                                       | §7                  |
| SoD: hitung vs setujui vs bayar, dapat dikonfigurasi per tenant      | §7.5, O7 (terjawab) |
| Kunci periode; run finalized immutable; koreksi dengan reversal      | §7.2, §7.4          |
| Aturan berlaku-efektif, netral yurisdiksi                            | §7.3                |
| Profil Indonesia adalah data aturan, dimiliki masing-masing konsumen | §7.3, O4 (terjawab) |

## 3. Referensi identitas dan apa yang tidak pernah disimpan keluarga ini

Baris kepegawaian membawa `profile_id` sebagai **foreign key komposit
`(tenant_id, profile_id)` ke `awcms_profiles (tenant_id, id)`**: mekanisme yang
dipakai procurement untuk pemasoknya
([ADR-0128](../adr/0128-generic-procurement-supplier-receiving-transfer-module-admission.id.md)
§2), ditopang `UNIQUE (tenant_id, id)` yang ditambahkan `sql/174` pada
`awcms_profiles`. Keputusannya, enam alternatif, dan putusan masing-masing ada di
ADR-0132 §2. Konsekuensi untuk setiap tabel di paket ini:

- **Tidak pernah menjadi kolom tabel HR mana pun:** nama, nama hukum, e-mail,
  telepon, alamat, tanggal lahir, **NIK**, **NPWP**. Tampilan membaca
  `profile_identity` (nama, identifier ter-mask). Fase 3 me-resolve identifier
  pajak atau nasional dari `profile_identity` ketika sebuah run membutuhkannya,
  dengan aturan masking yang sama.
- **Tautan login** (`tenant_user_id`, FK komposit nullable ke
  `awcms_tenant_users`) adalah dasar kepemilikan layanan mandiri, bukan
  identitas. Mengatur atau mengubahnya berisiko tinggi (`assign`), diaudit, dan
  begitulah "slip gaji ini milik saya" diputuskan.
- **`_shared/ports/party-directory-port.ts` tidak ada.** Berkas itu disebut
  [`erp-extension-contracts.md`](erp-extension-contracts.id.md) §4 dan ADR-0020;
  teks kontrak dikoreksi dalam perubahan ini. Port pe-resolve ringkasan dibangun
  hanya ketika konsumen dalam-proses kedua membutuhkannya.
- **Merge:** merge profil tidak pernah menulis ulang kepegawaian; merge antara dua
  profil yang sama-sama memiliki kepegawaian _aktif_ ditolak oleh PR fase 1.
- **Visibilitas yatim:** profil yang di-soft-delete atau dianonimkan membuat
  kepegawaian tetap terbaca lewat id, dengan `profile_identity` memasok nama apa
  pun yang masih dipegangnya. Riwayat HR dipertahankan di bawah kewajiban hukum
  pemberi kerja (§13.2), tidak di-severance bersama profil. **Diputuskan, belum dibangun
  (#1447):** bidang identitas yang dibutuhkan catatan gaji (nama, NIK atau NPWP, nomor
  pegawai) tetap ada sampai masa gaji berakhir; sisa profil langsung dihapus.

## 4. Desain Workforce (fase 1)

### 4.1 Konteks kepegawaian

`awcms_hr_employments` — header stabil: `profile_id`, `employee_no` (unik per
tenant di antara baris hidup), `hired_on`, `tenant_user_id` opsional, cap
soft-delete. `awcms_hr_employment_terms` — baris **berlaku-efektif, append-only**:
`office_id` (FK komposit ke `awcms_offices`; pohon kantor **adalah** unit
organisasi dan tipe business-scope `office`), `manager_employment_id` (FK
komposit ke diri sendiri, rantai asiklik dan berkedalaman terbatas), `job_title`,
`employment_type` (`permanent`, `fixed_term`, `part_time`, `casual`), `status`
(`active`, `on_leave`, `suspended`, `terminated`), `effective_from`,
`effective_to`. Terms satu kepegawaian tidak pernah tumpang tindih (trigger).
Perubahan menutup baris saat ini dan menyisipkan berikutnya; riwayat tidak pernah
disunting. `department_label` adalah teks deskriptif dan **bukan** scope.
Terminated bersifat terminal untuk kepegawaian; masuk kembali adalah kepegawaian
baru pada profil yang sama.

### 4.2 Kehadiran dan koreksi

`awcms_hr_attendance_events` **append-only** (tanpa UPDATE/DELETE untuk
`awcms_app`, dan trigger): `employment_id`, `kind` (`clock_in`, `clock_out`,
`break_start`, `break_end`), `occurred_at` (diklaim, UTC), `recorded_at` (server),
`source` (`self`, `supervisor`, `kiosk`, `import`), `client_event_key`,
`office_id`, `supersedes_event_id`. Unik `(tenant_id, employment_id,
client_event_key)`: kiosk atau POS offline yang memutar ulang antreannya memposting
setiap event sekali, dan replay mengembalikan yang asli. `occurred_at` yang lebih
dari batas selisih waktu terkonfigurasi di masa depan ditolak; `occurred_at` yang
usang diterima (offline) dan ditandai `late` untuk ditinjau.

**Koreksi** (`awcms_hr_attendance_corrections`) tidak pernah menyunting event. Ia
mengusulkan event tambahan atau pengganti dengan alasan wajib, memulai instance
`workflow_approval`, dan saat disetujui menambahkan event baru yang `supersedes`
yang lama. Catatan efektif adalah "event yang tidak digantikan". Persetujuan
**wajib dan gagal-tertutup**: tenant tanpa workflow `hr.attendance_correction`
terbit mendapat `409 APPROVAL_WORKFLOW_NOT_CONFIGURED` saat submit. Guard
persetujuan-diri mencegah baik pemohon maupun pegawai yang dikoreksi menyetujuinya
(rekan yang mengajukannya atas nama mereka tidak menghindarinya).
Teks alasan adalah data pribadi dan tidak pernah ikut dalam baris audit atau
event.

**Seperti yang dibangun (Issue #947, `sql/198`–`sql/199`).** Dua penyempurnaan teks
di atas, keduanya ditegakkan database. (1) `source` punya nilai kelima,
`correction`, yang hanya ditulis koreksi yang disetujui (event juga membawa
`correction_id`; guard mensyaratkan koreksi `approved` dan event cocok persis pada
kind, instan, employment, dan target, sekali saja). (2) Aturan waktu usang dibagi
menurut sumber, untuk memenuhi aturan putar-ulang offline sekaligus kendali
pemalsuan: event `self`/`supervisor` mengklaim "sekarang", jadi waktu klaim yang
lebih tua dari skew tenant **ditolak** (`ATTENDANCE_BACKDATED`: pakai koreksi); event
`kiosk`/`import` adalah antrean yang diputar ulang, jadi waktu usang **diterima**
hingga 7 hari dan ditandai `late` lewat 15 menit (lebih tua: ditolak). Baris koreksi
hanya mengubah status dan status itu harus mengikuti putusan `workflow_approval`,
baik pemohon maupun pegawai yang dikoreksi (login yang tertaut saat permintaan,
dipotret di `subject_tenant_user_id`, dan yang tertaut sekarang) tidak boleh menjadi
penyetuju atau menyelesaikannya (CHECK, trigger atas baris keputusan workflow
termasuk delegat yang bertindak atas nama salah satunya, chokepoint, dan handler;
pengecualian rantai atasan sengaja tidak termasuk), dan
instance workflow dimulai tanpa fakta. Koreksi yang instan usulannya lebih jauh ke
masa depan daripada skew tenant ditolak saat dibuat dengan `422
ATTENDANCE_TIME_IN_FUTURE` (guard event akan menolaknya saat persetujuan dan
koreksi tertahan `pending` selamanya); tanggal masuk dan terminasi employment tidak
diperiksa, karena guard event tidak memeriksa keduanya untuk event bersumber-koreksi.
Putusan diterapkan otomatis: consumer domain-event `hr_workforce.attendance_correction_settler` (#998, ADR-0134) memanggil `settleCorrection` yang sama dengan `POST .../attendance-corrections/{id}/settle` saat `workflow_approval` menerbitkan event `approved` / `rejected` / `cancelled` milik instance-nya (dispatcher berjalan sebagai `awcms_worker` dengan grant sempit `sql/280`); penolakan membiarkan koreksi `pending` dengan baris audit `auto_settle_skipped` dan route manual tetap ada. Setelah penyelesaian otomatis berhasil, consumer mengantrekan satu e-mail ke pemohon (#1044): capability opsional `workflow_notification`, baris outbox yang dikirim kemudian oleh `email:dispatch`, satu template per hasil (`hr.attendance_correction_applied` / `_rejected` / `_cancelled`, EN/ID) yang menyebut pegawai dan tanggal dan tak pernah alasan; INSERT worker pada `awcms_email_messages` dibatasi per kolom (`sql/302`). Pemohon boleh menyelesaikan koreksinya sendiri yang rejected / cancelled (tidak ada yang diterapkan); persetujuan tetap dipisahkan. Mencatat event untuk orang lain diaudit (setiap event `supervisor`, dan event `kiosk`/`import` yang ditandai `late`). Dasar baca: sendiri (`?mine=true`, setiap employment pemanggil yang hidup, jadi
orang yang dipekerjakan kembali membaca yang lama dan yang baru) dan
rantai atasan di bawah pemanggil (`?reports=true`) adalah ownership grant pada route
BACA; employment yang di-soft-delete memutus rantai. Kunci permission yang ditambahkan
adalah `clock.create`, `attendance.create`/`read`, dan
`corrections.create`/`read`/`cancel`/`approve`. Daftar lengkap penundaan ada di
README modul.

### 4.3 Bukti geolokasi, foto, dan perangkat

**Keputusan pemilik O6 (dijawab 2026-10-10, DoR awcms-one):** kehadiran
**boleh** memakai **geolokasi saja** — **tanpa foto, tanpa biometrik, dan tanpa
sidik-jari perangkat, selamanya** — dan **mati secara default per tenant**.
**Diputuskan di ADR-0138 (Diterima, 2026-10-12) dan diimplementasikan oleh
Issue #970 (`sql/306`): tabel, dua permission (`attendance_evidence.read`,
`geolocation_evidence.configure`), evaluator geofence, dan route di bawah
`/api/v1/hr-workforce/geolocation/*` sudah ada, dan saklar mati untuk setiap tenant
sampai seseorang yang memegang permission khusus mengaktifkannya dengan rujukan
DPIA, pemberitahuan, dan geofence.**
Posisi yang dilaporkan klien dapat dipalsukan: putusan adalah indikator
pendukung untuk ditinjau manusia, bukan bukti, dan tidak memutuskan apa pun
sendiri. `attendance_evidence.read` berlaku seluruh tenant dan khusus HR (belum
ada scope atasan). Putusan dimusnahkan setelah masa retensinya. Permintaan penghapusan
yang dikabulkan menghapus putusan orang itu lebih awal, di transaksi yang menyetujuinya,
kecuali ada penahanan hukum (#2402, `sql/1160`). Penahanan mencakup tabelnya atau seluruh
tenant, tidak pernah satu orang: satu sengketa menghentikan penghapusan setiap orang yang
punya putusan, dan pemusnahan untuk semua orang, sampai penahanannya dilepas. Setelah dua profil digabung, putusan pada employment milik
profil yang digabung tidak ditemukan dan keluar lewat retensi; hari ini tidak ada kode
yang menggabungkan profil. Untuk
mengaktifkan fitur ini sebuah tenant butuh DPIA miliknya sendiri (ADR-0138, amandemen
27 Desember 2026).

`sql/1161` mematikan setiap saklar tersimpan satu kali. Migrasinya tidak menulis baris
audit. Operator dengan koneksi yang tidak dibatasi row security menemukan tenant itu
dengan kueri ini. Jalankan segera setelah `bun run db:migrate` dan simpan hasilnya: sebuah
tenant hilang dari hasil begitu ada yang mengubah setelannya.

```sql
SELECT s.tenant_id
FROM awcms_hr_geolocation_settings s
JOIN awcms_schema_migrations m
  ON m.migration_name = '1161_awcms_hr_geolocation_switch_off_once.sql'
 AND m.executed_at = s.updated_at
WHERE NOT s.enabled AND s.updated_by IS NULL;
```

Keputusannya:

- **Bukti hanya-putusan.** Hanya pada `clock_in`/`clock_out`, server
  mengevaluasi satu sampel posisi terhadap geofence tenant dan menyimpan putusan
  (`inside`/`outside`/`not_provided`) dengan pita jarak dan akurasi kasar.
  **Tidak ada koordinat yang pernah tersimpan**, di log, event, baris audit, atau
  ekspor. Koordinat mentah dan dibulatkan, putusan di klien, serta jendela mentah
  berumur pendek ditolak.
- **Tabel append-only terpisah** yang terhubung ke event (tidak ada kolom lokasi
  pada `awcms_hr_attendance_events`), sehingga bukti dipurge tanpa menyentuh
  event yang relevan untuk gaji.
- **Mati untuk setiap tenant**; mengaktifkan butuh
  `hr_workforce.geolocation_evidence.configure` (tidak di-seed ke peran bawaan),
  rujukan DPIA tercatat, versi pemberitahuan terbit, dan geofence; diaudit pada
  `critical`. Mematikan selalu boleh.
- **Pengakuan pemberitahuan** per karyawan adalah bukti pemberitahuan, bukan
  persetujuan sebagai dasar hukum; menolak mencatat `not_provided` dan tidak
  pernah memblokir clock.
- **Dibatasi tujuan:** hanya kehadiran di lokasi sah; putusan selain `inside`
  menaikkan bendera tinjauan manusia dan tidak memutuskan apa pun otomatis.
- **Daftar pembaca:** `hr_workforce.attendance_evidence.read` untuk HR dan
  supervisor dalam cakupan, baris milik sendiri lewat `ownershipGrant`;
  penjadwal, kasir, pemasar, dan operator payroll tidak punya jalur.
- **Retensi** lewat descriptor `data_lifecycle` yang dibuat bersama tabelnya
  (30 / 90 / 180 hari min / bawaan / maks, hard delete, tanpa arsip, legal hold
  menimpa), plus descriptor subject-data untuk ekspor dan penghapusan (ADR-0094).
- **Dikecualikan eksplisit:** foto, biometrik, sidik-jari perangkat atau pengenal
  jaringan; koordinat tersimpan; pelacakan atau riwayat; lokasi di luar dua
  event; panggilan provider; keputusan merugikan otomatis; posisi dari kiosk atau
  impor.

Opsi foto (disimpan lewat `media_library`) serta opsi biometrik atau sidik-jari
perangkat yang masih dibiarkan terbuka oleh draf awal bagian ini tetap
**dihapus**: pemilik mengecualikannya.

### 4.4 Shift dan deteksi konflik

`awcms_hr_shift_templates`: `code`, `name`, `local_start` (waktu), `duration_minutes`
(1–1440), `break_offset_minutes` dan `break_minutes` (opsional), `time_zone`
(IANA), `office_id` opsional, soft-delete. Template adalah **pola**.
`awcms_hr_shift_assignments`: `employment_id`, `template_id` opsional, `kind`
(`work`, `time_off`), `starts_at`, `ends_at` (UTC `timestamptz`, setengah-terbuka
`[starts_at, ends_at)`, `ends_at > starts_at`, work ≤ 24 jam, time off ≤ 31 hari),
satu istirahat opsional `[break_starts_at, break_ends_at)` di dalam interval,
snapshot `time_zone`, `office_id`, `status` (`draft`, `published`, `cancelled`).
**Materialisasi** template menjadi penugasan me-resolve jam dinding lokal ke UTC
sekali, saat penugasan, dan menyimpan keduanya; menyunting template kemudian tidak
pernah menggeser penugasan yang ada. Shift malam adalah interval yang melewati
tengah malam, bukan baris berkunci tanggal. Time off membawa `time_off_kind` kasar
(`leave`, `holiday`, `other`) dan **tidak pernah alasan**: cuti sakit adalah data
kesehatan.

**Aturan konflik.** Untuk satu kepegawaian, tidak ada dua penugasan dengan
`status <> 'cancelled'` yang boleh tumpang tindih sebagai interval setengah-terbuka,
**lintas kind** (work di atas time off bentrok). Pelanggaran adalah `409
SHIFT_CONFLICT` yang hanya menyebut id penugasan yang bentrok. Penegakan: satu
transaksi yang mengunci baris kepegawaian `FOR UPDATE`, memeriksa tumpang tindih,
lalu menulis. **Sebagaimana dibangun (Issue #946, `sql/184`):** trigger `BEFORE
INSERT OR UPDATE` mengambil advisory lock lingkup-transaksi berkunci (tenant,
employment) lalu menolak baris non-batal yang tumpang tindih (`23P01`,
`HR_SHIFT_CONFLICT`); handler mengambil lock yang sama dan memeriksa lebih dulu,
sehingga penolakan adalah `409` bernama dan bukan transaksi yang teracuni, dan sesi
pemeliharaan pun tidak bisa membuat tumpang tindih. Constraint eksklusi `btree_gist`
tidak dipakai (ekstensinya butuh `CREATE EXTENSION` berhak-istimewa yang tak diminta
migrasi mana pun di repo ini; `sql/171` mencatat keputusan yang sama). Hanya penugasan `published` yang terlihat oleh port ketersediaan.
Penugasan terbit dibatalkan, tidak pernah dihapus.

## 5. Port ketersediaan staf

### 5.1 Tujuan dan kepemilikan

Booking (Issue #915, ADR-0131) harus tahu kapan seorang staf dapat dipesan. Ia
membacanya lewat `StaffAvailabilityPort`, tidak pernah tabel, tidak pernah cache
event dari skema keluarga ini, dan tidak pernah sesuatu yang dekat kompensasi. Port
adalah interface TypeScript murni di
`src/modules/_shared/ports/staff-availability-port.ts` (dibuat PR fase 1; tidak
mengimpor apa pun dari modul mana pun, ADR-0011); adapternya hidup di
`hr_workforce` dan membaca **hanya** `awcms_hr_shift_assignments` dan
`awcms_hr_employment_terms`. Composition root Booking (route atau job-nya)
menyuntikkan adapter.

### 5.2 Kontrak

```ts
export type StaffAvailabilityQuery = {
  /** Referensi staf opak (= employment id), 1..200, duplikat digabung. */
  staffRefs: readonly string[];
  /** Awal jendela, TERMASUK. Instan UTC ISO 8601 berakhiran `Z`. */
  fromUtc: string;
  /** Akhir jendela, TIDAK TERMASUK. Harus setelah `fromUtc`; rentang paling banyak 35 hari. */
  toUtc: string;
  /** Opsional: hanya interval yang ditugaskan ke kantor ini. */
  officeId?: string;
};

export type AvailabilityInterval = {
  startUtc: string; // termasuk
  endUtc: string; // tidak termasuk
};

export type StaffAvailability = {
  staffRef: string;
  /** `unknown` = tidak dapat dijamin: tidak ditemukan, tenant lain, soft-deleted,
   *  tidak aktif sepanjang jendela. Sengaja tak dapat dibedakan. */
  status: "resolved" | "unknown";
  /** Waktu kerja, terurut, saling lepas, digabung, dipotong ke jendela. Kosong
   *  bila `unknown`. Array kosong dengan `resolved` berarti "tidak dijadwalkan
   *  untuk apa pun". */
  intervals: readonly AvailabilityInterval[];
};

export type StaffAvailabilityResult = {
  asOf: string; // instan server saat jawaban dihitung
  staff: readonly StaffAvailability[];
};

export interface StaffAvailabilityPort {
  getAvailability(
    tx: TenantTx,
    query: StaffAvailabilityQuery
  ): Promise<StaffAvailabilityResult>;
}
```

### 5.3 Semantik (normatif)

- **Instan dan interval.** Setiap instan adalah UTC. Setiap interval setengah-terbuka
  `[start, end)`: awal termasuk, akhir tidak termasuk. Dua interval yang akhir satu
  sama dengan awal yang lain **berdampingan dan digabung**, sehingga konsumen tidak
  pernah melihat sambungan selebar nol. Jendela setengah-terbuka dengan cara yang
  sama; hasil **dipotong** ke jendela.
- **Tidak ada tanggal lokal melewati port.** Konsumen mengonversi hari lokal bisnis
  ke UTC sendiri; port tidak menerima maupun mengembalikan tanggal lokal atau zona,
  sehingga zona Indonesia (WIB UTC+7, WITA UTC+8, WIT UTC+9) dan aturan DST di masa
  depan adalah urusan konsumen dan tidak bisa berbeda antara kedua sisi. Penugasan
  di-resolve ke UTC saat dibuat (§4.4), sehingga suntingan template kemudian tidak
  mengubah apa pun.
- **Apa yang dihitung sebagai waktu kerja.** Gabungan penugasan `work` `published`
  yang tak-batal, **dikurangi** gabungan penugasan `time_off` `published` dan
  **dikurangi** istirahat tiap penugasan, untuk kepegawaian yang terms-nya `active`
  pada instan itu. Terms `on_leave`, `suspended`, dan `terminated` tidak
  menyumbang apa pun.
- **Gagal-tertutup.** Apa pun yang tidak dapat dijamin adapter adalah `unknown`
  dengan interval kosong. Tidak ada "tersedia secara default" dan tidak ada
  pembedaan "tidak ada" dari "tidak aktif" (tanpa oracle keberadaan).
- **Terbatas.** Paling banyak 200 staf dan jendela 35 hari per panggilan; permintaan
  lebih besar ditolak `400` dan harus dipecah pemanggil. Ukuran hasil dibatasi staf
  × penugasan di jendela.
- **Tanpa paparan payroll, secara struktural.** Hasil memiliki tiga field per staf:
  `staffRef`, `status`, `intervals`. Tanpa nama, kantor, kode template, label kind,
  grade, tarif, atau atribut HR apa pun. SQL adapter hanya menyebut jadwal
  (`awcms_hr_shift_assignments`), terms (`awcms_hr_employment_terms`) dan header
  employment (`awcms_hr_employments`, karena soft-delete ada di sana; tak satu pun
  memuat nama atau tarif); tes gagal bila pernah menyebut tabel kompensasi, payroll, atau komisi.
  Port ini membaca, jadi tidak membawa tulis dan tidak ada event.
- **Otorisasi dan audit.** Port tidak mengotorisasi dan tidak mengaudit apa pun
  (seperti didokumentasikan `InventoryLedgerPort`): composition root konsumen
  mengotorisasi izin _miliknya sendiri_ sebelum memanggil. Panggilan berjalan di
  `tx` ber-scope tenant milik pemanggil, sehingga FORCE RLS berlaku.
- **Tanpa hold.** Jawaban adalah pembacaan, bukan reservasi. Booking harus
  memeriksa ulang saat commit; `asOf` memungkinkannya mengetahui usia jawaban.
  `awcms.hr.shift.assigned` (§10) memungkinkannya membatalkan cache.

### 5.4 Kewajiban konsumen

Me-resolve nama tampilan lewat resource sendiri atau `profile_identity`, tidak
pernah dari port ini. Memperlakukan `unknown` sebagai tidak dapat dipesan. Tidak
menyimpulkan alasan ketidakhadiran seseorang dari celah. Tidak pernah mencatat
hasil lengkap beserta referensi staf pada level `info`.

## 6. Desain Komisi (fase 2)

### 6.1 Aturan dan ledger akrual

`awcms_hr_commission_rules`: `rule_key`, `version`, `status` (`draft`, `published`,
`retired`), `effective_from`, `effective_to`, `calculation` (`percent` dari jumlah
basis, atau `fixed` per unit), `rate` atau `fixed_amount`, `currency_code`,
`rounding_mode`, `source_type` yang dicakup. Versi published dan retired
**immutable** (trigger); perubahan adalah versi baru. Aturan yang dipakai pada
akrual adalah yang **berlaku pada `occurred_at` event**, tidak pernah `now()`.

> **Mendarat di #950 (hanya aturan).** `percent` dan `fixed` (per unit utuh) ada,
> ditambah batas bawah dan atas opsional yang dikenakan pada jumlah yang sudah
> dibulatkan; `status` bergerak `draft` → `published` → `retired` (draft juga boleh
> di-retire); jendela published tidak boleh tumpang-tindih dengan versi published
> lain dari aturan yang sama (trigger, dikunci advisory). Evaluasi adalah
> `src/modules/hr-commission/domain/hr-commission-evaluation.ts` yang murni (string
> desimal `bigint`, tanpa tier, tanpa bahasa ekspresi). Buku besar di bawah mendarat di #951.
>
> **Mendarat di #951 (buku besar, tanpa reversal).** `awcms_hr_commission_accruals`
> dan `awcms_hr_commission_transitions` (`sql/188`; permission `sql/189`);
> `operation` untuk sementara hanya `accrue` dan `amount` karenanya tidak negatif
> (baris negatif reversal adalah langkah berikutnya). Mesin statusnya `pending →
approved → payable → paid`, dan `voided` dari `pending` atau `approved`; log hanya
> ditulis oleh trigger milik akrual, sehingga status dan log tak dapat menyimpang.
> **Aturan berlaku-surut (diputuskan di #951, `sql/187`):** aturan dipilih dari
> tanggal event itu sendiri, sehingga mempublikasikan versi yang jendelanya dimulai
> sebelum hari ini (UTC) mengubah aturan mana yang berlaku untuk event yang belum
> diakrualkan; publish demikian membutuhkan `backdatedReason` (409 bila tidak ada),
> database menstempel `publish_backdated` dan menolak publish tanpa alasan walau
> aplikasi dilewati, dan baris audit hanya membawa flag-nya. Akrual yang sudah ada
> mengutip aturannya lewat foreign key dan tak pernah berubah. **PS-19** dirancang,
> belum dibangun: `paid` final dan dicapai sekali, indeks parsial melayani pemilihan
> `FOR UPDATE SKIP LOCKED` atas akrual payable, dan reversal tak pernah membuka
> kembali aslinya; catatan klaim milik #962. Belum: reversal, event
> `awcms.hr.commission.*`, baca-sendiri, dan scope `office`.

`awcms_hr_commission_accruals` adalah ledger. Fakta moneter —
`employment_id`, snapshot `rule_id` dan `rule_version`, `source_type`,
`source_ref`, `source_line`, `operation` (`accrue`, `reversal`), `base_amount`,
snapshot `rate`, `amount` bertanda, `currency_code`, `occurred_at` — **immutable**.
Hanya `status` dan capnya yang maju, oleh trigger transisi.
`awcms_hr_commission_transitions` adalah log append-only siapa memindahkan apa
kapan.

### 6.2 Akrual tepat-sekali

Kunci unik `(tenant_id, source_type, source_ref, source_line, employment_id,
operation)`. Adapter hilir memanggil port (`src/modules/_shared/ports/commission-accrual-port.ts`) dengan
identitas sumber; memposting identitas yang sudah ada dengan permintaan kanonis
yang sama mengembalikan yang asli (`replayed: true`); jumlah atau aturan berbeda
untuk identitas yang sama adalah `409 SOURCE_CONFLICT`. `employment_id` ada di
kunci agar satu baris sumber dapat dibagi antar staf, masing-masing mengakru sekali.
Ledger **mempercayai sumber pemanggil** persis seperti ledger inventaris (ia dapat
membuktikan sumber tidak diposting dua kali, bukan bahwa pesanan itu ada):
memverifikasi bahwa pesanan nyata, dibayar, dan milik aktor adalah kewajiban
adapter, ditulis dalam dokumentasi port. Header `Idempotency-Key` tambahan wajib
pada endpoint akrual HTTP.

### 6.3 Siklus hidup dan reversal

Lihat §8 untuk diagram. `pending → approved` (manajer selain penerima manfaat),
`approved → payable` (`release`), `payable → paid` (dicatat `accruals.pay`, atau
oleh run payroll finalized di fase 3). `voided` hanya dari `pending|approved`:
belum ada uang yang dikomit, tanpa baris kompensasi. Setelah `payable`, kesalahan
atau penjualan yang dikembalikan adalah **reversal**: akrual **baru** dengan
`operation = reversal`, `amount` negatif, `reverses_accrual_id`, di bawah identitas
sumbernya sendiri; fakta moneter yang asli tidak disentuh dan statusnya diberi cap
`reversed`. Reversal atas akrual yang sudah `paid` diperhitungkan oleh payroll
berikutnya (baris negatif), tidak ditarik dari run yang sudah tertutup. Reversal
sekali per akrual (unique index parsial) dan reversal tidak dapat di-reverse.

**Void berdasarkan identitas sumber (Issue #1109).** `CommissionAccrualPort.void`
membalik akrual sebuah `(sumber, employment)` bagi konsumen yang mem-void,
mengembalikan, atau membatalkan penjualan, tanpa konsumen mengetahui id modul ini.
Akrual `pending` atau `approved` menjadi `voided` (hasil `voided`; baris audit,
event `awcms.hr.commission.voided`, dan baris log transisi ditulis dalam transaksi
pemanggil); replay adalah `already_voided` dan tidak menulis apa pun; sumber yang
tidak dikenal adalah `not_found`. Akrual `payable` atau `paid` **ditolak sebagai
`period_closed`** dan tidak ada yang ditulis: sebelum baris reversal di atas ada,
tidak ada cara membalik uang yang mungkin sudah dipegang payroll tanpa melanggar
PS-19, sehingga kasus tertutup ditolak dan diserahkan ke manusia, tidak pernah
di-void diam-diam. Kontrak port: `commission_accrual` 1.1.0. Rincian:
`src/modules/hr-commission/README.id.md`.

**Login penerima di-snapshot (Issue #1019, `sql/236`/`sql/237`).** Pemisahan tugas
perlu tahu siapa penerimanya. Login employment (`tenant_user_id`) dapat dilepas dan
ditautkan kembali oleh pemegang `hr_workforce.employments.assign`, maka akrual
menstempel login itu saat lahir (`beneficiary_tenant_user_id`, diisi trigger; nilai
dari penulis dibuang; tak berubah seperti semua fakta moneter), dan approve, release,
serta pay ditolak untuk login hasil snapshot MAUPUN login saat ini. Bila employment
tak punya login tertaut maupun snapshot, penerima tak dapat diidentifikasi dan
transisi ditolak (**fail closed**, `409 BENEFICIARY_LOGIN_UNRESOLVED`) sampai sebuah
login ditautkan; `void` tetap boleh. Konsekuensi: komisi karyawan tanpa login tak
dapat disetujui, dirilis, atau dibayar sebelum login ditautkan.

### 6.4 Batas

Ini **komisi pegawai**: penerimanya selalu sebuah kepegawaian (sehingga ada orang
dengan identitas, kantor, dan atasan). Pembayaran afiliasi atau referral punya
penerima eksternal, ketentuan lain, dan ledger modul lain; paling banyak desain ini
adalah pola yang boleh mereka salin. **Konsumen event sumber** — baris pesanan yang
dibayar, reservasi yang selesai — adalah **adapter hilir** di repositori konsumen;
keluarga ini tidak mengimpor commerce maupun booking, dan adapter, bukan modul ini,
yang memutuskan event mana yang dapat dikomisikan.

**Konsumen tanpa orang yang sedang masuk (consumer domain-event, ADR-0147,
Issue #1189).** Konsumen yang berjalan di `domain-events:dispatch` berjalan sebagai
`awcms_worker`, yang oleh batas payroll dilarang memegang hak apa pun atas akrual.
Karena itu ia tidak memanggil `CommissionAccrualPort`; ia menyerahkan permintaan ke
antrean intake `awcms_hr_commission_intents` milik `hr_commission` lewat port
`commission_intake` (satu `INSERT ... ON CONFLICT DO NOTHING`; `INSERT` adalah satu-
satunya hak worker atas tabel itu, dan ia hanya membaca sakelar satu-boolean
`commission_intake_enabled`, bawaannya mati per tenant, diubah oleh
`hr_commission.intake.configure` yang berisiko tinggi). Job
`hr-commission:intents:post`, yang berjalan sebagai `awcms_app` tiap menit,
mengklaim baris (`FOR UPDATE SKIP LOCKED` dengan lease) dan memostingnya satu per
satu lewat inti posting yang sama (`accrueCommission` / `voidCommissionBySource`)
dalam transaksi tenant dengan aktor tersimpan, sehingga baris audit, event
`awcms.hr.commission.voided`, dan log transisi adalah milik jalur sinkron.
Permintaan menjadi `posted`, `refused` (penolakan bisnis seperti `source_conflict`,
`no_effective_rule`, atau `period_closed`: final, didaftar untuk manusia di
`GET /api/v1/hr-commission/intake/exceptions`, hanya kode hasil dan id yang
disamarkan), atau, setelah delapan kegagalan sementara, `failed`. Pengiriman ulang
permintaan yang sama adalah `duplicate`; pemutaran ulang setelah crash adalah
`replayed` milik buku besar sendiri. Baris selesai di-purge setelah 30 hari, baris `refused` dan `failed` setelah 90
(batas bawah 7, atas 90, dijepit saat berjalan). Klaim worker tentang siapa yang
bertindak tidak pernah dipercaya: poster mencap **aktor sistem intake** tenant
(dinamai saat sakelar dinyalakan) pada buku besar dan audit, dan hanya memposting
void untuk akrual yang dibuat intake ini sendiri. Batas, allow-list worker-nya, `PAYROLL_CATALOG_EXEMPTIONS`, dan
`commission_accrual` 1.1.0 tidak berubah. Diputuskan oleh
[ADR-0147](../adr/0147-event-driven-commission-accrual-enters-through-an-intake-queue-posted-by-an-app-role-job.id.md)
(Issue #1138); dibangun oleh Issue #1189 (migrasi `sql/316` dan `sql/317`); README
modul memuat petanya. Adapter hilir (`ahliweb/awcms-one#391`) tidak ada di
repositori ini.

## 7. Desain Payroll (fase 3)

### 7.1 Kompensasi dan rekening pembayaran

`awcms_hr_compensation`: versi **append-only, berlaku-efektif** per kepegawaian —
`effective_from`, `pay_basis` (`monthly`, `daily`, `hourly`), `base_amount`,
`currency_code`, `status` (`proposed`, `approved`, `rejected`), `proposed_by`,
`approved_by`. Perubahan diusulkan satu orang dan disetujui orang berbeda (guard
persetujuan-diri); `approved_by <> proposed_by` juga CHECK. Versi yang
`effective_from`-nya pada atau sebelum hari terakhir **periode terkunci mana pun**
ditolak: versi itu akan menjadi gaji yang berlaku di periode tersebut. **Sudah dibangun
(#957, irisan pertama)** dengan empat rincian yang belum ditetapkan paket ini. Tanggal
lampau butuh kode alasan, saat diusulkan dan sekali lagi saat disetujui; tidak ada izin
`backdate` terpisah. "Lampau" berarti sebelum hari ini di zona waktu tenant. Beberapa
versi yang disetujui boleh bertanggal sama: setiap versi bernomor urut per kepegawaian,
dan nomor tertinggi yang berlaku; begitulah jumlah yang salah dikoreksi. Usulan dapat
ditolak atau ditarik kapan saja, tetapi tidak pernah oleh orang yang dibayarnya.
**Penyetuju butuh dua izin.** `compensation.approve` memutuskan, `compensation.read`
menampilkan jumlahnya. Orang yang hanya memegang izin pertama memutuskan tanpa melihat apa
yang diputuskan, jadi berikan keduanya kepada penyetuju gaji.
`awcms_hr_payout_accounts`: referensi bank atau dompet per kepegawaian,
klasifikasi `sensitive`; diputuskan oleh [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md): nomor rekening hanya disimpan
sebagai ciphertext AES-256-GCM dengan id kunci di dalam nilai dan baris terikat
sebagai associated data, HMAC berkunci terikat tenant (`account_hash`, ring kunci
terpisah) untuk pencarian kesamaan, dan mask; **tidak ada kolom
`normalized_value` plaintext** (berbeda dari pola identifier pemasok ADR-0128,
yang hash tanpa kuncinya tidak dipakai di sini).

**Sudah dibangun (#959, `sql/1390`, `sql/1391`): tabel, route, dan kunci, dimatikan.** Belum
ada layar, dan belum ada run, slip gaji, atau pembayaran yang membaca rekening.

- **Dua orang memberlakukan sebuah rekening (PS-12).** `payout_accounts.update` menambah
  usulan; orang lain dengan `payout_accounts.approve`, faktor yang terdaftar, dan step-up
  baru menyetujuinya, dan rekening yang digantikan dipensiunkan di transaksi yang sama. Orang yang
  dibayar tidak melakukan keduanya dan tidak memensiunkannya. Usulan juga ditolak saat
  persetujuan bila kepegawaian itu belakangan ditautkan ke pengusulnya: tarik usulannya, lalu
  orang lain menambahkannya lagi. Mode §7.5 tidak melonggarkannya. Satu orang dapat memensiunkan rekening sendirian: tidak ada uang yang
  berpindah, tetapi kepegawaian itu menjadi tanpa rekening.
- **Penyetuju mengetik ulang nomornya** dari dokumen sumber (keputusan pemilik, 31 Desember 2026). Server membandingkan hash berkuncinya dengan yang tersimpan; jawaban dan baris audit tidak pernah memuat nomor, baik yang diketik maupun yang tersimpan. Nomor yang tidak cocok dijawab `409 PAYOUT_ACCOUNT_NUMBER_MISMATCH` dan menulis baris `approve_mismatch`. Satu login mendapat `PAYOUT_APPROVAL_MISMATCH_LIMIT = 5` kali per jam bergulir; setelah itu setiap persetujuan login itu dijawab `429` dan tidak ada yang dibandingkan. Batasnya per login, bukan per rekening. Kecocokan tidak membuktikan bahwa dokumennya benar.
- **Siapa pun yang pernah membuka (reveal) nomor itu tidak boleh menyetujuinya** (keputusan pemilik, 1 Januari 2027), lewat login mana pun dari orang yang sama: `403 PAYOUT_ACCOUNT_REVEALED_BY_APPROVER`, baris audit `approve_after_reveal`. Reveal atas usulan ini dijawab sebelum nomornya dibandingkan. Reveal atas nomor yang sama pada baris lain, termasuk yang sudah dipensiunkan (menambah nomor lagi dapat membuat baris baru), dijawab setelah nomornya cocok, sehingga tidak memberi tahu usulan mana yang berbagi nomor; baris bank maupun dompet dihitung. Reveal dan persetujuan dalam satu tenant tidak berjalan bersamaan (advisory lock), sehingga reveal yang dikirim bersamaan dengan persetujuan tetap terhitung. "Pernah" berlaku selama baris audit reveal disimpan (`AUDIT_LOG_RETENTION_DAYS`). Orang yang mengetik nomornya saat menambahkan, tanpa reveal, tidak tercakup.
- **Pengusul dan penyetuju tidak dibayar ke rekening itu untuk karyawan lain** (keputusan pemilik, 1 Januari 2027). Persetujuan dijawab `403 PAYOUT_ACCOUNT_NOT_INDEPENDENT` bila pengusul atau penyetuju memiliki rekening pembayaran bernomor sama pada kepegawaian miliknya, yang hidup (diusulkan atau disetujui) atau dipensiunkan setelah pernah berlaku (usulan yang ditarik tidak dihitung), dan rekening yang disetujui adalah untuk profil lain. "Miliknya" berarti kepegawaian yang membayarnya, atau yang login tertautnya, sekarang atau terakhir, adalah orang yang sama. `acknowledgeSharedAccount` tidak mengangkatnya. Ini ditanyakan hanya setelah nomornya cocok. Jawabannya tidak menyebut yang mana dari keduanya, atau siapa lagi yang memiliki nomornya; penyetuju yang tidak dibayar ke rekening itu tetap dapat menyimpulkan bahwa pengusullah orangnya. Baris audit `approve_not_independent` mencatat yang mana (`proposerHasIt`, `approverHasIt`). Jalan keluarnya adalah penyetuju lain, atau, bila pengusul yang memilikinya, menarik usulan agar orang lain menambahkannya. Hanya rekening yang tersimpan di sistem yang terlihat: yang tidak pernah dimasukkan tidak ditemukan. Usulan terbuka bernomor itu pada kepegawaian milik penyetuju sudah cukup untuk menghalangi penyetuju itu sampai ditarik; penolakannya diaudit. Peringatan rekening bersama pada butir berikutnya menghitung baris yang sama.
- **Rekening yang sama untuk dua karyawan diperbolehkan** (keputusan pemilik, hari yang sama). Persetujuan rekening seperti itu mula-mula dijawab `409 PAYOUT_ACCOUNT_SHARED_UNCONFIRMED`, dan diteruskan dengan `acknowledgeSharedAccount: true`. Jawabannya tidak menyebut siapa karyawan lainnya. Kepegawaian kedua dari profil yang sama tidak dihitung. Ini ditanyakan hanya setelah nomornya cocok. Jawaban yang belum diakui menulis baris `approve_shared_unconfirmed`, dan baris `approved` menyebut lewat `sharedWarningGiven` apakah login ini sudah menerimanya untuk rekening ini sebelum mengakuinya.
- **"Orang yang sama"** berarti login yang berbagi login, profil, atau principal secara
  langsung, satu langkah. Untuk orang yang dibayar, ini juga mencakup satu login yang terakhir
  tertaut sebelumnya. Login yang lebih lama, atau yang tidak berbagi satu pun, dianggap orang
  lain.
- **Kode bank dapat dibaca**, jadi kode dengan lebih dari empat angka ditolak, kecuali BIC
  dengan delapan atau sebelas karakter. Ini menahan sebagian besar nomor rekening dan semua
  IBAN.
- **Penghapusan adalah `retired_at` dengan kode alasan.** Tidak ada route yang menghapus baris.
  Pemilik memutuskan pada 31 Desember 2026 berapa lama baris yang dipensiunkan disimpan: selama catatan penggajian yang memakainya, dan 180 hari untuk yang tidak pernah membayar siapa pun. **Yang 180 hari sudah dibangun** (`sql/1600`, job `hr-payroll:payout-accounts:purge`). Baris dihapus bila dipensiunkan 180 hari atau lebih dan tidak pernah membayar siapa pun: usulan yang tidak pernah disetujui, atau rekening yang tidak punya run berbaris kepegawaian itu yang disetujui sebelum ia dipensiunkan, kecuali run yang sudah dicatat dibayar atau dibatalkan sebelum rekening berlaku. Slip mencatat rekening yang disetujui saat ia diturunkan (#961); purge tidak membacanya, sehingga setiap baris lain tetap disimpan seperti sebelumnya, termasuk yang sebenarnya tidak membayar siapa pun. Penahanan hukum atas tenant atau descriptor `hr_payroll`, atau pembatasan pemrosesan atas orang itu, mempertahankan baris. Basis data menanyakan hal yang sama pada setiap `DELETE`; role worker tidak memegang apa pun atas tabel dan hanya menerima jumlah, dari fungsi milik role `NOLOGIN` `awcms_payroll_retention`, yang hanya memegang kolom yang dibacanya dan satu `DELETE` (ADR-0175, amandemen 2027-01-02). Role web tidak bisa menghapus. Job menanyakan gerbang adendum penggajian lebih dulu dan tidak melakukan apa pun selama penggajian dimatikan. Job menulis baris audit yang hanya berisi jumlah. Baris yang sudah dihapus juga keluar dari pemeriksaan saat persetujuan: rekening baru dengan nomor yang sama tidak lagi dibandingkan dengannya, dan reveal atasnya tidak lagi menghalangi pengungkapnya menyetujui nomor itu. **Belum dibangun:** penghapusan rekening yang pernah, atau mungkin, membayar, bersama catatan penggajiannya (#1447).
- **Penambahan selalu menjawab `202` yang sama** dengan isi yang sama, tanpa id, juga bila
  rekeningnya sudah dikenal. Waktu jawabnya tidak dibuat sama. Baris audit menyebut apakah kepegawaian ini atau yang lain memilikinya. Satu rekening pada dua kepegawaian dicatat dan tidak ditolak; penyetuju diperingatkan, seperti di atas. Pemegang `read` tetap dapat melihat di daftar apakah
  muncul baris baru.
- **Reveal** membuka satu nomor per panggilan. Ia butuh `payout_accounts.reveal`, faktor
  yang terdaftar, step-up baru, dan kode alasan. Satu login mendapat
  `PAYOUT_REVEAL_LIMIT = 10` per jam bergulir, dihitung dari baris auditnya sendiri; yang
  berikutnya `429`. Tiap reveal menulis baris `warning` berisi siapa, rekening mana, dan
  mengapa. Nomornya hanya ada di jawaban itu (`no-store`).
- **Kunci.** `HR_PAYOUT_ENCRYPTION_KEYS` dan `HR_PAYOUT_HASH_KEYS` adalah dua ring yang tidak
  berbagi kunci. Tanpa pasangan yang dapat dipakai, menambah, reveal, dan rekey menjawab
  `503 PAYOUT_ENCRYPTION_UNAVAILABLE` dan tidak menyimpan apa pun; daftar ber-mask tetap
  berfungsi.
- **Rotasi.** Dua langkah. Pertama, tambahkan kunci baru sebagai entri **kedua** ring
  (kunci pertama tetap menulis), deploy ke semua tempat, agar setiap proses dapat membaca
  baris di bawah kunci baru. Lalu pindahkan kunci baru ke urutan **pertama**, deploy, dan
  panggil `POST /payout-accounts/rekey` di **setiap tenant** sampai `next` bernilai `null` dan
  `remaining` 0. `bun run security:readiness` menghitung baris per id kunci di semua tenant.
  Hapus kunci lama hanya bila tidak ada baris dan tidak ada backup tersimpan yang
  membutuhkannya. Baris yang tidak dapat dibuka dibiarkan apa adanya dan tetap ikut
  terhitung.
  - **Tenant yang ditangguhkan, dan yang modulnya dinonaktifkan, ditolak** (`403`), dan
    begitu juga setiap tenant selama payroll dimatikan di deployment. Barisnya
    membutuhkan kunci lama sampai tenant itu aktif lagi dan dipindahkan. Rotasi dulu, baru
    nonaktifkan.
  - **Jangan pernah memakai ulang id kunci untuk kunci lain.** Baris dicari dari id kuncinya:
    baris lama akan dianggap sudah terkini, dan tidak ada reveal yang dapat membukanya.
  - **`duplicate` di atas 0**: baris hidup lain dari kepegawaian yang sama sudah memiliki
    rekening ini di bawah kunci baru. Ini terjadi bila kunci hash dihapus terlalu cepat, atau bila satu proses masih berjalan dengan kunci lama sementara yang lain sudah memakai kunci baru.
    Cari kepegawaian dengan dua baris hidup dan mask yang sama, pensiunkan salah satunya, lalu
    panggil rotasi lagi.

**Yang tidak dicegah.** Siapa pun yang dapat menjalankan SQL sebagai `awcms_app` memilih
aktor yang dibaca trigger, jadi sesi itu dapat menambah rekening sebagai satu orang dan
menyetujuinya sebagai orang lain. Ia tidak punya kunci: reveal menolak nilai yang ditulisnya
sendiri. Ia juga dapat menimpa ciphertext yang tersimpan, dan nomornya lalu hanya kembali dari
backup atau dengan memasukkannya lagi. Siapa pun yang dapat membaca environment proses web memiliki kuncinya. Dan #960
masih harus menolak atau menandai run yang kepegawaiannya mengganti rekening setelah
persetujuan.

### 7.2 Periode, run, baris, slip gaji

`awcms_hr_payroll_periods`: `period_key` (`2026-10`), `starts_on`, `ends_on`,
`pay_date`, `status` (`open`, `locked`, `voided`), cap kunci dan cap batal. **Satu tenant punya satu kalender**:
satu periode per kunci bulan, paling lama 62 hari, tidak pernah tumpang tindih; perhitungan run
reguler juga mensyaratkan tepat satu bulan (§7.3). **Tenant
yang punya staf mingguan sekaligus bulanan belum didukung.** Periode tidak dapat disunting
atau dihapus. Periode yang salah ketik **dibatalkan** selama masih terbuka, dengan kode
alasan (`POST /periods/{id}/void`, izin `periods.create`): bulan dan hari-harinya bebas
lagi, barisnya tetap ada di daftar, dan ia tidak menutup tanggal apa pun. Pembatalan
bersifat final. Periode dikunci (`POST /periods/{id}/lock`, izin `periods.lock`) hanya bila
hari terakhirnya hari ini atau sebelumnya dan setiap periode sebelumnya yang tidak
dibatalkan sudah terkunci. Kunci menutup setiap tanggal sebelum akhir periode, jadi mengunci
periode jauh yang salah ketik akan menutup semuanya. Setiap run di dalamnya sudah dibayar,
dibalik, atau dibatalkan, atau merupakan pembalikan yang sudah final; run final yang belum
dibayar masih dihitung terbuka. Pada mode ketat, orang yang mengunci tidak menyiapkan,
menyetujui, memfinalkan, atau membayar run periode itu. Database menolak penguncian bila ada
run berstatus draft, calculated, atau approved; syarat lainnya diperiksa route, di bawah
kunci yang ditunggu setiap run dan periode baru. Periode hanya boleh dibatalkan selama tidak ada run yang merujuknya,
dalam keadaan apa pun, termasuk run yang dibatalkan: sebuah run tidak boleh kehilangan
bulan yang menjadi dasarnya. Database menolaknya.
**Tidak ada unlock**; kesalahan
di periode terkunci dikoreksi dengan reversal, dengan koreksi mengalir sebagai baris
penyesuaian ke periode terbuka berikutnya. `awcms_hr_payroll_runs`: `period_id`,
`run_no`, `kind` (`regular`, `off_cycle`, `reversal`), `status`, id **versi aturan**
dan versi kompensasi yang dipakai (snapshot), hitungan dan total (`numeric`, string
desimal di wire), dan satu cap aktor per transisi. `awcms_hr_payroll_run_lines`:
`run_id`, `employment_id`, `element_code`, `element_kind` (`earning`, `deduction`,
`employer_contribution`, `withholding`), `amount`, `basis`, `rule_version_id`,
ditambah **input non-pribadi** yang dipakai (menit kerja, jumlah unit) — tidak pernah
salinan gaji di luar jumlah itu sendiri. `awcms_hr_payslips`: satu per kepegawaian
per run, diturunkan saat finalisasi, **immutable**, `released_at` (distempel saat
pembayaran dicatat; pegawai melihatnya sejak saat itu), `acknowledged_at` (bagian 7.6).
Rincian slip dibaca dari baris.
Slip reguler unik per `(tenant, period, employment)` selama belum di-reverse:
pegawai dibayar sekali per periode per run reguler.

**Sudah dibangun (#957, irisan kedua, `sql/1153`): run, baris, jenis potongan, dan log
event.** Tabelnya memegang aturan §7.4, §7.5, dan §8 sebagai trigger dan constraint.
Route siklus hidupnya ada di bawah. Sebuah baris dapat menyebut versi aturan yang dipakainya
(§7.3). Pembalikannya (`sql/1154`) ada di §7.4.

- Run lahir sebagai draft kosong pada periode terbuka. Baris ditambah atau dihapus selama
  run berstatus draft atau calculated dan tidak pernah disunting. Pembaruan yang
  membiarkan run `calculated` tetap `calculated` adalah perhitungan baru: revisinya naik.
- **Baris yang dihapus tetap ada di tabel** beserta siapa yang menghapusnya dan kapan
  (`removed_at`, `removed_by`). Baris itu tidak dihitung di total maupun pemeriksaan mana
  pun, kecuali bahwa penulisnya dan penghapusnya ikut menyiapkan run. Tidak ada yang
  menghapus baris dari tabel. Menghapus baris lalu menulis baris yang sama lagi menahan
  persetujuan sampai run dihitung ulang.
- Database yang menjumlahkan baris. Tidak seorang pun dapat dibayar kurang dari nol, dan
  seorang pegawai ada di satu run reguler per periode.
- **Potongan menyebut jenis potongan yang sudah terbit** (`awcms_hr_payroll_deduction_types`,
  L-C4). Tenant menulis dasar hukumnya dan menyatakan apakah satu dokumen mencakup setiap
  pemakaian atau tiap baris menyebut dokumennya sendiri. Orang kedua yang menerbitkannya. Menerbitkan dan mencabut perlu verifikasi ulang (step-up) yang masih baru, seperti menyetujui gaji (ADR-0141 bagian 6 hanya menyebut yang terakhir); menolak usulan gaji tidak.
  Produk tidak membawa jenis apa pun.
- Setiap langkah run menulis satu baris di `awcms_hr_payroll_run_events` dari trigger, tanpa
  jumlah. Database menolak event yang tidak mengulang isi run-nya, dari mana pun asalnya.
- **Aplikasi menulis run dan event** (`sql/1400`), **menyisipkan baris** (`sql/1460`),
  menandainya dihapus pada hitung ulang (`sql/1530`), dan hanya membaca persetujuan netting.
  Haknya atas run berlaku untuk seluruh barisnya; trigger menolak setiap langkah yang tidak ada di §8 dan setiap angka atau stempel
  yang dikirim.
- **Belum ada pemusnahan yang dapat melewati trigger ini.** Penghapusan setelah sepuluh
  tahun butuh jalannya sendiri (#1447).

**Sudah dibangun (#960, irisan pertama, `sql/1400`): langkah-langkah run sebagai route
API.** Membuat draft kosong, membatalkan, menyetujui, memfinalkan, mencatat pembayaran,
meminta pembalikan, mengunci periode, dan menampilkan daftar event sebuah run.

- **Pembalikan dihitung** oleh irisan kedua (di bawah), **run reguler** oleh irisan keenam
  (§7.3). Tidak ada route yang menghitung run off-cycle, jadi run seperti itu hanya dapat
  dibatalkan.
- Menyetujui, memfinalkan, dan membayar menyebut `calculationRevision` yang dibaca. Nilai
  lain dijawab `409`. Database memintanya untuk persetujuan dan finalisasi; untuk pembayaran
  hanya route yang memintanya.
- Sebuah langkah menunggu baris run-nya, jadi dari dua orang yang mengambil langkah yang sama
  satu berhasil dan yang lain mendapat `409`.
- Menyetujui, memfinalkan, membayar, dan membalik membutuhkan faktor terdaftar dan step-up
  yang baru (ADR-0141 §6). Penguncian periode tidak bisa dibatalkan, jadi orang yang punya
  faktor terdaftar juga membutuhkan step-up yang baru untuknya (ADR-0141 §4); pendaftaran
  tidak diwajibkan, dan baris audit lalu berbunyi `not_enrolled`. Membuat dan membatalkan
  tidak meminta keduanya: tidak ada uang yang berpindah, dan run yang dibatalkan diganti
  dengan draft baru.
- **Siapa yang tidak boleh membatalkan pembalikan.** Membatalkan pembalikan membuat
  pembayaran asli tetap berlaku, jadi orang yang dibayar run asli maupun orang yang
  membayarnya tidak boleh membatalkannya, dan siapa pun yang membatalkan pembalikan sebuah
  run tidak mencatat pembayaran run itu. Database memegang kedua aturan ini
  (`awcms_hr_payroll_runs_people_guard`, `sql/1400`).
- Pembayar asli boleh memfinalkan pembalikan atas pembayarannya sendiri.
- Mutasi menjawab dengan tanda terima bertopeng: tanpa total, tanpa hitungan, tanpa orang.
  Daftar event menunjukkan siapa yang mengambil tiap langkah dan membutuhkan `runs.read`;
  setiap pembacaannya dicatat.
- Pembayaran adalah fakta yang dicatat. Route-nya tidak memanggil bank.
- **Irisan #960 berikutnya:** perhitungan run off-cycle, slip gaji, netting klaim dan
  persetujuannya, run pengganti, rekonsiliasi, port kehadiran dan komisi, dan keterlambatan
  bayar.

**Sudah dibangun (#960, irisan kedua, `sql/1460`): perhitungan pembalikan**
(`POST /runs/{id}/calculate`, izin `runs.calculate`).

- Tanpa body. Dalam satu transaksi database menyalin negasi setiap baris hidup run asli,
  menambah satu klaim (`recovery`, `overpayment`, basis `original_net`) per pegawai sebesar
  yang diterimanya bila run asli sudah dibayar, dan membawa run ke `calculated`. Tidak ada
  jumlah yang lewat kode aplikasi, dan tidak ada tarif atau aturan yang diterapkan.
- Hanya run `draft` berjenis `reversal`: jenis lain `409 RUN_CALCULATION_NOT_AVAILABLE`,
  keadaan lain `409 RUN_INVALID_STATE`. Dihitung sekali, karena run asli sudah beku.
- Ditolak untuk peminta pembalikan (R × C) dan untuk orang yang dibayar run itu. Pemeriksaan
  peminta, penerima gaji, dan negasi yang tepat juga dipegang trigger `sql/1154`.
- Tanpa step-up dan tanpa faktor terdaftar: izinnya tidak termasuk daftar ADR-0141 §6.
  Menyetujui dan memfinalkan pembalikan meminta keduanya.
- **Belum tercakup:** batas laju atau batas jumlah baris satu perhitungan (temuan PS-16).
  Ukurannya sebesar run asli, dan perhitungan yang melewati batas waktu statement tidak
  menulis apa pun.

**Sudah dibangun (#960, irisan ketiga, `sql/1470`): rekening pembayaran yang berubah
sesudah persetujuan (PS-12; keputusan pemilik, 1 Januari 2027).** `finalize` dan `pay`
menjawab `409 RUN_PAYOUT_ACCOUNT_CHANGED`.

- **Berubah** artinya: untuk kepegawaian yang dibayar run itu (baris hidupnya berjumlah
  bersih lebih dari nol), sebuah rekening mulai berlaku setelah `approved_at` run, atau
  rekening yang sedang berlaku dipensiunkan setelahnya. Rekening pertama dan nomor yang sama
  yang ditambahkan lagi ikut dihitung. Usulan yang tidak disetujui dan rotasi kunci tidak.
  Perubahan antara perhitungan dan persetujuan tidak.
- Pembalikan tidak memindahkan uang dan tidak pernah ditolak karena ini.
- **Jalan keluarnya run baru, hanya bila belum ada uang yang dikirim.** Tidak ada langkah
  dari `approved` atau `finalized` kembali ke `calculated`. Run yang disetujui dibatalkan;
  run yang difinalkan dibalik. Run baru dihitung dan disetujui. Periode dengan run terbayar yang
  sudah dibalik tidak menerima perhitungan reguler baru sampai run pengganti dibangun (§7.3).
- **Uang sudah dikirim tetapi belum dicatat.** `pay` mencatat transfer yang dilakukan di luar
  sistem, jadi catat bersamaan dengan transfernya. Bila uang sudah keluar lebih dulu, jangan
  membatalkan atau membalik: sistem melihat run belum dibayar, pembalikannya tanpa klaim, dan
  run baru membayar semua orang lagi. **Pertanyaan terbuka, diputuskan sebelum payroll
  dinyalakan:** cara mencatat pembayaran yang sudah terjadi ketika aturan ini menolaknya.
- Jawaban dan baris audit (`hr_payroll.run.payout_account_changed`, `critical`, berisi run,
  periode, dan langkahnya) tidak menyebut rekening maupun pegawai. Siapa mengubah rekening
  mana ada di baris audit rekening.
- **Konkurensi.** Approve, finalize, dan pay mengambil share lock atas kepegawaian di run,
  yang lebih dulu dikunci oleh setiap penulis rekening pembayaran. Sebuah langkah menunggu
  perubahan yang sedang ditulis; perubahan yang datang kemudian diberi stempel kemudian.
  Perubahan sesudah pembayaran tidak dicakup apa pun di sini.
- **Batas: rotasi kunci.** Rotasi menulis ulang nomor tersimpan tanpa stempel apa pun, jadi
  aturan ini tidak melihatnya. SQL yang berjalan sebagai peran aplikasi dapat menimpa
  ciphertext seolah-olah rotasi (`sql/1391`); itu tidak terlihat di sini.
- **Batas: jam dinding.** Aturan ini membandingkan stempel waktu server database
  (`clock_timestamp()`). Bila jam dimundurkan, atau failover jatuh ke server yang jamnya
  tertinggal, perubahan sesudah persetujuan bisa berstempel lebih awal dan luput.
- Slip mencatat rekening yang disetujui saat ia diturunkan (#961, bagian 7.6), bukan yang
  dilihat perhitungan. Baris tidak mencatat rekening.

**Perhitungan membaca kehadiran dan komisi sebagai snapshot**: ringkasan kehadiran
(menit kerja dan lembur) dan akrual komisi payable dibaca **lewat dua port internal
keluarga** (bentuk ditunda ke PR fase 3) saat perhitungan dan dicatat pada baris.
Koreksi kehadiran kemudian tidak pernah mengubah run finalized; ia mengalir ke
periode berikutnya.

### 7.3 Aturan sebagai data berlaku-efektif

`awcms_hr_pay_rule_sets` / `awcms_hr_pay_rule_versions` mengikuti pola modul pajak
(ADR-0127): versi immutable setelah diterbitkan, berlaku-efektif, dan diterbitkan
dengan maker/checker. Versi diambil dari **himpunan jenis perhitungan tertutup** —
`fixed`, `percent` (dengan floor/cap), `progressive_bracket` (tingkat marginal),
`lookup` (kategori dan rentang basis memilih tarif) — atas komponen run yang diberi
nama (bruto, dasar kena pajak, dasar iuran). **Tidak ada mesin ekspresi dan tidak
ada `eval`**. Mesinnya **netral yurisdiksi**: tidak memuat tarif, batas, kategori,
maupun nama regulasi.

**Profil Indonesia (data aturan, bukan konstanta).** Isu menyebut PPh 21 menurut
PMK 168/2023, PP 49/2025, dan BPJS. Paket ini tidak menegaskan isinya: parameter
(bracket pemotongan bulanan menurut kategori status dengan penyesuaian berkala, tarif
iuran dan batas upah, pengali lembur, tunjangan hari raya) harus **ditranskripsi dari
teks regulasi oleh peninjau bernama, dengan kutipan dan tanggal berlaku disimpan pada
versinya**, dan regulasi berikutnya datang sebagai **versi baru**, tidak pernah
suntingan. **Keputusan pemilik O4 (dijawab 2026-10-10, DoR awcms-one): profil
payroll Indonesia dimiliki masing-masing konsumen.** Upstream hanya mengirim
**mesin dan berlaku-efektif** serta **tanpa tarif, batas, kategori, maupun teks
regulasi Indonesia** — bukan sebagai data seed dan bukan sebagai paket data repo
ini. Konsumen yang membutuhkan profil itu menyusunnya sebagai versi aturan di
repositorinya sendiri di bawah aturan provenans di atas (peninjau bernama,
kutipan, dan tanggal berlaku pada setiap versi) dan bertanggung jawab atas
isinya. Hanya pengguna tenant yang menerbitkan versi; operator boleh menyiapkan draf
(ADR-0201). Cakupan profil itu (hanya PPh 21, atau juga BPJS, lembur, dan
tunjangan hari raya) karenanya keputusan konsumen, bukan upstream; regulasi yang
disebut di atas menggambarkan apa yang akan ditranskripsi profil konsumen dan
bukan komitmen paket ini.

**Ditambahkan 27 Desember 2026 (ADR-0201); dibangun bertahap di bawah (#958).** Tiap jenis
aturan menyimpan `selection_basis`: tanggal terutang untuk pajak, periode kerja untuk upah
dan lembur, bulan iuran untuk BPJS. Versi punya `effective_to` yang boleh kosong dan
`transition_note`; periode tanpa versi membuat run gagal tertutup. Pembulatan juga boleh
berlaku pada dasar antara, dengan satuan seperti 1.000. Menerbitkan versi bertanggal di
dalam periode final mendaftar run yang terdampak dan mewajibkan keputusan tercatat untuk
tiap run. Layarnya menyatakan: "Platform tidak membawa tarif. Pemberi kerja memeriksa dan
menerbitkan setiap aturan dan tetap bertanggung jawab kepada pegawai, kantor pajak, dan
BPJS."

**Sudah dibangun (#958, bagian pertama, `sql/1240` dan `domain/hr-payroll-pay-rules.ts`).**
Dua tabel dan mesin murni.

- Set menyimpan kode dan `selection_basis`-nya (`due_date`, `work_period`,
  `contribution_month`). Versi adalah draf yang hanya disunting penulisnya, diterbitkan
  orang kedua (bukan penulis dan bukan penyunting terakhir, juga di balik login lain),
  lalu tidak pernah berubah. Setiap suntingan draf
  menaikkan `revision`, agar route penerbitan dapat menyebut apa yang sudah dibaca.
- **Paling banyak satu versi berlaku karena urutan pemilihan**, bukan karena trigger
  tumpang tindih seperti disebut di atas: di antara versi terbit yang mulai pada atau
  sebelum tanggal itu, `effective_from` terakhir menang, lalu penerbitan terakhir. Baris
  terbit tidak pernah ditutup atau ditulis ulang, jadi versi yang salah dikoreksi oleh
  versi lain dengan tanggal mulai yang sama. `effective_to` eksklusif; pemenang yang sudah
  berakhir tidak menyisakan versi berlaku, dan versi lama tidak hidup kembali. Mesin
  menolak dua versi dengan tanggal mulai dan waktu terbit yang sama, serta tanggal apa pun
  yang bukan tanggal kalender nyata.
- Periode kerja atau bulan iuran membutuhkan SATU versi untuk semua harinya. Bila aturan
  berubah di dalamnya, mesin berhenti. Hari mana yang seharusnya menentukan, atau cara
  membagi periode, belum diputuskan.
- Aturan persentase punya batas untuk dasar dan untuk hasil; pembulatan (`half_up`,
  `half_even`, `down`, `up` ke kelipatan satuan) berlaku pada dasar dan pada hasil. Tarif
  berupa pecahan. Lookup memakai tarif barisnya atas seluruh dasar.
- **Sudah dibangun (#958, bagian kedua, `sql/1350`).** Baris run punya `rule_version_id`
  yang opsional. Database hanya menerima versi terbit milik tenant, baris pembalikan
  mengulang versi baris yang dinegasikannya, dan baris tidak pernah disunting, jadi versi
  yang terbit kemudian tidak dapat mengubah run final. Digest total sebuah run
  mencakup versi yang dicatat (`sql/1351`). Penerbitan menulis
  `content_digest`, SHA-256 atas ketentuannya, dan baris baru ditolak bila ketentuannya
  tidak lagi cocok. Digest menunjukkan suntingan oleh peran berhak istimewa yang
  meninggalkannya, bukan suntingan yang juga menulis ulang digest.

**Sudah dibangun (#958, bagian ketiga, `sql/1380`, `sql/1381`): menulis aturan, dan
keputusan atas run final.** Route-nya di `/api/v1/hr-payroll/pay-rule-sets`, dengan
`rules.read`, `rules.create`, dan `rules.publish`. Ketentuannya dibaca mesin saat draf dan
sekali lagi saat penerbitan.

- **Satu pernyataan menerbitkan versi:** sebuah baris di
  `awcms_hr_payroll_rule_publications`, yang menyebut revisi yang sudah dibaca. Siapa yang
  menerbitkan dan kapan tercatat di versinya. Baris itu tidak pernah diubah atau dihapus.
- **Apa yang menghentikan cara lain untuk menerbitkan, dan apa yang tidak.** Versi menjadi
  terbit, dan keputusan ditulis, hanya dari dalam sebuah trigger. Jadi pernyataan yang dikirim
  pemanggil ke tabel itu ditolak, juga dari pemiliknya. SQL yang dikirim seseorang
  dengan login aplikasi itu sendiri tidak terhenti olehnya: trigger pada tabel sementara
  juga sebuah trigger. Ia dapat menerbitkan versi tanpa keputusan, dan menulis keputusan tanpa
  penerbitan. Database menolak penulis, penyunting terakhir, dan sesi dukungan sebagai **pelaku
  yang disebut**, dan sesi yang mengirim SQL sendiri juga memilih nama itu. Tidak ada route yang
  mengirim SQL seperti itu.
- **Tepat satu keputusan per run terdampak yang sudah final saat itu.** Yang terdampak adalah
  run final atau sudah dibayar, yang belum dibalik, yang hari terakhir periodenya yang
  dihitung jatuh pada atau sesudah awal versi. Hari itu mengikuti `selection_basis` set-nya:
  - `work_period`: hari terakhir periode;
  - `due_date`: yang lebih akhir antara hari itu dan tanggal bayar, karena run dari periode
    sebelumnya dapat dibayar setelah versi mulai berlaku;
  - `contribution_month`: hari terakhir bulan dari tanggal yang lebih akhir itu, karena versi
    harus berlaku sebulan penuh dan bulan iuran sebuah run belum dicatat.
- **Akhir sebuah versi tidak memperpendek daftar.** Versi lama tidak hidup kembali saat sebuah
  versi berakhir, jadi setiap periode sesudahnya tanpa aturan.
- **Yang dicatat:** `no_correction` atau `correct_by_reversal` dengan alasan 3 sampai 250
  karakter, di `awcms_hr_payroll_rule_run_decisions`. Bila ada yang kurang atau berlebih, jawabannya
  409 beserta daftar run-nya: id, periode, dan status, tanpa orang dan tanpa jumlah.
  Database melakukan pemeriksaan yang sama di bawah kunci finalisasi, jadi run yang
  difinalkan pada saat yang sama tidak dapat lolos.
- **Yang diuji periodenya, bukan barisnya.** Aturan yang baru, atau yang gagal dipakai
  sebuah run, tidak meninggalkan jejak pada baris, dan justru run itulah yang mungkin
  salah. Jadi daftarnya lebih lebar daripada run yang jumlahnya berubah; `no_correction`
  adalah jawaban untuk sisanya.
- **Keputusan adalah catatan. Ia tidak memulai pembalikan**; itu dilakukan pemegang
  `runs.reverse` (#960). **Jangan menyebut orang di alasan atau kutipan:** keduanya disimpan
  selama versinya, dan tidak ada penghapusan yang menjangkau isinya.
- **Batas di database:** 200 set per tenant dan 500 versi per set. API menerima
  paling banyak 200 keputusan per penerbitan; versi yang berdampak pada lebih banyak run memerlukan
  tanggal mulai yang lebih akhir.
- **Hanya pengguna tenant yang menerbitkan.** Sesi dukungan ditolak di pemeriksaan akses dan
  oleh trigger. **Operator yang memegang login biasa milik tenant tidak dapat dibedakan**:
  tidak ada penanda di skema. Tidak memberikan `rules.publish` kepada operator adalah
  kewajiban tenant.
- Draf tidak dapat dibuang: database tidak pernah menghapus versi. Draf itu tetap ada tanpa
  dipakai.

**Terbuka, perlu diputuskan:**

- **Untuk #960:** run yang dihitung atau disetujui sebelum penerbitan dan difinalkan
  sesudahnya tidak ada di daftar. Finalisasi harus memeriksa bahwa versi pada barisnya masih
  berlaku.
- **Untuk #960:** bulan iuran sebuah run. Sampai itu dicatat, yang dihitung adalah bulan
  paling akhir yang mungkin, jadi daftarnya dapat memuat run yang tidak terdampak.
- **Untuk #960:** tanggal jatuh tempo sebuah run. Sampai itu dicatat, yang dihitung adalah
  tanggal bayar yang direncanakan, jadi run yang dibayar lebih lambat dari rencana, sesudah
  awal versi, tidak ada di daftar.
- **Pilihan yang belum dibangun:** fungsi dengan hak pemiliknya (`SECURITY DEFINER`) yang
  menerbitkan, dan UPDATE status serta INSERT keputusan dicabut dari login aplikasi. Itu menutup
  jalan lewat tabel sementara di atas. Fungsi itu juga butuh entri di daftar fungsi serupa yang
  ditinjau pada batas payroll, jadi ia keputusan tersendiri. Mencabut hak membuat tabel
  sementara dari login itu menutup jalan yang sama. Keduanya tidak menghentikan sesi yang
  memilih sendiri pelakunya.
- Batas 200, 500, dan 200, panjang alasan 250 karakter (200 keputusan sepanjang itu muat dalam
  batas badan 128 KiB pada aksara dua byte per karakter), serta siapa yang boleh membaca run terdampak (kini: siapa yang
  boleh menerbitkan), adalah pilihan perubahan ini.
- Berapa lama set, draf, versi yang tidak dipakai run mana pun, penerbitan, dan keputusan
  disimpan: ADR-0201 tidak mencantumkannya. Tidak ada yang menghapusnya (§10).

**Sudah dibangun (#960, irisan keempat, `sql/1490`): set aturan menyatakan elemennya
(keputusan pemilik, 1 Januari 2027).** Set baru menyebut `elementKind` (`earning`,
`deduction`, `withholding`, atau `employer_contribution`; `deduction` sejak `sql/1510`) dan
`elementCode` di samping kode dan `selection_basis`. Database mewajibkan keduanya,
mencadangkan kode `base_pay`, tidak pernah mengubahnya, dan menolak baris run yang menyebut
versi set itu dengan jenis atau kode lain. Set yang dibuat sebelum `sql/1490` tidak punya
keduanya dan tidak dapat diberi.

**Sudah dibangun (#960, irisan kelima, `sql/1510`, `sql/1511`): hal yang harus diberitahukan
kepada perhitungan.** Perhitungan run reguler membacanya.

- **Dasar.** Set `earning` baru menyatakan `countsInGross` dan `countsInTaxable`. Set lain
  boleh menyatakan `ruleBase` (`gross` atau `taxable`), dan wajib sebelum menerima aturan
  selain `fixed` (409 `PAY_RULE_BASE_REQUIRED`, dan sebuah trigger). Set tidak pernah diubah,
  jadi set yang dibuat tanpa pernyataan ini harus dipensiunkan dan diganti.
- **Potongan.** Set `deduction` memakai kode jenis potongan terbit dengan `evidenceScope`
  `type`. Ini diperiksa rute saat set dibuat, bukan oleh database, dan perhitungan harus
  menanyakannya lagi.
- **Setelan perhitungan.** `GET`, `PUT /pay-calculation-settings` (`rules.read`,
  `rules.publish` dengan step-up): apakah `base_pay` masuk dasar bruto dan dasar kena pajak,
  serta satuan pembulatan half up gaji pokok prorata. Tidak ada nilai bawaan. Sesi dukungan
  tidak dapat mengaturnya.
- **Pemensiunan.** `rules.retire` (berisiko tinggi, faktor terdaftar, step-up baru):
  `POST /pay-rule-sets/{id}/retirement` mengusulkan hari pertama set tidak lagi berlaku;
  `.../confirm` dan `.../withdraw` memutuskannya. Orang lain yang mengonfirmasi, juga di balik
  login lain, dan bukan sesi dukungan. Pemensiunan terkonfirmasi tidak pernah berubah. Satu
  set punya paling banyak satu usulan terbuka atau terkonfirmasi, dan satu orang mengusulkannya
  paling banyak 5 kali dalam 24 jam. Set dengan pemensiunan terkonfirmasi, juga yang
  bertanggal di masa depan, tidak menerima draf baru maupun penerbitan (409
  `PAY_RULE_SET_RETIRED`, dan sebuah trigger).
  Tanggalnya boleh di masa lalu, tetapi tidak bila run final atau terbayar, yang tidak
  dibalik, dari periode mulai tanggal itu memakai set tersebut (409
  `PAY_RULE_SET_USED_AFTER_DATE`; diperiksa rute di bawah lock payroll tenant, bukan oleh
  trigger). Pemegang `rules.retire` tidak boleh menyetujui run.

**Sudah dibangun (#960, irisan keenam, `sql/1530`, `sql/1531`): perhitungan run reguler**
(keputusan pemilik 1 Januari 2027). `POST /runs/{id}/calculate` menerima run reguler draft
atau terhitung, berulang bila diminta. Sakelar adendum DPIA (#1449) tetap menolak setiap
pemanggil sampai deployment mencatat persetujuannya.

- **Siapa yang dibayar.** Setiap kepegawaian yang tidak dihapus, direkrut paling lambat akhir
  periode, dan tanggal pemberhentiannya tidak sebelum awal periode. **Tanggal pemberhentian
  (`terminated_on`) adalah hari kerja terakhir dan dibayar** (keputusan pemilik). Nilainya
  `effectiveFrom` dari masa `terminated`.
- **Satu periode tepat satu bulan** (keputusan pemilik): berakhir sehari sebelum tanggal yang
  sama di bulan berikutnya, misalnya 26 Maret sampai 25 April. Awal yang tanggalnya tidak ada
  di bulan berikutnya (31 Januari) tidak punya tanggal itu, jadi tidak ada periode dengan awal
  tersebut yang diterima; arti satu bulan dari sana belum diputuskan. Run reguler untuk
  periode seperti itu ditolak saat dibuat (409 `RUN_PERIOD_NOT_ONE_MONTH`), karena periode
  yang punya run apa pun, termasuk yang dibatalkan, tidak dapat di-void; periodenya sendiri
  tetap diterima.
- **Gaji pokok** ditulis sebagai `earning` / `base_pay` dari versi gaji disetujui yang berlaku
  pada tiap hari. Mulai, berakhir, atau berubah di dalam periode diprorata dengan hari
  kalender; hanya jumlah demikian yang dibulatkan half up ke satuan yang ditetapkan, dan
  baris satu orang berjumlah sama dengan total yang dibulatkan. Periode penuh memakai jumlah
  tersimpan.
- **Aturan.** Setiap set dengan versi terbit berlaku untuk semua orang, kecuali yang
  dipensiunkan mulai tanggal pada atau sebelum periode dan yang versi pertamanya mulai
  belakangan. Pendapatan lebih dulu; gaji pokok dan setiap pendapatan masuk dasar bruto dan
  kena pajak sesuai tandanya; set lain dihitung dari dasar yang dinyatakannya. Jumlah aturan
  tidak diprorata.
- **Tanggal pemilihan.** `work_period`: periode. `due_date`: tanggal bayar rencana,
  satu-satunya jatuh tempo yang dicatat. `contribution_month`: bulan awal, akhir, dan tanggal
  bayar harus memberi jawaban yang sama.
- **Temuan.** Yang belum pasti menjadi temuan, bukan tebakan. Temuan tentang aturan atau
  setelan menahan seluruh run: `calculation_settings_missing`, `period_not_one_month`,
  `no_one_to_pay`, `rule_set_undeclared`, `rule_set_ended`,
  `rule_changes_inside_period`, `rule_set_retires_inside_period`,
  `contribution_month_ambiguous`, `rule_needs_base_on_earning`, `rule_base_missing`,
  `lookup_category_unknown`, `deduction_type_unusable`, `element_shared_by_sets`,
  `rule_unreadable`. Temuan tentang orang menahan orang itu: `processing_restricted`,
  `employment_deleted` (kepegawaian yang dihapus lunak dan punya hari di periode),
  `multiple_employments` (satu profil punya lebih dari satu kepegawaian di periode, baik
  tumpang tindih maupun berurutan),
  `employment_status_undecided` (masa `on_leave` atau `suspended` menyentuh periode),
  `compensation_missing`, `compensation_gap`, `currency_mismatch`, `pay_basis_unsupported`
  (`daily`, `hourly`), `amount_out_of_range`, `deductions_exceed_earnings`,
  `deduction_limit_exceeded` (potongan melebihi separuh pendapatan dikurangi pemotongan
  pajak).
- **Persetujuan dan finalisasi.** Run reguler memerlukan catatan perhitungan untuk revisi
  perhitungannya saat ini (409 `RUN_CALCULATION_RECORD_MISSING`, dan sebuah trigger). Run
  yang perhitungan terbarunya punya temuan tidak disetujui (409 `RUN_FINDINGS_OPEN`, dan
  sebuah trigger). Persetujuan dan finalisasi ditolak bila orang, tanggal, masa kerja, versi
  gaji, atau setelan yang dibaca berbeda dari saat perhitungan, menurut digest di catatan
  (409 `RUN_INPUTS_CHANGED`; keputusan pemilik), dan bila aturan yang kini berlaku berbeda
  dari yang dipakai: penerbitan, set baru, pemensiunan terkonfirmasi, atau jenis potongan
  yang berubah (409 `RUN_RULES_CHANGED`). Run terhitung dihitung ulang; run yang sudah
  disetujui dibatalkan dan dibuat ulang. Kedua perbandingan itu milik aplikasi, bukan
  database. Persetujuan, finalisasi, dan pembayaran menanyakan apakah pemrosesan seseorang di
  run itu dibatasi (ADR-0203).
- **Pembatasan yang dipasang setelah uang dikirim.** Pembayarannya lalu tidak dicatat
  (409 `RUN_PROCESSING_RESTRICTED`). **Jangan membalik run yang sudah final untuk melewati
  ini**: pembalikan bisa berujung bayar dua kali. Keputusan pemilik: langkah "konfirmasi
  bayar" yang diaudit (faktor kedua, orang kedua, baris audit critical) akan mencakup kasus
  ini. Langkah itu belum dibangun, dan harus ada sebelum payroll dinyalakan.
- **Catatan.** Tiap perhitungan menyimpan setelan, periode, tanggal bayar, dan versi aturan
  beserta tanggal pemilihannya (`awcms_hr_payroll_run_calculations`), serta temuannya
  (`awcms_hr_payroll_run_findings`), append-only. `GET /runs/{id}/calculation` mengembalikan
  yang terbaru dan memerlukan `run_lines.read`; pembacaannya dicatat. Baris membawa versi
  gaji dan aturan.
- **Ditolak:** orang yang dibayar run itu (`OWN_PAY_FORBIDDEN`), run reguler terhitung kedua
  pada periode yang sama, periode dengan run terbayar yang sudah dibalik (run pengganti belum
  dibangun), dan lebih dari 1000 karyawan, 20000 baris, atau 50 perhitungan untuk satu run.

**Terbuka, belum diputuskan** (perhitungan menahan atau menolak bila bisa):

1. **Run `off_cycle`.** (a) tidak dihitung dari set, baris diisi lewat rute (rekomendasi);
   (b) pemanggil menyebut set yang dipakai. Tidak dihitung.
2. **Dua set dengan satu elemen.** (a) diizinkan, dua baris (rekomendasi); (b) ditolak.
   Ditahan sebagai `element_shared_by_sets`.
3. **Aturan selain `fixed` pada set `earning`.** Ditahan sebagai `rule_needs_base_on_earning`.
4. **Setelan perhitungan diubah oleh satu orang.** Menerbitkan aturan butuh dua orang.
5. **Periode yang mulai pada tanggal yang tidak ada di bulan berikutnya** (di atas). Ditahan.
6. **`on_leave` dan `suspended`,** serta apakah kepegawaian tanpa versi gaji seharusnya
   menahan run. Keduanya menahan.
7. **Dua kepegawaian satu orang dalam satu periode.** Ditahan sebagai `multiple_employments`.
8. **Kepegawaian yang dihapus lunak dan punya hari di suatu periode** menahan setiap run yang
   mencakup hari itu.
9. **Tanggal jatuh tempo dan bulan iuran** tidak dicatat; lihat tanggal pemilihan di atas.

**Belum diselaraskan di bagian lain keluarga (`terminated_on` sebagai hari kerja terakhir).**
Penjaga event kehadiran (`sql/198`) menolak event yang bukan koreksi begitu pemberhentian
dicatat, juga pada hari kerja terakhir. Pembaca masa kerja melihat status `terminated` sejak
hari itu. Pembaca yang menganggap `terminated_on IS NULL` berarti "bekerja" memperlakukan
kepegawaian sudah berakhir sejak dicatat. Tidak satu pun diubah di sini.

**Belum dibangun:** baris mana yang wajib menyebut versi pada run yang dibuat dengan cara
lain; langkah "konfirmasi bayar" yang diaudit sebelum pembayaran diaktifkan; batas laju per
orang untuk perhitungan; run pengganti dan netting klaim; peninjau bernama untuk sebuah versi;
dan layar dengan pernyataan tanggung jawabnya. Penghapusan atau ekspor subjek menyebut tabel
temuan sebagai ditahan.

### 7.4 Finalisasi, imutabilitas, dan koreksi

Run finalized immutable **di database**: trigger hanya mengizinkan transisi di §8
dan, per transisi, hanya kolom cap; `awcms_app` tidak memegang DELETE dan tabel
baris dibekukan sejak `approved`. **Koreksi adalah reversal:** run `reversal`
memposting baris yang meniadakan yang asli (merujuknya), yang asli diberi cap
`reversed`, dan run reguler baru menghitung ulang. Tidak ada yang disunting. Angka
run finalized dapat direproduksi dari snapshot-nya (versi aturan, versi kompensasi,
input kehadiran dan komisi), dan pembacaan rekonsiliasi (§14) membuktikan baris
berjumlah total run dan slip berjumlah baris.

**Membalik run yang sudah dibayar (temuan PS-02(b); Amendemen A1
ADR-0136, diterima 27 Desember 2026).** Pembalikan
run yang **sudah dibayar** tidak pernah "membatalkan pembayaran" uang dan tidak
pernah membuka kembali akrual komisi yang dikonsumsi run itu. Dalam run `reversal`
ia memposting baris yang menegasikan aslinya dan satu baris **pemulihan** per
employment (`element_kind = recovery`, jumlah negatif) yang **dinetto di periode
terbuka berikutnya** hanya setelah persetujuan tersendiri atas netting itu. Run
reguler **pengganti** lalu hanya membayar **selisih** antara jumlah yang benar dan
yang semula dibayar, sehingga karyawan tidak pernah dibayar uang yang sama dua kali.
Pemulihan yang menurut hukum atau kebijakan pemberi kerja tidak boleh dinetto
ditangani di luar mesin dan dicatat sebagai penyesuaian; mesin tidak memutuskan
itu. Pembalikan run yang **finalized tetapi belum dibayar** tidak butuh pemulihan:
pembayaran tidak pernah terjadi, dan run pengganti adalah satu-satunya pembayaran.
Akrual dari run berbayar yang dibalik tetap `paid`; pemulihan, bukan akrual yang
dibuka kembali, yang membawa selisihnya (kendali yang harus dihormati #962).

**Batasnya (L-C3, PP 36/2021 Pasal 63 dan 65).** Netting tidak butuh persetujuan pegawai,
tetapi semua potongan Pasal 63 bersama-sama mengambil **paling banyak 50 persen dari tiap
pembayaran**. Sisanya dibawa ke periode berikutnya sebagai `recovery_remaining`. Persetujuan
nettingnya menyebut klausul perjanjian atau peraturan perusahaan. Tiap potongan lain butuh
bidang dasar hukum dan rujukan buktinya.

**Sudah dibangun di database (#957, irisan ketiga, `sql/1154`). Sebuah route meminta
pembalikan dan memfinalkannya (#960); penulisan barisnya, run pengganti, dan netting belum
punya route.**

- **Run pembalikan** menyebut run asli di `reverses_run_id` dan memuat negasi persis dari
  setiap baris. Untuk tiap pegawai yang sudah dibayar ia juga memuat satu **klaim**: baris
  `recovery` sebesar jumlah bersih yang diterimanya, sebagai jumlah negatif. Klaim tampil
  sebagai `claim_total` dan bukan bagian dari total bersih. Pembalikan tidak memindahkan
  uang, jadi ia berakhir di `finalized`, dan langkah itu menjadikan run asli `reversed`.
  Orang yang memintanya boleh mengambil langkah itu; penghitungan dan persetujuannya oleh
  orang lain (pemilik, 28 Desember 2026).
  Selama pembalikan masih terbuka, run asli tidak dapat dibayar. Ia membutuhkan periode
  terbuka, yaitu periode run asli atau yang lebih kemudian; tanpa itu permintaannya ditolak.
  Kode alasan permintaannya disimpan di baris auditnya, karena run tidak punya kolom untuk
  itu.
- **Run pengganti** menyebut run asli pertama di `corrects_run_id`. Ia memperhitungkan klaim
  rantai itu sepenuhnya dan ditolak selama masih akan membayar uang yang sudah dipegang
  pegawai. Ini bukan potongan gaji, jadi tidak masuk hitungan batas. Jenisnya sama dengan
  run asli, atau `off_cycle` di periode kemudian bila periodenya terkunci. Run reguler biasa
  tidak dapat membayar orang yang sama untuk periode yang sama lagi.
- **Netting sisanya** di run kemudian butuh satu baris di
  `awcms_hr_payroll_recovery_approvals`: satu persetujuan per klaim. Penyetujunya tidak
  meminta atau menyiapkan pembalikan, bukan pegawainya, dan tidak menulis baris nettingnya.
- **Pembayaran yang menjadi dasar batas** dihitung sebagai penghasilan dikurangi pemotongan
  pajak, yang lebih kecil dari dua pembacaan. Batas berlaku untuk setiap run selain
  pembalikan, juga tanpa pemulihan. Setiap baris `earning` memperbesarnya, jadi #958
  menentukan kode penghasilan mana yang dihitung sebagai upah. Penggantian biaya tidak.
- **Perhitungan klaim di run pengganti tidak butuh persetujuan dan berada di luar batas.**
  Database tidak dapat mengetahui apakah penghasilan barunya memang milik periode run asli.
  Karena itu baris run pengganti diturunkan dari periode run asli dan tidak pernah diterima
  sebagai isian bebas (kriteria penerimaan #958 dan #960).
- Run yang dibatalkan atau dibalik mengembalikan bagiannya dari klaim. Baris yang sisanya
  tidak lagi benar harus diganti sebelum run dihitung atau disetujui.
- **`recovery_remaining` adalah potret:** sisa pada saat baris itu ditulis. Yang masih terbuka
  hari ini adalah jawaban `awcms_hr_payroll_claim_rest`, dan itulah yang ditampilkan slip
  gaji (`claimOpenNow`, bagian 7.6).
- **Run `off_cycle` dapat membayar orang yang sama untuk periode yang sama lagi**, juga selama
  masih ada klaim terbuka atasnya. Database menolaknya hanya untuk run reguler. Pembuatan run
  menjawab dengan peringatan `OTHER_RUN_IN_PERIOD` bila ada run `off_cycle` yang terlibat; ia
  mengetahui run pada periode itu, belum orang-orang di dalamnya.
- **Tidak tercakup:** menutup klaim yang diselesaikan di luar payroll, misalnya ketika
  pegawai sudah berhenti. Klaimnya tetap terbuka. Itu bagian #960.

### 7.5 Pemisahan tugas (keputusan pemilik O7 — terjawab: dapat dikonfigurasi per tenant)

Tugas adalah izin terpisah: **C** hitung (`runs.calculate`), **A** setujui
(`runs.approve`), **F** finalisasi (`runs.finalise`), **P** bayar (`runs.pay`),
**R** reverse (`runs.reverse`), ditambah **K** tulis kompensasi
(`compensation.create`, `compensation.approve`) dan **U** terbitkan aturan (`rules.publish`).

| Pasangan dipegang satu orang                             | Mode ketat (default) | Mode longgar | Mekanisme tingkat peran                                                                 |
| -------------------------------------------------------- | -------------------- | ------------ | --------------------------------------------------------------------------------------- |
| C × A (hitung dan setujui)                               | dilarang             | **dilarang** | aturan SoD, `global_within_tenant`, `critical`, tanpa pengecualian; plus CHECK database |
| A × P (setujui dan bayar)                                | dilarang             | **dilarang** | aturan SoD, `critical`, tanpa pengecualian; plus CHECK database                         |
| C × P (hitung dan bayar)                                 | dilarang             | boleh        | hanya CHECK database per-instance (lihat "Aturan mana yang tingkat peran" di bawah)     |
| C × F, F × P                                             | dilarang             | boleh        | hanya CHECK database per-instance                                                       |
| A × F (setujui dan finalisasi)                           | **boleh**            | **boleh**    | tingkat tugas sama, F membekukan apa yang disetujui A                                   |
| K × A (ubah gaji dan setujui run)                        | dilarang             | **dilarang** | aturan SoD, `critical`, tanpa pengecualian                                              |
| U × A (terbitkan aturan dan setujui run)                 | dilarang             | **dilarang** | aturan SoD, `high`                                                                      |
| `rules.retire` × A (pensiunkan aturan dan setujui run)   | dilarang             | **dilarang** | aturan SoD, `high`                                                                      |
| R × P (reverse dan bayar)                                | dilarang             | **dilarang** | aturan SoD, `high`                                                                      |
| R × C (reverse dan hitung run pembalikan)                | dilarang             | **dilarang** | CHECK database per-instance (temuan PS-02(a), Amendemen A1)                             |
| R × A (reverse dan setujui run pembalikan)               | dilarang             | **dilarang** | CHECK database per-instance (temuan PS-02(a), Amendemen A1)                             |
| R × F (reverse dan finalisasi run pembalikan)            | **boleh**            | **boleh**    | tidak ada; keputusan pemilik 28 Desember 2026 (ADR-0136, amandemen ketiga)              |
| Penerima bayar × (C, A, F, P, R) pada run yang memuatnya | dilarang             | **dilarang** | trigger dan pemeriksaan handler per-instance (temuan PS-01, di bawah)                   |
| S × (C, A, F, atau P) (lihat di bawah)                   | dilarang             | **dilarang** | aturan SoD, `critical`, tanpa pengecualian                                              |

**Keputusan pemilik O7 (dijawab 2026-10-10, DoR awcms-one) dan catatan
keputusannya, ADR-0136: pemisahan tugas dapat dikonfigurasi per tenant.** Kolom
ketat adalah **default**: hitung ≠ setujui ≠ bayar. Tenant boleh **melonggarkannya**
menjadi **siapkan ≠ setujui**, dan **pelonggaran itu diaudit**. Yang sudah dibangun
(#957, irisan pertama): pengaturannya, dengan tanpa baris berarti `strict` di database
maupun di handler, izin S, dan setiap aturan tingkat peran di bawah. Irisan kedua menambah
pemeriksaan pada run di database. Pemeriksaan itu membandingkan orang, bukan hanya login, dan
menghitung penulis dan penghapus baris run sebagai penyiap juga, selama run itu ada: menghapus
barisnya tidak membatalkannya. Bila tidak ada lagi yang dapat menyetujui, batalkan run itu dan
buat run baru. Route #960 menanyakan hal yang sama lebih dulu, supaya penolakan menjadi `403`
dengan kodenya sendiri.

- **Mode.** Pengaturan per tenant `payroll_sod_mode` ∈ {`strict` (default),
  `relaxed`} pada pengaturan modul. Pada mode `relaxed` tugas _penyiap_ — C, F,
  dan P — boleh dipegang satu orang, tetapi **penyetuju (A) tetap harus orang
  berbeda dari yang menghitung dan dari yang membayar**; setiap pasangan lain yang
  ditandai dilarang di kolom longgar tidak berubah. Tenant sangat kecil karenanya
  butuh **dua** orang berbeda untuk run itu sendiri, bukan tiga. Mode ketat butuh
  setidaknya **tiga orang berbeda**. Pengecualian C × P berbatas waktu yang dulu
  **dicabut**: CHECK per-instance toh akan menolaknya, dan cara sah agar satu
  orang menghitung dan membayar adalah melonggarkan seluruh tenant, yang diaudit
  dan dicap pada setiap run.
- **Izin yang tidak dipegang kedua sisi (O7a, bagian 2).** Mengubah mode adalah
  izin **S = `hr_payroll.sod_policy.configure`** (resource `sod_policy`, aksi
  `configure` yang sudah ada, berisiko tinggi). Aturan SoD melarang satu orang
  memegang S bersama C, A, F, atau P, tanpa pengecualian: penyiap tidak boleh bisa
  melonggarkan pemeriksaan yang mengikatnya, dan penyetuju tidak boleh bisa
  menentukan cakupan pemeriksaan atas keputusannya sendiri. S dipegang
  administrator tenant yang tidak mengerjakan tugas payroll. Tenant payroll dua
  orang karenanya butuh principal ketiga **hanya untuk konfigurasi, bukan per
  run**; tenant tanpa principal semacam itu tetap ketat. Mengubah mode juga butuh
  `Idempotency-Key`, kode alasan, step-up bersyarat ADR-0141 §4 saat
  **melonggarkan** (mengetatkan diaudit tetapi tidak menuntut step-up), dan
  menulis baris audit berseverity `critical` yang memuat aktor serta mode
  sebelum/sesudah tanpa teks bebas. Setiap run mencatat mode yang berlaku saat
  dihitung (`sod_mode`, immutable setelah `calculate`), dan setiap baris audit run
  mode-longgar memuat `sodMode: "relaxed"`, sehingga mengubah pengaturan kemudian
  tidak pernah mengubah run yang sedang berjalan.
- **Sesi dukungan tidak pernah menjangkau penghasilan (keputusan pemilik, 27 Desember 2026;
  sudah dibangun, #957).** Orang dari partner atau platform dapat masuk ke tenant lewat
  sesi dukungan yang disetujui tenant (ADR-0090). Sesi seperti itu ditolak pada **setiap**
  izin `hr_payroll`, peran apa pun yang diberikan tenant: ia tidak melihat jumlah, tidak
  mengusulkan, tidak memutuskan, tidak menulis periode, dan tidak mengubah mode.
  Hal yang sama berlaku untuk setiap izin `hr_commission`, karena komisi juga penghasilan;
  komisi sudah dipakai, jadi di sana ini perubahan perilaku. Penolakannya satu aturan di
  chokepoint otorisasi, atas modul pemilik data payroll dan bukan atas saklar go-live,
  sehingga route yang ditambahkan kemudian tertutup sejak hari pertama. Aturan itu juga
  mencakup halaman "Komisi saya", dan ekspor subjek menahan tabel payroll dan komisi dari
  sesi itu. Kredensial mesin juga ditolak pada setiap route `hr_payroll`. **Yang masih
  dapat dilihat sesi seperti itu:** dengan izin membaca jejak audit, ia melihat bahwa sebuah
  versi kompensasi atau komisi berubah, beserta id hubungan kerja dan, untuk versi
  kompensasi, tanggal mulainya. Baris audit tidak pernah memuat jumlah. Halaman
  peristiwa domain memperlihatkan jejak yang sama untuk komisi yang dibatalkan, juga tanpa
  jumlah.
- **Daftar komisi mengikuti kantor pemanggil.** Gaji hanya untuk pemegang izin seluruh tenant;
  komisi terbuka bagi pemanggil yang terbatas pada satu kantor, untuk pegawai yang hari ini
  berada di kantor itu atau di kantor di bawahnya. Yang berlaku untuk semua kantor, yaitu aturan
  dan saklar intake, dibaca oleh pemanggil seperti itu dan diubah oleh pemegang izin seluruh
  tenant. Aturannya ada di README `hr_commission`.
- **Aturan per-instance di database.** `approved_by <> calculated_by` dan
  `approved_by <> paid_by` berlaku **di kedua mode, tanpa syarat**.
  `finalized_by <> calculated_by` dan `paid_by` berbeda dari `calculated_by` dan
  `finalized_by` berlaku bila `sod_mode = 'strict'` pada run; inilah yang dilepas
  pelonggaran. Guard persetujuan-diri yang sudah ada juga berlaku pada `approve`
  di kedua mode.
- **Aturan mana yang tingkat peran (konsekuensi untuk dikonfirmasi di #957).**
  Deskriptor aturan SoD adalah data statis hanya-kode (ADR-0031) dan tidak bisa
  membaca pengaturan tenant. Aturan tingkat peran pada C × P, C × F, atau F × P
  karenanya akan menolak penugasan bahkan pada mode longgar. Ketiga pasangan itu
  ditegakkan **hanya per-instance** di database (bersyarat pada `sod_mode`);
  pasangan yang berlaku di kedua mode adalah aturan tingkat peran **dan** CHECK
  tanpa syarat. Biayanya: pada mode ketat orang yang memegang C dan P ditolak saat
  aksi kedua dilakukan, bukan saat peran ditugaskan.
- **O7a, diputuskan (ADR-0136).** "Siapkan ≠ setujui" melonggarkan tepat C × P,
  C × F, dan F × P. Ia **tidak** membolehkan penyetuju menghitung atau membayar.
  Ditolak: melonggarkan hanya C × A (penyetuju boleh membayar, yang menghapus
  kendali atas uang yang keluar dan menciptakan kembali pasangan fraud klasik
  setujui-dan-bayar), dan tidak melonggarkan apa pun tetapi mewajibkan tenant
  menambah orang (tidak memenuhi kebutuhan tenant kecil pemilik). Analisis penuh
  di ADR.
- **Amandemen ADR-0132, diselesaikan.** ADR-0132 menyatakan aturan per-instance
  "tidak bisa dikonfigurasi hilang". ADR-0136 mengamandemennya: aturan A ≠ C dan
  A ≠ P tidak bisa dikonfigurasi hilang; aturan C/F/P di antara mereka sendiri
  hanya dilepas oleh mode `relaxed` yang diaudit.

- **Penerima bayar tidak pernah menjadi aktor (temuan PS-01, memblokir).** Matriks
  di atas memisahkan tugas tetapi tidak memisahkan orang dari pembayarannya. Tidak
  ada aktor yang boleh menghitung, menyetujui, memfinalisasi, membayar, atau
  membalik run yang memuat baris untuk employment yang `tenant_user_id`-nya adalah
  aktor itu sendiri, dan tidak ada aktor yang boleh mengusulkan atau menyetujui
  versi kompensasi untuk employment-nya sendiri. Aturan berlaku di **kedua** mode
  tanpa pengecualian. Ia ditegakkan dua kali: di jalur database, tempat trigger
  membandingkan stempel aktor transaction-local dengan
  `awcms_hr_employments.tenant_user_id` dari employment tiap baris (dan dari baris
  kompensasi), dan di handler, yang menolak dengan `403` sebelum bekerja. Bila dua
  tenant user dapat dipetakan ke satu principal, perbandingan memakai juga id
  principal (temuan PS-05). Dampak praktisnya: administrator payroll yang juga
  karyawan dibayar oleh run yang dihitung, disetujui, difinalisasi, dan dibayar
  orang lain. Tenant yang semua orang payroll-nya adalah karyawan pada run tidak
  dapat menjalankan payroll sampai menambah orang yang bukan.
- **Pembalikan adalah run dengan rantainya sendiri (temuan PS-02(a), memblokir).**
  Run `reversal` mengikuti rantai hitung, setujui, dan finalisasi yang sama; tanpa langkah
  bayar, karena tidak ada uang yang berpindah.
  `reversed_by` (aktor yang meminta pembalikan) dan penyetuju run pembalikan
  berbeda dari `paid_by` run asli; selain itu peminta pembalikan berbeda dari
  penghitung run pembalikan (R × C) dan dari penyetujunya (R × A). R × P adalah
  aturan tingkat-peran yang ada. R × C dan R × A adalah CHECK database per-instance
  di kedua mode, seperti A ≠ C dan A ≠ P; bukan aturan tingkat-peran karena orang
  yang sama sah memegang R dan C untuk run yang berbeda. Keputusan dicatat di
  Amendemen A1
  [ADR-0136](../adr/0136-configurable-payroll-segregation-of-duties-mode.md)
  (**Diterima**, 27 Desember 2026).
- **Persetujuan terikat pada perhitungan yang ditinjau (temuan PS-03, memblokir).**
  Setiap `calculate` menaikkan `calculation_revision` dan menulis ulang
  `totals_digest`, keduanya ditulis database dan tidak pernah diterima dari klien.
  `approve` dan `finalize` harus membawa `calculation_revision` yang dibaca
  penyetuju dan ditolak dengan `409` bila berbeda dari baris; baris run dikunci
  (`FOR UPDATE`) selama setiap transisi sehingga hitung ulang dan persetujuan
  terserialisasi. `approve` yang diulang dengan `Idempotency-Key` sama mengembalikan
  hasil pertama dan tidak dapat mendarat di revisi yang lebih baru.

#### Matriks uji SoD (tes wajib untuk issue implementasi fase 3, #957)

Setiap baris adalah tes integrasi terhadap database nyata sebagai role runtime,
menegaskan kedua arah (aktor yang diizinkan bisa; setiap aktor lain tidak). C, A,
F, P, S seperti di atas; Alice, Bob, dan Carol adalah tiga pengguna tenant berbeda
dari satu tenant kecuali dinyatakan lain.

| #     | Mode           | Skenario                                                                                                                        | Diharapkan                                                                                                                                                                | Lapisan                |
| ----- | -------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| SOD1  | ketat          | Alice menghitung, Bob menyetujui, Carol membayar                                                                                | tiap langkah berhasil                                                                                                                                                     | semua                  |
| SOD2  | ketat          | Alice menghitung lalu menyetujui run yang sama                                                                                  | ditolak (`403`); tanpa perubahan state                                                                                                                                    | database + guard       |
| SOD3  | ketat          | Bob menyetujui, lalu Bob membayar                                                                                               | bayar ditolak                                                                                                                                                             | database               |
| SOD4  | ketat          | Alice menghitung, Bob menyetujui, Alice membayar                                                                                | bayar ditolak                                                                                                                                                             | database               |
| SOD5  | ketat          | Alice menghitung, Bob menyetujui, Alice memfinalisasi; dan Bob menyetujui, Carol memfinalisasi, Carol membayar                  | finalisasi pertama ditolak; bayar kedua ditolak (F × P)                                                                                                                   | database               |
| SOD6  | ketat          | Alice menghitung, Bob menyetujui dan memfinalisasi, Carol membayar                                                              | berhasil (A × F boleh)                                                                                                                                                    | database               |
| SOD7  | longgar        | Alice menghitung, Bob menyetujui, Alice memfinalisasi dan membayar                                                              | berhasil; setiap baris audit memuat `sodMode: "relaxed"`                                                                                                                  | database + audit       |
| SOD8  | longgar        | Alice menghitung, Alice menyetujui                                                                                              | ditolak                                                                                                                                                                   | database               |
| SOD9  | longgar        | Alice menghitung, Bob menyetujui, Bob membayar                                                                                  | bayar ditolak                                                                                                                                                             | database               |
| SOD10 | alih           | run dihitung pada mode ketat, lalu tenant melonggarkan, lalu run difinalisasi dan dibayar Alice                                 | run tetap ketat (finalisasi atau bayar oleh penghitung ditolak)                                                                                                           | database (cap run)     |
| SOD11 | alih           | run dihitung pada mode longgar, lalu tenant mengetatkan                                                                         | run tetap `relaxed`; A ≠ C dan A ≠ P tetap berlaku                                                                                                                        | database               |
| SOD12 | alih           | memperbarui `sod_mode` suatu run setelah `calculate`                                                                            | ditolak (immutable)                                                                                                                                                       | trigger database       |
| SOD13 | alih           | mengubah mode tenant tanpa S                                                                                                    | `403`; pengaturan tak berubah; tanpa baris audit perubahan                                                                                                                | otorisasi              |
| SOD14 | alih           | mengubah mode dengan S, sekali dengan dan sekali tanpa `Idempotency-Key`; key yang sama diulang                                 | tanpa key ditolak; berhasil menulis tepat satu baris audit `critical` dengan mode sebelum/sesudah tanpa teks bebas; ulangan mengembalikan hasil pertama tanpa baris kedua | idempotency + audit    |
| SOD15 | alih           | melonggarkan dengan S saat principal terdaftar MFA dan tanpa step-up terbaru; mengetatkan pada kondisi sama                     | melonggarkan butuh step-up; mengetatkan tidak                                                                                                                             | step-up (ADR-0141 §4)  |
| SOD16 | alih           | nilai mode tidak valid, atau catatan teks bebas di payload                                                                      | `400`; tidak ada yang tersimpan                                                                                                                                           | validasi               |
| SOD17 | peran          | menugaskan S dan salah satu C, A, F, atau P ke satu pengguna (masing-masing dari keempatnya, dan lewat dua peran)               | ditolak saat penugasan (`sod_conflict`); saat aksi, pemegang yang sudah ada ditolak                                                                                       | penugasan SoD + aksi   |
| SOD18 | peran          | menugaskan C × A, A × P, K × A, U × A, R × P ke satu pengguna                                                                   | masing-masing ditolak saat penugasan, di kedua mode; tak ada pengecualian yang diterima                                                                                   | penugasan SoD          |
| SOD19 | peran          | menugaskan C dan P ke satu pengguna pada mode ketat, pada mode longgar                                                          | penugasan berhasil di keduanya (pasangan ini hanya per-instance); aksi kedua pada mode ketat ditolak seperti SOD4                                                         | penugasan + database   |
| SOD20 | peran          | mencoba pengecualian C × P berbatas waktu                                                                                       | pengecualian semacam itu tidak ada (dicabut); permintaan ditolak                                                                                                          | pengecualian SoD       |
| SOD21 | isolasi        | tenant T1 longgar, tenant T2 ketat; pengguna T2 beraksi pada run T2                                                             | T2 tetap ketat; pengaturan dan baris audit T1 tak terlihat oleh T2 (RLS)                                                                                                  | RLS                    |
| SOD22 | mesin          | token API tanpa izin melakukan hitung, setujui, bayar, atau perubahan mode                                                      | ditolak (`403`)                                                                                                                                                           | otorisasi              |
| SOD23 | penerima bayar | aktor yang terhubung ke employment pada run menghitung, menyetujui, memfinalisasi, atau membayarnya (masing-masing, kedua mode) | ditolak (`403`) sebelum bekerja; trigger database menolak penulisan yang sama yang dikirim langsung; tanpa perubahan state                                                | handler + database     |
| SOD24 | penerima bayar | aktor mengusulkan atau menyetujui versi kompensasi untuk employment-nya sendiri                                                 | ditolak (`403`); trigger juga menolak; aktor lain dapat menyetujui                                                                                                        | handler + database     |
| SOD25 | pembalikan     | orang yang membayar run asli meminta pembalikannya atau menyetujui run pembalikan                                               | ditolak (R × P, `reversed_by` dan penyetuju berbeda dari `paid_by`)                                                                                                       | database + aturan SoD  |
| SOD26 | pembalikan     | peminta pembalikan juga menghitung, lalu juga menyetujui, run pembalikan                                                        | masing-masing ditolak (R × C, R × A), di kedua mode                                                                                                                       | database               |
| SOD27 | pembalikan     | run berbayar dibalik dan dihitung ulang                                                                                         | run pengganti hanya membayar selisih; baris pemulihan ada dan dinetto hanya setelah persetujuannya sendiri; tidak ada akrual yang dibuka kembali                          | database + alur        |
| SOD28 | revisi         | penyetuju membaca revisi N, penyiap menghitung ulang (revisi N+1), penyetuju menyetujui dengan N                                | `409`; tanpa perubahan state; menyetujui dengan N+1 berhasil                                                                                                              | database + handler     |
| SOD29 | revisi         | `approve` diulang (kunci sama) setelah hitung ulang; body yang menyebut `calculation_revision` atau total pada `calculate`      | ulangan mengembalikan hasil pertama; body yang menyebut revisi atau total pada `calculate` adalah `400` yang menyebut field                                               | idempotensi + validasi |

Approve, finalize, pay, dan reverse mensyaratkan faktor terdaftar dan step-up yang baru
(ADR-0141 §6), juga untuk pengulangan `Idempotency-Key` yang sama. Penguncian periode
mensyaratkan step-up yang baru dari orang yang punya faktor terdaftar (ADR-0141 §4).

### 7.6 Slip gaji dan catatan perbaikan (#961)

**Sudah dibangun (`sql/2000`, `sql/2001`): backend saja.** Tidak ada layar, dan modul tetap
mati secara bawaan (ADR-0201).

**Penurunan.** Finalisasi run reguler atau off-cycle menulis satu slip untuk setiap
kepegawaian yang dibayar run itu, dalam transaksi yang sama. Database menghitung setiap total
dari baris hidup run; tidak ada pemanggil yang menulis angka. Pembalikan tidak membayar siapa
pun dan tidak menurunkan slip. Slip juga mencatat rekening pembayaran yang disetujui saat ia
diturunkan (sebuah id, tidak pernah nomor, dan tidak ada route yang mengembalikannya).
Penurunan adalah satu pernyataan berbasis himpunan per run.

**Rilis.** Pencatatan pembayaran menstempel `released_at` dengan waktu pembayaran. Tidak ada
langkah rilis dan tidak ada izin rilis. Run yang difinalkan sebelum `sql/2000` mendapat slipnya
saat pembayarannya dicatat. **Run yang sudah dibayar tidak mendapat slip:** tidak ada
backfill.

**Immutability.** Hanya `released_at` dan `acknowledged_at` yang berubah, masing-masing sekali.
Database menolak setiap perubahan lain, setiap delete, dan truncate.

**Pembalikan.** Slip dari run yang sudah dibayar tetap terlihat setelah run dibalik dan
menyatakannya (`runReversed`). Run yang dibalik sebelum dibayar tidak dapat dibayar lagi,
sehingga slipnya tidak pernah dirilis.

**Tampilan milik pegawai** (`GET /payslips?mine=true`, `GET /payslips/{id}`):

- tidak memerlukan peran: login yang tertaut ke kepegawaian hidup membaca lewat ownership
  grant;
- hanya memuat slip yang sudah dirilis dari kepegawaian yang **saat ini** tertaut ke login
  itu. Slip orang lain, slip yang belum dirilis, dan id yang tidak ada adalah `404` yang sama.
  Setelah penautan ulang, riwayat mengikuti tautan, dan login lama kehilangannya;
- menampilkan total (termasuk kontribusi pemberi kerja), setiap baris hidup (jenis, kode,
  jumlah, dasar, menit kerja, unit, dan sisa terbuka dari kelebihan bayar yang diperhitungkan)
  serta catatan perbaikan;
- tidak menampilkan referensi bukti pembayaran, dasar hukum potongan, rekening pembayaran,
  atau penulis catatan;
- tidak dicatat sebagai pembacaan sensitif.

**Membaca slip orang lain** memerlukan `payslips.read`, se-tenant: pemanggil yang dibatasi
lingkup bisnis ditolak. Yang tampil adalah total dan catatan, tidak pernah baris
(`run_lines.read`). Daftar slip satu run (`GET /payslips?runId=`) dan satu slip dicatat
sebagai pembacaan sensitif (id dan hitungan) dalam transaksi yang sama. Pembacaan ini tidak
menunggu rilis, sehingga operator dengan `payslips.read` dapat membaca slip miliknya sendiri
yang belum dirilis lewat jalur itu.

**Ekspor** (`GET /payslips/export?runId=`, `payslips.export`): total setiap slip dari satu run
sebagai JSON, tanpa nama, rekening, atau baris. Setiap ekspor diaudit pada `warning`. Izin ini
mensyaratkan faktor terdaftar (`403 MFA_ENROLMENT_REQUIRED`, keputusan pemilik 2027-01-02)
dan step-up yang baru (`403 STEP_UP_REQUIRED`). Slip melebihi batas satu run (1000) adalah
`409 RUN_TOO_LARGE`, tidak pernah jawaban yang terpotong.

**Catatan perbaikan** (`POST /payslips/{id}/notes`, `payslip_notes.create`). Slip tidak pernah
ditulis ulang; catatan adalah perbaikannya (PP 33/2026 Pasal 71(4)). Catatan ditambahkan pada
slip yang sudah dirilis, oleh orang yang tidak dibayar slip itu: 3 sampai 500 karakter dalam
satu baris, paling banyak 20 per slip, append-only. Memerlukan `Idempotency-Key`, dan step-up
yang baru dari orang dengan faktor terdaftar. Tanda terima dan baris audit memuat id, bukan
teksnya. Batas 72 jam untuk perbaikan tidak ditegakkan oleh kode.

**Pengakuan** (`POST /payslips/{id}/acknowledge`, `payslip_acknowledgements.create`): pegawai
mengonfirmasi sekali; pengulangan menjawab dengan waktu pertama dan tidak menulis apa pun.

**Tidak ada yang dikirim.** Tidak ada event, notifikasi, atau job slip gaji, dan tidak ada isi
slip di log.

**Tautan akun.** Setiap perubahan login pada kepegawaian yang punya slip gaji, dirilis atau
belum, termasuk penautan pertama, adalah riwayat: ia memerlukan step-up bersyarat ADR-0141
bagian 4, seperti kehadiran dan komisi yang belum selesai. Setiap penautan atau pelepasan
tautan juga mewajibkan faktor terdaftar pada `hr_workforce.employments.assign` (ADR-0141
bagian 9).

**Batas dan hal terbuka:**

- Pembatasan pemrosesan (ADR-0203) tidak ditanyakan oleh pembacaan ini, ekspor, atau catatan.

## 8. State machine

```
Koreksi kehadiran:      pending ──approve──> approved (menambah event pengganti)
                           │ ──reject──> rejected      └─withdraw─> withdrawn

Penugasan shift:        draft ──publish──> published ──cancel──> cancelled
                          └─────────────cancel──────────────────> cancelled

Akrual komisi:          pending ──approve──> approved ──release──> payable ──pay──> paid
                           │                   │                     │             │
                           └────void───────────┘                     └──reverse────┴─> reversed
                                (tak ada uang bergerak)                (baris negatif baru)

Periode payroll:        open ──lock──> locked              (tanpa unlock)
                           └────void──> voided              (salah ketik; final)

Run payroll:            draft ──calculate──> calculated ──approve──> approved
                          │  ^ recalc ┘          │                     │
                          │                      └──────cancel─────────┤
                          └────────cancel────────────────────────────> cancelled
                        approved ──finalize──> finalized ──pay──> paid
                        finalized|paid ──reverse──> reversed       (lewat run reversal)

Slip gaji:              diturunkan saat finalize (immutable) ──release──> released
```

Setiap mesin ditegakkan trigger `BEFORE UPDATE` yang mengizinkan tepat transisi itu
dan, per transisi, hanya kolom yang boleh diubahnya (pola ADR-0128 §4), sehingga
imutabilitas adalah sifat data, bukan handler. Event kehadiran, transisi, dan event
run append-only (tanpa hak UPDATE/DELETE dan trigger). Tidak ada di keluarga ini yang
di-hard-delete oleh role aplikasi.

## 9. ERD dan kamus data

```
awcms_profiles (profile_identity) <--(tenant_id,profile_id)-- awcms_hr_employments
awcms_tenant_users <--(0..1)-- awcms_hr_employments 1--n awcms_hr_employment_terms --> awcms_offices
                                       | 1--n  awcms_hr_attendance_events  1--n corrections
                                       | 1--n  awcms_hr_shift_assignments <-- awcms_hr_shift_templates
                                       | 1--n  awcms_hr_commission_accruals --> _commission_rules, _transitions
                                       | 1--n  awcms_hr_compensation, _payout_accounts
awcms_hr_payroll_periods 1--n awcms_hr_payroll_runs 1--n _run_lines, _payslips, _run_events
awcms_hr_payroll_deduction_types 1--n _run_lines
awcms_hr_pay_rule_sets 1--n awcms_hr_pay_rule_versions   (run mem-snapshot id versi)
awcms_hr_pay_rule_versions 1--0..1 awcms_hr_payroll_rule_publications
                           1--n awcms_hr_payroll_rule_run_decisions n--1 awcms_hr_payroll_runs
```

### Fase 1 (`hr_workforce`)

| Tabel                             | Memuat                                                                           | Hak `awcms_app`                         | Klasifikasi                                |
| --------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------ |
| `awcms_hr_workforce_settings`     | batas selisih jam, kunci workflow koreksi; **tanpa pengaturan bukti**            | SELECT, INSERT, UPDATE                  | internal                                   |
| `awcms_hr_employments`            | FK `profile_id`, `employee_no`, `hired_on`, `tenant_user_id`, cap soft-delete    | SELECT, INSERT, UPDATE (tanpa DELETE)   | rahasia (menautkan orang ke pemberi kerja) |
| `awcms_hr_employment_terms`       | kantor, atasan, jabatan, jenis, status berlaku-efektif                           | SELECT, INSERT, UPDATE (hanya menutup)  | rahasia                                    |
| `awcms_hr_attendance_events`      | event append-only                                                                | SELECT, INSERT                          | rahasia (data perilaku)                    |
| `awcms_hr_attendance_corrections` | perubahan yang diusulkan, alasan, id instance workflow, status, pembukaan alasan | SELECT, INSERT, UPDATE (status, buka)   | rahasia; teks alasan sensitif              |
| `awcms_hr_shift_templates`        | pola                                                                             | SELECT, INSERT, UPDATE (soft delete)    | internal                                   |
| `awcms_hr_shift_assignments`      | interval UTC, kind, status                                                       | SELECT, INSERT, UPDATE (status, terbit) | rahasia                                    |

### Fase 2 (`hr_commission`)

| Tabel                                 | Memuat                                                                                                                        | Hak `awcms_app`                                                                                                                             | Klasifikasi                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `awcms_hr_commission_rules`           | aturan berversi                                                                                                               | SELECT, INSERT, UPDATE (hanya draft)                                                                                                        | rahasia                                                        |
| `awcms_hr_commission_accruals`        | ledger; fakta immutable + status yang maju                                                                                    | SELECT, INSERT, UPDATE (hanya status)                                                                                                       | rahasia (penghasilan seseorang)                                |
| `awcms_hr_commission_transitions`     | log transisi append-only                                                                                                      | SELECT, INSERT                                                                                                                              | rahasia                                                        |
| `awcms_hr_commission_intents`         | antrean intake (ADR-0147, #1189): satu baris per permintaan accrue/void yang diserahkan, status, kode hasil, percobaan, lease | SELECT, INSERT, UPDATE, DELETE (trigger membatasi UPDATE pada mesin status dan DELETE pada baris selesai); `awcms_worker`: **hanya INSERT** | rahasia (nominal dasar penjualan dan id employment; sementara) |
| `awcms_hr_commission_intake_settings` | sakelar per tenant `commission_intake_enabled` (bawaan mati)                                                                  | SELECT, INSERT, UPDATE; `awcms_worker`: SELECT per kolom (dua kolom)                                                                        | internal                                                       |

### Fase 3 (`hr_payroll`)

| Tabel                                 | Memuat                                                            | Hak `awcms_app`                                                                                                                                       | Klasifikasi  |
| ------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `awcms_hr_compensation`               | versi gaji berlaku-efektif                                        | SELECT, INSERT, UPDATE (hanya status)                                                                                                                 | **sensitif** |
| `awcms_hr_payout_accounts`            | ciphertext, hash berkunci, dan mask rekening, kode bank, pemegang | SELECT, INSERT, UPDATE (status, atau rotasi kunci); tidak pernah DELETE                                                                               | **sensitif** |
| `awcms_hr_payroll_settings`           | mode pemisahan tugas tenant                                       | SELECT, INSERT, UPDATE                                                                                                                                | internal     |
| `awcms_hr_payroll_periods`            | periode dan kunci                                                 | SELECT, INSERT, UPDATE (kunci atau batal)                                                                                                             | rahasia      |
| `awcms_hr_payroll_runs`               | header run, id snapshot, total, cap aktor                         | SELECT, INSERT, UPDATE (dibatasi trigger)                                                                                                             | **sensitif** |
| `awcms_hr_payroll_run_lines`          | jumlah per pegawai per elemen                                     | SELECT, INSERT (`sql/1460`); UPDATE (`sql/1530`; trigger hanya mengizinkan menandai baris dihapus, selama draft atau calculated); tidak pernah DELETE | **sensitif** |
| `awcms_hr_payroll_deduction_types`    | jenis potongan beserta dasar hukumnya                             | SELECT, INSERT, UPDATE (terbitkan atau tarik)                                                                                                         | internal     |
| `awcms_hr_payslips`                   | slip gaji turunan immutable                                       | SELECT, INSERT, UPDATE (`released_at`, `acknowledged_at`)                                                                                             | **sensitif** |
| `awcms_hr_payslip_notes`              | catatan perbaikan slip, append-only                               | SELECT, INSERT                                                                                                                                        | **sensitif** |
| `awcms_hr_payroll_run_events`         | log event run append-only                                         | SELECT, INSERT (oleh trigger run)                                                                                                                     | rahasia      |
| `awcms_hr_payroll_recovery_approvals` | siapa yang membolehkan klaim dinetto, dengan klausul mana         | SELECT; irisan #960 berikutnya menambah INSERT                                                                                                        | **sensitif** |
| `awcms_hr_pay_rule_sets`              | identitas set aturan dan elemennya                                | SELECT, INSERT                                                                                                                                        | internal     |
| `awcms_hr_pay_rule_versions`          | aturan immutable berlaku-efektif + kutipan                        | SELECT, INSERT, UPDATE (hanya draft)                                                                                                                  | internal     |
| `awcms_hr_payroll_rule_publications`  | revisi versi mana yang diterbitkan                                | SELECT, INSERT                                                                                                                                        | internal     |
| `awcms_hr_payroll_rule_run_decisions` | keputusan atas tiap run terdampak yang sudah final                | SELECT, INSERT (hanya dari trigger, bagian 7.3)                                                                                                       | internal     |

Uang dan kuantitas adalah `numeric`, **string** desimal di wire, tidak pernah
float. Setiap referensi lintas tabel, termasuk ke `awcms_profiles`,
`awcms_offices`, `awcms_tenant_users`, dan antar tabel HR, adalah foreign key
komposit `(tenant_id, id)`, sehingga RLS bukan satu-satunya tembok antara sebuah
kepegawaian dan data tenant lain. Setiap foreign key diindeks
(`db:fk-index:check`). Total fase 3 dihitung database dalam `numeric` eksak; klien
tidak pernah dapat menegaskan status, total, atau snapshot (body yang menyebutnya
adalah `400` yang menyebut field-nya).

**Kolom dan constraint yang ditetapkan oleh temuan tinjauan yang memblokir (PS-01
sampai PS-03; Issue #957 tidak boleh menetapkan skema tanpa ini).** Ini pernyataan
desain untuk migrasi, bukan implementasi.

| Tabel                                                 | Kolom atau constraint                                                                                                    | Temuan | Aturan                                                                                                                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awcms_hr_payroll_runs`                               | `calculation_revision bigint not null default 0`                                                                         | PS-03  | dinaikkan trigger database pada setiap `calculate`; tidak pernah diatur klien; transisi `approve` dan `finalize` mensyaratkan nilai yang cocok                                                                                      |
| `awcms_hr_payroll_runs`                               | `totals_digest text not null` setelah dihitung                                                                           | PS-03  | digest baris berurutan dan total, ditulis dalam statement yang sama dengan revisi; baris audit persetujuan dan penurunan slip mencatat digest yang dipakai                                                                          |
| `awcms_hr_payroll_runs`                               | `reverses_run_id`, `corrects_run_id`, `reverses_paid_by`, `reversed_by` (stempel aktor), `recovery_total`, `claim_total` | PS-02  | FK komposit; CHECK: `approved_by <> paid_by`, `reversed_by <> paid_by` run asli; pada pembalikan, peminta (`created_by`) dan penyetujunya `<> reverses_paid_by`, dan peminta `<> calculated_by` dan `<> approved_by` (Amendemen A1) |
| `awcms_hr_payroll_run_lines`                          | `element_kind` bertambah `recovery`; `reverses_line_id`, `recovers_line_id`, `recovery_remaining`                        | PS-02  | jumlah `recovery` negatif; ia klaim di run `reversal`, atau bagian yang dinetto yang merujuk klaimnya; `recovery_remaining` membawa sisa yang tidak muat di batas 50 persen (§7.4)                                                  |
| `awcms_hr_payroll_run_lines`, `awcms_hr_compensation` | trigger baris yang membandingkan stempel aktor dengan `awcms_hr_employments.tenant_user_id`                              | PS-01  | penulisan yang aktornya adalah login terhubung dari employment baris (atau kompensasi) ditolak untuk hitung, setujui, finalisasi, bayar, balik, usul, dan setujui                                                                   |
| semua transisi payroll                                | stempel aktor dibaca dari setelan transaction-local oleh trigger                                                         | PS-05  | tidak pernah dari body request atau argumen handler                                                                                                                                                                                 |

Pernyataan yang sama adalah tambahan penerimaan untuk #957 (kolom, CHECK, dan
trigger), #960 (alur dan tes), dan #962 (akrual komisi tidak boleh dibuka kembali
oleh pembalikan). Dinyatakan di sini agar pembaca melihat desain
sebagaimana akan dibangun.

## 10. Event sementara

Hanya didefinisikan di sini. Channel AsyncAPI, entri
`ModuleDescriptor.events.publishes`, dan produsen mendarat bersama fase pemiliknya.
Namespace keluarga adalah `awcms.hr.*`, mengikuti
`awcms.<area>.<entity>.<verb>` (bandingkan `awcms.procurement.document.finalised`);
pemetaan modul produsen persisnya dikonfirmasi ketika channel pertama ditambahkan.
Semuanya lewat outbox event domain **dalam transaksi produsen**; panggilan yang
ditolak atau di-replay tidak menerbitkan apa pun.

| Event                          | Fase | Kapan                                                             | Payload (hanya id, jenis, hitungan)                                                             |
| ------------------------------ | ---- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `awcms.hr.attendance.recorded` | 1    | event kehadiran baru (bukan replay) disimpan                      | `eventId`, `employmentId`, `kind`, `occurredAt`, `source`, `officeId`                           |
| `awcms.hr.shift.assigned`      | 1    | penugasan menjadi `published` (dan saat batal, `cancelled: true`) | `assignmentId`, `employmentId`, `kind`, `startsAt`, `endsAt`, `cancelled`                       |
| `awcms.hr.commission.accrued`  | 2    | akrual baru diposting (bukan replay)                              | `accrualId`, `employmentId`, `sourceType`, `ruleKey`, `ruleVersion`, `operation`                |
| `awcms.hr.commission.approved` | 2    | akrual disetujui                                                  | `accrualId`, `employmentId`                                                                     |
| `awcms.hr.commission.voided`   | 2    | akrual di-void (HTTP atau port; **dipancarkan sejak #1109**)      | `accrualId`, `employmentId`, `sourceType`, `ruleKey`, `ruleVersion`, `fromStatus`, `reasonCode` |
| `awcms.hr.payroll.finalized`   | 3    | run difinalisasi                                                  | `runId`, `periodKey`, `kind`, `employeeCount`, `currencyCode`                                   |
| `awcms.hr.payroll.reversed`    | 3    | run di-reverse                                                    | `runId`, `reversalRunId`, `periodKey`, `employeeCount`                                          |

**Tidak ada event yang membawa jumlah, nama, identifier, catatan, atau alasan.**
Konsumen keuangan yang membutuhkan total membacanya lewat pembacaan terotorisasi di
transaksinya sendiri. Tenant berpegawai tunggal jika tidak akan membocorkan gaji
lewat "agregat". Envelope: pesan `DomainEvent` dari
[`asyncapi/awcms-domain-events.asyncapi.yaml`](../../asyncapi/awcms-domain-events.asyncapi.yaml).
Konsumen adalah adapter dalam-tenant; keluarga ini tidak mendaftarkan satu pun.

## 11. Izin, RLS, masking, audit, dan idempotensi

### 11.1 Matriks izin dan RLS

Semua route adalah `defineTenantRoute`, mengotorisasi lewat
`authorizeInTransaction` (ADR-0063), default-deny, dan setiap izin di-seed migrasi
fasenya, diberikan ke **tidak ada** peran, dan sampai ke tenant yang sudah ada lewat
`identity-access:permissions:backfill`. Kunci berbentuk
`<module>.<activity>.<action>`. "**own**" = juga dapat dijangkau lewat
`ownershipGrant` pada `tenant_user_id` tersimpan (§12). "scope" = business scope
`office` dapat membatasinya.

| Modul · aktivitas            | Aksi (risiko)                                                                                                                                                                          | Catatan                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `hr_workforce` · employments | read (scope), create, update, delete, restore, **assign** (tautkan akun, tinggi)                                                                                                       | `assign` adalah dasar layanan mandiri                                  |
| · attendance                 | read (**own**, scope), create (**own** = clock; orang lain untuk supervisor/kiosk)                                                                                                     | aman-replay lewat `client_event_key`                                   |
| · corrections                | read (**own**, scope), create (**own**), cancel (tarik kembali); keputusan lewat izin `workflow.*`                                                                                     | persetujuan wajib, gagal-tertutup                                      |
| · shifts                     | read (**own**, scope), create, update, **publish** (tinggi), cancel                                                                                                                    | `shifts.*` tak pernah menyiratkan `compensation.*`                     |
| · templates                  | read, create, update, delete                                                                                                                                                           |                                                                        |
| · settings                   | read, **configure** (tinggi)                                                                                                                                                           |                                                                        |
| `hr_commission` · rules      | read, create, update, **publish** (tinggi), **retire** (tinggi)                                                                                                                        |                                                                        |
| · accruals                   | read (**own**, scope), create (port/adapter), **approve** (tinggi), **cancel**=void (tinggi), **release** (tinggi), **pay** (tinggi, aksi baru), **reverse** (tinggi)                  | penerima manfaat tak dapat menyetujui sendiri (guard persetujuan-diri) |
| `hr_payroll` · compensation  | read, create, **approve** (tinggi)                                                                                                                                                     | gaji; tak ada daftar yang menampilkan jumlah tanpa `read`              |
| · payout_accounts            | read (ter-mask), update (tambah, pensiunkan, rekey), **approve** (tinggi), **reveal** (tinggi)                                                                                         | dua orang; reveal `no-store`, step-up, batas                           |
| · periods                    | read, create (juga membatalkan), **lock** (tinggi)                                                                                                                                     | tanpa unlock                                                           |
| · runs                       | read (hanya pemegang seluruh tenant), create, **calculate** (tinggi, baru), **approve** (tinggi), **finalise** (tinggi), **pay** (tinggi, baru), **reverse** (tinggi), cancel (tinggi) | §7.5; header dan total, tanpa orang                                    |
| · run_lines                  | read (hanya pemegang seluruh tenant)                                                                                                                                                   | gaji tiap pegawai; izin tersendiri (PS-06)                             |
| · deduction_types            | read, create, **publish** (tinggi, juga menarik)                                                                                                                                       | dasar hukum; dua orang                                                 |
| · payslips                   | read (**own** lewat kepemilikan, tanpa peran), **export** (tinggi)                                                                                                                     | pegawai melihat miliknya setelah pembayaran; tanpa rilis               |
| · payslip_notes              | create                                                                                                                                                                                 | tidak pernah pada slip sendiri                                         |
| · payslip_acknowledgements   | create                                                                                                                                                                                 | hanya slip sendiri yang sudah dirilis                                  |
| · rules                      | read, create (juga menyunting draf), **publish** (tinggi, perlu keputusan per run terdampak); **retire** (tinggi) belum dibangun                                                       | dua orang                                                              |
| · sod_policy                 | read, **configure** (tinggi, resource baru; tak pernah dipegang bersama C, A, F, atau P)                                                                                               | §7.5, ADR-0136                                                         |

Tabel: setiap tabel memiliki `tenant_id`, RLS `ENABLE` + `FORCE`, policy dengan
`USING` dan `WITH CHECK`, diuji sebagai role runtime (`awcms_app`) termasuk bahwa ia
tidak dapat membaca atau menulis baris tenant lain. `awcms_worker` diberi `SELECT`
hanya pada sumber proyeksi yang dibacanya. `awcms_app` **tidak memegang DELETE**
pada tabel mana pun kecuali antrean intake `awcms_hr_commission_intents`. **RLS memisahkan tenant,
bukan tugas**: pemisahan antara penjadwal dan gaji adalah izin dan tabel terpisah,
itulah sebabnya SQL adapter ketersediaan diuji agar tidak menyebut tabel payroll.

### 11.2 Masking dan data sensitif

| Data                             | Tempat hidup                  | Ditampilkan                                                                         | Tidak pernah di                               |
| -------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| Nama, kontak, alamat             | hanya `profile_identity`      | sesuai aturan `profile_identity`                                                    | tabel HR, event, log mana pun                 |
| NIK, NPWP                        | identifier `profile_identity` | ter-mask; di-resolve server oleh run bila perlu, tidak pernah disalin polos ke slip | tabel HR, log, audit, event, ekspor           |
| Gaji / jumlah dasar              | `awcms_hr_compensation`       | hanya untuk `compensation.read`; tidak ada di tampilan daftar                       | log, audit, event, respons lain               |
| Rekening bank/dompet             | `awcms_hr_payout_accounts`    | hanya mask; polos lewat satu `reveal` beraudit                                      | log, audit, event, ekspor                     |
| Jumlah slip gaji                 | baris run, slip               | pemilik (setelah rilis) dan `payslips.read` / `run_lines.read`                      | notifikasi (pemberitahuan tak membawa jumlah) |
| Alasan kehadiran, alasan koreksi | koreksi                       | pemohon, penyetuju, `corrections.read`                                              | baris audit, event                            |
| Jenis time-off                   | penugasan                     | hanya jenis kasar; tidak pernah alasan                                              | —                                             |

`account_ciphertext`, `account_hash`, dan `account_mask` rekening pembayaran adalah `redactedColumns` dan
tidak pernah ikut ekspor. Uang dalam respons adalah string desimal; di log tidak ada.

### 11.3 Audit dan idempotensi

| Aksi                                              | `Idempotency-Key`                    | Level audit                                                                             | Replay                                                                                       |
| ------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| buat kepegawaian / ubah terms                     | ya                                   | info                                                                                    | `employee_no` unik                                                                           |
| tautkan atau ubah `tenant_user_id`                | ya                                   | warning                                                                                 | pemeriksaan status                                                                           |
| event kehadiran                                   | ya + `client_event_key`              | tidak ada (volume tinggi; event ITU catatannya)                                         | mengembalikan yang asli                                                                      |
| permintaan / keputusan koreksi                    | ya                                   | info                                                                                    | pemeriksaan status; keputusan workflow diaudit oleh `workflow_approval`                      |
| terbitkan / batalkan shift                        | ya                                   | info                                                                                    | pemeriksaan status                                                                           |
| akru komisi (adapter)                             | ya                                   | info                                                                                    | identitas sumber mengembalikan yang asli                                                     |
| setujui / rilis / bayar / reverse akrual          | ya                                   | warning (reverse: critical)                                                             | pemeriksaan status + reversal unik                                                           |
| usul / setujui kompensasi                         | ya                                   | warning                                                                                 | pemeriksaan status                                                                           |
| tambah / setujui / pensiunkan rekening pembayaran | ya                                   | warning                                                                                 | acknowledgement seragam (tanpa oracle)                                                       |
| **reveal** rekening pembayaran                    | tidak (pembacaan)                    | warning, mencatat BAHWA pengungkapan terjadi, tidak pernah apa                          | —                                                                                            |
| rotasi kunci rekening pembayaran (`rekey`)        | tidak (mengulangnya tidak berbahaya) | warning, hanya hitungan                                                                 | baris yang sudah dipindah tidak ditemukan lagi                                               |
| **pembacaan** sensitif (§13.3)                    | tidak (pembacaan)                    | info sekali per aktor, jenis, dan jendela; warning di tiap dekade pembacaan atau record | —                                                                                            |
| **ekspor** dan unduhan ekspor (§13.3)             | tidak (pembacaan)                    | warning, setiap kali, tidak pernah digabung                                             | —                                                                                            |
| tambah / batalkan periode                         | ya                                   | info / warning                                                                          | pemeriksaan status                                                                           |
| kunci periode                                     | ya                                   | critical                                                                                | pemeriksaan status                                                                           |
| buat / **hitung** run                             | ya                                   | info / warning                                                                          | `(period, run_no)` unik; pemeriksaan status                                                  |
| batalkan run                                      | ya                                   | warning (pembalikan: critical)                                                          | pemeriksaan status                                                                           |
| **setujui** run                                   | ya                                   | warning                                                                                 | pemeriksaan status                                                                           |
| **finalisasi** run                                | ya                                   | warning                                                                                 | pemeriksaan status; kunci yang sama mengembalikan jawaban pertama, kunci lain mendapat `409` |
| **bayar** run                                     | ya                                   | warning                                                                                 | pemeriksaan status; pembayaran unik per run                                                  |
| catatan perbaikan slip                            | ya                                   | warning, hanya id                                                                       | kunci yang sama mengembalikan tanda terima pertama                                           |
| pengakuan slip                                    | tidak (idempoten sendiri)            | info, sekali                                                                            | menjawab dengan waktu pertama                                                                |
| **reverse** run                                   | ya                                   | critical untuk permintaannya, dan untuk run asli saat pembalikannya difinalkan          | sekali per run (unique index parsial)                                                        |
| terbitkan versi aturan                            | ya                                   | warning                                                                                 | pemeriksaan status                                                                           |
| buat set aturan, draf / sunting versi             | ya                                   | info                                                                                    | pemeriksaan status atas revisi                                                               |
| draf / terbitkan / tarik jenis potongan           | ya                                   | info / warning / warning                                                                | pemeriksaan status                                                                           |

Tidak ada baris audit yang membawa jumlah, nama, identifier, catatan, atau teks
alasan; correlation id menggabungkan baris audit, event outbox, dan baris ledger
apa pun. Replay tidak mengaudit apa pun.

## 12. Skenario penerimaan RBAC/ABAC (pernyataan yang dapat diuji)

Setiap pernyataan adalah tes integrasi yang harus ditulis isu implementasi terhadap
database nyata sebagai role runtime, lulus dua arah (aktor yang disebut dapat;
setiap aktor lain tidak). "Mekanisme" adalah apa yang sudah ada di repositori ini.

_Kolom:_ # — Pernyataan — Mekanisme

- **S1**
  - Pernyataan: Pegawai dengan peran dasar saja membaca event kehadiran **miliknya sendiri** dan **tidak dapat** membaca milik pegawai lain (keduanya `403`).
  - Mekanisme: `ownershipGrant` untuk `attendance.read`, dihitung server dari `employment.tenant_user_id === ctx.tenantUserId`; hanya melebarkan, ABAC/tenant/SoD tetap menolak; decision log mencatat `ownership_grant:<reason>`.
- **S2**
  - Pernyataan: Pegawai membaca **slip gaji miliknya yang sudah dirilis** dan tidak dapat membacanya sebelum rilis, maupun milik orang lain.
  - Mekanisme: `ownershipGrant` pada `payslips.read` ditambah predikat status (`released_at IS NOT NULL`) pada kueri handler, yang juga terikat pada login pemanggil; tanpa atribut baru. Dibangun oleh #961 (bagian 7.6).
- **S3**
  - Pernyataan: Pegawai clock-in untuk dirinya sendiri; pegawai yang sama tidak dapat mencatat kehadiran rekan kerja.
  - Mekanisme: `ownershipGrant` pada `attendance.create` terbatas pada kepegawaian sendiri; mencatat untuk orang lain membutuhkan kunci `attendance.create` yang tidak dimodifikasi.
- **S4**
  - Pernyataan: Supervisor yang ditugaskan ke kantor O membaca kehadiran dan koreksi untuk kepegawaian **di O dan turunannya**, bukan kantor lain.
  - Mekanisme: business scope `office` dengan `requiredScopeType=office`, `requiredScopeId=<kantor kepegawaian>`, `requiredScopeRelations=["exact","descendant"]` dan adapter hierarki yang ada (ADR-0060); scope tak ter-resolve menolak aksi berisiko tinggi.
- **S5**
  - Pernyataan: Supervisor dapat menyetujui koreksi bawahan tetapi **tidak dapat menyetujui** koreksinya sendiri.
  - Mekanisme: keputusan `workflow_approval` + guard persetujuan-diri yang ada (`approve` dengan `requestedByTenantUserId`).
- **S6**
  - Pernyataan: Manajer melihat bawahan langsungnya meski tidak memegang scope pada kantor bawahan.
  - Mekanisme: alasan `ownershipGrant` yang dihitung server (`manager_of`) dari rantai atasan tersimpan; **bukan** atribut ABAC (`resource.managerTenantUserId` membutuhkan penerimaan sendiri dan tidak diasumsikan).
- **S7**
  - Pernyataan: Penjadwal pemegang `shifts.*` membuat dan menerbitkan penugasan dan **menerima `403` pada setiap route `compensation.*`, `payout_accounts.*`, `runs.*`, dan `payslips.*`.**
  - Mekanisme: RBAC default-deny: izin terpisah, tak satu pun diberikan peran penjadwal; tabel terpisah.
- **S8**
  - Pernyataan: Adapter ketersediaan, dijalankan dengan `tx` ber-scope tenant, mengembalikan interval kerja dan **tidak ada yang lain**; SQL-nya tidak pernah menyebut tabel kompensasi atau payroll.
  - Mekanisme: DTO allow-list `StaffAvailabilityPort`; tes teks-sumber atas adapter (gaya sama dengan `access:chokepoint:check`).
- **S9**
  - Pernyataan: Pengguna yang menghitung sebuah run **tidak dapat menyetujuinya**; penyetuju **tidak dapat membayarnya**; pengguna yang memegang kedua izin ditolak saat penugasan peran dan, pada waktu-aksi, di kedua mode SoD.
  - Mekanisme: CHECK DB pada baris run (`approved_by <> calculated_by`, `paid_by` berbeda) **dan** `sodRules` atas kunci izin (`global_within_tenant`, `critical`); guard persetujuan-diri pada `approve`.
- **S9a**
  - Pernyataan: Pada mode SoD `relaxed` satu orang boleh menghitung dan membayar run, tetapi penyetuju tetap **tidak dapat** menjadi penghitung atau pembayarnya (keduanya ditolak database); mengalihkan tenant ke `relaxed` tanpa izin konfigurasi (`hr_payroll.sod_policy.configure`) adalah `403`, dan dengan izin itu menulis baris audit `critical` berisi mode sebelum/sesudah tanpa teks bebas; run yang dihitung pada mode `strict` tetap ketat bila tenant melonggarkan sesudahnya.
  - Mekanisme: CHECK DB bersyarat pada `sod_mode` run yang immutable; izin pengaturan; baris audit.
- **S10**
  - Pernyataan: Pengguna yang mengubah kompensasi pegawai tidak dapat menyetujui run payroll yang memuatnya; kompensasi yang diusulkan A tidak dapat disetujui A.
  - Mekanisme: aturan SoD K × A; CHECK `approved_by <> proposed_by`; guard persetujuan-diri.
- **S10a**
  - Pernyataan: Tidak ada aktor yang dapat menghitung, menyetujui, memfinalisasi, membayar, atau membalik run yang memuat baris untuk employment yang terhubung ke login-nya sendiri, atau mengusulkan atau menyetujui kompensasi untuk employment-nya sendiri, di kedua mode SoD (`403`, dan database menolak penulisan yang sama).
  - Mekanisme: guard handler; trigger stempel aktor terhadap `employments.tenant_user_id` (PS-01); SOD23, SOD24
- **S10b**
  - Pernyataan: Orang yang membayar run tidak dapat meminta pembalikannya atau menyetujui run pembalikan; peminta pembalikan tidak dapat juga menghitung atau menyetujui run pembalikan; membalik run berbayar tidak pernah membayar uang yang sama dua kali.
  - Mekanisme: aturan R × P; CHECK R × C, R × A; baris pemulihan (PS-02, Amendemen A1); SOD25 sampai SOD27
- **S10c**
  - Pernyataan: Persetujuan atau finalisasi yang membawa `calculation_revision` basi ditolak dengan `409`, dan klien tidak pernah dapat menegaskan revisi, total, atau state.
  - Mekanisme: `calculation_revision` dan `totals_digest` ditulis database; kunci baris (PS-03); SOD28, SOD29
- **S11**
  - Pernyataan: Marketer CRM (memegang `crm.*` dan `profile_identity.profile_management.read`) dan resepsionis (memegang booking dan baca-shift saja) menerima `403` pada setiap route `compensation`, `payout_accounts`, `runs`, `payslips`, dan `commission.accruals` dan **tidak melihat gaji atau identitas nasional** lewat daftar profil (hanya nama; identifier ter-mask).
  - Mekanisme: RBAC default-deny: tanpa izin payroll `hr_*`; masking `profile_identity` tidak berubah; tabel payroll tak terjangkau tanpa kuncinya sendiri.
- **S12**
  - Pernyataan: Mengungkap rekening pembayaran tanpa `payout_accounts.reveal` adalah `403`; dengannya respons `no-store`, baris audit pada `warning` mencatat bahwa itu terjadi dan oleh siapa tetapi tidak pernah nilainya.
  - Mekanisme: aksi berisiko tinggi `reveal`; pola reveal procurement.
- **S13**
  - Pernyataan: Dengan modul dinonaktifkan untuk tenant T, setiap route modul itu ditolak untuk T dan tabel T tidak tersentuh; payroll T2 tidak terpengaruh.
  - Mekanisme: enable/disable modul (`awcms_tenant_modules`); FORCE RLS.
- **S14**
  - Pernyataan: Kredensial mesin (token API) tidak dapat menjalankan `ownershipGrant`.
  - Mekanisme: ADR-0063 §A mengecualikan kredensial mesin.
- **S15**
  - Pernyataan: Permintaan yang menyuplai `employment_id`, `profile_id`, atau `office_id` tenant lain ditolak, meski id itu ada.
  - Mekanisme: FK komposit `(tenant_id, id)` ditambah FORCE RLS; handler membaca ulang di dalam `withTenant`.

**Apa yang membutuhkan penerimaan baru, dinyatakan terus terang.** Pembatasan
per-bawahan lewat _kebijakan_ ABAC (alih-alih alasan kepemilikan yang dihitung
server), scope grade-payroll atau pusat-biaya, dan pohon unit organisasi HR
(tindak lanjut §4.1) masing-masing membutuhkan atribut allow-list ABAC baru atau
tipe business-scope baru dengan perluasan adapter. Tak satu pun diasumsikan;
skenario di atas dapat dipenuhi tanpa itu.

## 13. Analisis ancaman dan privasi

### 13.1 Ancaman

| Ancaman                                                                                                                                       | Kontrol                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baca atau tulis lintas tenant data kepegawaian atau gaji                                                                                      | FORCE RLS + FK komposit + `defineTenantRoute`; RLS diuji sebagai `awcms_app`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Penjadwal atau marketer membaca gaji (horizontal dalam-tenant)                                                                                | izin dan tabel terpisah; S7, S11; port ketersediaan adalah allow-list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Penyalahgunaan layanan mandiri: pegawai membaca slip/kehadiran orang lain                                                                     | `ownershipGrant` dihitung dari tautan tersimpan, tidak pernah dari permintaan; kredensial mesin dikecualikan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pembajakan tautan akun: menautkan login saya ke kepegawaian rekan                                                                             | `assign` berisiko tinggi, diaudit, dapat di-SoD; mengubahnya adalah event                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Penipuan payroll: orang dalam mengubah gaji, menjalankan, dan membayar                                                                        | usul/setujui kompensasi; CHECK DB per-instance C/A/P; run finalized immutable; kunci periode; koreksi hanya dengan reversal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Pembayaran ganda (klik ganda, retry, replay)                                                                                                  | pemeriksaan status + `Idempotency-Key` + slip unik per periode/pegawai + pembayaran unik per run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Pemalsuan kehadiran (mundur-tanggal, clock-in hantu)                                                                                          | event append-only, `recorded_at` server, supersesi oleh koreksi disetujui, batas selisih; tanpa penyuntingan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Pencurian waktu oleh rekan yang clock-in untuk orang lain                                                                                     | mencatat untuk orang lain membutuhkan kunci tak-dimodifikasi, diaudit lewat `source` dan aktor; bukti geolokasi, bila pernah dibangun, ada di §4.3 (O6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Inflasi ledger oleh sumber komisi palsu                                                                                                       | identitas sumber unik; kewajiban adapter memverifikasi (terdokumentasi); `approve` oleh pihak ketiga                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Sabotase: pemegang izin `hr_commission.accruals.cancel` menggugurkan akrual `pending` atau `approved` milik rekan (risiko residual, diterima) | `void` sengaja dibuat tidak menggerakkan uang: hanya dari `pending` atau `approved` (mesin status dan trigger basis data; `payable` dan `paid` tidak punya edge `void`; koreksinya lewat reversal, fase berikutnya yang belum dibangun), tidak dapat dibatalkan (`voided` tanpa edge keluar), dan tidak membebaskan identitas sumber untuk akrual kedua. Kontrol kompensasi: `void` berisiko tinggi dan izinnya `hr_commission.accruals.cancel` dapat diberikan terpisah dari `approve`, `Idempotency-Key` wajib, setiap `void` diaudit dan ditulis ke log transisi append-only beserta pelaku, dan memancarkan `awcms.hr.commission.voided`. `reasonCode` tetap opsional; tidak ada notifikasi ke penerima manfaat pada jalur ini. Tinjau log transisi dan event itu untuk `void` yang tak terduga |
| Kebocoran lewat event, log, ekspor, notifikasi                                                                                                | hanya id/hitungan; uang tidak ada di log; `redactedColumns`; pemberitahuan slip tanpa jumlah                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Rekening pembayaran polos saat diam                                                                                                           | hanya ciphertext, HMAC berkunci untuk pencarian, ring kunci dengan rotasi, gagal-tertutup bila kunci hilang: [ADR-0137](../adr/0137-payout-account-encryption-at-rest-and-keyed-hashing.id.md) (**sudah dibangun, #959**)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Brute-force rekening dari kolom hash atau dump                                                                                                | HMAC dengan kunci terpisah terikat tenant (bukan hash tanpa kunci); kunci di luar database dan backup-nya; restore tanpa kunci tak dapat reveal (ADR-0137 §3, §6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Pemanenan massal rekening lewat `reveal`                                                                                                      | `reveal` berisiko tinggi, `no-store`, diaudit `warning`, step-up bersyarat, rate limit per aktor, `403` tanpa izin (ADR-0137 §4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Oracle keberadaan (apakah X pegawai? apakah X dijadwalkan?)                                                                                   | `unknown` tak dapat dibedakan; acknowledgement seragam untuk penambahan identifier                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Penyalahgunaan aturan (tarif pajak diubah agar under-withhold)                                                                                | versi aturan immutable setelah terbit, diterbitkan maker/checker, kutipan wajib, audit pada `warning`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Perubahan gaji mundur-tanggal setelah periode ditutup                                                                                         | kunci periode; `backdate` berisiko tinggi; tanpa unlock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Panggilan penyedia di dalam transaksi                                                                                                         | tidak ada; integrasi bank/penyedia apa pun lewat outbox di isu berikutnya                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Replay kehadiran offline memalsukan waktu                                                                                                     | keunikan `client_event_key`; flag `late` untuk ditinjau; koreksi membutuhkan persetujuan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 13.2 Privasi (UU PDP 27/2022)

Ini pembacaan proyek atas hukum, bukan nasihat hukum; kutipannya ada di
[`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md). Adendum tiap
deployment mencatat apa yang berbeda di sana.

- **Subjek data dan kategori.** Pegawai dan pekerja. Data pribadi umum: identitas
  (lewat `profile_identity`), kepegawaian, kehadiran, dan jadwal. **Data pribadi spesifik** (UU PDP Pasal 4(2)): data keuangan pribadi,
  yang dibaca proyek ini mencakup gaji, slip gaji, dan rekening pembayaran (inferensi);
  kesehatan (alasan cuti sakit: karena itu tidak ada alasan time-off yang disimpan); data
  biometrik; data anak. **Geolokasi tidak ada dalam daftar itu.** Proyek ini tetap
  memperlakukannya berisiko tinggi: mati secara default dan hanya-putusan (ADR-0138, O6).
  Bukti foto, biometrik, dan perangkat dikecualikan selamanya. NIK dan NPWP adalah data
  umum menurut hukum dan ditangani dengan kehati-hatian yang sama.
- **Dasar hukum dan tujuan.** Kewajiban hukum untuk upah, slip gaji, pajak, dan BPJS;
  perjanjian untuk rekening pembayaran dan tunjangan; tanpa persetujuan. Mulai 16 Januari
  2027 perjanjian kerjanya harus memuat sembilan butir agar dapat menjadi dasar
  (PP 33/2026 Pasal 43); lampiran sudah cukup. Setiap kolom punya tujuan
  yang dinyatakan lewat rasional `subjectData`-nya; data di luar tujuan itu (foto,
  lokasi presisi) tidak dikumpulkan.
- **Pengendali / prosesor (O5, diputuskan 27 Desember 2026).** Tenant adalah pengendali
  dan operator prosesornya. Tenant menjawab permintaan dan mengirim pemberitahuan
  kegagalan data; keduanya menandatangani ketentuan pemrosesan. Adendum sebuah deployment
  mencatat ini atau peran bersama. Yang dirancang terlepas dari itu: isolasi per tenant, cakupan data-subjek untuk setiap tabel (ADR-0094), dan
  ekspor yang membawa nilai ter-mask.
- **Minimisasi.** Tanpa salinan field identitas; tanpa bukti; jenis time-off kasar;
  event tanpa jumlah; pemberitahuan slip tanpa jumlah; NIK dan NPWP tetap di
  `profile_identity`.
- **Hak subjek.** Akses dan portabilitas: ekspor `subject-data` mencakup setiap tabel
  dengan nilai ter-mask. Perbaikan: riwayat berlaku-efektif dikoreksi dengan menambah,
  bukan menyunting, sehingga jejak audit tetap valid. Penghapusan: **dibatasi retensi
  hukum**: catatan kepegawaian, kehadiran, payroll, dan pajak tetap ada selama masa di
  bawah, dan orangnya diberi tahu alasannya. Bidang identitas yang dibutuhkan catatan itu
  tetap bersamanya; sisa profil langsung dihapus. **Hari ini kodenya menganonimkan seluruh
  profil** (sikap ADR-0128 §7); mempertahankan bidang itu diputuskan, belum dibangun
  (#1447). Slip gaji adalah snapshot yang tidak ditulis ulang; catatan tambahan menjawab
  permintaan perbaikan (#961, bagian 7.6). Perbaikan dilakukan, akses diberikan, dan pembatasan
  diterapkan dalam 72 jam (UU PDP Pasal 30, 32, 41); batas yang sama untuk jawaban atas
  permintaan lain adalah aturan proyek.
- **Retensi.** Catatan payroll, pajak, dan komisi disimpan sampai 10 tahun setelah akhir
  tahun buku saat hubungan kerja berakhir, lalu dimusnahkan dengan berita acara
  (ADR-0201). Jumlah yang dipakai sebuah run tersimpan di barisnya dan mengikutinya. Baris
  kehadiran mentah disimpan 10 tahun setelah akhir tahun bukunya sendiri. Deskriptor `financial_tax` membawa lantai 4.018 hari (#1447). **Diputuskan, belum
  dibangun:** masa yang dihitung dari akhir hubungan kerja, pemusnahannya, dan berita
  acaranya. Masa tertulisnya harus ada sebelum
  run nyata pertama; pemusnahannya boleh menyusul, karena belum ada baris yang jatuh tempo
  selama sekitar sepuluh tahun.
- **Pengamanan.** Enkripsi in-transit; kontrol akses di atas; rekening pembayaran
  dienkripsi saat diam (ADR-0137, §7.1); audit atas reveal; penanganan backup
  mengikuti runbook yang ada, dan restore membutuhkan rekonsiliasi di §14.
- **Kesiapan pelanggaran.** Pengendali memberitahukan dalam 72 jam dan operator memberi
  tahunya seketika, paling lambat 24 jam setelah T0
  ([runbook](payroll-breach-notification-runbook.id.md)). Audit dan decision log menjawab
  "siapa membaca apa": reveal rekening pembayaran punya baris auditnya sendiri, dan
  pembacaan kompensasi, baris-baris per karyawan, dan slip gaji karyawan lain, serta
  setiap ekspor, dicatat oleh audit pembacaan sensitif (§13.3, PS-18). Itu hanya
  menunjukkan pembacaan lewat aplikasi.
- **Penilaian dampak.** Fase 1 (tanpa bukti) adalah pemrosesan data kepegawaian
  rutin; fase 3 dan fitur bukti apa pun membutuhkan penilaian dampak oleh pengendali
  **sebelum data pribadi diproses**. DPIA untuk fase 3 adalah
  [`dpia-hr-payroll-phase-3.id.md`](dpia-hr-payroll-phase-3.id.md) (Issue #976). **Belum
  ada pengendali yang mengadopsinya**, jadi payroll harus tetap mati. Kode dengan modul
  mati dan tanpa data nyata bukan pemrosesan. Gerbang go-live (Issue #1449) menjaga
  payroll tetap mati sampai deployment mencatat bahwa pengendali mengadopsi versi DPIA
  itu yang berlaku beserta
  [adendumnya](dpia-addendum-hr-payroll-template.id.md); tinjauan penasihat hukum
  opsional.

### 13.3 Pembacaan, salinan turunan, dan ekspor (PS-18, Issue #978)

Temuan PS-18 punya dua sisi: pembacaan gaji tidak meninggalkan jejak, dan tidak ada
yang mencegah proyeksi, indeks pencarian, atau ekspor menjadi salinan kedua yang
lebih lebar dari payroll. Kedua kontrolnya **generik dan sudah ada di repositori**,
sehingga route payroll pertama tidak bisa ditulis tanpa keduanya. Sejak #957
`hr_payroll` terdaftar, jadi kedua gerbang kini berlaku untuk route nyata.

**A. Audit pembacaan sensitif.** `recordSensitiveRead(tx, { permission, actorTenantUserId,
itemCount, resourceIds })` (`src/modules/logging/application/sensitive-read-audit.ts`)
dipanggil route pada **transaksi yang sama** dengan pembacaan, setelah otorisasi
dan sebelum data dikembalikan. Ia mencatat aktor, jenis, id record berupa UUID
(20 per baris; daftar lebih panjang dipecah ke beberapa baris, tidak ada yang dibuang), dan jumlah, **tidak pernah jumlah uang, nama, atau teks
bebas**: id non-UUID ditolak, pesannya konstanta, dan tipe inputnya tidak punya
kolom untuk nilai. Ia **fail-closed**: bila penghitung atau insert audit gagal,
transaksi pembacaan dibatalkan.

| Izin                                                      | Jenis (aksi audit)               | Severity pembukaan | Jendela                          |
| --------------------------------------------------------- | -------------------------------- | ------------------ | -------------------------------- |
| `hr_payroll.compensation.read`                            | `sensitive_read.compensation`    | info               | 300 dtk                          |
| `hr_payroll.runs.read` (header dan total)                 | `sensitive_read.payroll_run`     | info               | 300 dtk                          |
| `hr_payroll.run_lines.read`                               | `sensitive_read.run_lines`       | info               | 300 dtk                          |
| `hr_payroll.payslips.read` (bukan pembacaan pemiliknya)   | `sensitive_read.payslip`         | info               | 300 dtk                          |
| `hr_payroll.<apa pun>.export`                             | `sensitive_read.export`          | warning            | tanpa: tiap panggilan satu baris |
| `hr_payroll.<apa pun>.download` (berkas ekspor tersimpan) | `sensitive_read.export_download` | warning            | tanpa: tiap panggilan satu baris |

_Sadar-laju._ Penelusuran digabung per `(tenant, aktor, modul, jenis)` dalam
jendela tetap: pembacaan pertama membukanya dan menulis satu baris; pembacaan
berikutnya hanya menaikkan penghitung di `awcms_sensitive_read_windows` (`sql/224`,
satu baris per aktor dan jenis, ditimpa di tempat, sehingga terbatas dan tidak
butuh purge); baris lanjutan pada `warning` ditulis saat jumlah pembacaan
jendela mencapai 10, 100, 1000 ... atau jumlah record-nya mencapai 100, 1000 ...,
membawa total berjalan; satu panggilan yang mengembalikan 100 record atau lebih
membuka jendelanya pada `warning`. Pembaca yang menelusuri seribu kali
menghabiskan tiga baris. Jejak audit tetap append-only: penghitung hidup di
tabelnya sendiri. Karyawan yang membaca slip gaji **miliknya sendiri** yang sudah
dirilis (ownership grant) tidak dicatat; handler yang memutuskannya, dan audit
berlaku untuk setiap pembacaan lain. `reveal` rekening pembayaran tetap punya
baris warning-nya sendiri (§11.3).

_Ditegakkan._ `bun run sensitive-reads:check` (di `bun run check`) gagal bila
(1) sebuah berkas membangun guard `authorizeInTransaction` untuk izin di
`src/modules/_shared/sensitive-reads.ts` dan tidak memanggil `recordSensitiveRead`
dengan izin itu; (2) `hr_payroll` mendeklarasikan izin `read`, `list`, `export`,
atau `download` tanpa kebijakan maupun entri (beralasan) di `NOT_SENSITIVE_READS`:
default-deny, sehingga izin baca BARU tidak bisa tak-teraudit karena terlupa;
(3) kebijakan atau pengecualian menyebut izin yang tidak dideklarasikan modul.
Modulnya datang bertahap, jadi `PENDING_PAYROLL_READS` menyebut satu pembacaan yang akan
dideklarasikan issue berikutnya. Daftar itu hanya menunda temuan (3), hanya untuk kunci
tersebut. Sebuah entri ditolak bila bukan izin `hr_payroll`, tidak menyebut issue, atau
tidak diperlukan lagi.
Hari ini pengecualiannya `periods.read`, `rules.read`, `deduction_types.read`, `sod_policy.read`,
`payout_accounts.read` yang ter-mask, dan `payout_accounts.reveal` (baris warning-nya sendiri). Pemeriksaannya sintaktis (panggilan ada di
berkas yang menjaga izin, tidak dibuktikan di setiap jalur); helper itu sendiri
dibuktikan oleh `tests/integration/sensitive-read-audit.integration.test.ts`.

_Bentuk fail-closed (Issue #1014 L6)._ Gate yang sama juga menolak panggilan `recordSensitiveRead`
yang tidak di-`await` atau di-`return`, dirantai dengan `.catch`/`.then`/`.finally`, atau berada
di dalam `try` yang `catch`-nya tidak melempar ulang: masing-masing tetap mengembalikan data
walau audit gagal. Gate ini sintaktis, jadi route #957 dan #961 **juga** harus membuktikannya
lewat perilaku: panggil `expectAuditFailureYieldsNoData`
(`tests/fixtures/sensitive-read-fail-closed.ts`) dengan badan handler; ia menyuntikkan penulisan
audit yang gagal dan mewajibkan penolakan atau respons non-2xx tanpa data. **Tes route itu adalah
kriteria penerimaan #957 dan #961.**

**B. Data payroll tidak pernah keluar lewat permukaan turunan.**
`src/modules/_shared/payroll-data-boundary.ts` adalah satu-satunya daftar nama
tabel terlarang (`awcms_hr_payroll_*`, `awcms_hr_compensation`,
`awcms_hr_payout_accounts`, `awcms_hr_payslips`, tunggal dan jamak, skema atau
kutipan apa pun) ditambah modul pemilik `hr_payroll`. Setiap registry yang dapat
menyebut tabel menegakkannya, dan masing-masing menolak lagi saat SQL dibangun:
registry proyeksi reporting beserta tiga enginenya, registry sumber site-search,
registry resource comments, `edge-cache:surfaces:check` (berdasarkan pemilik,
kosakata payroll di key atau pola, tumpang-tindih dengan route yang dilayani
modul payroll, pola diuji sebagai regex terhadap path payroll konkret, dan namespace URL HR -
Issue #1014 L5), dan ekspor laporan (ekspor dibuat dari proyeksi, dan
`generateProjectionExport` menolak lagi saat menulis). Sebuah tes membaca
`module-contract.ts` dan gagal bila muncul tipe deskriptor **baru** yang menyebut
tabel, sehingga registry berikutnya harus memutuskan. Proyeksi reporting bersumber `domain_event`
tidak boleh mengonsumsi tipe event payroll (`awcms.hr.payroll.*`, `awcms.hr.commission.*`;
kosakata yang sama dengan path). Dua registry dikecualikan
dengan sengaja, masing-masing dengan kontrolnya sendiri: `subjectData` (baris
milik subjek sendiri, dengan `redactedColumns`; PS-17 mewajibkan setiap tabel
payroll punya satu) dan `dataLifecycle` (retensi dan legal hold; PS-17
mewajibkannya juga).

_Jalan menuju laporan payroll._ Hari ini tidak ada. Laporan atas data payroll
membutuhkan **semua**: izinnya sendiri (bukan `reporting.*` saja), ukuran kohort
minimum yang di bawahnya angka ditahan (agregat atas kohort satu orang adalah gaji
orang itu), ADR-nya sendiri yang memutuskan keduanya, audit pembacaan sensitif
pada setiap pembacaan dan ekspor, dan perubahan `payroll-data-boundary.ts` dalam PR
yang sama, yang membuat `tests/payroll-data-boundary.test.ts` gagal sampai ADR itu
ada.

**C. CSV bebas-formula.** Setiap penulis CSV lewat
`src/lib/security/csv-formula.ts`: sel yang diawali `=`, `+`, `-`, `@`, TAB, atau CR
diberi satu tanda kutip tunggal di depan (OWASP). Ekspor reporting sengaja lossy;
arsip `data_lifecycle` bersifat _reversible_ (nilai yang sudah diawali `'` plus
pemimpin juga diberi awalan, dan `read()` membuang tepat satu kutip), sehingga
restore mengembalikan byte aslinya. Angka bertipe ditulis sebagai angka; string
numerik tidak dipercaya. `tests/csv-formula-neutralisation.test.ts` memindai `src/`
dan gagal bila penulis CSV tidak memakai helper itu. Sejak Issue #1014 L4 pemindaiannya
struktural (`scripts/lib/csv-writer-scan.ts`): penulis adalah berkas mana pun yang
menggabungkan sel dengan `.join(",")` dan baris dengan newline, apa pun namanya (termasuk fungsi
panah), dan SETIAP sel yang digabung harus berupa panggilan helper atau literal header tetap;
meng-import helper tidak membuktikan apa pun, dan pengecualian hanya berlaku untuk heuristik
nama/`text/csv`, tidak pernah untuk berkas yang benar-benar menggabungkan sel.

**D. Pengerasan setelah audit keamanan (Issue #978).** Versi pertama A sampai C
lulus tinjauan dengan syarat; yang berikut diperbaiki dan menjadi bagian desain di
atas.

- _Penggabungan membuang pengulangan, tidak pernah identitas._ Baris jendela
  menyimpan himpunan terbatas (500) id record yang sudah diaudit di jendela itu;
  panggilan yang menyebut id di luar himpunan menulis baris audit berisi tepat id
  baru (`reason: new_ids`), apa pun hitungannya. Satu pembacaan umpan disusul
  delapan pembacaan satu-record yang tertarget meninggalkan sembilan baris berisi
  id. Hanya pembacaan ulang id yang sudah diaudit dan penghitung yang digabung.
  Jendela baru melupakan himpunan itu: jejak berlaku per jendela. Di atas batas,
  id diaudit ulang (lebih banyak baris, tidak pernah lebih sedikit).
- _Jendela memakai jam database_ (`clock_timestamp()`), bukan jam aplikasi; input
  `now` khusus uji hanya dihormati bila `NODE_ENV` adalah `test`.
- _Gerbang membaca guard seperti route menulisnya._ Sekitar 160 route memakai
  `authorize: GUARDS.x.y`, bukan literal inline; gerbang menyelesaikannya lewat
  definisi guard. Klasifikasi default-deny atas **semua** aksi modul sensitif:
  aksi yang tidak ada di `WRITE_SHAPED_ACTIONS` (create, update, approve,
  finalise, pay, ...) harus punya kebijakan atau pengecualian beralasan, sehingga
  `view`, `print`, atau `reveal` baru tidak lolos dari daftar kata kerja baca.
  Berkas yang menyebut modul sensitif dan punya referensi `authorize:` yang tidak
  terselesaikan, atau `activityCode` non-literal, gagal. Berkas sumber yang
  menyebut tabel batas payroll harus memanggil `recordSensitiveRead` dengan
  izin yang mencakup tabel ITU (`PAYROLL_TABLE_READ_PERMISSIONS`: mengaudit
  `compensation.read` tidak lagi membersihkan berkas yang juga membaca
  `payslips`; audit ekspor atau unduh dari modul yang sama dihitung) atau
  terdaftar beralasan di `PAYROLL_TABLE_SOURCE_EXEMPTIONS` (`module.ts` hanya
  deskriptor dan dikecualikan). Ledger yang dikecualikan dipercaya hanya karena
  pemanggilnya mengaudit, dan itu kini diperiksa, bukan sekadar ditulis: fungsi
  bacanya (`listAccruals`, `getAccrual`, `reconcileAccruals`) hanya boleh
  diimpor (bernama, namespace, default, diekspor ulang, atau dinamis) oleh berkas
  di `PAYROLL_READ_FUNCTION_IMPORTS`, dan masing-masing wajib memanggil
  `recordSensitiveRead` untuk `hr_commission.accruals.read` sendiri
  (Issue #1015). **Batas sintaktis yang diketahui:** nama tabel yang dirakit dari
  potongan string bukan token yang dapat dilihat pemindai (sisi SQL dari siasat
  itu ditutup lapisan katalog di bawah; sisi aplikasi ditahan review dan aturan
  5); resolusi impor berdasarkan nama berkas, bukan graf modul; dan panggilan
  terbukti ada di berkas, bukan di setiap jalur handler; panggilan di cabang mati,
  setelah return awal, atau di bawah kondisi yang selalu salah lolos. Tes tingkat
  route yang diminta kata penerimaan #957 dan #961 yang menutup lapisan
  berikutnya.
- _Pola batas._ Satu pola kini mencocokkan tabel mana pun dengan segmen kata-gaji
  utuh (`payroll`, `compensation`, `salary`, `wage`, `payslip`, `payout`, tunggal
  atau jamak, prefiks apa pun), sehingga `awcms_hr_compensations`,
  `awcms_hr_salary_history`, dan `awcms_hr_employee_compensation` termasuk.
  `bun run payroll:sql-boundary:check` membaca `sql/` dan menggagalkan view,
  materialized view, `CREATE TABLE ... AS`, `SELECT ... INTO`, atau
  `INSERT ... SELECT` atas tabel terlarang, rule yang melintasi batas, fungsi
  (termasuk `SETOF <tabel payroll>`) yang membaca salah satunya atau memanggil
  fungsi yang membacanya, serta trigger yang melintasi batas ke dua arah, kecuali
  objek baru itu sendiri bernama di keluarga payroll (maka setiap gerbang
  registry menolaknya). **Lapisan katalog (Issue #1015).** Pemindaian teks bisa
  disiasati (nama dirakit di blok `DO`, `;` di dalam literal, view diganti nama
  sesudahnya, rantai fungsi, badan trigger dalam kutip tunggal), jadi lapisan
  statis kini sadar-kutip, tak peka huruf besar, melipat `'a' || 'b'`, mengikuti
  penggantian nama dan rantai pemanggilan, serta memeriksa isi blok `DO` dan
  literal `EXECUTE`; dan aturan yang sama ditegakkan pada KATALOG HASIL MIGRASI
  oleh `tests/integration/payroll-catalog-boundary.integration.test.ts` (job
  integrasi CI) dan `bun run payroll:catalog-boundary:check` (database mana
  pun): `pg_rewrite`/`pg_depend` untuk view dan rule, `pg_proc` untuk fungsi yang
  mengembalikan, menerima, menyebut, atau memanggil payroll (dan `EXECUTE` mana
  pun di luar keluarga), `pg_trigger` untuk trigger, dan ACL, sehingga tabel
  payroll (atau kolomnya) yang diberikan ke selain `awcms_app`
  (`PAYROLL_ALLOWED_GRANTEES`; `PUBLIC` dan `awcms_worker` gagal) dan fungsi
  payroll SECURITY DEFINER yang dapat dieksekusi `PUBLIC` atau role lain gagal.
  Worker tanpa pengawasan hanya boleh menjalankan fungsi payroll bila namanya ada
  di `PAYROLL_WORKER_EXECUTE_ALLOWLIST` (kosong saat ini), tidak mengembalikan
  set, bertipe hasil `smallint`/`integer`/`bigint`/`boolean`, dan tanpa tipe baris
  payroll pada signature-nya: hitungan, bukan baris. Pemanggilan dikenali
  berkutip dan berkualifikasi skema (`public."awcms_x"()`). Lapisan statis juga
  mengikuti `WITH ... INSERT ... SELECT`, `WITH ... SELECT ... INTO`, dan
  `CREATE TABLE ... AS WITH`, serta menggagalkan blok `DO` migrasi mana pun yang
  menjalankan `EXECUTE` kecuali migrasinya ada di `PAYROLL_DO_EXECUTE_ALLOWLIST`
  beserta alasan (dua entri saat ini, tak satu pun terkait payroll). Salinan
  data sekali-jalan yang tidak meninggalkan objek tak terlihat oleh katalog dan
  ditahan lapisan statis untuk nama yang dapat diselesaikannya; nama yang baru
  ada saat runtime ditahan katalog begitu ia menjadi relasi atau fungsi.
  **Celah yang ditutup oleh Issue #1077** (sisa temuan Medium dari tinjauan
  keamanan #1015, masing-masing dibuktikan probe di
  `tests/payroll-catalog-boundary-1077.test.ts` dan, terhadap katalog nyata, di
  tes integrasi): _M1_, keluarga itu sebuah nama, sehingga tabel yang di-rename
  keluar membuat kedua lapisan diam: kedua tabel ledger kini membawa `COMMENT ON
TABLE ... IS 'payroll-boundary: ...'` (`sql/311`), lapisan katalog menggagalkan
  relasi bertanda tanpa nama keluarga, tabel keluarga tanpa tanda, dan tabel di
  `PAYROLL_REQUIRED_TABLES` yang tidak ada di `public` (sehingga rename yang juga
  menghapus komentar tetap tertangkap); lapisan statis menggagalkan `ALTER ...
RENAME TO` dan `SET SCHEMA` yang keluar dari keluarga (tabel, view, foreign
  table, fungsi), tabel baru berawalan `awcms_hr_commission_` /
  `awcms_hr_payroll_` yang namanya bukan nama keluarga, dan setiap tabel yang
  ditulis atau dideklarasikan modul pemilik payroll yang bukan nama keluarga
  maupun entri beralasan di `PAYROLL_OWNED_NON_PAYROLL_TABLES` (saat ini
  `awcms_hr_commission_rules`), sehingga tabel fase-3 (baris run, periode,
  aturan) tidak bisa jatuh keluar karena penamaan yang kurang beruntung. _M2_,
  fungsi SECURITY DEFINER non-keluarga tidak boleh memakai `schema_to_xml`,
  `query_to_xml`, `table_to_xml`, `regclass`, `format()`, `ts_stat`, `dblink`,
  atau identifier `U&"..."` (katalog: `function-indirect-read`, dikecualikan
  hanya lewat `PAYROLL_CATALOG_EXEMPTIONS`; statis: token yang sama di migrasi,
  dan `U&"..."` di mana pun). _M4_, lapisan katalog kini membaca kepemilikan
  relasi dan fungsi (role runtime tidak boleh memiliki payroll), `pg_auth_members`
  (tak ada role yang boleh mewarisi `awcms_app` atau pemilik payroll, secara
  transitif), publication (`FOR ALL TABLES`, tabel payroll, atau skema `public`),
  dan foreign table (nama payroll atau tabel remote payroll di opsinya); lapisan
  statis menggagalkan `COPY <payroll> TO` dan `COPY (SELECT ... payroll) TO`. _M5_
  DIPERSEMPIT untuk migrasi, belum ditutup: blok `DO` yang menjalankan
  `EXECUTE`, SETIAP fungsi dinilai saat dibuat (pernyataan di badannya dijalankan
  lewat analisis yang sama dengan blok `DO`, sehingga create-call-drop fungsi
  `LANGUAGE sql` atau plpgsql yang me-rename, menyalin, atau membaca payroll
  tertangkap), setiap `UPDATE ... SET (SELECT ... payroll)` / `UPDATE ... FROM
payroll` / `MERGE ... USING payroll`, dan setiap pemakaian helper yang
  menjalankan teks query atau membaca di luar SQL (`query_to_xml` dan
  saudaranya, `ts_stat`, `ts_rewrite`, `crosstab`, `connectby`, `dblink`,
  `lo_from_bytea`, `lo_import`, `lo_export`, `lo_put`, `pg_read_file`,
  `pg_read_binary_file`; dikutip atau tidak, dengan atau tanpa `(`) gagal
  kecuali migrasinya ada di `PAYROLL_DO_EXECUTE_ALLOWLIST`. Daftar helper itu
  hanyalah daftar: helper yang menjalankan teks query dan belum ada di sana
  adalah celah sampai ditambahkan. _M6_,
  sapuan `pg_depend` generik (`dependent-on-payroll`) menggagalkan setiap policy,
  constraint CHECK atau FOREIGN KEY, default kolom, ekspresi indeks, statistik
  tambahan, atau kolom bertipe baris payroll yang berada pada tabel non-keluarga
  dan bergantung pada relasi, fungsi, atau tipe baris payroll. _M7_, `scripts/`
  kini dipindai `sensitive-reads:check` (query id-saja pada laporan kesiapan dan
  registri lifecycle terdaftar di `PAYROLL_TABLE_SOURCE_EXEMPTIONS` beserta
  alasan), dan `accrueCommission` / `transitionAccrual` menjadi impor yang
  dijaga, sehingga pemanggil BARU harus disebut. Info: fungsi dalam bahasa selain
  `sql`/`plpgsql` adalah temuan (`function-opaque-language`), dan
  `payroll:catalog-boundary:check` kini berjalan di job CI dan rilis terhadap
  database yang dimigrasikan.
  **Pengerasan setelah audit keamanan #1077** (masing-masing dengan probe di
  `tests/fixtures/payroll-boundary-probes.ts`): _H1_, trik rename tertangkap di
  lebih banyak pintu masuk daripada `ALTER TABLE`: `ALTER INDEX|SEQUENCE|VIEW|
MATERIALIZED VIEW|FOREIGN TABLE|TYPE ... RENAME TO / SET SCHEMA`, `COMMENT ON
TABLE` terakhir pada tabel keluarga harus membawa penanda `payroll-boundary`,
  `DROP TRIGGER` pada tabel payroll ditolak dan `DISABLE TRIGGER` harus
  diaktifkan lagi di migrasi yang sama, dan lapisan katalog menegaskan setiap
  tabel wajib membawa trigger yang diharapkan (`PAYROLL_REQUIRED_TRIGGERS`) serta
  tak ada indeks, constraint, policy, atau trigger bernama keluarga pada relasi
  non-keluarga. _M3_, pola indirect-read mencocokkan nama yang dikutip dan
  berkualifikasi skema (`pg_catalog."format"(...)`) serta `ts_rewrite`,
  `crosstab`, `connectby`, `lo_*`, `pg_read_*file`. _M4_, anggota
  `pg_read_all_data`, `pg_write_all_data`, `pg_maintain`, dan role superuser atau
  `BYPASSRLS` apa pun adalah temuan, begitu juga role runtime ber-`BYPASSRLS`.
  _M5_ (pemilik), pemilik relasi payroll atau fungsi keluarga harus pemilik
  ledger migrasi (`awcms_schema_migrations`, ditemukan dari katalog) atau ada di
  `PAYROLL_EXPECTED_OWNERS`; `ALTER ... OWNER TO` pada objek keluarga dan
  `REASSIGN OWNED` ditolak secara statis. _M6_, port komisi dalam-proses
  (`createCommissionAccrualPort`) menjadi impor yang dijaga tersendiri tanpa
  pengimpor yang diizinkan. _L1_, `ALTER EXTENSION ... ADD` ditolak. _L2_,
  constraint CHECK domain masuk sapuan dependensi. _L3_, pemindaian baca-sensitif
  juga membaca `.mts`, `.cts`, `.jsx`, dan `.cjs`.
  **Modelnya, dinyatakan jujur.** Pemindaian statis dan pemeriksaan katalog
  adalah pertahanan berlapis terhadap kebocoran yang TIDAK SENGAJA dan yang
  KASAT MATA. Penulis migrasi bertekad yang lolos tinjauan masih bisa mengelabui
  pemindai teks, sehingga **tinjauan setiap perubahan `sql/` yang menyentuh
  payroll (CODEOWNERS dan tinjauan keamanan yang diwajibkan AGENTS.md untuk modul
  sensitif) tetap kendali utama**; tak ada yang di sini menggantikannya.
  Pengerasan audit kedua: literal ber-escape (`E'...'`, `U&'...'`) sebagai badan
  `DO` atau fungsi ditolak langsung (escape-nya bisa mengeja nama payroll yang tak
  didekode pemindai mana pun); `DISABLE TRIGGER` dipasangkan per trigger
  (`ALL`/`USER` diperluas ke semua trigger wajib) dan katalog menggagalkan
  trigger wajib yang `tgenabled`-nya bukan `O`; katalog menggagalkan foreign key
  wajib yang hilang (log transisi harus tetap merujuk ledger) dan relasi
  non-keluarga yang memiliki 70% kolom tabel wajib (ledger yang di-rename atau
  disalin); ledger migrasi yang hilang tanpa pemilik terkonfigurasi adalah
  temuan (gagal-tertutup); `session_replication_role`, target rename tiruan
  berkutip (`"AWCMS_..."`, spasi di ujung), `ALTER TRIGGER ... RENAME` pada
  tabel payroll, dan tulis langsung ke `pg_class` / `pg_trigger` ditolak
  secara statis; penanda diterima dalam bentuk biasa dan dollar-quoted.
  **Operator:** pemilik yang diharapkan untuk objek payroll adalah pemilik
  ledger migrasi. Pada deployment PEMISAH-ROLE (migrasi dijalankan satu role,
  objek dimiliki role lain) setel `PAYROLL_EXPECTED_OWNERS=role1,role2` untuk
  `bun run payroll:catalog-boundary:check` (`.env.example`), jika tidak
  pemeriksaan melaporkan `payroll-owner`.
  **Pengecualian look-alike (#1354).** Pembanding look-alike menandai relasi
  non-keluarga yang memiliki 70% atau lebih kolom tabel wajib. Tabel riwayat
  append-only domain lain memakai kolom generik yang sama (aktor, alasan, status
  asal, status tujuan, waktu dibuat, tenant, id subjek) sehingga bisa tertandai
  tanpa menyimpan data gaji. `NON_PAYROLL_LOOKALIKE_EXCEPTIONS` di
  `src/modules/_shared/payroll-data-boundary.ts` adalah registri untuk kasus itu:
  nama tabel persis, huruf kecil, berkualifikasi skema (`public.awcms_x`),
  masing-masing dengan alasan minimal 20 karakter; tidak pernah pola, prefiks,
  atau wildcard, sehingga salinan dengan nama lain tetap ditandai. Ia divalidasi
  saat modul dimuat (alasan kosong, wildcard, nama cacat, atau tabel keluarga
  payroll melempar galat) dan KOSONG secara bawaan. Ia hanya melewati loop
  tumpang-tindih kolom di `scripts/lib/payroll-catalog-boundary.ts`: tabel yang
  dikecualikan tetap tunduk pada semua aturan lain (grant, pemilik, RLS, objek
  bernama, fungsi, publikasi), dan ambang tumpang-tindih tidak berubah. Ia
  saudara `NON_PAYROLL_TABLE_NAME_EXCEPTIONS` (#1276) yang mengubah keanggotaan
  KELUARGA payroll berdasarkan NAMA; yang ini tidak. **Wajib review keamanan:**
  satu entri berarti pemelihara menyatakan "tabel ini bukan salinan data gaji",
  jadi setiap penambahan memerlukan review keamanan di PR yang menambahkannya,
  dengan alasan mengapa tumpang-tindihnya generik (`.github/CODEOWNERS`
  mengarahkan berkas itu ke pemelihara).
  **Sisa (dipersempit, belum ditutup):** migrasi yang ditinjau dapat membangun
  ulang tabel payroll di balik konstruksi yang tak dimodelkan pemindai, setelah
  itu lapisan katalog MENDETEKSI (trigger hilang, foreign key hilang, kolom
  tiruan, objek bernama keluarga yang tertinggal) tetapi tidak mencegah; daftar
  helper di atas terbatas; tabel non-keluarga dengan RLS mati yang diberi grant
  ke `awcms_worker` atau `PUBLIC` tidak ditandai secara umum (terlalu banyak
  tabel global yang sah), hanya bila menyerupai tabel payroll wajib; pembangunan
  ulang kolom-demi-kolom yang mengubah lebih dari 30% NAMA kolom ledger lolos dari
  pemeriksaan tiruan 70%, tetapi tidak lagi dari sidik jari tanpa-nama kecuali
  salinannya juga kekurangan lebih dari dua TIPE kolom ledger (kolom tambahan
  dan domain tidak menolong; ADR-0175, di bawah); SLOT replikasi logis PostgreSQL tidak dibaca (slot dengan plugin
  decoding membaca WAL, jadi setiap baris payroll, tanpa publication maupun entri
  ACL; slot milik operator dan tidak ada di lapisan katalog); dan superuser
  dipercaya secara definisi. Selain itu: katalog tidak membaca objek
  ekstensi, superuser, atau role `BYPASSRLS` (mereka melewati setiap grant
  secara definisi); `NO FORCE` / `DISABLE ROW LEVEL SECURITY` pada tabel payroll
  adalah urusan gerbang RLS lain; pemeriksaan berjalan harian terhadap database yang DIDEPLOI sebagai job
  `payroll:catalog-boundary:job` (Issue #1095, lihat "Pemeriksaan katalog
  terjadwal" di bawah), sehingga drift di antara dua rilis ketahuan dalam
  sehari, bukan pada run manual berikutnya; route mutasi (`approve`, `release`,
  `pay`, `void`) dan adapter port mengembalikan bentuk TERSAMAR sebagai ganti
  audit baca (Issue #1095, lihat "Hasil mutasi tersamar" di bawah), dan gerbang
  menolak jalur tulis yang mengimpor fungsi tulis ledger tetapi berhenti
  memanggil penyamarnya; fungsi yang tak pernah dipanggil namun berisi `recordSensitiveRead` tetap
  memenuhi gerbang baca-sensitif (batas dead-branch); `import(ident)` dinamis
  yang specifier-nya tak menampakkan bagian nama berkas ledger; penyamaran
  literal memperlakukan `${ ... }` di dalam template literal sebagai teks dan
  tidak memahami literal regex; dan gerbang membuktikan panggilan audit ada di
  berkas, bukan di setiap jalur handler.
  Pengecualian ada di `PAYROLL_CATALOG_EXEMPTIONS` (kosong; jalan keluarnya
  adalah nama keluarga payroll).
- _Allow-list sebagai ganti pemindaian deny-list (Issue #1436, ADR-0175,
  Diterima 2026-11-24)._ Tiga aturan katalog tidak lagi bergantung pada
  pembuktian bahwa sebuah badan fungsi tidak berbahaya. (1) Fungsi
  `SECURITY DEFINER` non-keluarga, termasuk anggota ekstensi, yang PEMILIK-nya
  menjangkau payroll (pemilik relasi payroll atau fungsi keluarga, pemilik
  ledger migrasi, `PAYROLL_EXPECTED_OWNERS`, penerima grant pada relasi
  payroll, penerima EXECUTE atas fungsi SECURITY DEFINER keluarga,
  `pg_read_all_data`, `pg_write_all_data`, `pg_maintain`,
  `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`,
  superuser, role `BYPASSRLS` atau `REPLICATION`, atau anggota salah satunya
  secara transitif) adalah temuan (`security-definer-not-allow-listed`) kecuali
  menjadi entri `PAYROLL_SECURITY_DEFINER_ALLOWLIST`, berkunci
  `schema.name(identity args)` dan dipatok pada pemiliknya, digest seluruh
  definisinya (`functionDefinitionSha256`: badan, bahasa, jenis, volatilitas,
  strict, leakproof, SECURITY DEFINER, tipe kembalian, argumen, dan setiap
  klausa `SET`) serta penerima EXECUTE persisnya; perbedaan apa pun
  (`RESET search_path`, `GRANT EXECUTE ... TO PUBLIC`, badan atau pemilik
  baru) adalah `security-definer-allowlist-drift`, fungsi yang hilang adalah
  entri basi. `PAYROLL_CATALOG_EXEMPTIONS` tidak membungkam kode-kode ini.
  Daftarnya KOSONG: setiap fungsi SECURITY DEFINER di `sql/` dimiliki role
  `NOLOGIN` khusus yang tidak memegang hak payroll apa pun, dan itulah jalan
  keluar yang tidak butuh entri. Entri ditambahkan lewat PR yang disetujui
  satu maintainer di bawah security review, dengan nomor issue di
  `approvedIn` (keputusan pemilik Q1 = A). (2) Badan standar SQL
  (`BEGIN ATOMIC`, atau `RETURN expr`) dibaca dari `pg_get_function_sqlbody`
  (`prosrc`-nya kosong) dan edge `pg_depend`-nya ke fungsi lain dihitung
  sebagai panggilan, sehingga aturan badan, panggilan-keluarga, dan rantai
  melihatnya; badan atomik yang kembali kosong adalah
  `function-body-unreadable`. (3) Setiap tabel payroll wajib dipatok oleh
  `PAYROLL_REQUIRED_TABLE_FINGERPRINTS`: setiap kolom dengan tipenya; setiap
  trigger wajib dengan fungsinya, `tgtype`, dan digest definisi fungsi
  trigger-nya, serta tanpa `WHEN`, tanpa `UPDATE OF`, tanpa argumen, bukan
  deferrable dan bukan constraint trigger; fungsi yang dipanggil aturannya, menurut
  signature dan digest definisi (`calledFunctions`, #957); setiap foreign key dengan kolom
  perujuk, kolom yang dirujuk, dan aksinya, enforced, tervalidasi, dan bukan
  deferrable. Perbedaan adalah `payroll-fingerprint-drift`, jadi perubahan
  skema tabel wajib, atau fungsi trigger atau fungsi terpanggil yang diganti, memperbarui sidik jari
  di PR yang sama. Relasi non-keluarga yang kekurangan paling banyak
  `nameFreeTolerance` TIPE kolom ledger (nama diabaikan, kolom tambahan tidak
  dihitung, domain dihitung sebagai tipe dasarnya) adalah
  `payroll-fingerprint-match` (toleransi 2; tabel biasa terdekat di katalog
  termigrasi kekurangan 5, dan tes integrasi menjaga marginnya di atas dua
  kali toleransi). Sembilan kolom generik log transisi termuat di tabel event
  biasa, jadi ia tidak punya toleransi tanpa-nama dan tetap dijaga oleh
  foreign key-nya ke ledger dan trigger-nya. Lapisan statis juga menolak
  `CREATE OR REPLACE TRIGGER` pada tabel payroll atau trigger wajib. Celah yang
  diketahui dicatat di ADR-0175.
- _Hasil mutasi tersamar (Issue #1095, keputusan pemilik K3 22 Nov 2026)._
  `POST /api/v1/hr-commission/accruals/{id}/approve|release|pay|void` dan
  `CommissionAccrualPort` in-process (kontrak `commission_accrual` **2.0.0**,
  perubahan MAJOR) tidak lagi mengembalikan accrual. Mereka mengembalikan
  **tanda terima tersamar** yang dibangun field demi field: tepi status (`id`,
  `status`, kunci dan versi aturan, mata uang, `sourceType`, `calculation`,
  `occurredOn` dan cap waktu transisi, ditambah `masked: true`) dan **tidak
  pernah** nominal, basis, unit, tarif, nominal tetap, `employmentId`,
  `sourceRef`, `sourceLine`, `paymentReference`, atau `ruleId`. Nilai penuh
  hanya terbaca lewat `GET /api/v1/hr-commission/accruals[/{id}]`, yang mencatat
  pembacaan sensitif (`hr_commission.accruals.read`). Artinya sebuah mutasi
  **tidak butuh audit baca** dan tidak ada tulis audit tambahan per mutasi.
  Pengecualian `auditExemptImporters` untuk keempat route dan adapter **sudah
  hilang**: mereka kini terdaftar di `maskedResultImporters`, dan
  `sensitive-reads:check` gagal bila berkas semacam itu mengimpor
  `accrueCommission`, `transitionAccrual`, atau `voidCommissionBySource` dan
  tidak memanggil penyamarnya (`toMutationReceipt`, atau `maskAccrueOutcome` dan
  `maskVoidOutcome`) di luar komentar dan literal, kecuali ia sendiri mencatat
  audit baca. **Hal yang sama berlaku untuk `POST /accruals`** (kini ia
  mengembalikan tanda terima, pada accrual pertama maupun replay, dan menyimpan
  tanda terima itu untuk Idempotency-Key-nya, jadi replay pun tidak butuh audit
  baca), dan replay body yang tersimpan sebelum penyamaran diproyeksikan ke
  kunci tanda terima (`pickReceipt`), bukan dikembalikan apa adanya. Proyeksi
  itu fail-closed: body replay DIBANGUN ULANG sebagai
  `{ success: true, data, meta: {} }` dengan `data` disusutkan ke kunci tanda
  terima (dan, untuk `POST /accruals`, ke `replayed` dan `accrual`), sehingga
  body tersimpan berbentuk apa pun yang tidak pernah ditulis kode ini (tanpa
  amplop, tanpa `data`, kunci tambahan di tingkat atas atau di `data`, string
  atau array) diproyeksikan ke penanda polos `{ masked: true }`, bukan
  dikembalikan apa adanya. Batas
  gerbangnya sendiri: ia membuktikan penyamar _dipanggil_ di berkas, bukan bahwa
  hasilnya yang dikembalikan; handler yang memanggil penyamar lalu mengembalikan
  accrual penuh (penyamar "dipanggil lalu dibuang") lolos pemindaian teks, dan
  hanya tes kontrak respons yang menangkapnya (skema
  `HrCommissionAccrualMutationReceipt` adalah `additionalProperties: false`,
  divalidasi dengan `ajv` terhadap body respons sungguhan). Sisa entri `auditExemptImporters` hanya pembaca own-only
  (penghasilan karyawan sendiri) dan poster intake, yang membuang accrual yang
  ia posting. **Residual:** gerbang membuktikan penyamar dipanggil di berkas,
  bukan di setiap jalur handler (batas dead-branch). Replay body yang tersimpan
  SEBELUM penyamaran BUKAN residual: setiap replay melewati proyeksi di atas.
- _Pemeriksaan katalog terjadwal (Issue #1095, keputusan pemilik K3)._
  `bun run payroll:catalog-boundary:job` berjalan harian (03:17, entri job
  registry `hr_commission`, jadi `ops/awcms-jobs.crontab` memuatnya) terhadap
  database yang dideploy sebagai role-nya sendiri `awcms_catalog_boundary_audit`
  (`sql/420`, dikirim `NOLOGIN`): CONNECT dan view katalog dan **tanpa privilege
  pada tabel aplikasi mana pun**, sehingga login yang bocor tidak membaca satu
  baris data pun. Ia adalah job role-khusus seperti `social-publishing:dispatch`:
  satu-satunya login adalah `PAYROLL_CATALOG_AUDIT_DATABASE_URL` (ber-scope job,
  tanpa fallback), runner menahan `DATABASE_URL`, `WORKER_DATABASE_URL`, dan
  `SETUP_DATABASE_URL`, dan job menolak mulai kecuali server menyatakan ia role
  itu. `security:readiness` mengunci role (tanpa privilege tabel atau kolom,
  tanpa keanggotaan, tidak memiliki objek). Ia gagal dengan lantang (exit 1,
  tiap temuan ke stderr): pada temuan, pada koneksi yang ditolak, dan, pada
  deployment split-role, bila `PAYROLL_EXPECTED_OWNERS` kosong (pesan menyebut
  variabelnya). Setiap hasil adalah baris log terstruktur level `error` dari
  logger repo, bukan `console.error` polos. **Belum diaktifkan**
  (`PAYROLL_CATALOG_AUDIT_DATABASE_URL` tidak di-set) mencatat
  `SKIPPED (not activated)` dan keluar 0, dan WARNING `security:readiness`
  menyatakan tidak ada alarm drift sampai role punya LOGIN; URL yang di-set tetapi
  salah adalah penolakan (exit 1). Bentuk operator `payroll:catalog-boundary:check`
  (`DATABASE_URL`) tetap ada untuk database hasil pemulihan. Pemasangan dan
  alarmnya ada di
  [`payroll-catalog-boundary-job.id.md`](payroll-catalog-boundary-job.id.md).
- _Komisi ada di dalam batas (keputusan pemilik)._ `awcms_hr_commission_accruals`
  (beserta log transisinya) dan modul `hr_commission` dilarang sebagai sumber
  proyeksi, pencarian, komentar, cache, dan ekspor, dan `hr_commission` adalah
  modul pembacaan-sensitif: `accruals.read` diaudit (kedua route GET yang ada kini
  memanggil `recordSensitiveRead`), `rules.read` dikecualikan (syarat aturan
  terbit, tanpa orang). **Trade-off:** penghasilan pribadi membawa risiko kohort
  kecil yang sama dengan gaji, yang lebih berat daripada kehilangan proyeksi
  ad-hoc atas akrual. Tidak ada yang sudah ada mendaftarkan satu pun, jadi tidak
  ada yang rusak.
- _Replay adalah pembacaan._ POST idempoten yang mengembalikan resource tersimpan
  saat replay (`POST /api/v1/hr-commission/accruals`, baik hasil "replayed"
  maupun replay `Idempotency-Key` yang tidak menjalankan producer) juga memanggil
  audit pembacaan; gerbang juga melaporkan nilai `authorize:` yang tidak dapat
  di-parse (ternary, tanda kurung, akses bracket, shorthand) di berkas sensitif,
  dan mencocokkan nama tabel tanpa membedakan huruf besar-kecil.
- _CSV._ Pemicu juga mencakup spasi atau karakter lebar-nol di depan pemicu ASCII,
  dan padanan lebar-penuh (karakter rumus U+FF1D, U+FF0B, U+FF0D, U+FF20). Arsip
  reversible diawali baris penanda `#awcms-csv-neutralised:v1`; `read()` hanya
  membuang kutip dari berkas yang membawanya, sehingga arsip yang ditulis sebelum
  perubahan ini dipulihkan byte demi byte.

**Kata penerimaan yang ditambahkan ke isu implementasi.**

- **#957:** setiap izin `hr_payroll` berbentuk-baca diklasifikasikan di
  `_shared/sensitive-reads.ts`; route `compensation.read`, `runs.read`, dan `run_lines.read` memanggil
  `recordSensitiveRead` pada transaksi pembacaan; tes membuktikan satu pembacaan
  meninggalkan satu baris audit dengan id dan jumlah tanpa nominal, bahwa nominal
  gaji tidak pernah muncul di baris log atau badan error (canary diperluas dari
  nomor rekening ke gaji), dan bahwa `sensitive-reads:check` serta gerbang batas
  payroll tetap hijau.
- **#961:** pembacaan slip gaji oleh siapa pun selain pemiliknya memanggil
  `recordSensitiveRead({ permission: "hr_payroll.payslips.read" })`; pembacaan
  pemilik atas slip gajinya sendiri yang sudah dirilis tidak; setiap ekspor dan
  unduhan ekspor memanggilnya dengan izin `<aktivitas>.export` / `.download` yang
  persis; CSV apa pun ditulis lewat `csvCellForWrite`.

## 14. Rollout, rollback, dan operasi

**Mengoperasikan antrean intake komisi (ADR-0147, #1189).** Nyalakan intake tenant dengan `PUT /api/v1/hr-commission/intake/settings` (`hr_commission.intake.configure`); jadwalkan `hr-commission:intents:post` (dihasilkan ke `ops/awcms-jobs.crontab`, tiap menit; ia berjalan sebagai `awcms_app`, jadi `DATABASE_URL` host harus sampai kepadanya, yang diatur `ops/run-job.sh` dari closure impor job); pantau `GET /api/v1/hr-commission/intake/exceptions` (`summary.oldestLiveAgeSeconds` yang terus naik berarti poster tidak berjalan, dan job mencatat `hr_commission.intake.stalled` setelah 15 menit). Rollback hanya maju: matikan intake dan hentikan job; tabelnya tidak aktif. Setelah restore, baris antrean diklaim lagi dan kunci unik buku besar menjawab permintaan yang sudah diposting sebagai `replayed`.

Setiap fase terbit sebagai isu biasa: migrasi (hanya maju), OpenAPI, AsyncAPI, tes
(RLS sebagai `awcms_app`, setiap guard berisiko tinggi dua arah, trigger state
machine, konkurensi pada aturan konflik dan finalisasi idempoten), tinjauan
keamanan (keluarga ini "modul sensitif" menurut AGENTS.md), dan registrasi modul
`experimental` sampai layar adminnya mendarat. Untuk berhenti memakai modul: berhenti
memanggilnya dan nonaktifkan per tenant; tabel inert. Menjatuhkannya adalah
keputusan kelas-restore. Setelah restore apa pun, jalankan rekonsiliasi workforce dan,
untuk fase 3, rekonsiliasi payroll (baris berjumlah total run, slip berjumlah baris,
tidak ada slip tanpa run finalized), bersama-sama: kehadiran, komisi, dan payroll
harus kembali dari titik waktu yang sama.

**Jangan menonaktifkan trigger pada `awcms_hr_payroll_runs`.** Langkah yang diambil saat
`awcms_hr_payroll_runs_log` nonaktif tidak punya event, dan run itu macet: langkah berikutnya
ditolak sampai event yang hilang disisipkan dengan tangan, persis seperti yang dicatat run.
Pembalikan yang difinalisasi selama `awcms_hr_payroll_runs_reverse` nonaktif membiarkan run
aslinya tetap `paid` (atau `finalized`), padahal klaimnya sudah dapat dinetto; ubah run asli menjadi `reversed` dengan
tangan saat itu juga, yang diterima database karena pembalikannya sudah final.

## 15. Batas yang diketahui dan tindak lanjut

- Saldo dan akrual cuti, pinjaman, tunjangan, negosiasi _kebijakan_ lembur, dan
  posting akuntansi bukan tujuan.
- Satu kalender payroll per tenant: staf mingguan dan bulanan dalam satu tenant belum
  didukung (§7.2).
- Tanpa hierarki unit organisasi HR (kantor adalah unitnya); tanpa atribut ABAC
  garis-atasan.
- Reveal rekening pembayaran: step-up bersyarat pada faktor yang terdaftar dan rate
  limit per aktor, diputuskan di ADR-0137 §4 (tidak tanpa syarat, ADR-0141 §4);
  dibangun oleh #959 (§7.1).
- Pengaman merge antara dua profil berpegawai-aktif (mendarat, #945), pertanyaan
  `btree_gist` (diputuskan: trigger advisory-lock, #946), dan tambahan `AccessAction` (`calculate`, `pay`) adalah keputusan saat implementasi.
- Arsip-lalu-purge untuk baris keuangan, layar admin, dan keluaran berkas bank
  adalah isu berikutnya.
- `awcms_profile_entity_links` boleh ditulis tambahan untuk penemuan ("modul mana
  menautkan profil ini"); opsional, tindak lanjut.
- Jawaban pemilik yang dicatat 2026-10-10 dan butuh pekerjaan sendiri sebelum
  implementasi apa pun: ADR yang mengamandemen ADR-0132 untuk mode SoD yang
  dapat dikonfigurasi (§7.5) beserta sub-pertanyaan terbukanya O7a; bukti
  kehadiran geolokasi kini diputuskan di ADR-0138 (hanya-putusan, mati bawaan;
  §4.3) dan hanya butuh issue implementasi tindak-lanjut, dengan DPIA per tenant
  sebelum diaktifkan.
  implementasi apa pun: mode SoD yang dapat dikonfigurasi beserta sub-pertanyaan O7a diputuskan oleh
  ADR-0136 (§7.5; penegakan mendarat di #957); ADR untuk
  bukti kehadiran geolokasi, setelah penilaian dampak perlindungan data (§4.3).
- Kanal pengiriman (O10, O11): pemilik menerima adapter Telegram (opsional, mati
  secara default) dan menginginkan orkestrasi notifikasi. Keduanya tidak mengubah
  paket ini: notifikasi slip gaji tidak memuat nominal (ADR-0132) dan, menurut
  ADR-0133 §7, tidak boleh pernah sampai ke Telegram atau kanal fallback mana
  pun. Telegram diterima oleh ADR-0140 hanya untuk peringatan operasional dan staf
  (implementasi #965), sehingga pesan payroll, slip gaji, dan data pribadi
  ditolak oleh registry-nya. O11 diselesaikan oleh ADR-0139: orkestrasi notifikasi tidak diterima untuk
  saat ini, sehingga notifikasi payroll tidak bergantung pada fallback
  lintas-kanal atau mesin preferensi.

## 16. Pertanyaan terbuka (keputusan pemilik — yang terjawab ditandai, sisanya terbuka)

Dilacak di hilir pada `ahliweb/awcms-one` `docs/aw-business-platform-dor.md`. Pemilik menjawab O1–O12 pada 2026-10-10; baris di bawah mencatat jawaban yang mengikat paket ini (O4, O6, O7). O1 dijawab pada hari yang sama dan belum direkonsiliasi ke paket ini. O5 diputuskan pada
27 Desember 2026. ADR-0132 sendiri tidak menutup satu pun.

| Id  | Pertanyaan                                                                                                                             | Mengapa penting di sini                                                                             | Memblokir                                                 | Sikap paket ini                                                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | Cakupan dan urutan epik platform seperti dilacak di hilir (apakah fase terbit bersama, berurutan, atau per konsumen)                   | Ketiga fase dirancang terbit satu per satu; konsumen mungkin menginginkan payroll bersama workforce | urutan isu implementasi                                   | Dirancang terbit berurutan; payroll tak pernah terbit sebelum gerbangnya                                                                                                                                                                                |
| O4  | Profil payroll Indonesia: hanya PPh 21, atau juga BPJS, lembur, tunjangan hari raya; dan apakah data seed upstream atau milik konsumen | Isi regulasi harus berlaku-efektif dan terlacak; cakupan menentukan ukuran dan tinjauan hukum       | tidak ada (sebelumnya: gerbang fase 3)                    | **Terjawab 2026-10-10:** dimiliki masing-masing konsumen; upstream hanya mengirim mesin dan berlaku-efektif, tanpa tarif Indonesia (§7.3)                                                                                                               |
| O5  | Peran hukum operator platform per deployment: pengendali, prosesor, atau keduanya                                                      | Menentukan kepemilikan permintaan subjek, ketentuan pemrosesan, notifikasi pelanggaran              | tidak ada                                                 | **Diputuskan 2026-12-27 (ADR-0201):** tenant = pengendali, operator = prosesor secara bawaan; tiap adendum mencatatnya (§13.2)                                                                                                                          |
| O6  | Apakah kehadiran boleh pernah memakai bukti geolokasi, foto, atau perangkat                                                            | Data pribadi spesifik/biometrik; menentukan apakah ada di desain mana pun                           | ADR-0138                                                  | **Terjawab 2026-10-10:** geolokasi saja (tanpa foto, biometrik, atau sidik-jari perangkat), mati secara default per tenant; **diputuskan di ADR-0138 (2026-10-12)**, dibangun hanya oleh issue tindak-lanjut, DPIA per tenant sebelum diaktifkan (§4.3) |
| O7  | Pemisahan tugas payroll: siapa boleh menghitung, menyetujui, memfinalisasi, membayar                                                   | Matriks otorisasi dan skenario ABAC minimum; dampak tenant kecil                                    | tidak ada (dulu: gerbang fase 3; ADR-0136 memutuskan O7a) | **Terjawab 2026-10-10:** dapat dikonfigurasi per tenant; default hitung != setujui != bayar; boleh dilonggarkan ke siapkan != setujui, pelonggaran diaudit (§7.5, ADR-0136)                                                                             |

## 17. Catatan tinjauan fase 3 (Issue #956)

> **Status: tinjauan keamanan tercatat; pertanyaan hukum dijawab proyek dari teks
> undang-undang (§17.3), tanpa ahli hukum.** Bagian ini adalah bukti yang dituntut gerbang fase 3 (§1). Isinya **tinjauan meja atas
> desain sebagaimana tertulis** (paket ini, ADR-0132, ADR-0136, ADR-0137,
> ADR-0138) terhadap prompt tinjauan keamanan di dokumen 12 (secret, autentikasi,
> konteks tenant, ABAC default-deny, RLS, audit, idempotensi, masking, error
> aman) dan tabel ancaman §13.1. **Belum ada kode payroll (kecuali tautan kepegawaian fase 1, PS-14), jadi tidak ada satu pun hasil
> uji di sini. PS-14 adalah satu-satunya temuan yang sudah berkode: tautan fase 1 kini menolak tautan-diri ke kepegawaian orang lain, mewajibkan profil login cocok, dan memperlakukan penautan ulang sebagai `critical` dengan step-up kondisional bila ada riwayat (#979), dan setiap penautan atau pelepasan tautan mewajibkan faktor terdaftar ([ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.id.md) bagian 9); paruh slip gajinya (mencabut pemilik lama, `404` pada slip pengguna lain) dibangun oleh #961 (bagian 7.6).**
>
> **#957 dan issue payroll berikutnya boleh dibangun dengan modul mati dan tanpa data
> nyata (pemilik, 27 Desember 2026).** Tidak ada tenant yang boleh memakai payroll sebelum
> butir §17.4 yang menyangkutnya selesai. Kontrol C-24 (tinjauan regulasi atas data aturan
> milik deployment sendiri) berlaku per deployment dan tidak digantikan tinjauan ini.

### 17.1 Metode dan skala keparahan

Tiap area yang disebut issue dibaca terhadap teks paket dan ADR, serta terhadap
yang sudah ditegakkan repositori (`authorizeInTransaction`, FORCE RLS, FK
komposit, deskriptor SoD, `requireStepUp`, idempotensi, redaksi audit).
Keparahan: **Pemblokir** = desain sebagaimana tertulis tidak aman atau ambigu
dengan cara yang mengubah skema atau model SoD, sehingga kontrolnya harus
dimasukkan ke desain sebelum **#957** dimulai; **Wajib** = kontrol yang harus
diimplementasikan dan diuji issue yang disebut (ditambahkan ke kriteria
penerimaannya lewat komentar); **Rendah** = kebersihan. "OK" berarti desain,
bila diimplementasikan sebagaimana tertulis, memenuhi daftar periksa untuk area
itu; bukan klaim tentang kode.

### 17.2 Hasil per area

_Kolom:_ Area — Putusan — Temuan

- **Matriks otorisasi, default-deny, seed tanpa diberikan ke peran apa pun (§11.1)**
  - Putusan: OK, dengan satu pemisahan
  - Temuan: PS-06
- **SoD: aturan tingkat peran, CHECK per-instance di database, mode ketat dan longgar (§7.5, ADR-0136)**
  - Putusan: OK untuk pasangan C/A/F/P; celah pada penerima gaji sebagai pelaku, reversal, dan asal-usul stempel
  - Temuan: PS-01, PS-02, PS-05
- **RLS dan FK komposit (§9, §11.1)**
  - Putusan: OK (FORCE, `USING` + `WITH CHECK`, semua referensi komposit, uji sebagai role runtime diwajibkan)
  - Temuan: PS-20 (cakupan uji)
- **Immutability run yang sudah final (§7.4, §8)**
  - Putusan: OK (trigger per transisi dan kolom; tanpa DELETE)
  - Temuan: PS-20 (cakupan uji), PS-03
- **Immutability versi aturan yang sudah terbit (§7.3)**
  - Putusan: Temuan
  - Temuan: PS-07
- **Mesin aturan: tanpa eksekusi kode, evaluasi terbatas (§7.3)**
  - Putusan: Tanpa eksekusi kode OK (jenis tertutup, tanpa mesin ekspresi); batas belum ditentukan
  - Temuan: PS-08
- **Penanganan uang desimal (§9)**
  - Putusan: Temuan
  - Temuan: PS-09
- **Idempotensi pada calculate, approve, finalize, reverse (§11.3)**
  - Putusan: Kunci dan pemeriksaan state OK; pengikatan dan konkurensi belum ditentukan
  - Temuan: PS-03, PS-10
- **Audit dan redaksi: gaji, rekening pembayaran (§11.2, §11.3)**
  - Putusan: OK untuk penulisan dan reveal; pembacaan tidak diaudit
  - Temuan: PS-18
- **Enkripsi rekening, reveal, step-up (ADR-0137)**
  - Putusan: OK (AES-256-GCM v2 dengan key id dan AAD, key ring HMAC terpisah, fail-closed, step-up bersyarat, rate limit); teks issue menyimpang; celah penghapusan dan penukaran; step-up tanpa pendaftaran tidak bergigi
  - Temuan: PS-11, PS-12, PS-13
- **Akses dan kepemilikan slip gaji (§12 S2, #961)**
  - Putusan: OK pada prinsipnya; tautan kepemilikan adalah titik lemahnya
  - Temuan: PS-14
- **Kunci periode (§7.2)**
  - Putusan: Temuan (prasyarat)
  - Temuan: PS-15
- **Semantik reversal (§7.4, §8)**
  - Putusan: Temuan
  - Temuan: PS-02
- **Backup dan restore dengan kunci (ADR-0137 §6, §14, #968)**
  - Putusan: OK (kunci di luar database dan backup-nya; restore dengan dan tanpa ring sama-sama digladi)
  - Temuan: catatan untuk #968 di bawah
- **Hak subjek dan retensi data payroll (§13.2)**
  - Putusan: Temuan (proses privasi dan deskriptor)
  - Temuan: PS-04, PS-17
- **Kebocoran proyeksi pelaporan (§10, §11)**
  - Putusan: Event OK (hanya id dan hitungan); proyeksi dan ekspor tanpa gerbang
  - Temuan: PS-18
- **Denial of service oleh run besar**
  - Putusan: Temuan
  - Temuan: PS-16
- **Port komisi ke dalam run (#962)**
  - Putusan: Temuan
  - Temuan: PS-19
- **Profil offline/LAN dan sync**
  - Putusan: Temuan (rendah)
  - Temuan: PS-20
- **Kebersihan dokumentasi**
  - Putusan: Temuan (rendah)
  - Temuan: PS-21
- **Butir daftar periksa tanpa temuan: tanpa secret di repo (kunci hanya env, `secret: true`, tanpa default); error aman (body yang menyebut state yang ditegaskan klien adalah `400` yang menyebut field; uji canary #959 mencakup nomor rekening); panggilan provider (tidak ada; outbox kemudian); AI read-only (tidak ada jalur AI)**
  - Putusan: OK
  - Temuan: perluas canary ke gaji: PS-18

#### Temuan

_Kolom:_ Id — Keparahan — Temuan — Kontrol yang diwajibkan — Diimplementasikan oleh

- **PS-01**
  - Keparahan: **Pemblokir**
  - Temuan: **Penerima gaji bisa menjadi pelaku.** Matriks SoD memisahkan tugas tetapi tidak pernah menyatakan bahwa orang yang bertindak atas run atau versi kompensasi boleh orang yang dibayarnya. Penyetuju yang loginnya tertaut ke kepegawaian di dalam run menyetujui gajinya sendiri; hal yang sama untuk `compensation.create/approve` atas kepegawaiannya sendiri (S10 hanya mencakup K × A).
  - Kontrol yang diwajibkan: Tidak seorang pun boleh menghitung, menyetujui, memfinalisasi, atau membayar run yang memuat baris untuk kepegawaian yang tertaut ke `tenant_user_id`-nya sendiri, dan tidak boleh mengusulkan atau menyetujui kompensasi untuk kepegawaiannya sendiri. Ditegakkan di jalur database (trigger membandingkan stempel dengan `employment.tenant_user_id`) dan di handler; penolakannya `403`. Tambahkan uji SoD SOD23–SOD24 (baris sendiri dalam run; kompensasi sendiri).
  - Diimplementasikan oleh: #957 (+ uji #960)
- **PS-02**
  - Keparahan: **Pemblokir**
  - Temuan: **Reversal tanpa SoD, dan reversal run yang sudah dibayar dapat membayar dua kali.** (a) `reverse` (R) hanya dibatasi terhadap P; tidak ada yang mencegah orang yang menghitung, menyetujui, atau memfinalisasi run asli membalikkannya, dan tidak ada yang mewajibkan orang kedua menyetujui run reversal. (b) §7.4 membalik run final atau **terbayar** lalu "run reguler baru menghitung ulang"; uang yang sudah tercatat terbayar tidak pulih oleh reversal, sehingga run pengganti membayar karyawan lagi. #962 memperparah ("reversal membuka kembali" akrual).
  - Kontrol yang diwajibkan: (a) Run reversal mengikuti rantai calculate/approve yang sama; `reversed_by` dan penyetuju run reversal berbeda dari `paid_by` run asli, dan R ditambahkan ke aturan per-instance (keputusan dicatat dalam amandemen ADR: R × C, R × A). (b) Putuskan dan catat sebelum #957 menetapkan kolom: reversal run **terbayar** menghasilkan baris pemulihan (piutang/netting) atau ditolak demi baris penyesuaian di periode terbuka berikutnya. Masukan hukum §17.3 L-C3.
  - Diimplementasikan oleh: #957 (kolom, CHECK), #960 (alur), #962
- **PS-03**
  - Keparahan: **Pemblokir**
  - Temuan: **Persetujuan tidak terikat pada apa yang dilihat penyetuju.** `calculated` bisa dihitung ulang; penyetuju yang membuka layar dapat menyetujui angka yang sudah diubah penyiap (celah time-of-check/time-of-use), atau approve yang diulang bisa mendarat pada run yang sudah dihitung ulang.
  - Kontrol yang diwajibkan: Run membawa `calculation_revision` yang naik monoton dan digest total, keduanya ditulis database pada setiap calculate; `approve` dan `finalize` harus membawa revisi yang dibacanya dan ditolak (`409`) bila berbeda; baris run dikunci (`FOR UPDATE`) selama transisi apa pun.
  - Diimplementasikan oleh: #957 (kolom), #960 (route)
- **PS-04**
  - Keparahan: **Pemblokir**
  - Temuan: **Penilaian dampak terdokumentasi belum ada.** §13.2 menyatakan fase 3 memerlukan penilaian dampak terdokumentasi sebelum implementasi. Tidak ada issue yang melacaknya.
  - Kontrol yang diwajibkan: DPIA terdokumentasi untuk pemrosesan fase 3, ditautkan dari baris gerbang, diadopsi pengendali sebelum tenant mengaktifkan payroll (teks pertama: "sebelum #957"; diubah ADR-0201).
  - Diimplementasikan oleh: **#976** (baru)
- **PS-05**
  - Keparahan: Wajib
  - Temuan: **Asal-usul stempel dan identitas SoD.** CHECK membandingkan kolom stempel; bila handler yang menulisnya, bug atau jalur yang dibuat khusus memalsukan perbandingan. SoD juga per `tenant_user`; bila satu manusia dapat memiliki dua login dalam satu tenant, CHECK membandingkan dua id untuk satu orang.
  - Kontrol yang diwajibkan: Stempel aktor diset dari sesi terautentikasi (setelan lokal-transaksi yang dibaca trigger), tidak pernah dari request atau parameter handler; uji membuktikan stempel kiriman handler diabaikan atau ditolak. Pastikan dan uji apakah dua tenant user dapat memetakan ke satu principal dalam tenant; bila ya, bandingkan id principal. Penolakan terlambat pada mode ketat (aksi kedua, bukan penetapan peran) diterima dan harus didokumentasikan di layar admin.
  - Diimplementasikan oleh: #957
- **PS-06**
  - Keparahan: Wajib
  - Temuan: **Satu izin baca membuka semua gaji.** `runs.read` mencakup header, total, dan baris per karyawan; pembaca keuangan yang hanya butuh total dapat melihat gaji setiap karyawan.
  - Kontrol yang diwajibkan: Pisahkan `runs.read` (header, total, hitungan) dari `run_lines.read` (jumlah per karyawan, dibatasi kantor), keduanya tidak diberikan ke peran mana pun oleh migrasi; `payslips.read` untuk karyawan lain juga terpisah dari kepemilikan slip sendiri.
  - Diimplementasikan oleh: #957 (katalog, seed)
- **PS-07**
  - Keparahan: Wajib
  - Temuan: **Versi aturan: tumpang tindih, tanggal pemilihan, bukti kerusakan, retire.** "Edit hanya draf" dan "maker/checker" disebut, tetapi tidak: rentang berlaku yang tidak tumpang tindih per set aturan (dua versi terbit berlaku pada satu tanggal itu ambigu); tanggal mana yang memilih versi untuk suatu periode (awal, akhir, tanggal bayar); `published_by <> authored_by` per-instance; hash isi yang membuktikan parameter terbit tidak diubah role database berhak istimewa; dan bahwa `retire` hanyalah transisi stempel, bukan edit. Versi yang terbit dengan tanggal berlaku di dalam periode final tidak diatur.
  - Kontrol yang diwajibkan: Eksklusi/keunikan sehingga paling banyak satu versi terbit per set aturan berlaku pada tiap tanggal (pertanyaan `btree_gist` di §15 dijawab di sini); tanggal pemilihan ditetapkan di desain dan dicatat pada run; CHECK `published_by <> authored_by`; `content_digest` atas parameter kanonik dihitung saat publish dan diverifikasi saat calculate; `retire` dibatasi ke kolom stempelnya oleh trigger; kutipan, tanggal berlaku, dan peninjau bernama NOT NULL dan tidak kosong saat publish.
  - Diimplementasikan oleh: #958, bertahap; §7.3 menyebut apa yang sudah dan belum dibangun
- **PS-08**
  - Keparahan: Wajib
  - Temuan: **Evaluasi aturan tertutup tetapi tidak terbatas.** Tanpa `eval` (baik) tetapi tanpa batas: jumlah bracket, ukuran lookup, ukuran parameter, urutan dependensi komponen atau siklus, rentang numerik, `NaN`/`Infinity` (`numeric` PostgreSQL menerima `NaN`).
  - Kontrol yang diwajibkan: Validasi skema ketat saat draf dan lagi saat publish (kunci tak dikenal ditolak); batas pada tier, baris lookup, byte parameter, dan aturan per set; komponen dievaluasi dalam urutan topologis yang divalidasi tanpa siklus saat publish; rentang persen dan jumlah dibatasi; hanya nilai terhingga (CHECK `amount = amount`); mode dan titik pembulatan dicatat pada versi.
  - Diimplementasikan oleh: #958, bertahap; §7.3 menyebut apa yang sudah dan belum dibangun
- **PS-09**
  - Keparahan: Wajib
  - Temuan: **Disiplin desimal dinyatakan untuk wire dan total, bukan untuk perhitungan baris.** Persen dari basis yang dihitung dengan `Number` JavaScript kehilangan sen secara senyap; ketidakcocokan mata uang antara kompensasi dan run tidak ditangani.
  - Kontrol yang diwajibkan: Kolom uang dideklarasikan `numeric(p,s)` dengan skala eksplisit; jumlah baris dihitung dalam SQL `numeric` atau aritmetika bilangan bulat berskala dengan mode pembulatan yang dicatat, tidak pernah `Number`; uji sumber melarang `Number`/`parseFloat` pada pengenal uang; satu `currency_code` per run dan ketidakcocokan apa pun ditolak.
  - Diimplementasikan oleh: #957, #960
- **PS-10**
  - Keparahan: Wajib
  - Temuan: **Pengikatan idempotensi dan konkurensi.** Kunci harus terikat pada hash payload (kunci sama, body berbeda adalah error), dan `calculate` berpacu dengan `calculate`, atau `approve` berpacu dengan penghitungan ulang, memerlukan pemenang yang terdefinisi. "Pembayaran unik per run" harus berlaku pada dua `pay` bersamaan.
  - Kontrol yang diwajibkan: Pengikatan hash payload pada setiap mutasi berisiko tinggi (helper idempotensi repositori); baris run `FOR UPDATE` pada setiap transisi; `(period, run_no)` unik dengan retry; indeks unik parsial untuk pembayaran dan reversal; uji konkurensi untuk calculate ganda, approve ganda, finalize ganda, pay ganda.
  - Diimplementasikan oleh: #960
- **PS-11**
  - Keparahan: Wajib
  - Temuan: **Kriteria penerimaan #959 bertentangan dengan ADR-0137.** #959 meminta audit reveal **critical** dan "reveal tanpa step-up ditolak"; ADR-0137 §4 dan §11.3 memutuskan **warning** dan step-up **bersyarat** pada faktor yang terdaftar (ADR-0141 §4: tanpa syarat adalah jebakan).
  - Kontrol yang diwajibkan: Selaraskan #959 dengan ADR (atau amandemen ADR); step-up yang hilang bila dituntut adalah `403 STEP_UP_REQUIRED`, dan kasus belum-terdaftar dicatat di baris audit. Jendela dan jumlah rate limit per aktor dipilih dan diuji di #959.
  - Diimplementasikan oleh: #959, **sudah dibangun**: `warning`; `MFA_ENROLMENT_REQUIRED` tanpa faktor, `STEP_UP_REQUIRED` dengan sesi usang; 10 reveal per login dalam satu jam bergulir
- **PS-12**
  - Keparahan: Wajib
  - Temuan: **Penghapusan dan penukaran rekening.** Tabel hak istimewa memberi `awcms_app` DELETE pada rekening pembayaran: orang dalam menambah rekening, dibayar, menghapusnya, dan hanya baris audit yang tersisa. Mengganti rekening sesaat sebelum pembayaran adalah penipuan payroll standar dan tidak punya kontrol selain baris `warning`.
  - Kontrol yang diwajibkan: Penghapusan adalah stempel `retired_at` (retire lunak), penghapusan fisik hanya lewat `data_lifecycle`; slip/baris menyimpan `payout_account_id` yang dipakai saat dihitung; `pay` dan finalize menolak (atau menandai untuk tinjauan) run yang kepegawaiannya mengganti rekening setelah penghitungan yang disetujui; mengubah rekening orang lain diusulkan/dikonfirmasi dua aktor atau memberi tahu karyawan di luar jalur (tanpa detail rekening di pemberitahuan).
  - Diimplementasikan oleh: #959, **sudah dibangun**: `retired_at`, dua aktor, tanpa DELETE kecuali purge rekening pensiun yang tidak pernah membayar siapa pun (`sql/1600`). #960, **sudah dibangun** (`sql/1470`): finalize dan pay menolak run yang kepegawaiannya mengganti rekening setelah persetujuan (§7.2). #961, **sudah dibangun**: slip mencatat rekening yang disetujui saat ia diturunkan (bagian 7.6); baris tidak mencatatnya
- **PS-13**
  - Keparahan: Wajib
  - Temuan: **Step-up bersyarat tidak bergigi tanpa pendaftaran.** Pemegang tanpa faktor MFA melakukan reveal, relax-SoD, approve, finalize, pay, reverse tanpa faktor kedua; "dapat ditegakkan lewat kebijakan MFA tenant" belum dibangun.
  - Kontrol yang diwajibkan: **Dibangun secara generik oleh #977 / [ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.id.md)**, ditegakkan saat izin dijalankan (bukan saat grant): izin yang mendeklarasikan `requiresMfaEnrolment: true` di descriptor modulnya ditolak `403 MFA_ENROLMENT_REQUIRED` (beserta jalan untuk mendaftar) bagi pemegang tanpa faktor aktif, di chokepoint `authorizeInTransaction`; jalur bootstrap (pendaftaran tidak butuh izin) dan laporan `security:readiness`; tidak pernah step-up tanpa syarat. **`hr_payroll` wajib menyetel tanda tepat pada:** `payout_accounts.reveal`, `runs.approve`, `runs.finalise`, `runs.pay`, `runs.reverse`, `compensation.approve`, `sod_policy.configure`, `rules.publish` (dan, ditambahkan #959, `payout_accounts.approve`, serta, ditambahkan #961 atas keputusan pemilik 2027-01-02, `payslips.export`), tetap memanggil step-up bersyarat, dan membawa per izin satu test bahwa pemegang belum terdaftar menerima `403 MFA_ENROLMENT_REQUIRED` dan pemegang terdaftar dengan sesi basi menerima `403 STEP_UP_REQUIRED`. **Redaksi kriteria penerimaan #959 dan #960:** tambahkan "setiap izin bertanda menolak pemegang belum terdaftar dengan `MFA_ENROLMENT_REQUIRED` dan pemegang terdaftar dengan sesi basi dengan `STEP_UP_REQUIRED`"; #959 mengganti "reveal tanpa step-up ditolak" dengan "reveal tanpa faktor terdaftar ditolak; reveal oleh pemegang terdaftar tanpa step-up segar ditolak".
  - Diimplementasikan oleh: **#977** (ADR-0141; mekanisme generik dibangun) → #957, #959, #960 menyetel dan menguji tanda
- **PS-14**
  - Keparahan: Wajib
  - Temuan: **Tautan kepemilikan adalah kunci slip gaji.** Pemegang `employments.assign` dapat menautkan loginnya sendiri ke kepegawaian rekan dan membaca slip orang itu; penautan ulang kemudian menyerahkan slip historis ke login baru. Tautan fase 1 sebagaimana sudah mendarat (#945) tidak menolak tautan-diri, tidak memeriksa kecocokan profil login, dan memperlakukan penautan ulang seperti penautan pertama.
  - Kontrol yang diwajibkan: Tolak tautan ke login si penetap sendiri; validasi bahwa tenant user tertaut berprofil sama dengan kepegawaian; penautan ulang setelah rilis slip mana pun memerlukan step-up dan baris audit `critical` dengan id sebelum/sesudah serta mencabut pemilik lama; slip yang diminta pengguna lain mengembalikan `404` (bukan `403`: tanpa oracle keberadaan, #961). Pemegang `employments.assign` harus punya faktor terdaftar untuk setiap penautan atau pelepasan tautan ([ADR-0141](../adr/0141-permissions-may-require-an-enrolled-mfa-factor.id.md) bagian 9).
  - Diimplementasikan oleh: #961, **#979** (baru, tautan fase 1)
- **PS-15**
  - Keparahan: Wajib
  - Temuan: **Prasyarat kunci periode belum ditentukan.** Apa yang terjadi pada periode terkunci dengan run `draft`/`calculated`; ke mana baris penyesuaian reversal pergi bila tidak ada periode terbuka berikutnya; siapa yang boleh mengunci.
  - Kontrol yang diwajibkan: Kunci ditolak selama ada run non-terminal di periode; perilaku terdefinisi bila tidak ada periode terbuka (periode berikutnya harus dibuat dulu, bila tidak reversal ditolak); `lock` tetap `critical`, idempoten, dan tidak pernah digabung dengan C, A, F, atau P pada satu aktor pada mode ketat.
  - Diimplementasikan oleh: #960 (sudah dibangun; aturan mode ketatnya diperiksa route, bukan database)
- **PS-16**
  - Keparahan: Wajib
  - Temuan: **Run besar tidak terbatas.** Calculate atas semua karyawan dan finalize yang membuat satu slip per karyawan dalam satu transaksi request menahan kunci dan memori sebanding jumlah karyawan; pembacaan daftar tidak dinyatakan berpaginasi.
  - Kontrol yang diwajibkan: Batch terbatas atau job berlease (dapat dilanjutkan, idempoten, satu penghitungan aktif per tenant) untuk calculate dan pembuatan slip, statement timeout, jumlah karyawan maksimum per run, daftar berpaginasi keyset, rate limit per aktor pada calculate.
  - Diimplementasikan oleh: #960, #961
- **PS-17**
  - Keparahan: Wajib
  - Temuan: **Retensi dan cakupan subject-data harus ada saat tiap tabel ada.** Dokumen data-lifecycle masih mencantumkan tabel lain (`awcms_payroll_records`) dengan retensi "belum ditetapkan"; gerbang cakupan ADR-0094 akan gagal terlambat bila tidak, dan "disimpan selama usia tenant" (§13.2, teks pertama) tidak menyebut masa.
  - Kontrol yang diwajibkan: Setiap tabel fase 3 dikirim dengan entri `subjectData` dan deskriptor `data_lifecycle` dalam migrasi yang sama (kelas retensi eksplisit, legal hold menimpa; nilai retensinya ada di ADR-0201 bagian 3); perbaiki baris usang di `data-lifecycle.md`.
  - Diimplementasikan oleh: #957 dan tiap issue tabel
- **PS-18**
  - Keparahan: Wajib
  - Temuan: **Pembacaan dan agregat tidak terlihat.** §13.2 mengklaim audit menjawab "siapa membaca apa", tetapi hanya reveal yang diaudit; tidak ada yang melarang proyeksi pelaporan atau ekspor atas tabel payroll; uji canary mencakup nomor rekening, bukan gaji.
  - Kontrol yang diwajibkan: Baris audit (id, jumlah, tidak pernah nominal) untuk pembacaan kompensasi, tingkat-baris, dan slip gaji karyawan lain serta untuk setiap ekspor, sadar-laju; gerbang yang melarang tabel payroll sebagai sumber proyeksi, pencarian, komentar, cache, atau ekspor; uji canary untuk nominal gaji di log dan badan error; CSV bebas-formula. **Dibangun generik oleh #978 (§13.3):** `recordSensitiveRead` + `sensitive-reads:check` (default-deny atas izin read, list, export, download `hr_payroll`), `payroll-data-boundary.ts` ditegakkan semua registry, `csv-formula.ts`. Jalan menuju laporan payroll (izin sendiri, kohort minimum, ADR sendiri) dan **kata penerimaan #957 / #961** ada di §13.3.
  - Diimplementasikan oleh: **#978** (dibangun); #957/#961 memanggilnya
- **PS-19**
  - Keparahan: Wajib
  - Temuan: **Akrual harus dibayar tepat satu run, termasuk setelah reversal.** Dua run (reguler dan off-cycle) dapat memilih akrual terbayar yang sama bersamaan; reversal yang membuka kembali akrual sementara pembayaran pertama nyata membayarnya lagi.
  - Kontrol yang diwajibkan: Tabel klaim atau indeks unik parsial `(accrual_id) WHERE not reversed` diambil atomik saat calculate atau finalize (`FOR UPDATE SKIP LOCKED`); pembukaan kembali dikaitkan dengan keputusan pemulihan PS-02.
  - Diimplementasikan oleh: #962
- **PS-20**
  - Keparahan: Rendah
  - Temuan: **Cakupan uji dan sync.** Bukti immutability dan RLS harus dijalankan sebagai `awcms_app` (role pemilik melewati trigger dan policy); tabel payroll harus dikecualikan eksplisit dari registry sync agar tidak pernah direplikasi ke node offline.
  - Kontrol yang diwajibkan: Uji run-beku, RLS, dan SoD sebagai role runtime; asersi registry bahwa tidak ada tabel payroll `awcms_hr_*` yang menjadi resource sync.
  - Diimplementasikan oleh: #957
- **PS-21**
  - Keparahan: Rendah
  - Temuan: **Teks ganda dan saling bertentangan dalam paket ini.** §16 mengulang tabel pertanyaannya, salinan kedua membawa sikap usang (O6 "masih perlu ADR sendiri"; O7 "memblokir gerbang fase 3"), dan §15 mengulang satu butir tentang tindak lanjut yang sama.
  - Kontrol yang diwajibkan: Hapus duplikat usang itu dalam perubahan dokumen lanjutan (tidak dilakukan di sini agar catatan tinjauan ini atomik); tabel §16 pertama dan ADR yang berwenang.
  - Diimplementasikan oleh: tindak lanjut dokumen

**Temuan pemblokir, dinyatakan terang:** PS-01 (penerima gaji sebagai pelaku),
PS-02 (SoD reversal dan pembayaran ganda run terbayar), PS-03 (approve tidak
terikat pada penghitungan yang ditinjau) dan PS-04 (tidak ada penilaian dampak
terdokumentasi). Tiga pertama mengubah skema atau model SoD #957 dan harus
ditulis ke §7.5, §9 dan kriteria penerimaan issue sebelum dimulai; PS-04
memerlukan orang, bukan kode.

**Catatan untuk #968 (gladi restore).** Selain cakupannya: pertahankan setiap key
id yang masih dibutuhkan backup yang dapat direstore di kedua ring (enkripsi dan
hash); gladi rekonsiliasi payroll §14 setelah merestore kehadiran, komisi, dan
payroll bersama; gladi restore **tanpa** ring (reveal dan re-enkripsi fail
closed, pembacaan bertopeng tetap jalan).

### 17.3 Pertanyaan hukum, dijawab dari teks undang-undang

Dibaca pada 27 Desember 2026. **Ini pembacaan proyek atas hukum, bukan nasihat hukum**;
belum ada ahli hukum yang meninjaunya. Pasal dan kutipannya ada di
[`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md), keputusannya di
[ADR-0201](../adr/0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md).
"Diputuskan, belum dibangun" berarti kodenya belum mengerjakannya. Mesinnya tetap tidak
membawa tarif dan batas (O4).

| #     | Pertanyaan                                             | Jawaban                                                                                                                                                                                                         | Status                                                                                      | Diterapkan di                                        |
| ----- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| L-A1  | Tanggal mana yang memilih versi aturan?                | Bukan satu tanggal untuk semua jenis: tanggal terutang untuk pajak, periode kerja untuk upah dan lembur, bulan iuran untuk BPJS. Disimpan sebagai `selection_basis` per jenis aturan                            | Dibangun sebagian                                                                           | #958                                                 |
| L-A2  | Apakah `effective_from` cukup?                         | Tidak. `effective_to` yang boleh kosong dan `transition_note` ditambahkan; celah membuat run gagal tertutup                                                                                                     | Dibangun sebagian                                                                           | #958                                                 |
| L-A3  | Koreksi aturan berlaku surut lewat pembalikan?         | Ya. Pembetulan SPT dikerjakan pemberi kerja sendiri                                                                                                                                                             | Dijawab                                                                                     | §7.4                                                 |
| L-A4  | Menerbitkan versi bertanggal di dalam periode final?   | Ya, tetapi penerbitannya mendaftar run final yang terdampak dan mewajibkan keputusan tercatat untuk tiap run: koreksi, atau tidak terdampak                                                                     | Dibangun, untuk run yang final sebelum penerbitan                                           | #958                                                 |
| L-A5  | Apakah pembulatan pada versi cukup?                    | Ya, bila titiknya juga boleh dasar antara: penghasilan kena pajak dibulatkan ke bawah hingga ribuan penuh. Titik "base" dan satuan 1.000 ditambahkan                                                            | Dibangun sebagian                                                                           | #958, PS-08                                          |
| L-B1  | Kutipan, atau salinan sumbernya?                       | Kutipan dengan tanggal berlaku sudah cukup. Digest sumbernya tambahan opsional                                                                                                                                  | Dijawab                                                                                     | §7.3                                                 |
| L-B2  | Haruskah peninjaunya punya kualifikasi?                | Tidak ada teks yang dibaca memintanya; pengguna tenant yang bernama sudah cukup. Orang luar yang dibayar untuk urusan pajak mungkin tunduk pada aturan konsultan pajak, yang tidak kami baca                    | Dijawab                                                                                     | §7.3                                                 |
| L-B3  | Berapa lama versi aturan disimpan?                     | Selama run terlama yang memakainya disimpan                                                                                                                                                                     | Dijawab                                                                                     | #1447                                                |
| L-B4  | Aturan dan kutipan di slip gaji?                       | Rincian upah wajib pada saat pembayaran; kutipannya opsional                                                                                                                                                    | Diputuskan, belum dibangun                                                                  | #961                                                 |
| L-C1  | Apakah "versi terbit tidak pernah disunting" cukup?    | Ya. Simpan versi yang salah, terbitkan yang baru, koreksi run-nya                                                                                                                                               | Dijawab                                                                                     | §7.3                                                 |
| L-C2  | Slip gaji tetap dan hak perbaikan?                     | Sejalan. Perbaikannya dilakukan dalam 72 jam; catatan tambahan pada slip adalah perbaikan itu                                                                                                                   | Diputuskan, belum dibangun                                                                  | #961                                                 |
| L-C3  | Bolehkah kelebihan bayar dinetto dari gaji berikutnya? | Ya, tanpa persetujuan, tetapi seluruh potongan semacam itu paling banyak 50 persen dari tiap pembayaran; sisanya dibawa ke berikutnya                                                                           | Sudah dibangun di database (#957); netting belum punya route (#960)                         | #957, #960                                           |
| L-C4  | Potongan lain dan keterlambatan bayar?                 | Tiap potongan butuh dasar hukum dan bukti. Perhitungan untuk keterlambatan bayar belum ada                                                                                                                      | Dasar hukum dan bukti sudah dibangun (#957); keterlambatan bayar diputuskan, belum dibangun | #957, #960                                           |
| L-D1  | Apakah penerbitan oleh dua orang cukup?                | Ya, sebagai kontrol internal                                                                                                                                                                                    | Dijawab                                                                                     | §7.3                                                 |
| L-D2  | Bolehkah operator menerbitkan aturan untuk tenant?     | Hanya pengguna tenant yang menerbitkan. Operator boleh menyiapkan draf                                                                                                                                          | Diputuskan pemilik                                                                          | #958                                                 |
| L-D3  | Perlukah pernyataan penafian?                          | Pernyataan lugas di produk dan ketentuannya: tidak ada tarif yang dikirim; pemberi kerja memeriksa, menerbitkan, dan tetap bertanggung jawab                                                                    | Diputuskan, belum dibangun                                                                  | #958                                                 |
| L-D4  | Siapa bertanggung jawab atas perhitungan yang salah?   | Pemberi kerja. Operator bertanggung jawab kepada tenant menurut kontrak mereka                                                                                                                                  | Dijawab                                                                                     | ketentuan §11                                        |
| L-P1  | Peran operator (O5)?                                   | Prosesor secara bawaan; tiap adendum mencatatnya                                                                                                                                                                | Diputuskan pemilik                                                                          | #1449                                                |
| L-P2  | Dasar hukum?                                           | Kewajiban hukum untuk upah, slip, pajak, dan BPJS; perjanjian untuk rekening pembayaran. Tanpa persetujuan. Mulai 16 Januari 2027 perjanjiannya butuh sembilan butir                                            | Dijawab                                                                                     | §13.2                                                |
| L-P3  | Apakah rekening pembayaran data spesifik?              | Dibaca sebagai ya (inferensi). Rancangan ADR-0137 (dibangun oleh #959) ditujukan untuk memenuhi UU PDP Pasal 35; teksnya tidak menetapkan standar teknis                                                        | Dijawab                                                                                     | §11.2                                                |
| L-P4  | Apakah DPIA wajib?                                     | Ya, oleh pengendali, sebelum data pribadi diproses. Membangun dengan modul mati boleh dimulai                                                                                                                   | Diputuskan pemilik                                                                          | #976                                                 |
| L-P5  | Masa retensi?                                          | Penggajian: 10 tahun setelah akhir tahun buku saat hubungan kerja berakhir. Baris kehadiran mentah: 10 tahun setelah tahun bukunya sendiri. Audit pembukaan atau ekspor: 5 tahun. Daftar lengkapnya di ADR-0201 | Diputuskan, belum dibangun                                                                  | #1447                                                |
| L-P6  | "Selama usia tenant"?                                  | Bukan masa, jadi tidak boleh menjadi aturan. Masa tertulis harus ada sebelum run pertama; pemusnahannya boleh menyusul                                                                                          | Diputuskan, belum dibangun                                                                  | #1447                                                |
| L-P7  | Baris setelah permintaan penghapusan?                  | Tetap ada, dan orangnya diberi tahu alasannya. Bidang identitas yang dibutuhkannya juga tetap; sisa profil dihapus                                                                                              | Diputuskan, belum dibangun                                                                  | #1447                                                |
| L-P8  | Cadangan?                                              | Kedaluwarsa sendiri; penghapusan diputar ulang setelah pemulihan                                                                                                                                                | Diputuskan, belum dibangun                                                                  | #2404                                                |
| L-P9  | Kewajiban saat kegagalan data?                         | Pengendali, dalam 72 jam, untuk setiap kegagalan yang terkonfirmasi. Operator memberi tahunya seketika, paling lambat 24 jam setelah T0                                                                         | Dijawab                                                                                     | [runbook](payroll-breach-notification-runbook.id.md) |
| L-P10 | Hosting di luar negeri? Petugas?                       | Tetap di Indonesia. Badan publik wajib. Adendum memuat tiga pertanyaan tentang petugas                                                                                                                          | Diputuskan pemilik                                                                          | #1449                                                |
| L-P11 | Apakah pemberitahuan kepada pegawai wajib?             | Ya, sebelum run pertama dan selalu mudah dijangkau. Tanda terima tidak wajib                                                                                                                                    | Diputuskan, belum dibangun                                                                  | #1449                                                |

### 17.4 Yang tetap butuh orang

Tinjauan ahli hukum opsional (ADR-0201). Butir ini tidak:

| Butir                                                               | Siapa                                  |
| ------------------------------------------------------------------- | -------------------------------------- |
| Adopsi DPIA dan adendumnya                                          | Pengendali (#976, #1449)               |
| Tanda tangan di bawah ketentuan pemrosesan                          | Pengendali dan operator (#1449)        |
| Adopsi runbook kegagalan data, latihan pertama, saluran ke otoritas | Pengendali dan operator (#1448, #1635) |
| Nama petugas pelindungan data atau narahubung                       | Pengendali dan operator                |
| Lokasi sebenarnya dari hosting, cadangan, dan staf dukungan         | Operator, per deployment               |

### 17.5 Status temuan yang memblokir (pernyataan desain ditulis 28 Oktober 2026)

Bagian ini mencatat di mana tiap temuan yang memblokir kini dinyatakan **sebagai desain**
(Issue #956,
komentar dukungan keputusan 24 Oktober 2026).

| Temuan | Ditulis ke dalam desain                                                                                                      | Masih terbuka                                                                                                                                                                 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PS-01  | §7.5 ("Penerima bayar tidak pernah menjadi aktor"), §9 (baris trigger), §12 S10a, SOD23 dan SOD24                            | Sudah dibangun untuk menyetujui, memfinalkan, membayar, dan membalik (#957, #960); route perhitungan adalah irisan #960 berikutnya                                            |
| PS-02  | §7.4 (pembalikan run berbayar), §7.5 (R × C, R × A, rantai pembalikan), §9 (kolom, `recovery`), §12 S10b, SOD25 sampai SOD27 | Separuh database dibangun di #957 menurut Amendemen A1 ADR-0136; permintaan dan finalisasinya dibangun di #960, baris dan nettingnya irisan berikutnya; akrual komisi di #962 |
| PS-03  | §7.5 ("Persetujuan terikat pada perhitungan"), §9 (`calculation_revision`, `totals_digest`), §12 S10c, SOD28, SOD29          | Sudah dibangun (#957, #960); route perhitungan adalah irisan #960 berikutnya                                                                                                  |
| PS-04  | [Draf DPIA 2.1](dpia-hr-payroll-phase-3.id.md)                                                                               | Adopsi oleh pengendali (#976), sebelum tenant mengaktifkan payroll                                                                                                            |

Amendemen A1 sudah diterima, jadi #957 boleh menetapkan kolom pembalikannya. Yang tersisa
sebelum go-live: §17.4.
