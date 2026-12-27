🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:422c9ed8747c00d513a4543ddef5758215b82578f37e2f82f0327754faf65d78 -->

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

| Tabel                       | Isi                                                           |
| --------------------------- | ------------------------------------------------------------- |
| `awcms_hr_payroll_settings` | mode pemisahan tugas tenant (`strict` atau `relaxed`)         |
| `awcms_hr_compensation`     | versi gaji sebuah kepegawaian, masing-masing bertanggal mulai |
| `awcms_hr_payroll_periods`  | kalender payroll tenant                                       |

| Route (di bawah `/api/v1/hr-payroll`)        | Izin                                                  |
| -------------------------------------------- | ----------------------------------------------------- |
| `GET`, `POST /compensation`                  | `compensation.read`, `compensation.create`            |
| `GET /compensation/{id}`                     | `compensation.read` (satu-satunya yang memuat jumlah) |
| `POST /compensation/{id}/approve`, `/reject` | `compensation.approve`                                |
| `GET`, `POST /periods`                       | `periods.read`, `periods.create`                      |
| `POST /periods/{id}/void`                    | `periods.create`                                      |
| `GET`, `PUT /sod-policy`                     | `sod_policy.read`, `sod_policy.configure`             |

**Belum ada:** run dan barisnya (pull request berikutnya untuk #957), perhitungan (#958),
rekening pembayaran (#959), persetujuan dan pembayaran run (#960), slip gaji (#961), dan
layar admin apa pun. Modul ini tidak memuat tarif pajak maupun aturan negara mana pun.

## Aturan yang membuatnya aman

Database memegang aturan ini di trigger dan constraint (`sql/1151`); handler hanya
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
- **Tanpa sesi dukungan, tanpa mesin.** Sesi dukungan dari partner atau platform ditolak
  pada setiap izin payroll, peran apa pun yang dipegangnya; kredensial mesin juga ditolak
  pada setiap route.
- **Ketat secara bawaan.** Tanpa baris di tabel pengaturan, modenya `strict`, untuk
  trigger maupun handler. Melonggarkan butuh step-up baru; mengetatkan tidak.
- **Pembacaan meninggalkan jejak.** Pembacaan kompensasi dicatat di transaksi yang sama.
  Bila pencatatan gagal, tidak ada yang dikembalikan.
- **Perubahan mengembalikan tanda terima.** Isinya tanpa jumlah dan tanpa pegawai, juga
  pada `Idempotency-Key` yang diputar ulang. Baris audit pun tidak memuat jumlah.
- **Worker tidak punya akses.** Job retensi melaporkan tabel ini sebagai tidak dihitung.

## Batas yang perlu diketahui sebelum memakainya

- **Satu kalender per tenant.** Tenant yang punya staf mingguan sekaligus bulanan belum
  didukung: satu kunci bulan dipakai sekali dan periode tidak pernah tumpang tindih.
- **Periode tidak dapat disunting atau dihapus.** Batalkan yang salah ketik selama masih
  terbuka, lalu tambahkan lagi. Periode terkunci tidak dapat dibatalkan.
- **Penyetuju gaji juga butuh `compensation.read`.** Dengan `compensation.approve` saja ia
  memutuskan tanpa melihat jumlahnya.
- Mode ini belum mengikat apa pun, karena belum ada run yang diperiksa. Izin yang saling
  bertentangan sudah ditolak saat peran diberikan.
