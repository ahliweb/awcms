🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0194-the-lead-funnel-reporting-projection-is-an-aggregate-table-of-crm-leads-with-a-code-constant-definition-version-rebuilt-from-the-transitions-and-confined-by-pipeline-scope.md)

<!-- i18n-source-hash: sha256:0b3061a255333d66871591b340e4fe87c4855b26a77c9e05d5f3ea227f8ff67f -->

# ADR-0194 — Proyeksi pelaporan funnel lead adalah tabel agregat milik `crm_leads` dengan versi definisi berupa konstanta di kode, dibangun ulang dari transisi, dan dibatasi oleh cakupan pipeline

- **Status:** Diterima (2026-12-17)
- **Tanggal:** 2026-12-16
- **Pengambil keputusan:** ahliweb (pemilik). Keempat keputusan di bawah diambil pemilik pada 2026-12-16 lewat dialog pilihan baku (kedua opsi yang direkomendasikan) dan dicatat di Issue #1681. ADR ini adalah "ADR singkat lebih dulu" yang diminta pemilik; pemilik menerimanya pada 2026-12-17 lewat dialog pilihan baku, setelah implementasinya mendarat di PR #2149 sesuai uraian di sini (dicatat di Issue #1681).
- **Dibangun di atas:** [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.md) (bagian 4 "Metrik dapat dibuktikan", L10, uji T-R1), [ADR-0181](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.md) (bagian 5, daftar; bagian 8 menyerahkan "bucket pelaporan" ke keputusan berikutnya, yaitu ini), [ADR-0189](0189-leads-past-their-retention-window-are-anonymised-autonomously-by-a-definer-function-floored-in-the-database-and-a-converted-lead-only-loses-its-free-text.md) (pola fungsi definer).
- **Terkait:** Isu [#1681](https://github.com/ahliweb/awcms/issues/1681), Isu #1166.

## Konteks

ADR-0153 mewajibkan hitungan funnel dihitung dari event transisi yang tak dapat diubah dengan **versi definisi** terlampir, dapat direproduksi dengan kueri, di-bucket menurut zona waktu IANA cakupan bisnis, dan dikonsumsi hilir (awcms-one #464) tanpa dihitung ulang secara berbeda. Isu #1681 membangun proyeksi itu.

Apa yang bisa dan tidak bisa dilakukan engine proyeksi `reporting` yang ada (diverifikasi di `src/modules/reporting` dan `ProjectionDescriptor`):

- Ia menyimpan SATU penghitung non-negatif per `(tenant, proyeksi, kunci metrik)`, dan kunci metriknya tetap di deskriptor. Tidak ada dimensi: tidak ada pipeline, revisi pipeline, bucket hari, ataupun cakupan bisnis.
- Jadi ia tidak dapat menyatakan "per revisi pipeline per hari zona bisnis", dan angka apa pun yang dihasilkannya adalah total seluruh tenant yang tidak boleh dibaca pemanggil yang dibatasi ADR-0181.
- Memperluas engine dengan dimensi adalah perubahan lapisan fondasi yang bergantung pada modul lain, jauh di luar isu ini.

Dua fakta lain membentuk rancangan:

1. `awcms_crm_lead_transitions` bersifat append-only (koreksi adalah baris baru), membawa `occurred_at` dan `recorded_at`, dan tidak memuat data pribadi sendiri setelah `reason` teks bebas dihapus, sehingga hitungan atasnya bertahan tanpa berubah saat penghapusan (ADR-0153 bagian 7).
2. Role worker sengaja tidak punya hak istimewa pada tabel lead (ADR-0187 O2, ADR-0189); apa pun yang dikerjakannya harus lewat fungsi definer yang sempit.

## Keputusan

1. **Tabel agregat berdimensi milik `crm_leads`**, bukan deskriptor `reporting`. `awcms_crm_lead_funnel_daily` menyimpan satu hitungan per `(tenant, pipeline, revisi pipeline, hari zona bisnis, jenis transisi, kategori tujuan, versi definisi)`, ditambah satu baris state per tenant. Engine `reporting` tidak diubah. Kedua tabel memakai row level security `FORCE`, terisolasi per tenant, dan role request hanya boleh membacanya.
2. **Metrik v1.** Jumlah transisi per kategori tujuan (funnel), per `kind` (`created` adalah lead yang lahir, `converted` adalah konversi, dan seterusnya), per hari per revisi pipeline. Tidak lebih; tidak ada lead, orang, alasan, aktor, sumber, atau atribusi yang disalin. **Bucket hari libur pada T-R1 ditunda**: belum ada sumber kalender hari libur, dan menciptakannya di sini adalah keputusan produk. Ia ada di daftar Deferred README.
3. **Hari adalah tanggal `occurred_at` dalam zona IANA pipeline transisi itu** (`awcms_crm_pipelines.time_zone`, tidak pernah diubah setelah dibuat). Nama zona yang tidak dikenal PostgreSQL di-bucket dalam UTC alih-alih menggagalkan refresh. `from` dan `to` pada permintaan adalah hari kalender yang dibandingkan dengan tanggal tersimpan, tidak pernah dikonversi, sehingga laporan terbaca sama di zona mana pun pemirsanya berada.
4. **Versi definisi.** Bilangan bulat berupa konstanta di kode (`CRM_LEAD_FUNNEL_DEFINITION_VERSION`), dicap pada setiap baris dan dikembalikan pada setiap respons di samping `asOf`. **Menaikkannya berarti bangun ulang penuh di bawah versi baru:** refresh melihat bahwa baris state tenant membawa versi lain, menghapus SEMUA baris tenant (versi lama termasuk, dalam transaksi yang sama) dan menghitung ulang dari transisi. Tidak ada baris versi lama yang bertahan setelah bangun ulang dan tidak ada yang pernah disajikan: pembacaan menyaring versi saat ini. Mengubah arti sebuah angka tanpa menaikkan konstanta adalah cacat. Arti angka versi 1: satu hitungan per baris transisi, baris koreksi termasuk, di-bucket seperti keputusan 3.
5. **Dapat dibangun ulang, dan bangun ulang adalah kebenarannya.** Fungsi refresh menghitung ulang sebuah bucket dari tabel transisi dan MENIMPANYA (tidak pernah menambah delta), sehingga pass yang berulang atau tumpang tindih tidak dapat menghitung ganda. Pass inkremental menghitung ulang bucket tempat transisi yang tercatat setelah watermark (dikurangi tumpang tindih satu jam untuk transaksi yang commit terlambat) berada; run pertama, versi yang berubah, atau `--rebuild` menghitung ulang tenant. Sebuah uji membuktikan angka inkremental, bangun ulang paksa, dan hitung ulang independen dengan SQL biasa sama, dan proyeksi yang dimanipulasi diperbaiki oleh bangun ulang.
6. **Satu penulis, batas yang di-pin.** Hanya `awcms_crm_lead_funnel_refresh` (SECURITY DEFINER, dimiliki role NOLOGIN tanpa anggota dan NOBYPASSRLS `awcms_crm_lead_funnel_builder`) yang menulis proyeksi. `awcms_worker` memegang EXECUTE padanya dan tidak ada hak istimewa pada ketiga tabel; fungsi menolak tenant selain milik transaksi. Role pemilik membaca tujuh kolom transisi (tanpa id lead, alasan, atau aktor) dan tiga kolom pipeline, serta punya hak per kolom pada kedua tabel proyeksi ditambah DELETE tingkat tabel pada tabel harian (bangun ulang menghapus baris tenant). `security:readiness` mem-pin badan fungsi, pemilik, dan daftar EXECUTE, menahan role pada hak itu persis, dan memeriksa worker tidak punya apa pun; sebuah uji membuat pin merah saat hak ditambahkan.
7. **Refresh lewat job terjadwal, bukan job proyeksi `reporting`.** `crm-leads:funnel:refresh` berjalan tiap 15 menit untuk setiap tenant AKTIF (tenant yang ditangguhkan tidak punya pembaca; ia menyusul pada pass pertama setelah diaktifkan lagi, karena watermark-nya lama dan tumpang tindih hanya membaca ulang yang terlewat, atau bangun ulang bila versi berubah). Ia mengikuti pola job (deskriptor dengan jadwal, crontab hasil generate, allowlist env, registry work-class, runner bersama dengan advisory lock, timeout, dan telemetri). `--dry-run` menjalankan refresh yang sama lalu membatalkannya (rollback), sehingga angkanya persis yang akan ditulis run nyata.
8. **Endpoint baca dan pembatasan (ADR-0181).** `GET /api/v1/crm-leads/reports/funnel`, dijaga izin baru `crm_leads.reports.read` (di-seed `sql/953`, ditegakkan route, cakupan tenant sehingga owner tenant baru menerimanya). Proyeksi bersifat per pipeline, sehingga perilaku aman tersedia dan dipilih:
   - **Pemanggil tenant-wide** (tidak terkurung DAN memegang kunci lewat grant tenant-wide) dijawab dari setiap pipeline tenant, pipeline tenant-wide termasuk.
   - **Pemanggil terkurung** dijawab HANYA dari pipeline yang cakupannya ia liput, ditentukan oleh helper yang sama dengan daftar lead (`coveredPipelineIds`, `exact` dan `descendant`, pemotongan hanya menyembunyikan baris). Tidak pernah angka cakupan lain, tidak pernah pipeline tenant-wide, tidak pernah total tenant-wide, dan total yang diterimanya hanya jumlah atas pipeline yang diliputnya.
   - Pemanggil terkurung yang **tidak meliput apa pun**, atau **menyebut pipeline yang tidak diliputnya, pipeline tenant-wide, atau yang tidak ada**, mendapat `404` seragam route lead (badan dan header sama), sehingga ia tidak dapat membedakan "tidak ada milik Anda" dari "pipeline tidak ada" dan tidak mengetahui hitungan apa pun. Pemanggil tenant-wide yang menyebut pipeline yang tidak ada mendapat `200` kosong.
   - Sebuah gerbang (`crm-leads:scope:check`) mewajibkan route menyebut `scopedFunnelReport` dan melarang handler memanggil pembacaan mentah.
9. **Terbatas.** Jendela paling lebar 92 hari (kedua ujung inklusif; bawaan 30 hari berakhir besok dalam UTC agar hari berjalan pada zona yang mendahului UTC ikut); respons memuat paling banyak 5000 sel dan menyatakan `truncated` bila lebih banyak ada (total tetap tepat); pembacaan menjalankan tepat tiga pernyataan berapa pun isi tenant, dan refresh inkremental membaca bucket baris baru lewat indeks (`awcms_crm_lead_transitions_recorded_idx` dan `awcms_crm_lead_transitions_bucket_idx`, ditambahkan `sql/953`), bukan membaca tabel. Keduanya diukur uji integrasi.

## Opsi yang ditolak

- **`ProjectionDescriptor` `reporting`.** Memberi freshness dan endpoint rebuild gratis, tetapi penghitungnya tanpa dimensi: ia hanya dapat menghasilkan angka seluruh tenant, sepanjang waktu, tanpa dimensi, yang tidak dapat membawa revisi, hari, atau cakupan, dan akan memberi pemanggil terkurung total tenant-wide.
- **Memperluas engine reporting dengan kolom dimensi.** Dapat dipakai ulang, tetapi perubahan fondasi (ADR baru, kenaikan kontrak modul, perubahan engine dan registry) jauh lebih besar dari isu ini.
- **Menghitung funnel langsung pada setiap permintaan.** Membaca seluruh riwayat transisi per permintaan; biaya tumbuh bersama tenant.
- **Bucket hari libur sekarang.** Tidak ada sumber kalender; ditunda.
- **Memberi `awcms_worker` akses baca ke transisi dan menulis dari TypeScript.** Worker sengaja tidak punya hak pada tabel lead (ADR-0187 O2).

## Konsekuensi

- Positif: setiap angka menyebut versi definisinya; proyeksi dapat dibangun ulang dari tabel transisi dan sebuah uji membuktikan kesamaannya; pemanggil terkurung tidak mengetahui apa pun di luar cakupannya; hak worker tidak bertambah; engine reporting tidak tersentuh.
- Biaya: dua tabel kecil, dua indeks pada tabel transisi, satu fungsi definer, satu job; angka pelaporan di sini tidak terlihat oleh endpoint freshness dan rebuild `reporting` yang generik (ia punya `asOf`, `--rebuild`, dan telemetri job sendiri).
- Negatif: proyeksi per modul adalah pola yang tidak dicakup engine `reporting`; bila modul kedua butuh agregat berdimensi, memperluas engine layak mendapat ADR sendiri.

## Risiko dan butir terbuka

- **Transaksi yang terbuka lebih dari satu jam** yang barisnya tercatat sebelum tumpang tindih dapat terlewat oleh pass inkremental; `--rebuild` berikutnya atau perubahan versi memperbaikinya. Tumpang tindih adalah konstanta di fungsi.
- **Jumlah kecil dapat menunjuk satu orang.** Tidak ada penekanan jumlah minimum: bucket harian bernilai 1 untuk satu pipeline, revisi, kind, dan kategori terlihat oleh siapa pun yang memegang `crm_leads.reports.read`, dan bila digabung dengan pengetahuan siapa yang bertindak hari itu dapat mengidentifikasinya. Ini risiko orang dalam yang diterima bersama desain per hari dan per revisi; penekanan berarti perubahan versi definisi.
- **Run pertama tenant besar** adalah satu pass agregat atas transisinya (diindeks per tenant; tidak ada baris yang dikembalikan ke aplikasi).
- **Kegagalan sisa `security:readiness` di lingkungan kosong** (rahasia, MFA, role app) bersifat lingkungan dan tidak terkait.
- Zona tenant tidak dapat mengubah bucket setelahnya karena zona pipeline tidak pernah diubah; bila itu berubah kelak, bangun ulang diperlukan dan ADR ini harus diubah.
