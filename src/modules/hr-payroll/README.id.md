🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:c63fead4c00592b1da0ffc0e62ae529c0f18bf2c7a08fcd53a8451c2a1f1361f -->

# `hr_payroll`

Fondasi payroll (Issue #957), fase 3 keluarga `hr_*`
([ADR-0132](../../../docs/adr/0132-hr-payroll-module-family-admission.id.md)). Desainnya
ada di [`docs/awcms/hr-payroll.id.md`](../../../docs/awcms/hr-payroll.id.md), bagian 7, 9,
dan 11; berkas ini adalah peta kodenya.

## Modul ini dimatikan

Setiap route menjawab `403 PAYROLL_DPIA_ADDENDUM_REQUIRED` sampai deployment mencatat
bahwa pengendali mengadopsi DPIA beserta adendumnya (Issue #1449,
`src/modules/_shared/payroll-dpia-addendum-gate.ts`). **Jangan memasukkan data gaji nyata
sebelum itu.** Modul ini tidak mendeklarasikan job maupun konsumen event, jadi tidak ada
yang berjalan di belakang saklar; sebuah uji menjaganya tetap begitu.

## Yang ada di sini

| Tabel                                 | Isi                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| `awcms_hr_payroll_settings`           | mode pemisahan tugas tenant (`strict` atau `relaxed`)                                   |
| `awcms_hr_compensation`               | versi gaji sebuah kepegawaian, masing-masing bertanggal mulai                           |
| `awcms_hr_payout_accounts`            | rekening bank atau dompet tempat seseorang dibayar: ciphertext, hash berkunci, dan mask |
| `awcms_hr_payroll_periods`            | kalender payroll tenant                                                                 |
| `awcms_hr_payroll_deduction_types`    | jenis potongan, masing-masing dengan dasar hukum yang ditulis tenant                    |
| `awcms_hr_payroll_runs`               | header sebuah run payroll: status, total, dan siapa melakukan langkah mana              |
| `awcms_hr_payroll_run_lines`          | yang dibayarkan atau dipotong untuk tiap pegawai dalam sebuah run                       |
| `awcms_hr_payroll_run_events`         | setiap langkah run, ditulis trigger, tanpa jumlah                                       |
| `awcms_hr_payroll_recovery_approvals` | siapa yang membolehkan kelebihan bayar dinetto, dengan klausul mana                     |
| `awcms_hr_pay_rule_sets`              | aturan gaji tenant: kode, tanggal pemilih versi, dan elemen barisnya                    |
| `awcms_hr_pay_rule_versions`          | ketentuan sebuah aturan, tiap versi bertanggal mulai sendiri                            |
| `awcms_hr_payroll_rule_publications`  | revisi mana dari sebuah versi yang diterbitkan                                          |
| `awcms_hr_payroll_rule_run_decisions` | keputusan atas tiap run terdampak yang sudah final saat itu                             |
| `awcms_hr_payslips`                   | satu slip per kepegawaian per run, diturunkan database; immutable                       |
| `awcms_hr_payslip_notes`              | catatan perbaikan yang ditambahkan pada slip                                            |

| Route (di bawah `/api/v1/hr-payroll`)                            | Izin                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------- |
| `GET`, `POST /compensation`                                      | `compensation.read`, `compensation.create`                  |
| `GET /compensation/{id}`                                         | `compensation.read` (dengan jumlah yang disepakati)         |
| `POST /compensation/{id}/approve`, `/reject`                     | `compensation.approve`                                      |
| `GET`, `POST /payout-accounts`                                   | `payout_accounts.read` (ber-mask), `payout_accounts.update` |
| `POST /payout-accounts/{id}/approve`                             | `payout_accounts.approve`                                   |
| `POST /payout-accounts/{id}/retire`, `/payout-accounts/rekey`    | `payout_accounts.update`                                    |
| `POST /payout-accounts/{id}/reveal`                              | `payout_accounts.reveal` (satu nomor polos)                 |
| `GET`, `POST /periods`                                           | `periods.read`, `periods.create`                            |
| `POST /periods/{id}/void`                                        | `periods.create`                                            |
| `POST /periods/{id}/lock`                                        | `periods.lock`                                              |
| `GET`, `PUT /sod-policy`                                         | `sod_policy.read`, `sod_policy.configure`                   |
| `GET`, `POST /deduction-types`                                   | `deduction_types.read`, `deduction_types.create`            |
| `POST /deduction-types/{id}/publish`, `/retire`                  | `deduction_types.publish`                                   |
| `POST /pay-rule-sets/{id}/retirement`, `/confirm`, `/withdraw`   | `rules.retire`                                              |
| `GET`, `PUT /pay-calculation-settings`                           | `rules.read`, `rules.publish`                               |
| `GET`, `POST /pay-rule-sets`                                     | `rules.read`, `rules.create`                                |
| `GET`, `POST /pay-rule-sets/{id}/versions`                       | `rules.read`, `rules.create`                                |
| `GET`, `PUT /pay-rule-sets/{id}/versions/{versionId}`            | `rules.read`, `rules.create` (hanya penulisnya)             |
| `GET .../versions/{versionId}/affected-runs`, `POST .../publish` | `rules.publish`                                             |
| `GET /runs`, `/runs/{id}`                                        | `runs.read` (total, tanpa orang)                            |
| `GET /runs/{id}/lines`                                           | `run_lines.read` (gaji tiap pegawai)                        |
| `GET /runs/{id}/events`                                          | `runs.read` (siapa mengambil langkah apa)                   |
| `POST /runs`, `/runs/{id}/cancel`                                | `runs.create`, `runs.cancel`                                |
| `POST /runs/{id}/calculate` (reguler, pembalikan)                | `runs.calculate`                                            |
| `GET /runs/{id}/calculation`                                     | `run_lines.read` (yang dipakai dan ditemukan)               |
| `POST /runs/{id}/approve`, `/finalize`, `/pay`                   | `runs.approve`, `runs.finalise`, `runs.pay`                 |
| `POST /runs/{id}/reversal`                                       | `runs.reverse`                                              |
| `GET /payslips?mine=true`, `GET /payslips/{id}` (milik sendiri)  | tanpa izin: kepemilikan slip yang dirilis                   |
| `GET /payslips?runId=`, `/payslips/{id}` (orang lain)            | `payslips.read` (total dan catatan, diaudit)                |
| `GET /payslips/export?runId=`                                    | `payslips.export` (diaudit, faktor terdaftar, step-up)      |
| `POST /payslips/{id}/acknowledge`                                | `payslip_acknowledgements.create`                           |
| `POST /payslips/{id}/notes`                                      | `payslip_notes.create`                                      |

**Aturan gaji (#958).** `awcms_hr_pay_rule_sets` dan `awcms_hr_pay_rule_versions`
menyimpan ketentuan berlaku-efektif yang ditulis tenant: dirancang satu orang, diterbitkan
orang lain, tidak pernah diubah. `domain/hr-payroll-pay-rules.ts` memilih versi dan
menghitung satu jumlah, dan berhenti bila tidak dapat memastikan (bagian 7.3 desain). Baris
run dapat menyebut versi terbit yang dipakainya (`sql/1350`); penerbitan menulis digest
ketentuannya, yang diperiksa saat sebuah baris menyebut versi itu. Set menyatakan jenis dan kode elemen
barisnya, dan baris itu harus memakainya (`sql/1490`).

Set `earning` menyatakan apakah barisnya masuk dasar bruto dan dasar kena pajak; set lain boleh menyebut dasar yang dipakai aturannya. Tenant menyatakan hal yang sama untuk gaji pokok serta satuan jumlah prorata, dan set dipensiunkan mulai suatu tanggal oleh dua orang (`sql/1510`). Perhitungan run reguler membacanya.

Penerbit menyebut revisi yang sudah dibaca dan memutuskan, dengan alasan, atas setiap run
terdampak yang sudah final saat itu: `no_correction` atau `correct_by_reversal`. Run mana
saja, ada di bagian 7.3 desain; akhir sebuah versi tidak memperpendek daftarnya. Database membandingkan keputusannya dengan run-nya (`sql/1381`). Keputusan adalah catatan;
ia tidak memulai pembalikan. **Jangan menyebut orang di alasan atau kutipan.**

Platform tidak membawa tarif: pemberi kerja memeriksa dan
menerbitkan setiap aturan dan tetap bertanggung jawab.

**Langkah-langkah run (#960, irisan pertama, `sql/1400`).** Route-nya membuat draft,
membatalkan, menyetujui, memfinalkan, mencatat pembayaran, meminta pembalikan, dan mengunci
periode. `application/hr-payroll-run-lifecycle-store.ts` bertanya lebih dulu kepada fungsi
yang dipakai trigger, supaya penolakan punya status dan kodenya sendiri; trigger yang
memutuskan.

**Perhitungan pembalikan (#960, irisan kedua, `sql/1460`).**
`POST /runs/{id}/calculate` menulis negasi setiap baris run asli beserta klaimnya, di dalam
database.
**Perhitungan run reguler (#960, `sql/1530`).** Route yang sama menghitung run reguler draft
atau terhitung: `domain/hr-payroll-run-calculation.ts` (murni, desimal eksak) dan
`application/hr-payroll-run-calculation-store.ts`. Gaji pokok, lalu aturan pendapatan, lalu
sisanya. Yang belum pasti menjadi temuan, bukan baris, dan run bertemuan tidak disetujui.
Bagian 7.3 desain memuat daftar temuan dan pertanyaan terbuka. **Belum ada:** run off-cycle,
netting klaim, dan pengganti run yang dibalik (irisan #960 berikutnya).
Belum ada layar admin. Modul ini tidak memuat tarif pajak maupun aturan negara mana pun.

## Aturan yang membuatnya aman

Database memegang aturan ini di trigger dan constraint (`sql/1151`, `sql/1153`, `sql/1154`, `sql/1391`); handler hanya
Database memegang aturan ini di trigger dan constraint (`sql/1151`, `sql/1153`, `sql/1154`, `sql/1240`, `sql/1381`); handler hanya
mengubah penolakan menjadi status yang tepat.

- **Database yang mencatat siapa pelakunya.** Cap yang dikirim klien ditolak. Trigger
  membaca pengaturan lokal-transaksi yang diisi handler dari sesi.
- **Dua orang per perubahan gaji.** Pengusul sebuah versi tidak dapat menyetujuinya.
  Menyetujui perlu verifikasi ulang (step-up) yang masih baru.
- **Tidak ada yang memutuskan gajinya sendiri.** Termasuk lewat login lain milik orang
  yang sama, yang dikenali dari login, profil, atau principal.
- **Versi yang sudah diputuskan tidak pernah berubah.** Koreksi adalah versi baru. Bila
  beberapa versi yang disetujui bertanggal mulai sama, yang bernomor
  versi tertinggi berlaku.
- **Nomor rekening tidak pernah disimpan dalam bentuk terbaca.** Dua orang memberlakukan
  sebuah rekening, tidak pernah orang yang dibayar. Satu reveal membuka satu nomor, dengan
  step-up, alasan, baris audit, dan batas 10 per login per jam. Tanpa kedua ring kunci tidak
  ada yang disimpan atau dibuka (`src/lib/security/payout-account-rings.ts`; rotasi di
  bagian 7.1 desain).
- **Periode terkunci sudah tertutup.** Versi yang mulai pada atau sebelum hari terakhir
  periode terkunci mana pun ditolak. Kedua penulis mengambil kunci yang sama per tenant,
  jadi keduanya tidak dapat saling mendahului.
- **Run diperiksa database, bukan pemanggilnya.** Penyetujunya tidak menghitungnya, tidak
  menulis atau menghapus barisnya, dan tidak membayarnya, di kedua mode. `strict` juga memisahkan
  perhitungan, finalisasi, dan pembayaran. Tidak ada yang menjalankan run yang membayar
  dirinya, kecuali untuk membatalkannya.
- **Membatalkan pembalikan tidak terbuka bagi orang yang uangnya diambil kembali, maupun bagi
  pembayar run aslinya.** Yang membatalkan pembalikan tidak membayar run itu. Pembayar asli
  boleh memfinalkan pembalikan atas pembayarannya sendiri.
- **Persetujuan berlaku untuk satu perhitungan.** Ia menyebut revisi yang dibaca. Bila sebuah
  baris atau total berubah sejak itu, persetujuan, finalisasi, dan pembayaran ditolak.
- **Sejak disetujui, barisnya beku.** Sebelumnya baris dihapus lalu ditulis lagi,
  tidak pernah disunting, dan baris yang dihapus tetap tercatat beserta penghapusnya.
- **Run dikoreksi dengan pembalikan, tidak pernah disunting.** Pembalikan menegasikan setiap
  baris dan mencatat yang sudah dibayarkan ke tiap orang. Run pengganti hanya membayar
  selisihnya. Sisanya dinetto kemudian, setelah persetujuan tersendiri.
- **Paling banyak separuh dari sebuah pembayaran yang diambil kembali**, semua potongan
  digabung. Sisanya menunggu.
- **Potongan butuh dasar hukum.** Ia menyebut jenis yang disusun satu orang dan diterbitkan
  orang lain. Menerbitkan dan menarik jenis perlu step-up yang masih baru. Produk tidak membawa
  jenis apa pun.
- **Aturan gaji diterbitkan orang kedua**, bukan penulis dan bukan penyunting terakhirnya.
  Setiap run terdampak yang sudah final saat itu mendapat keputusan tercatat. Penerbitan perlu
  step-up yang masih baru.
- **Hanya pemegang izin seluruh tenant.** Pemanggil yang dibatasi ke satu kantor atau lingkup
  bisnis lain ditolak pada setiap route, termasuk yang menulis, dan ekspor data subjek menahan
  gaji darinya.
- **Tanpa sesi dukungan, tanpa mesin.** Sesi dukungan dari partner atau platform ditolak
  pada setiap izin payroll, peran apa pun yang dipegangnya; kredensial mesin juga ditolak
  pada setiap route.
- **Ketat secara bawaan.** Tanpa baris di tabel pengaturan, modenya `strict`, untuk
  trigger maupun handler. Melonggarkan butuh step-up baru; mengetatkan tidak.
- **Pembacaan meninggalkan jejak.** Pembacaan kompensasi dicatat di transaksi yang sama.
  Bila pencatatan gagal, tidak ada yang dikembalikan.
- **Menyetujui, memfinalkan, membayar, dan membalik run butuh step-up baru**, dan faktor yang
  terdaftar. Mengunci periode butuh step-up baru dari orang yang punya faktor.
- **Perubahan mengembalikan tanda terima.** Isinya tanpa jumlah dan tanpa pegawai, juga
  pada `Idempotency-Key` yang diputar ulang. Baris audit pun tidak memuat jumlah.
- **Worker tidak punya akses.** Job retensi melaporkan tabel ini sebagai tidak dihitung.

**Slip gaji (#961, `sql/2000`, `sql/2001`).** Database menurunkannya saat run difinalkan dan
merilisnya saat pembayaran dicatat; tidak ada langkah rilis. Hanya stempel rilis dan pengakuan
yang pernah berubah. Run yang sudah dibayar sebelum `sql/2000` tidak punya slip. Pegawai
membaca miliknya lewat login yang saat ini tertaut ke kepegawaiannya; milik orang lain adalah
`404` tanpa `payslips.read`. Aturan, batas, dan pertanyaan terbuka soal `employments.assign`
ada di bagian 7.6 desain.

## Batas yang perlu diketahui sebelum memakainya

- **Dua syarat hanya dipegang route, bukan database.** Bahwa pembayaran menyebut perhitungan
  yang dibaca, dan sebagian besar syarat penguncian periode: periodenya sudah lewat, periode
  sebelumnya sudah ditutup, tidak ada run final yang menunggu pembayaran, dan pada mode ketat
  orangnya tidak mengambil langkah apa pun di run-nya.
- **SQL sebagai `awcms_app` memilih aktornya.** Trigger mencegah kesalahan handler, bukan
  role aplikasi yang sudah dikuasai orang lain. Sesi itu juga dapat menimpa ciphertext
  rekening yang tersimpan.
- **Penyetuju rekening pembayaran mengetik ulang nomornya** dan hanya melihat empat karakter
  terakhirnya. Siapa pun yang pernah membuka (reveal) nomor itu, lewat login mana pun, tidak boleh menyetujuinya, dan rekening yang juga membayar pengusul atau penyetuju tidak disetujui untuk karyawan lain (`docs/awcms/hr-payroll.id.md` bagian 7.1). Nomor yang salah dibatasi per login, bukan per rekening. Rekening yang
  dimiliki karyawan lain diperbolehkan setelah `acknowledgeSharedAccount`.
- **Slip gaji mencatat rekening pembayaran yang disetujui saat diturunkan; baris run tidak mencatatnya.** Finalize dan pay ditolak bila
  rekening pegawai yang dibayar run itu berubah setelah persetujuan (`sql/1470`,
  `docs/awcms/hr-payroll.id.md` bagian 7.2); run baru adalah jalan keluar hanya bila
  belum ada uang yang dikirim (bagian yang sama).
- **Retensi rekening pensiun: separuh sudah dibangun.** Pemilik memutuskan (31 Desember 2026): selama catatan penggajian yang memakainya, selain itu 180 hari. `hr-payroll:payout-accounts:purge` (`sql/1600`) menghapus rekening pensiun yang tidak pernah membayar siapa pun setelah 180 hari, dan tidak melakukan apa pun selama penggajian dimatikan; yang pernah, atau mungkin, membayar disimpan, dan belum ada purge untuknya (#1447).
- **Aturan gaji punya batas.** 200 set per tenant, 500 versi per set, 200 run terdampak per
  penerbitan, 250 karakter per alasan. Draf tidak dapat dibuang dan versi terbit tidak dapat
  ditarik.
- **Run yang difinalkan setelah penerbitan tidak punya keputusan.** Memeriksa ulang aturannya
  adalah bagian dari finalisasi run (#960) dan belum dibangun.
- **Keputusan dan orang kedua ditegakkan untuk apa yang dikirim aplikasi.** Siapa pun yang
  mengirim SQL sendiri dengan login databasenya juga memilih nama pelakunya, dan dapat
  menerbitkan versi tanpa keputusan (bagian 7.3).
- **Operator dengan login biasa milik tenant tidak dapat dibedakan.** Hanya sesi dukungan
  yang ditolak. Jangan memberi operator `rules.publish`.
- **Satu kalender per tenant.** Tenant yang punya staf mingguan sekaligus bulanan belum
  didukung: satu kunci bulan dipakai sekali dan periode tidak pernah tumpang tindih.
- **Periode tidak dapat disunting atau dihapus.** Batalkan yang salah ketik selama masih
  terbuka, lalu tambahkan lagi. Periode yang terkunci, atau yang dirujuk sebuah run, tidak
  dapat dibatalkan. Kunci tidak dapat dibuka lagi.
- **Penyetuju gaji juga butuh `compensation.read`.** Dengan `compensation.approve` saja ia
  memutuskan tanpa melihat jumlahnya.
- **Pada mode `strict`, orang yang memegang dua tugas ditolak pada langkah kedua**, bukan saat
  peran diberikan. Pasangan yang dilarang di kedua mode juga ditolak saat peran diberikan.
