🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)

<!-- i18n-source-hash: sha256:c126ff213b174e40aa2b16eaca6766a2a060d3cd997ef427bbf90ac2304ec1a0 -->

# ADR-0197 — Angka kebijakan untuk gerbang, insiden, dan pemulihan, diusulkan dari data repo dan disetujui pemilik

- **Status:** Diterima. **Disetujui 2026-12-21**, setiap baris seperti usulan (lihat §Persetujuan). RTO **sementara** sampai drill restore produksi pertama mengukurnya.
- **Tanggal:** 2026-12-21
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 2026-12-21 lewat dialog pilihan baku, per kelompok baris.
- **Diamandemen:** 2026-12-27 oleh [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.id.md), lihat amandemen di akhir.
- **Terkait:** [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.id.md) (Area Approval Tinggi, sudah ditutup; tidak dibuka lagi di sini), [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) §6 (angka yang "tetap belum ditetapkan pemilik"), [ADR-0083](0083-this-template-deploys-to-one-environment.id.md) (satu environment, tanpa staging), [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.id.md) (tabel celah, §9, §15), [`restore-drill.md`](../awcms/restore-drill.id.md), [`release-process.md`](../awcms/release-process.id.md), [`production-preflight-runbook.md`](../awcms/production-preflight-runbook.id.md), [`observability-metrics.md`](../awcms/observability-metrics.id.md), [`incident-postmortem.md`](../awcms/incident-postmortem.id.md), [`templates/gate-record.md`](../awcms/templates/gate-record.id.md), [`SECURITY.md`](../../SECURITY.md).

**Hanya dokumen dan tata kelola.** ADR ini tidak menambah kode, migrasi, rute, dependensi, atau check. Ia mencatat angka, dan pull request yang sama menuliskannya ke alur, templat, dan runbook yang tercantum di bawah tiap angka. **Angka berlaku sejak pull request ini di-merge; level ASVS, tenggat hukum apa pun, dan RTO sebagai nilai terukur tetap terbuka.**

## Konteks

ADR-0195 §6 sengaja membiarkan beberapa angka tidak ditetapkan dan menulis "belum ditetapkan pemilik" di tempat yang membutuhkannya, karena mengarang angka lebih buruk daripada celah yang terlihat. Pemilik kini meminta usulan yang disusun dari apa yang benar-benar dapat ditunjukkan repo, sehingga keputusannya adalah ya atau tidak yang terinformasi, bukan kekosongan.

Tiap angka diberi label cara mengetahuinya:

- **Terukur di repo:** berkas, jadwal, atau hasil yang ada. Kutipannya adalah berkas, dan sebuah angka hanya sebaik proses yang menghasilkannya.
- **Usulan:** nilai yang dipilih di sini. Bila repo tidak punya data, entrinya menulis **"tidak ada data di repo; usulan berdasar praktik umum, pemilik harus mengonfirmasi"**. Nilai semacam itu adalah titik awal untuk diterima, diubah, atau ditolak.
- **Butuh penasihat hukum:** tenggat atau retensi yang bisa ditetapkan undang-undang. ADR ini tidak menyebut pasal maupun angka untuk itu.

Fakta yang mendasari usulan, semuanya ditemukan di `main` pada 2026-12-21:

- Cadangan berjalan harian pukul 02:00 dan disalin off-site pukul 02:15 (`deploy/cron/awcms.crontab` baris 216 dan 221); latihan restore berjalan mingguan hari Minggu pukul 03:00 (baris 229). Retensi dump bawaan **14 hari** (`BACKUP_RETENTION_DAYS`, `deploy/backup/backup-postgres.sh` baris 73 dan 100). WAL tidak diarsipkan (`restore-drill.md` §3).
- Satu-satunya waktu restore yang terukur adalah **LOKAL dan sintetis**: 7,0 sampai 8,2 detik untuk 278 tabel dan 3 sampai 12 ribu baris, didominasi skema (`restore-drill.md` §4, run 23 Nov 2026). **Tidak ada hasil drill produksi** di repo (§4 dan §7 berkas itu menyatakannya), dan tidak ada catatan latihan rollback.
- Gerbang dependensi memblokir advisory `high` dan `critical` dan buku pengecualiannya kosong (`scripts/dependency-audit-check.ts` baris 84, `scripts/dependency-audit-exceptions.ts` baris 59). Gerbang SAST gagal pada `ERROR` baru di luar baseline yang hanya boleh menyusut (`SECURITY.md` §Baseline Security Controls, `tools/ci/sast/baseline.json`). Gitleaks berjalan pada rentang commit tiap perubahan (`.github/workflows/keamanan.yml`).
- `SECURITY.md` §Target Response Times sudah menjanjikan untuk laporan: konfirmasi 3 hari kerja, penilaian awal 7 hari kerja, rencana perbaikan atau mitigasi dalam **30 hari untuk high atau critical**, pengungkapan setelah perbaikan atau 90 hari.
- SLO awal: ketersediaan 99,9% pada 28 hari bergulir, p95 di bawah 500 ms pada rute interaktif (`observability-metrics.md` §Initial SLI/SLOs), tegas disebut "target awal, bukan komitmen kontraktual".
- Tinjauan pasca-rilis ditulis **dalam satu minggu kerja** setelah deploy (`post-release-reviews.md`, `release-process.md` §After a release).
- Kadensi rilis dari `git tag`: 33 tag antara 2026-07 dan 2026-11, bergelombang (tiga tag pada 2026-10-20) dan dengan jeda; yang terbaru, v10.12.0, bertanggal 2026-11-19, 32 hari sebelum ADR ini, dengan 593 commit di `main` sesudahnya.
- Berita acara gerbang berupa komentar issue GitHub yang terikat SHA artefak (`CONTRIBUTING.md` §Issue gerbang dan jalur darurat); bukti per-apply disimpan bersama apply-nya (`production-preflight-runbook.md` §Evidence retention).

## Keputusan

**Pemilik menyetujui nilai berikut seperti usulan.** Angka dikelompokkan seperti daftar pemilik, ditambah catatan bahwa level ASVS target, yang juga belum ditetapkan di ADR-0195 §6, **tidak** diusulkan di sini karena butuh penilaian risiko yang tidak didukung data repo (§7).

### Ringkasan

| #   | Angka                                    | Nilai usulan                                                                  | Diketahui dari      |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------- | ------------------- |
| a1  | Yang memblokir rilis                     | temuan Critical atau High tanpa penerima risiko bernama dan tenggat           | terukur dan usulan  |
| a2  | Tenggat remediasi                        | Critical 7 hari, High 30 hari, Medium 90 hari, Low upaya terbaik              | sebagian terukur    |
| a3  | Masa berlaku maksimum penerimaan risiko  | 90 hari, lalu diputuskan ulang atau diperbaiki                                | usulan              |
| b1  | RPO                                      | 24 jam (cadangan harian), 48 jam batas keras bila satu malam gagal            | terukur dan usulan  |
| b2  | RTO                                      | 4 jam, produksi                                                               | tidak ada data repo |
| c1  | Usia maksimum hasil restore              | 14 hari                                                                       | terukur dan usulan  |
| c2  | Usia maksimum catatan latihan rollback   | SHA yang sama dengan rilis (sudah wajib) dan paling lama 30 hari sebelum G15  | usulan              |
| d1  | Tinjauan manusia setelah-fakta, darurat  | 2 hari kerja setelah merge                                                    | tidak ada data repo |
| d2  | Tenggat postmortem                       | 5 hari kerja (SEV-1) atau 10 hari kerja (SEV-2) setelah insiden berakhir      | sebagian terukur    |
| e   | Retensi berita acara gerbang dan latihan | paling sedikit 24 bulan sejak rilis; issue tidak dihapus                      | tidak ada data repo |
| f   | "Sesi yang sama" untuk `self-review`     | satu percakapan agent beserta sub-agent-nya, dan percakapan lain untuk setuju | usulan              |

### a. Ambang pemindaian

**a1. Yang memblokir.** Temuan Critical atau High dari audit dependensi, gerbang SAST, atau pemindaian rahasia **tanpa penerima risiko bernama dan tenggat** memblokir gerbang 15 (dan, di pull request, check yang sudah memblokir). Temuan rahasia tidak pernah diterima: rahasia dirotasi, baru temuannya ditutup.

- **Dasar (terukur):** gerbang dependensi sudah memblokir `high`/`critical` (`scripts/dependency-audit-check.ts:84`); gerbang SAST sudah gagal pada `ERROR` baru (`SECURITY.md`); buku pengecualian kosong (`scripts/dependency-audit-exceptions.ts:59`), sehingga aturan ini menuliskan perilaku hari ini dan menambah penerima bernama, yang templat berita acara gerbang sudah punya tabelnya. Menganggap rahasia bocor tidak dapat diterima adalah **usulan**.
- **Terlalu ketat:** temuan Medium pada dependensi transitif ikut terseret; usulan menghindarinya dengan tidak memasukkan Medium ke blokir. **Terlalu longgar:** temuan High bisa dirilis dengan nama dan tanggal tetapi tanpa perbaikan.

**a2. Tenggat remediasi per tingkat.** Critical **7 hari**, High **30 hari**, Medium **90 hari**, Low upaya terbaik, dihitung dari hari temuan pertama terlihat di `main` atau kandidat rilis.

- **Dasar:** High 30 hari **terukur**: itu "rencana perbaikan atau mitigasi dalam 30 hari untuk high atau critical" di `SECURITY.md`, di sini diterapkan pada perbaikannya, bukan hanya rencananya. Critical 7 hari, Medium 90 hari: **tidak ada data di repo; usulan berdasar praktik umum, pemilik harus mengonfirmasi.**
- **Terlalu ketat:** Critical 7 hari dengan upstream yang belum menambal memaksa penerimaan risiko (a3) tiap kali. **Terlalu longgar:** jendela Critical yang panjang membiarkan eksploit yang diketahui terbuka.

**a3. Masa berlaku maksimum penerimaan risiko.** **90 hari**, setelah itu penerimaan diputuskan ulang atau temuan diperbaiki. Penerimaan menyebut akun manusia, bukan agent.

- **Dasar:** buku pengecualian mewajibkan pemilik dan `reviewDate` per entri tetapi tidak menetapkan interval (kepala `scripts/dependency-audit-exceptions.ts`). 90 hari adalah **usulan** tanpa data repo.
- **Terlalu ketat:** keputusan ulang tiap kuartal pada butir stabil menambah beban. **Terlalu longgar:** penerimaan "sementara" menjadi permanen tanpa sengaja, yang diperingatkan kepala buku itu.

**Diterapkan di:** `docs/awcms/alur-pengembangan.md` (§15 kelompok bukti A, tabel celah), `docs/awcms/release-process.md` (§Before a release: gate-15 evidence), `docs/awcms/templates/gate-record.md` (temuan yang diterima dengan sadar), `SECURITY.md` hanya bila pemilik ingin 30 hari berlaku untuk perbaikan dan bukan rencana, ditambah cermin Indonesia.

### b. RPO dan RTO produk

**b1. RPO: 24 jam.** Data yang hilang pada kasus normal terburuk adalah waktu sejak cadangan harian terakhir yang baik. Kasus terburuk sebenarnya **48 jam** bila cadangan satu malam atau salinan off-site-nya gagal dan tidak diketahui sebelum malam berikutnya; targetnya 24, kondisi alarmnya adalah malam yang terlewat.

- **Dasar (terukur):** cadangan harian 02:00 dan off-site 02:15 (`deploy/cron/awcms.crontab:216,221`); tidak ada arsip WAL (`restore-drill.md` §3: "which this deployment does not run"). `restore-drill.md` sudah menyatakan RPO "mengikuti jadwal yang dijalankan operator". Target 24 jam karena itu adalah apa yang sudah diberikan jadwal, ditulis sebagai janji.
- **Terlalu ketat** (misalnya 1 jam): tidak tercapai tanpa arsip WAL dan prosedur PITR yang tidak dimiliki repo; mengadopsinya membuat gerbang gagal permanen. **Terlalu longgar:** sehari transaksi hilang adalah angka besar untuk sistem yang menangani reservasi dan, di aplikasi turunan, buku besar.

**b2. RTO: 4 jam,** dari keputusan memulihkan sampai aplikasi melayani lalu lintas lagi dengan langkah pasca-restore `deploy/backup/README.md` selesai.

- **Dasar: tidak ada data di repo untuk produksi; usulan berdasar praktik umum, pemilik harus mengonfirmasi.** Satu-satunya pengukuran adalah LOKAL (7 sampai 8 detik untuk restore data, `restore-drill.md` §4) dan tegas bukan angka produksi; ia menunjukkan langkah restore kecil dibanding langkah manusia dan infrastruktur (memutuskan, menyediakan, mendekripsi, mengarahkan ulang, memverifikasi). 4 jam adalah untuk langkah-langkah itu, bukan untuk `pg_restore`.
- **Terlalu ketat:** RTO 15 menit butuh standby yang tidak ada. **Terlalu longgar:** sehari henti untuk sistem dengan SLO ketersediaan 99,9% (sekitar 40 menit anggaran galat per 28 hari) membuat SLO tak bermakna setelah satu insiden.
- **Drill produksi nyata (`restore-drill.md` §5) adalah yang mengubah b2 dari usulan menjadi angka terukur;** sebelum dijalankan, b2 tetap tak terukur apa pun nilai yang dipilih.

**Diterapkan di:** `docs/awcms/restore-drill.md` (baris tabel §3, §7), `docs/awcms/alur-pengembangan.md` (§15 kelompok bukti C, jendela §17, tabel celah), `docs/awcms/production-preflight-runbook.md`, `docs/awcms/templates/gate-record.md`, `deploy/backup/README.md` hanya redaksi, ditambah cermin. **Tidak diubah:** jadwal cron; RPO lain butuh ADR dan perubahan rekayasa sendiri.

### c. Usia maksimum catatan latihan

**c1. Hasil restore: 14 hari.** Hasil latihan restore yang dilampirkan ke gerbang 15 paling lama berusia 14 hari pada hari gerbang diputuskan.

- **Dasar (terukur):** drill tanpa pengawasan berjalan mingguan (`deploy/cron/awcms.crontab:229`); 14 hari adalah dua run terlewat, titik ketika kesenyapannya sendiri adalah temuan. Angka 14 itu sendiri **usulan**.
- **Terlalu ketat** (7 hari): satu Minggu terlewat memblokir rilis. **Terlalu longgar** (90 hari): restore yang hijau berbulan lalu sebelum perubahan skema tidak menyatakan apa pun tentang skema sekarang (drill menunjukkan biaya restore didominasi skema).

**c2. Catatan latihan rollback:** catatan harus sudah pada **versi atau SHA yang sama dengan rilis** (`production-preflight-runbook.md` §Rollback drill record), dan tambahan **paling lama 30 hari** pada gerbang 15. Syarat kedua jarang mengikat karena aturan SHA yang sama sudah memaksa latihan baru tiap rilis.

- **Dasar:** aturan SHA yang sama **terukur** (sudah ada). 30 hari berasal dari kadensi: tag terbaru berusia 32 hari (v10.12.0, 2026-11-19), sehingga setelah sebulan sepi batas itu memaksa latihan baru alih-alih memakai ulang yang lama; angka 30 adalah **usulan** dan bias sengaja ke arah berlatih ulang.
- **Terlalu ketat:** praktis tidak ada. **Terlalu longgar:** catatan lama pada SHA tak berubah mengabaikan lingkungan yang berubah.

**Diterapkan di:** `docs/awcms/alur-pengembangan.md` (§15 kelompok B dan C, tabel celah), `docs/awcms/restore-drill.md` (tabel §3), `docs/awcms/production-preflight-runbook.md` (§Rollback drill record), `docs/awcms/templates/gate-record.md`, cermin.

### d. Tenggat jalur darurat

**d1. Tinjauan manusia setelah-fakta: 2 hari kerja** setelah merge darurat, dicatat di issue insiden (siapa, kapan, hasil). Pemilik tunggal menandainya `self-review`.

- **Dasar: tidak ada data di repo; usulan berdasar praktik umum, pemilik harus mengonfirmasi.** Angka repo terdekat adalah satu minggu kerja tinjauan pasca-rilis, yang terlalu lambat untuk diff yang masuk tanpa tinjauan normalnya.
- **Terlalu ketat:** pemilik tunggal yang cuti melewatkannya, lalu pengecualian menjadi aturan. **Terlalu longgar:** diff darurat tanpa tinjauan hidup di `main` sepanjang rilis berikutnya.

**d2. Tenggat postmortem:** **5 hari kerja** setelah insiden selesai untuk SEV-1, **10 hari kerja** untuk SEV-2; SEV-3 opsional dan tanpa tenggat (memang begitu di `incident-postmortem.md` §2).

- **Dasar (sebagian terukur):** `post-release-reviews.md` sudah menetapkan "dalam satu minggu kerja" untuk tinjauan rilis, dan SEV-1 adalah kasus ketika ingatan linimasa paling cepat pudar, sehingga memakai minggu yang sama. 10 hari untuk SEV-2 adalah **usulan**.
- **Terlalu ketat:** postmortem tergesa menyalahkan orang, yang dilarang standar. **Terlalu longgar:** aksi tidak pernah dibuat menjadi issue.

**Tenggat hukum tidak ada di sini.** Tenggat memberi tahu otoritas atau subjek data setelah pelanggaran data pribadi **tidak diusulkan dan tidak dikarang**: **butuh penasihat hukum.** Tenggat postmortem di atas adalah tenggat rekayasa dan tidak menyiratkan apa pun tentang tenggat hukum.

**Diterapkan di:** `docs/awcms/alur-pengembangan.md` (§9, butir 4 dan 5 jalur darurat, tabel celah), `docs/awcms/incident-postmortem.md` (butir "Numbers" di kepala, §5 butir 3), `docs/awcms/templates/gate-record.md`, `CONTRIBUTING.md` (§Issue gerbang dan jalur darurat), cermin.

### e. Retensi berita acara gerbang

**e. Paling sedikit 24 bulan sejak tanggal rilis,** dan issue gerbang atau insiden **tidak dihapus** sebelum itu. Dalam praktik ia bertahan selama repositori.

- **Dasar: tidak ada data di repo; usulan berdasar praktik umum, pemilik harus mengonfirmasi.** Yang ada hari ini: berita acara gerbang adalah komentar issue (disimpan GitHub tanpa batas kecuali ada yang menghapus), dan dump cadangan dipangkas pada 14 hari (`backup-postgres.sh:100`), yang hal lain. Bukti per-apply "disimpan bersama sisanya" tidak punya lama (`production-preflight-runbook.md` §Evidence retention).
- **Terlalu ketat** (tak pernah dihapus): tanpa biaya, GitHub menyimpannya. **Terlalu longgar** (beberapa bulan): bukti hilang sebelum audit berikutnya memintanya.
- **Butuh penasihat hukum:** retensi apa pun yang diwajibkan undang-undang pajak, penggajian, atau data pribadi untuk data bisnis yang dipegang aplikasi turunan (`data-lifecycle.md` baris 18 sampai 27 sudah memperingatkan bahwa itu jauh lebih panjang dari 24 bulan). Angka ini hanya untuk **bukti gerbang kami sendiri** dan tidak menyatakan apa pun tentang data pelanggan.

**Diterapkan di:** `docs/awcms/alur-pengembangan.md` (§15 butir 4, tabel celah), `docs/awcms/templates/gate-record.md` (butir 5), `docs/awcms/production-preflight-runbook.md` (§Evidence retention), `docs/awcms/incident-postmortem.md` (§5 butir 3), cermin.

### f. Yang dihitung sebagai "sesi yang sama" untuk `self-review`

Aturan yang perlu didefinisikan: pemilik tunggal tidak boleh menyetujui berita acara dalam sesi yang sama dengan sesi yang menulis artefaknya. **Usulan:**

1. **Sesi** adalah satu percakapan agent (satu transkrip, satu pengenal sesi) **beserta setiap sub-agent yang dimulainya**. Percakapan baru adalah sesi baru, walau di hari dan mesin yang sama.
2. Persetujuan `self-review` sah hanya bila ditulis oleh **akun pemilik sendiri sebagai tindakan manusia** di GitHub (komentar, review, atau label), dan transkrip yang **menulis artefak** bukan yang **menyiapkan berita acara**; penyetuju membaca diff dan bukti di berita acara, bukan ringkasan agent.
3. Hanya untuk **gerbang 15**, persetujuan juga **tidak lebih awal dari hari kalender berikutnya** setelah commit terakhir SHA artefak, agar pemilik memutuskan dengan bacaan yang segar dan bukan di sidang kerja yang sama. Gerbang 9 tanpa jeda itu. Jalur darurat dikecualikan (tinjauannya adalah yang setelah-fakta di d1).

- **Dasar: tidak ada data di repo; usulan berdasar praktik umum, pemilik harus mengonfirmasi.** Prinsip "bukan sesi yang sama" **terukur** (ada di alur §15 dan `gate-record.md`); definisi dan jeda satu hari dipilih di sini.
- **Terlalu ketat:** jeda satu hari memperlambat rilis sehari, itulah tujuannya; jalur darurat dikecualikan karena itu. **Terlalu longgar:** tanpa definisi, "percakapan lain yang dibuka semenit kemudian" akan lolos.

**Diterapkan di:** `docs/awcms/alur-pengembangan.md` (§15 butir 2, tabel celah), `docs/awcms/templates/gate-record.md` (butir 2), `CONTRIBUTING.md` bila mengulang aturannya, cermin.

### 7. Yang dibiarkan terbuka ADR ini

- **Level ASVS target** (ADR-0195 §6): tidak diusulkan, karena level adalah penilaian risiko atas kelas data yang dipegang sistem; repo punya kontrolnya tetapi tidak pernyataan taruhannya. Pemilik memutuskannya terpisah.
- **Apakah `awcms` Area Approval Tinggi** (ADR-0195 §5): sudah ditutup oleh ADR-0196 (Diterima); tidak bergantung pada angka-angka ini dan tidak dibuka lagi di sini.
- **Sumber SLO berbasis staging** tetap tidak ada (ADR-0083).

## Persetujuan

**Disetujui 2026-12-21** oleh pemilik lewat dialog pilihan baku, per kelompok, semuanya opsi "setuju seperti usulan":

1. Pemindaian dan penerimaan risiko (a1 sampai a3): disetujui seperti usulan.
2. RPO dan RTO (b1, b2): disetujui; **RTO 4 jam ditandai "(sementara)" sampai drill restore produksi pertama mengukurnya** (belum ada data produksi). Ditulis "RTO (sementara)" di mana pun ia muncul.
3. Usia dan retensi (c1, c2, e): disetujui seperti usulan. 24 bulan pada e **bukan klaim hukum**; retensi menurut undang-undang tetap menunggu penasihat hukum.
4. Jalur darurat dan self-review (d1, d2, f): disetujui seperti usulan. Tenggat hukum pelanggaran data pribadi tetap **tidak ditetapkan** (butuh penasihat hukum).

Masih terbuka: **level ASVS target** dan **tenggat hukum apa pun**. Bagian di bawah mempertahankan kata "usulan" sebagai catatan penalaran; nilainya kini berlaku.

## Konsekuensi

- **Positif:** pemilik memutuskan atas nilai bernama beserta dasarnya, biaya terlalu ketat atau terlalu longgar, dan berkas yang bergerak; "terukur di repo" dipisahkan dari "usulan"; dan butir hukum ditandai, tidak ditebak.
- **Negatif / trade-off:** RTO dan waktu restore tidak bertumpu pada pengukuran produksi, sehingga RTO sementara; 24 bulan pada e adalah nilai operasional, bukan hukum.
- **Netral:** tidak ada kode, skrip, atau check yang berubah; alur naik ke v2.1.2.

## Alternatif yang dipertimbangkan

1. **Menulis angka langsung ke alur dan templat.** Ditolak: pemilik memutuskan angka tidak berlaku sampai disetujui, dan angka di templat terbaca seolah sudah diputuskan.
2. **Membiarkan celah terbuka tanpa batas.** Ditolak: gerbang yang tak bisa menyebut apa yang memblokir diputuskan dengan perasaan, kegagalan yang hendak diperbaiki ADR-0195.
3. **Menyalin angka proyek atau standar lain.** Ditolak: tidak disusun dari jadwal, perkakas, dan kadensi repo ini, dan tak bisa dipertahankan di sini.
4. **Menetapkan RPO satu jam.** Ditolak: tidak tercapai dengan dump harian tanpa arsip WAL (b1); ia butuh keputusan rekayasa sendiri lebih dulu.

## Referensi

- [`deploy/cron/awcms.crontab`](../../deploy/cron/awcms.crontab), [`deploy/backup/backup-postgres.sh`](../../deploy/backup/backup-postgres.sh), [`deploy/backup/README.md`](../../deploy/backup/README.md).
- [`scripts/dependency-audit-check.ts`](../../scripts/dependency-audit-check.ts), [`scripts/dependency-audit-exceptions.ts`](../../scripts/dependency-audit-exceptions.ts), [`.github/workflows/keamanan.yml`](../../.github/workflows/keamanan.yml).
- [`docs/awcms/data-lifecycle.md`](../awcms/data-lifecycle.id.md) (peringatan retensi hukum dan pajak).

## Amandemen 2026-12-27 — angka menurut hukum tidak lagi menunggu penasihat hukum (ADR-0201)

- **Pengambil keputusan:** pemilik, lewat dialog pilihan 2026-12-27 (ADR-0201).
- Ini pembacaan proyek sendiri atas hukum, bukan nasihat hukum: [`legal-basis-and-retention.id.md`](../awcms/legal-basis-and-retention.id.md).

- **Kegagalan pelindungan data pribadi:** pengendali memberi tahu orang yang terdampak dan lembaga dalam 3 x 24 jam (UU PDP Pasal 46(1)). Operator memberi tahu tenant seketika, paling lambat 24 jam setelah T0, indikasi pertama yang kredibel (runbook kegagalan data penggajian, bagian 5). Tenggat post-mortem di ADR ini adalah angka internal yang terpisah.
- **Retensi:** catatan pajak, pembukuan, dan penggajian punya batas minimum menurut hukum 10 tahun sejak akhir tahun buku. Daftarnya di ADR-0201 bagian 3.
- **24 bulan untuk catatan gerbang dan insiden** dibolehkan: tidak ada teks yang dibaca menetapkan masanya. Berkas kegagalan pelindungan data pribadi disimpan 5 tahun (saran proyek).
- Label "butuh penasihat hukum" di ADR ini diganti jawaban di atas. Angka yang disetujui tidak berubah.
