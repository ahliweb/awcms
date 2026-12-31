🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:782958e0ee498a4444ebbf3bcb6d757b807045805996b985fb29e56c9fc6cf97 -->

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

| Tabel                                 | Isi                                                                        |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `awcms_hr_payroll_settings`           | mode pemisahan tugas tenant (`strict` atau `relaxed`)                      |
| `awcms_hr_compensation`               | versi gaji sebuah kepegawaian, masing-masing bertanggal mulai              |
| `awcms_hr_payroll_periods`            | kalender payroll tenant                                                    |
| `awcms_hr_payroll_deduction_types`    | jenis potongan, masing-masing dengan dasar hukum yang ditulis tenant       |
| `awcms_hr_payroll_runs`               | header sebuah run payroll: status, total, dan siapa melakukan langkah mana |
| `awcms_hr_payroll_run_lines`          | yang dibayarkan atau dipotong untuk tiap pegawai dalam sebuah run          |
| `awcms_hr_payroll_run_events`         | setiap langkah run, ditulis trigger, tanpa jumlah                          |
| `awcms_hr_payroll_recovery_approvals` | siapa yang membolehkan kelebihan bayar dinetto, dengan klausul mana        |

| Route (di bawah `/api/v1/hr-payroll`)           | Izin                                                |
| ----------------------------------------------- | --------------------------------------------------- |
| `GET`, `POST /compensation`                     | `compensation.read`, `compensation.create`          |
| `GET /compensation/{id}`                        | `compensation.read` (dengan jumlah yang disepakati) |
| `POST /compensation/{id}/approve`, `/reject`    | `compensation.approve`                              |
| `GET`, `POST /periods`                          | `periods.read`, `periods.create`                    |
| `POST /periods/{id}/void`                       | `periods.create`                                    |
| `POST /periods/{id}/lock`                       | `periods.lock`                                      |
| `GET`, `PUT /sod-policy`                        | `sod_policy.read`, `sod_policy.configure`           |
| `GET`, `POST /deduction-types`                  | `deduction_types.read`, `deduction_types.create`    |
| `POST /deduction-types/{id}/publish`, `/retire` | `deduction_types.publish`                           |
| `GET /runs`, `/runs/{id}`                       | `runs.read` (total, tanpa orang)                    |
| `GET /runs/{id}/lines`                          | `run_lines.read` (gaji tiap pegawai)                |
| `GET /runs/{id}/events`                         | `runs.read` (siapa mengambil langkah apa)           |
| `POST /runs`, `/runs/{id}/cancel`               | `runs.create`, `runs.cancel`                        |
| `POST /runs/{id}/approve`, `/finalize`, `/pay`  | `runs.approve`, `runs.finalise`, `runs.pay`         |
| `POST /runs/{id}/reversal`                      | `runs.reverse`                                      |

**Aturan gaji (#958, bagian pertama).** `awcms_hr_pay_rule_sets` dan `awcms_hr_pay_rule_versions`
menyimpan ketentuan berlaku-efektif yang ditulis tenant: dirancang satu orang, diterbitkan
orang lain, tidak pernah diubah. `domain/hr-payroll-pay-rules.ts` memilih versi dan
menghitung satu jumlah, dan berhenti bila tidak dapat memastikan (bagian 7.3 desain). Baris
run dapat menyebut versi terbit yang dipakainya (`sql/1350`); penerbitan menulis digest
ketentuannya, yang diperiksa saat sebuah baris menyebut versi itu. Belum
ada route yang menulisnya. Platform tidak membawa tarif: pemberi kerja memeriksa dan
menerbitkan setiap aturan dan tetap bertanggung jawab.

**Langkah-langkah run (#960, irisan pertama, `sql/1400`).** Route-nya membuat draft,
membatalkan, menyetujui, memfinalkan, mencatat pembayaran, meminta pembalikan, dan mengunci
periode. `application/hr-payroll-run-lifecycle-store.ts` bertanya lebih dulu kepada fungsi
yang dipakai trigger, supaya penolakan punya status dan kodenya sendiri; trigger yang
memutuskan.

**Belum ada:** route yang menghitung run, menulis baris, atau menulis aturan. Jadi hari ini
run yang dibuat lewat route hanya dapat dibatalkan. Perhitungan, baris, netting klaim, dan
pengganti run yang dibalik adalah irisan #960 berikutnya, rekening pembayaran #959, slip gaji
#961. Belum ada layar admin. Modul ini tidak memuat tarif pajak maupun aturan negara mana pun.

## Aturan yang membuatnya aman

Database memegang aturan ini di trigger dan constraint (`sql/1151`, `sql/1153`, `sql/1154`); handler hanya
mengubah penolakan menjadi status yang tepat.

- **Database yang mencatat siapa pelakunya.** Cap yang dikirim klien ditolak. Trigger
  membaca pengaturan lokal-transaksi yang diisi handler dari sesi.
- **Dua orang per perubahan gaji.** Pengusul sebuah versi tidak dapat menyetujuinya.
- **Tidak ada yang memutuskan gajinya sendiri.** Termasuk lewat login lain milik orang
  yang sama, yang dikenali dari login, profil, atau principal.
- **Versi yang sudah diputuskan tidak pernah berubah.** Koreksi adalah versi baru. Bila
  beberapa versi yang disetujui bertanggal mulai sama, yang bernomor
  versi tertinggi berlaku.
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
  orang lain. Produk tidak membawa jenis apa pun.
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

## Batas yang perlu diketahui sebelum memakainya

- **Dua syarat hanya dipegang route, bukan database.** Bahwa pembayaran menyebut perhitungan
  yang dibaca, dan sebagian besar syarat penguncian periode: periodenya sudah lewat, periode
  sebelumnya sudah ditutup, tidak ada run final yang menunggu pembayaran, dan pada mode ketat
  orangnya tidak mengambil langkah apa pun di run-nya.
- **Satu kalender per tenant.** Tenant yang punya staf mingguan sekaligus bulanan belum
  didukung: satu kunci bulan dipakai sekali dan periode tidak pernah tumpang tindih.
- **Periode tidak dapat disunting atau dihapus.** Batalkan yang salah ketik selama masih
  terbuka, lalu tambahkan lagi. Periode yang terkunci, atau yang dirujuk sebuah run, tidak
  dapat dibatalkan. Kunci tidak dapat dibuka lagi.
- **Penyetuju gaji juga butuh `compensation.read`.** Dengan `compensation.approve` saja ia
  memutuskan tanpa melihat jumlahnya.
- **Pada mode `strict`, orang yang memegang dua tugas ditolak pada langkah kedua**, bukan saat
  peran diberikan. Pasangan yang dilarang di kedua mode juga ditolak saat peran diberikan.
