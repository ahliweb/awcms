🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](ai-value-evidence-2026-12-26.md)

<!-- i18n-source-hash: sha256:11fcb391759e63094bd206a8919117f80f7b89b1266e98ba6d81ce534cc4687b -->

# Bukti nilai AI: biaya dan mutu satu slice modul yang diterima

## Metadata

- Versi: v0.2.0
- Terakhir diperbarui: 2026-12-27
- Changeset: ditulis ulang dengan sumber berbahasa Inggris dan cermin berbahasa Indonesia; setiap sumber diberi status dan angkanya; arahnya tidak berubah (dokumen saja; tidak perlu changeset).
- Status: usulan riset. Bukan ADR, bukan keputusan gerbang 9 atau gerbang 15. Pilot yang diuraikan di sini BELUM DIJALANKAN.
- Pelacak: [#2349](https://github.com/ahliweb/awcms/issues/2349). Terkait: [#1716](https://github.com/ahliweb/awcms/issues/1716), [#1528](https://github.com/ahliweb/awcms/issues/1528), [ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md).
- Baseline baca: `main` pada `7ea6d2dd` (2026-12-26). Ini pembacaan dokumen, bukan audit kode atau CI.
- Otoritas: ADR repo ini dan standar lintas-portofolio internal didahulukan.

Kosakata status: `verified` (dibaca di sumber primer pada 2026-12-27), `reported` (tidak dibuka langsung), `proposed` (saran dokumen ini), `deferred` (di luar cakupan).

## Tujuan

Menyebut biaya nyata sebuah perubahan modul yang dibantu AI, dan apakah hasilnya cukup baik untuk diterima. Satuannya satu **slice yang diterima**: perubahan kecil pada modul yang sudah ada, yang lolos semua check wajib dan tinjauan.

Dokumen ini menambahkan kartu biaya dan bukti ke [riset loop agentic engineering](agentic-engineering-loop-2026-12-02.id.md). Riset itu tidak diulang, dan tidak ada aturan yang berubah.

## Isi sumbernya

- `verified`: Peng dkk. (2023). Dalam eksperimen terkontrol, pengembang yang memakai GitHub Copilot menyelesaikan satu tugas, server HTTP dengan JavaScript, 55,8% lebih cepat daripada kelompok kontrol.
- `verified`: Becker dkk., METR (2025). Pada 16 pengembang berpengalaman dan 246 tugas di proyek sumber terbuka yang matang, membolehkan alat AI membuat tugas 19% lebih lama.
- `verified`: pembaruan METR (24 Februari 2026). Eksperimen berikutnya memberi perkiraan 18% lebih cepat untuk peserta lama (selang kepercayaan dari 38% lebih cepat sampai 9% lebih lambat) dan 4% untuk peserta baru (15% lebih cepat sampai 9% lebih lambat). Penulisnya menyebut buktinya sangat lemah, karena pengembang yang tidak mau bekerja tanpa AI tidak ikut.
- `verified`: DORA (2025) menggambarkan AI terutama sebagai penguat kekuatan dan kelemahan yang sudah dimiliki organisasi.
- `verified`: ringkasan ILO tentang ASEAN (Juli 2026). Sekitar 22,9% pekerjaan berada di jenis pekerjaan yang berpotensi terpapar AI generatif, dan 3,3% di jenis yang paling terpapar. Sejauh ini tidak ditemukan bukti hilangnya pekerjaan dalam skala besar. Paparan mengukur apa yang mungkin secara teknis, bukan pekerjaan yang hilang.

Studi-studi itu memakai orang, tugas, dan alat yang berbeda, jadi angkanya tidak bisa dibandingkan atau digabungkan. Karena itu dokumen ini tidak menetapkan target kecepatan, penghematan, atau jumlah pegawai.

## Calon slice (`proposed`, belum dijalankan)

Satu perubahan sempit pada modul yang sudah punya kontrak, misalnya pembuatan data yang idempoten, dengan data sintetis saja:

1. Dua tenant, A dan B, satu pelaku yang diizinkan dan satu yang ditolak. Membaca, mengubah, dan menghapus lintas tenant, tenant palsu, cakupan terlarang, dan permintaan tanpa autentikasi harus ditolak semua, dengan `FORCE ROW LEVEL SECURITY` dan peran yang bukan superuser.
2. Mutasi yang sama dikirim lagi, dan kunci idempotensi yang sama dengan isi berbeda, termasuk dua permintaan bersamaan.
3. OpenAPI dan AsyncAPI tidak berubah atau diperluas tanpa perubahan yang merusak; migrasi diterapkan ke PostgreSQL sekali pakai yang kosong dan yang sudah berisi.
4. Tinjauan keamanan, uji, penyimpangan kontrak, dan kepemilikan migrasi.

Modul baru hanya diusulkan bila slice itu menunjukkan celah yang generik. Kebutuhan satu konsumen tetap di repo konsumen itu.

## Kartu bukti (`proposed`, bukan gerbang baru)

| Kolom            | Isi                                                                             |
| ---------------- | ------------------------------------------------------------------------------- |
| Run              | ID run, kelas tugas, SHA awal dan akhir, versi fixture dan kontrak              |
| Alat             | Penyedia, model, versi, dan effort, bila diketahui                              |
| Isolasi tenant   | Tenant A diizinkan, tenant B ditolak, pelaku tanpa izin ditolak                 |
| Permintaan ulang | Kunci dan isi sama, kunci sama dengan isi lain, dua sekaligus                   |
| Kontrak          | Regresi API dan event                                                           |
| Migrasi          | Basis data kosong dan yang sudah berisi                                         |
| Orang            | Waktu aktif untuk rencana, tinjauan, dan perbaikan, terpisah dari waktu berlalu |
| Biaya            | Perkiraan setara-API dan jumlah tertagih, tidak pernah dijumlahkan              |
| Keputusan        | Diterima atau ditolak, oleh siapa, dengan tautan ke buktinya                    |

Aturan mengisinya:

- Setiap hasil berstatus `PASS`, `FAIL`, `SKIPPED`, atau `NOT RUN`. Nilai yang tidak diketahui ditulis tidak diketahui, bukan nol atau lulus.
- Isolasi tenant, otorisasi, kontrak, dan check wajib adalah batas keras. Satu kegagalan menolak slice itu; kecepatan atau biaya tidak bisa menggantinya.
- Tanpa prompt mentah, rahasia, data pribadi, isi milik pelanggan, atau penilaian atas orang tertentu.

## Biaya per slice yang diterima

Biaya per slice yang diterima = biaya **semua** percobaan, termasuk yang gagal, pengulangan, dan tinjauan, dibagi jumlah slice yang diterima.

- Hitung hanya bila sedikitnya satu slice diterima dan biaya setiap percobaan diketahui.
- Laporkan perkiraan setara-API dan jumlah tertagih sebagai dua angka. Bila mata uangnya dikonversi, sebut kurs dan tanggalnya.
- Sebut lamanya sebagai waktu siklus tugas. Istilah lead time deployment hanya untuk deployment nyata.

## Sebelum pilot boleh dimulai

Pemilik memutuskan sampel, anggaran, batas waktu, kriteria penerimaan, dan jumlah percobaan paling banyak. Baseline dan kandidat memakai tugas dengan kerumitan, kriteria penerimaan, dan fixture yang sama. Peninjau sebaiknya tidak tahu cara mana yang menghasilkan sebuah slice. Bias seleksi dan efek belajar antar-run ditulis bersama hasilnya.

Pilot berhenti bila ada insiden atau risiko keamanan tinggi. Pilot tidak pernah memakai produksi. Bila pilot [#2251](https://github.com/ahliweb/awcms/issues/2251) berjalan lebih dulu, kartu ini diisi di sana, bukan lewat eksperimen kedua.

`deferred`: pemasangan alat, perubahan runtime, gerbang baru, perutean model, dan perubahan kebijakan apa pun.

## Referensi

Dibuka pada 2026-12-27 kecuali disebut lain.

1. Peng dkk. (2023): https://arxiv.org/abs/2302.06590 (abstrak)
2. Becker dkk., METR (2025): https://arxiv.org/abs/2507.09089 (abstrak)
3. Pembaruan METR (2026): https://metr.org/blog/2026-02-24-uplift-update/
4. DORA (2025): https://dora.dev/research/2025/dora-report/ (halaman ringkasan)
5. Ringkasan ILO tentang ASEAN (2026): https://www.ilo.org/sites/default/files/2026-07/ILO%20Brief%20ASEAN%20AI%20v11%20clean.pdf (poin utama)
6. Indeks global ILO (2025): https://www.ilo.org/publications/generative-ai-and-jobs-refined-global-index-occupational-exposure (`reported`; hanya judul halamannya yang diperiksa)
7. NIST SSDF: https://csrc.nist.gov/projects/ssdf (`reported`; hanya judul halamannya yang diperiksa)
8. ISO/IEC 42001:2023: https://www.iso.org/standard/42001 (`reported`; situsnya menolak permintaan otomatis)
9. Indonesia, UU 27/2022: https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022 (`reported`; hanya judul halamannya yang diperiksa)

Referensi 7 sampai 9 adalah konteks untuk kontrol dan data pribadi, bukan klaim kepatuhan.

## Rollback

Kembalikan dokumen ini. Tidak ada yang bergantung padanya saat runtime.

## Changelog

- v0.2.0 (2026-12-27): sumber berbahasa Inggris dan cermin Indonesia, status dan angka untuk setiap sumber, satu tabel untuk kartu bukti, entri indeks.
- v0.1.0 (2026-12-26): draf pertama.
