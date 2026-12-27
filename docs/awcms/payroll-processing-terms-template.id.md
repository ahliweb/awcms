🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](payroll-processing-terms-template.md)

<!-- i18n-source-hash: sha256:8cc07ac8b921a482990b142f972d85c0396822500bdd5504dd15e5a5be7be344 -->

# Ketentuan pemrosesan penggajian — templat (pengendali dan operator)

> **STATUS: TEMPLAT, bukan kontrak.** Ia menjadi perjanjian setelah penandatangan yang
> berwenang dari kedua pihak melengkapi dan menandatanganinya. Isinya memuat butir yang
> diminta hukum; para pihak mengisi bagian kosongnya. Tinjauan ahli hukum opsional.
>
> **Templat ini mengikuti pembacaan proyek atas hukum, dan itu bukan nasihat hukum.**
> Pasal dan kutipan: [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md).
>
> Kedua peran operator dimuat, **varian A** (bawaan) dan **varian B**; deployment
> mempertahankan yang dicatat adendumnya. Issue #1449, residu DPIA R-11. Pendamping:
> [`dpia-addendum-hr-payroll-template.id.md`](dpia-addendum-hr-payroll-template.id.md) dan
> [`payroll-breach-notification-runbook.id.md`](payroll-breach-notification-runbook.id.md),
> bagian 5.

Tanda `[[...]]` adalah isian kosong. Berkas ini templat: tidak ada yang membacanya
di dalam repositori.

## 0. Varian mana

| Varian         | Kapan berlaku                                                                      | Operator adalah                 |
| -------------- | ---------------------------------------------------------------------------------- | ------------------------------- |
| **A** (bawaan) | Tenant menentukan tujuan dan sarana; operator hanya menjalankan platform untuknya. | Prosesor data penggajian tenant |
| **B**          | Operator menetapkan tujuannya sendiri atas data penggajian.                        | Pengendali bersama              |

Adendum deployment, bagian 1, mencatat mana yang berlaku. Kasus campuran mempertahankan
keduanya: tiap varian untuk bagian datanya sendiri.

**Letak butir wajibnya** (PP 33/2026 Pasal 14, berlaku mulai 16 Januari 2027;
perjanjiannya paling sedikit memuat butir a sampai k):

| Butir                                            | Bagian di sini              |
| ------------------------------------------------ | --------------------------- |
| a. Cakupan pemrosesan                            | 1 dan 2                     |
| b. Cara pemrosesan                               | 1                           |
| c. Jenis dan tujuan pemrosesan                   | 2, bersama adendum bagian 2 |
| d, e. Jenis data, kategori subjek data           | Adendum, bagian 3           |
| f. Jangka waktu                                  | 1 dan 9                     |
| g. Hak dan kewajiban kedua pihak                 | 2 sampai 9                  |
| h. Pengawasan, pendokumentasian, audit, inspeksi | 3 dan 10                    |
| i. Penyelesaian sengketa                         | 11                          |
| j. Prosesor lain                                 | 5                           |
| k. Narahubung yang ditunjuk bersama              | 1                           |

## 1. Para pihak dan pokok perjanjian

- Pengendali: [[badan hukum tenant]] ("Tenant"). Operator: [[badan hukum operator]] ("Operator").
- Pokok: Operator menyediakan modul penggajian AWCMS bagi Tenant. Kategori data
  dan subjek data sesuai adendum, bagian 2 dan 3. Jangka waktu: masa perjanjian
  layanan ditambah masa pada bagian 9.
- Cara pemrosesan: penyimpanan, perhitungan, penampilan kepada orang yang berwenang,
  ekspor atas permintaan Tenant, pencadangan, pemulihan, dan penghapusan, di dalam
  deployment AWCMS.
- Narahubung yang ditunjuk kedua pihak untuk perjanjian ini: [[peran dan saluran]]. Kontak
  tiap pihak: [[Tenant]], [[Operator, petugas pelindungan datanya]].

## 2. Instruksi dan pembatasan tujuan

**Varian A.** Operator memproses data penggajian tenant hanya atas instruksi
tertulis Tenant (perjanjian ini dan pemakaian produk oleh Tenant), untuk tujuan
dalam adendum, dan tidak untuk yang lain: tanpa pembuatan profil, penilaian,
pemasaran, pelatihan AI, atau penjualan. Operator segera memberi tahu Tenant
bila menilai suatu instruksi melanggar hukum. Ini janji kontrak; tidak ada teks yang dibaca
menjadikannya kewajiban. Operator yang bertindak di luar instruksi bertanggung jawab
sendiri atas pemrosesan itu (UU PDP Pasal 51(6)).

**Varian B.** Para pengendali bersama mencatat di sini, atau di adendum bagian 1
(PP 33/2026 Pasal 11):

1. Dasar tiap pihak: [[...]]
2. Tujuannya dan keterkaitannya: [[...]]
3. Cara pemrosesan: [[...]]
4. Jenis data: [[...]]
5. Siapa mengerjakan kewajiban apa (permintaan, pemberitahuan, keamanan, kegagalan): [[...]]
6. Satu narahubung bersama: [[...]]

Keduanya bertanggung jawab secara tanggung renteng (Pasal 12). Menerbitkan ringkasannya
bagi subjek data opsional; tidak ada teks yang dibaca memintanya.

## 3. Akses staf operator (klausul R-11)

Klausul ini membuat bagian 7 adendum mengikat.

1. **Tanpa akses tetap.** Tidak ada personel Operator yang memiliki akses tetap
   ke data penggajian Tenant. Role aplikasi staf Operator, termasuk yang berada
   di tenant platform, tidak membawa izin penggajian untuk Tenant.
2. **Hanya darurat (break-glass).** Akses langsung ke baris penggajian (database,
   pemulihan cadangan, konsol hosting) hanya diizinkan untuk [[tujuan: pemulihan, perbaikan, penanganan insiden]], oleh [[role bernama]], dengan persetujuan
   [[role]] dan orang kedua yang hadir atau meninjau, selama waktu tersingkat yang
   diperlukan.
3. **Tercatat.** Setiap akses demikian dicatat di luar aplikasi: siapa, kapan,
   mengapa, apa yang disentuh (jumlah, tidak pernah nominal atau nomor rekening),
   penyetuju, dan tiketnya. Catatan disimpan [[masa]] dan diperlihatkan kepada
   Tenant bila diminta. Bila deployment tidak punya pencatatan demikian, adendum
   menulis "belum dikonfigurasi" dan klausul ini **tidak** diklaim terpenuhi.
4. **Pemberitahuan.** Tenant diberi tahu [[sebelum / dalam N jam sesudah]] setiap
   akses menurut butir 2 (varian A: karena itu data Tenant; varian B: untuk bagian
   yang dikendalikan Tenant).
5. **Kerahasiaan.** Personel yang mungkin punya akses terikat pernyataan
   kerahasiaan tertulis yang tetap berlaku setelah penugasan berakhir.
6. **Tinjauan.** Daftar role yang punya akses ditinjau [[frekuensi]] dan setelah
   setiap pergantian staf pada role itu.
7. **Yang ditegakkan produk sendiri** (terverifikasi di repositori saat ditulis):
   tabel penggajian hanya diberi hak kepada role permintaan; row-level security
   dipaksa dan berlingkup tenant; izin penggajian berlingkup tenant; pembacaan
   lewat aplikasi meninggalkan baris audit-baca sensitif. Semua itu tidak
   mengikat administrator database, itulah sebabnya butir 2 sampai 4 ada.

## 4. Langkah pengamanan

Operator memelihara langkah dalam
`docs/awcms/20_threat_model_security_architecture.md` dan gerbang kesiapan
deployment (`bun run security:readiness` hijau), termasuk enkripsi ciphertext
rekening pembayaran dengan key ring deployment dan batas data yang menjaga
penggajian di luar laporan, pencarian, cache publik, dan kanal pesan. Operator
tidak melemahkannya tanpa memberi tahu Tenant. Langkah tambahan yang disepakati:
[[daftar atau "tidak ada"]].

## 5. Sub-prosesor

Operator hanya memakai sub-prosesor yang tercantum di adendum, bagian 5.
**Varian A:** Tenant memberi **persetujuan tertulis sebelum** sebuah subprosesor dipakai,
ditambah, atau diganti (UU PDP Pasal 51(5)). Diam bukan persetujuan. Operator memintanya
[[N hari]] sebelumnya dan menyebut pihaknya, perannya, datanya, dan negaranya. Tiap
subprosesor punya perjanjian tertulis dengan kewajiban yang tidak lebih lemah dari
ketentuan ini (PP 33/2026 Pasal 15(4)); Operator tetap bertanggung jawab atasnya. Tanda
tangan di bawah ketentuan ini menyetujui daftar di adendum, bagian 5.

## 6. Transfer

Data penggajian, cadangannya, dan akses dukungannya tetap di **Indonesia**. Salinan lengkap
catatan gaji dan pajak selalu disimpan di sana, dan Tenant dapat membukanya di tempat
kedudukannya (KUP Pasal 28(11) menyebut tempat kegiatan atau tempat kedudukan Wajib Pajak;
bahwa salinan di hosting memenuhinya adalah inferensi). Bila Tenant badan
publik, semuanya tetap di sana (PP 71/2019 Pasal 20(2)).

Negara lain butuh tiga hal sebelum transfer pertama: persetujuan tertulis Tenant,
perjanjian tertulis yang mengikat dengan penerimanya, dan penilaian atas negara itu,
dicatat di adendum bagian 6 (UU PDP Pasal 56). Para pihak mengganti klausulnya dengan
klausul standar resmi begitu otoritas menerbitkannya.

## 7. Permintaan subjek data

**Varian A.** Tenant menjawab permintaan. Dalam 72 jam Tenant harus sudah memberi akses,
melakukan perbaikan, berhenti setelah penarikan persetujuan, atau membatasi (UU PDP Pasal
30, 32, 40, 41). Karena itu Operator meneruskan permintaan yang diterimanya dalam [[24 jam
atau kurang]] tanpa menjawabnya, dan menyediakan data atau ekstrak audit yang dibutuhkan
Tenant dalam [[24 jam atau kurang]]. Ekspor data subjek produk bersifat per tenant
(ADR-0094) dan menjaga nominal penghasilan tetap di luar laporan tersimpan.

**Varian B.** Permintaan dijawab sesuai pembagian di adendum, bagian 1; bagian
milik Operator sendiri dijawab Operator.

## 8. Pemberitahuan pelanggaran

Kewajibannya ada pada pengendali: pemberitahuan tertulis kepada subjek data dan otoritas
dalam 72 jam, untuk setiap kegagalan yang terkonfirmasi (UU PDP Pasal 46).
Komitmen operasional Operator, yang ditetapkan klausul ini atau diganti dengan
angka yang disepakati:

| Langkah                                                                 | Komitmen                                                                                                          |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Pemberitahuan ke Tenant begitu terbukanya data penggajiannya masuk akal | seketika, dan tidak pernah lebih dari 24 jam setelah indikasi pertama ("T0" di runbook), terkonfirmasi atau tidak |
| Pembaruan ke Tenant selama fakta belum lengkap                          | paling sedikit tiap 24 jam                                                                                        |
| Isi pemberitahuan dan bukti yang diberikan                              | seperti di runbook, bagian 11.1 dan bagian 8                                                                      |
| Kontak di tiap sisi                                                     | [[role dan saluran bernama]]                                                                                      |
| Siapa mengirim pemberitahuan ke subjek data dan otoritas                | **A:** Tenant, kecuali ia menginstruksikan Operator secara tertulis. **B:** tiap pihak untuk bagiannya.           |
| Biaya pemberitahuan                                                     | [[pembagian]]                                                                                                     |

Runbook adalah draf sampai pengendali mengadopsinya; mengadopsinya adalah syarat
go-live (adendum, bagian 11).

## 9. Pengembalian dan penghapusan

Kewajiban menyimpan catatan gaji dan pajak selama 10 tahun setelah tahun buku tetap pada
Tenant setelah layanan berakhir (KUP Pasal 28(11)). Karena itu urutannya tetap:

1. Operator mengekspor salinan yang lengkap dan terbaca kepada Tenant dalam [[jangka]].
2. Tenant menegaskan secara tertulis bahwa salinannya lengkap dan terbaca.
3. Tenant memerintahkan penghapusannya secara tertulis.
4. Operator menghapus dalam [[jangka]], kecuali ada penahanan hukum, dan menyerahkan
   berita acara kepada Tenant: jenis datanya, jumlah catatannya, kapan, oleh siapa. Tidak
   ada nama karyawan di dalamnya.
5. Cadangan kedaluwarsa dalam [[jangka]]; sampai saat itu tidak ada yang memakainya kecuali
   untuk pemulihan.

## 10. Audit dan informasi

Operator menyediakan apa yang diperlukan untuk menunjukkan kepatuhan pada
ketentuan ini dan mengizinkan audit yang wajar oleh Tenant atau auditor
tunjukannya: [[frekuensi, pemberitahuan, biaya, lingkup]]. Bukti yang dapat
dihasilkan produk (jejak audit, audit-baca sensitif, keluaran gerbang kesiapan)
ditawarkan lebih dulu.

## 11. Tanggung jawab, jangka waktu, hukum yang berlaku

Para pihak memutuskan butir ini; templat ini tidak mengusulkan apa pun. **Penyelesaian
sengketa adalah isi wajib** (PP 33/2026 Pasal 14).

| Butir                                       | Kesepakatan |
| ------------------------------------------- | ----------- |
| Tanggung jawab dan batasnya                 | [[...]]     |
| Jangka waktu dan pengakhiran                | [[...]]     |
| Hukum yang berlaku                          | [[...]]     |
| Penyelesaian sengketa: langkah dan forumnya | [[...]]     |

## 12. Pengesahan (keputusan pemilik K13)

| Pihak                               | Penandatangan (nama, kapasitas) | Tanggal        |
| ----------------------------------- | ------------------------------- | -------------- |
| Pengendali                          | [[...]]                         | [[YYYY-MM-DD]] |
| Operator                            | [[...]]                         | [[YYYY-MM-DD]] |
| Ahli hukum yang meninjau (opsional) | [[...]]                         | [[YYYY-MM-DD]] |

Agent tidak dapat menandatangani dan tidak dapat memutuskan bagian 8 (biaya) dan 11.
Repositori ini publik: simpan perjanjian yang ditandatangani di tempat lain dan tulis hanya
rujukannya di adendum.
