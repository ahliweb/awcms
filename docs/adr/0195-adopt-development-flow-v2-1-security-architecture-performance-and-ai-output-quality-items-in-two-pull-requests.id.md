🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)

<!-- i18n-source-hash: sha256:4c5b79fa3b9b4466a83fe86db9f34b79958e376ba3689990ca05bf8dae57c42c -->

# ADR-0195 — Mengadopsi alur pengembangan v2.1.0: butir keamanan, arsitektur, performa, dan kualitas keluaran AI dari standar internal, dalam dua pull request

- **Status:** Diterima
- **Tanggal:** 2026-12-21
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 2026-12-21 lewat dialog pilihan baku
- **Mengamendemen:** [ADR-0156](0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.id.md) (alur v2.0.0 menjadi v2.1.0 di [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.id.md)). Ia tidak mengubah penomoran ADR-0156 dan tidak mengamendemen ADR lain.
- **Diamendemen oleh:** [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.id.md) (hanya §5; teks keputusan di bawah tidak diubah).
- **Terkait:** [ADR-0083](0083-this-template-deploys-to-one-environment.id.md) (langkah 13–14 tetap TIDAK BERLAKU), [ADR-0146](0146-persona-apps-prefer-lynx-in-consumer-repos-astro-keeps-admin-and-public-web.id.md), [ADR-0055](0055-development-confined-to-awcms-and-awcms-astro.id.md), [`docs/ai-quality-adoption.md`](../ai-quality-adoption.id.md) (issue #2144). Hulu: standar lintas-portofolio internal pemilik, alur pengembangan v2.21.0 (revisi v2.1 sampai v2.21 dari alur generik, yang belum diadopsi repo ini sejak v2.0.0).

**Hanya dokumen dan tata kelola.** ADR ini tidak menambah modul, migrasi, rute, path OpenAPI, kanal AsyncAPI, dependensi, perkakas, maupun check CI. Ia menambah satu skill (prosedur tertulis), tiga templat dokumen, dan teks di alur, `AGENTS.md`, `CONTRIBUTING.md`, serta templat pull request.

## Satu keputusan, dua pull request

Pemilik memutuskan satu adopsi. Ia dikirim dalam dua pull request agar masing-masing tetap dapat ditinjau:

- **PR 1 (PR ADR ini)** memuat keputusan dan butir di §2.
- **PR 2 (terpisah)** memuat butir di §3. **Catatan status (21 Desember 2026): PR 2 disampaikan oleh pull request "adopt development flow v2.1.0 (PR 2 of 2)"; sejak ia di-merge §3 berlaku.** Keputusan di ADR ini tidak berubah; PR 2 tidak menyimpang dari §3 di mana pun. Angka yang tercantum di §6 tetap belum ditetapkan, dan label `gerbang:9`, `gerbang:15`, dan `insiden` dibuat pemilik di luar repo.

ADR ini adalah satu-satunya catatan untuk keduanya. PR 2 tidak butuh ADR sendiri kecuali ia menyimpang dari §3.

## Konteks

Alur generik di standar lintas-portofolio internal pemilik naik dari v2.0.0 (versi yang diadopsi ADR-0156) ke v2.21.0. Sebagian besar revisi adalah tata kelola untuk repo produk secara umum; sebagian membawa materi yang langsung menyangkut keamanan, arsitektur, performa, dan skalabilitas system of record ini, dan satu di antaranya (tinjauan kualitas keluaran AI) menjadi wajib untuk pekerjaan antarmuka di portofolio pada 2026-12-20.

Repo ini sudah menunjukkan akibatnya bila standar hanya hidup di hulu: dokumen alurlah yang dibaca, sehingga yang tidak ada di sana tidak ada dalam praktik. Konkretnya, hari ini:

- Langkah 1 tidak punya tempat untuk level verifikasi keamanan target maupun basis diagram alir data dan non-fungsional yang dibutuhkan langkah 3 dan pass keamanan gerbang 9. Threat modelling tanpa diagram alir data menghasilkan daftar generik.
- Langkah 2 tidak menyebut bentuk kebutuhan, sehingga kriteria penerimaan tidak konsisten dapat diuji.
- Ancaman berperingkat Tinggi tanpa kontrol dan tanpa penerima risiko bernama bukan cacat di gerbang 9, sehingga bisa diloloskan dengan catatan.
- Langkah 4 tidak punya aturan untuk UI dan teks buatan AI. `docs/ai-quality-adoption.md` (issue #2144) mencatat konsepnya sebagai panduan **tidak mengikat** dan menyatakan impor apa pun "butuh ADR sendiri".
- Langkah 15 dan 17 tidak menyebut dari mana SLO berasal di repo tanpa staging (ADR-0083).
- Tidak ada register pemrosesan data pribadi, runbook permintaan subjek data, maupun templat kebutuhan, padahal [`privacy-analysis.md`](../awcms/privacy-analysis.id.md) §4 sudah mencatat bahwa alur per-subjek-data belum ada.

## Keputusan

Adopsi alur **v2.1.0** di `docs/awcms/alur-pengembangan.md` (sumber Inggris dan cermin Indonesia). Nomor versi mengikuti **apa yang berubah di sini**, bukan nomor hulu: v2.1.0 berarti "v2.0.0 ditambah butir §2", dan PR 2 hanya menaikkannya lagi bila mengubah teks alur di luar yang disebut §3.

### 1. Aturan pemilihan

Adopsi butir hulu yang menyangkut **keamanan, arsitektur, performa, dan skalabilitas**. Butir yang berupa pengukuran, pembukuan, atau tata kelola portofolio tidak diadopsi (§4). Bila hulu menyebut angka yang belum ditetapkan standar hulu sendiri, repo ini **tidak mengarang** angkanya (§6).

### 2. Diadopsi oleh PR 1

| Langkah atau gerbang | Yang ditambahkan                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1                    | **Level ASVS target** dicatat di blueprint (nilainya hak pemilik; lihat §6), ditambah **diagram alir data dengan batas kepercayaan** dan **kebutuhan non-fungsional** sebagai dasar langkah 3 dan 9. Ketiadaannya dicatat, tidak diterima diam-diam.                                                                                                                                                                                                                                     |
| 2                    | **Bentuk kebutuhan**: satu kalimat "Sistem HARUS …", minimal satu skenario Given/When/Then, EARS opsional; [templat kebutuhan](../awcms/templates/requirement-template.id.md) baru.                                                                                                                                                                                                                                                                                                      |
| 3 dan gerbang 9      | Ancaman berperingkat **Tinggi** tanpa **kontrol dan tanpa penerima risiko bernama adalah cacat blocking** di gerbang 9. Bila fitur memakai AI, threat model punya **bagian AI** (masukan, keluaran, jangkauan alat dan data, injeksi prompt, siapa yang dapat memicunya). Register: [register pemrosesan](../awcms/templates/processing-register-template.id.md) dan [runbook hak subjek data](../awcms/templates/data-subject-rights-runbook-template.id.md) sebagai **struktur saja**. |
| 4                    | Skill **`aw-ai-quality-review` WAJIB** untuk pekerjaan yang membuat atau mengubah antarmuka, teks publik, atau spesifikasi atau prototipe visual: arah desain disepakati, atau hasilnya diberi label **draf desain** tanpa klaim siap rilis. Keluaran alat desain atau artefak adalah **prototipe berstatus draf** sampai lolos token, aksesibilitas, dan state nyata.                                                                                                                   |
| 9 (tinjauannya)      | Pass kedua keamanan dan privasi memakai basis alir data dan non-fungsional langkah 1; ketiadaannya dicatat di butir itu.                                                                                                                                                                                                                                                                                                                                                                 |
| 10                   | Penunjuk ke `CONTRIBUTING.md` (judul, label, ukuran S atau M, tanpa L) dan kolom **Definition of Ready dan Done minimum** di tabel kelas perubahan.                                                                                                                                                                                                                                                                                                                                      |
| 11 dan 12            | Penunjuk ke `AGENTS.md` §Pedoman Eksekusi Wajib butir 6, 8, 9, 10, dan 11.                                                                                                                                                                                                                                                                                                                                                                                                               |
| 11.1                 | State nyata (memuat, error, kosong, tanpa izin, sukses), aksesibilitas **diuji** dan tidak disimpulkan dari tangkapan layar, dan teks tanpa angka, klaim, atau testimoni karangan.                                                                                                                                                                                                                                                                                                       |
| 12                   | **Delivery record** kualitas keluaran AI di badan pull request (PASS, FAIL, NOT RUN, atau N/A per butir, dengan bukti). Perubahan backend murni menulis satu baris N/A beralasan. Ia ditinjau manusia; ia bukan check CI.                                                                                                                                                                                                                                                                |
| 15 dan 17            | **Tanpa staging, sumber SLO adalah rilis produksi sebelumnya ditambah baseline integrasi 11.3** (selaras ADR-0083). Angkanya sendiri tetap belum ditetapkan (§6).                                                                                                                                                                                                                                                                                                                        |
| Templat ADR          | Bagian opsional **Exit plan** untuk ADR yang menambah vendor atau dependensi kritis: apa yang keluar, bagaimana data dan rahasia dipulihkan, siapa yang memutuskan.                                                                                                                                                                                                                                                                                                                      |

Skill itu **prosedur tertulis**: ia tidak memberi izin, tidak menambah alat, dan tidak mengimpor kode. Konsepnya berasal dari proyek publik Anti-Slop (MIT, hak cipta 2026 Miqdad Badjuber), diteliti pada revisi `823aa67efe89`; **tidak ada sumber atau skrip hulu yang diimpor**, dan atribusinya dipertahankan di skill dan di `docs/ai-quality-adoption.md`. ADR ini adalah "ADR sendiri" yang diminta dokumen itu; ia memenuhi syarat revisi terpin, catatan lisensi, dan pemberitahuan yang dipertahankan. Tidak ada dependensi untuk diaudit karena tidak ada kode.

### 3. Disampaikan oleh PR 2 (berlaku sejak di-merge)

- **Berita acara gerbang** untuk gerbang 9 dan 15, lokasinya, pengikatan ke SHA artefak, dan pemisahan pemeriksa dari penulis: [`templates/gate-record.md`](../awcms/templates/gate-record.id.md) dan alur §9 dan §15.
- **Bukti gerbang 15**: rantai pasok (SBOM, kriteria lulus pemindaian, lockfile dan pin, provenance), bukti rollback, dan uji restore dengan RPO dan RTO terealisasi: tabel bukti di alur §15, tiap baris menunjuk artefak yang sudah ada. RPO terealisasi adalah masukan operator, bukan keluaran drill.
- **Jalur darurat** dan standar insiden serta postmortem: alur §Jalur darurat dan [`incident-postmortem.md`](../awcms/incident-postmortem.id.md).

### 4. Tidak diadopsi, beserta alasannya

| Butir hulu                                 | Alasan                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Metrik alur (DORA) dan skrip penghitungnya | Pengukuran, bukan kontrol keamanan atau desain; menambah skrip dan sumber data yang tidak diminta repo ini untuk dirawat.   |
| Prefiks ID `REQ-`, `CAP-`, `ALG-`, `EXIT-` | Penomoran ulang dan skema keterlacakan yang tidak dibutuhkan ID bergerbang repo ini (`UXT-*`, nomor ADR, kunci permission). |
| Profil mobile (MASVS)                      | Aplikasi persona hidup di repo konsumen (ADR-0146); pertanyaannya sudah ada di Definition of Ready.                         |
| Tabel profil criticality portofolio        | Klasifikasi tingkat portofolio; repo ini satu produk dan menetapkan gerbangnya sendiri.                                     |
| Upgrade OpenAPI 3.1 ke 3.2                 | Perubahan toolchain dengan biayanya sendiri, tak terkait alur.                                                              |
| Standar Claude Design penuh                | Hanya aturan satu kalimat di langkah 4 yang dipertahankan; sisanya mengatur alat yang tidak dipakai repo ini.               |

### 5. Peran persetujuan manusia: diselaraskan dengan hulu, satu butir terbuka

Hulu membatasi aturan "agent bukan pemutus" ke repo di **Area Approval Tinggi**; di repo produk lain gerbang lolos bila checklist lengkap dan terbukti, dengan agent mencatatnya. Pemilik memilih menyelaraskan dengan hulu.

**Catatan status (21 Desember 2026): butir terbuka di bawah diselesaikan oleh [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.id.md): pemilik menyatakan `awcms` Area Approval Tinggi. Teks keputusan di bawah dipertahankan apa adanya sebagai catatan yang berlaku sampai saat itu.**

**Butir terbuka: pemilik belum menyatakan apakah `awcms` termasuk Area Approval Tinggi.** Sampai pemilik menyatakannya, **perilaku ketat yang berlaku hari ini tetap**: AI tidak menyetujui pull request-nya sendiri atau rilis produksi, gerbang 15 adalah tindakan pemilik sendiri, dan review yang diwajibkan tidak dilewati. Tidak ada isi ADR ini, alur, maupun `AGENTS.md` yang melonggarkannya. **Pernyataan pemilik di kemudian hari bahwa `awcms` BUKAN Area Approval Tinggi tidak melonggarkan apa pun dengan sendirinya:** pelonggaran apa pun atas `AGENTS.md` butir 10 (EKS-15) atau gerbang 15 butuh ADR baru yang men-supersede §5 ini, dan perubahan `AGENTS.md` lewat jalur templat orkestrator. Blok templat orkestrator di `AGENTS.md` tidak diubah oleh perubahan ini.

### 6. Angka yang belum ditetapkan pemilik

Berikut **belum ditetapkan pemilik** dan ADR ini tidak menetapkannya: ambang pemindaian, RPO dan RTO, usia maksimum catatan latihan restore, tenggat tinjauan setelah-fakta dan postmortem, lama retensi berita acara gerbang, dan level ASVS target. Masing-masing ditulis di tempatnya sebagai **"belum ditetapkan pemilik"** dan dicantumkan di tabel celah alur. Sebuah angka muncul di repo ini hanya bila pemilik telah memilihnya.

## Konsekuensi

- **Positif:** teks alur kini memuat basis keamanan (level ASVS, diagram alir data, kebutuhan non-fungsional), aturan blocking untuk ancaman Tinggi tanpa mitigasi, bentuk kebutuhan yang dapat diuji, dan prosedur mengikat untuk pekerjaan antarmuka buatan AI; repo mendapat tiga templat dokumen yang sebelumnya tidak ada.
- **Negatif / trade-off:** langkah 1 dan 3 meminta artefak yang belum punya templat di sini (diagram alir data, templat threat model dengan bagian AI); keduanya dicatat sebagai celah, tidak disediakan. Delivery record adalah disiplin review, bukan check otomatis, sehingga bisa terlewat oleh reviewer yang lengah.
- **Netral:** `docs/ai-quality-adoption.md` tidak lagi "tidak mengikat" untuk skill ini. Langkah 13 dan 14 tetap TIDAK BERLAKU (ADR-0083). Tidak ada gerbang yang berganti nomor.

## Alternatif yang dipertimbangkan

1. **Satu pull request besar.** Ditolak: ia mencampur teks alur dan skill dengan berita acara gerbang dan jalur darurat, yang butuh review lebih dalam.
2. **Adopsi semua butir hulu.** Ditolak: butir pengukuran dan portofolio menambah perawatan tanpa kontrol (§4).
3. **Tetap di v2.0.0.** Ditolak: celahnya sudah tampak di `docs/ai-quality-adoption.md` dan pada basis alir data yang tidak ada.
4. **Menyatakan `awcms` Area Approval Tinggi, atau bukan, atas nama pemilik.** Ditolak: hanya pemilik yang berhak; maka butir terbuka di §5 dan default ketat.

## Referensi

- Standar lintas-portofolio internal pemilik: alur pengembangan (changelog v2.1 sampai v2.21) dan skill tinjauan kualitas keluaran AI.
- [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.id.md), [`docs/ai-quality-adoption.md`](../ai-quality-adoption.id.md), [`.claude/skills/aw-ai-quality-review/SKILL.md`](../../.claude/skills/aw-ai-quality-review/SKILL.md)
- [ADR-0156](0156-adopt-development-flow-v2-validated-ux-before-data-model-frontend-backend-integration-per-slice.id.md), [ADR-0083](0083-this-template-deploys-to-one-environment.id.md), [ADR-0146](0146-persona-apps-prefer-lynx-in-consumer-repos-astro-keeps-admin-and-public-web.id.md)
