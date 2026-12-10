🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](independent-intelligence-reference-2026-11-28.md)

<!-- i18n-source-hash: sha256:09ebaf5faf0f2fc2bfeecec2e74a9e8f7d92c2b563d0d1a3eef59c76ee1202bc -->

# Riset kapabilitas intelligence independen

## Metadata

- Version: v1.3.0
- Last updated: 2026-11-28
- Changeset: tinjauan pengambilalihan: pernyataan vendor dinetralkan, rujukan diperiksa ulang dan yang belum terverifikasi ditandai, status tetap usulan.
- Status: hanya riset dan rujukan; tanpa kode produk, tanpa dependensi yang disetujui, tanpa keputusan Gerbang 9 atau Gerbang 15. Setiap butir desain, kontrol, ID sementara, dan uji di bawah ini adalah **usulan**.
- Tracker: #1534, #1535, #1536 (ketiganya terbuka saat pengambilalihan)
- Snapshot bukti: `main` pada commit `164d49aecbba` (2026-11-28); blob `89bcad8fab9f` untuk `src/modules/index.ts`. Audit penuh kode, migrasi, status issue, dan CI masih tertunda.

## Bukti dan kekayaan intelektual

Riset ini dipicu oleh uraian publik sebuah produk komersial di bidang ini. Ia hanya memakai konsep fungsional umum dan standar terbuka. Pernyataan vendor adalah klaim sendiri, tidak diuji secara independen, dan tidak diulang di sini.

Aturan: tanpa kode, aset, API, teks, aturan, dataset, atau rekayasa balik produk pihak ketiga; tanpa pengujian tanpa izin. Pakai hanya konsep fungsional publik, kebutuhan orisinal, serta spesifikasi, desain, dan implementasi orisinal. Tidak ada lisensi untuk mereproduksi produk pihak ketiga mana pun yang terbukti. Tinjauan paten, merek dagang, rahasia dagang, dan kontrak tetap diperlukan. Tidak ada dependensi yang diperkenalkan; setiap dependensi, model, atau sumber data yang diusulkan membutuhkan versi dan digest, lisensi (SPDX), hak komersial atau SaaS, pemberitahuan, SBOM transitif, persetujuan pemilik, dan rencana keluar sebelum dipakai. Teks standar berlisensi tidak direproduksi. UU Hak Cipta (UU 28/2014): [halaman bpk.go.id](https://peraturan.bpk.go.id/Details/38690/uu-no-28-tahun-2014) dan [teks bahasa Inggris WIPO](https://www.wipo.int/wipolex/en/legislation/details/15600) ada; klaim bahwa pasal 40–41 membedakan ekspresi yang dilindungi dari ide dan metode tidak diverifikasi saat pengambilalihan.

## Disposisi repositori (usulan)

Pakai ulang modul logging, reporting, identity-access, domain-event-runtime, workflow-approval, data-lifecycle, tax, inventory, procurement, dan omes-control (semuanya ada di `src/modules/` pada snapshot). Tiga pertanyaan riset terpisah: katalog metadata dan lineage (#1534), buku besar deterministik dan draf AI (#1535), temuan generik dan remediasi (#1536). Pekerjaan sebelumnya di #180, #187, dan #916 sudah ditutup pada snapshot dan tetap perlu dibaca sebelum pekerjaan dimulai; tanpa pemindai pihak ketiga dan tanpa ERP ganda. Admisi modul generik tetap di AWCMS; alur kerja khusus produk milik konsumen.

## Kontrol, validasi, dan bukti (usulan)

- DAT: `source_id`, `observed_at`, tujuan, klasifikasi, grant, `evidence_hash`, dan keyakinan; uji deduplikasi, konflik, kesegaran, pencabutan, dan isolasi tenant.
- FIN: entri desimal eksak yang seimbang, idempotensi, kunci periode, pembalikan, pemisahan tugas, dan tinjauan akuntan; tanpa posting oleh AI.
- SEC: lingkup bertanda tangan, kedaluwarsa dan pencabutan, deduplikasi, keparahan versus risiko, siklus hidup temuan, bukti tak dapat diubah, dan uji ulang.
- Evaluasi adapter STIX hanya setelah tinjauan kesenjangan. Jangan membangun modul sebelum spesifikasi diterima; pakai expand, backfill, reconcile, contract.
- Catat kebutuhan dan ancaman, lalu kontrol, kontrak berversi, uji sintetis yang dapat diulang, bukti, SOP, dan pemantauan. Baseline dan ambang adalah hipotesis sampai diukur.
- Pakai hak akses minimum, RBAC/ABAC default-deny dan FORCE RLS bila berlaku, tidak memercayai tenant dari klien, tanpa rahasia atau PII di log, persetujuan dan pemulihan yang diaudit. Tidak ada target vendor, pelanggan, atau publik yang hidup yang diuji. Verifikasi tujuan data, retensi, dasar hukum, dan peran pengendali/prosesor. Tanpa berbagi data lintas tenant tanpa grant bercakupan eksplisit.

## Daftar rujukan profesional

Kolom status adalah hasil membuka sumber pada 2026-11-28 (baca-saja). "Didukung" berarti halaman membenarkan judul dan tanggal yang tertulis; bukan berarti isinya diaudit.

_Kolom:_ Rujukan — Status saat pengambilalihan

- **[Hall dan Llinas (1997), IEEE, fusi data](https://doi.org/10.1109/5.554205):** belum diverifikasi saat pengambilalihan (halaman penerbit tidak memberi isi)
- **[Lewis dkk. (2020), NeurIPS, retrieval-augmented generation](https://papers.nips.cc/paper/2020/hash/6b493230205f780e1bc26945df7481e5-Abstract.html):** didukung
- **[W3C PROV-O](https://www.w3.org/TR/prov-o/):** didukung: W3C Recommendation, 2013-04-30
- **[NIST AI RMF 1.0](https://doi.org/10.6028/NIST.AI.100-1) dan [CSF 2.0](https://www.nist.gov/cyberframework):** belum diverifikasi saat pengambilalihan (tahun tidak terkonfirmasi; halaman CSF ada dan menyebut CSF 2.0)
- **[NIST SSDF SP 800-218](https://csrc.nist.gov/pubs/sp/800/218/final) v1.1:** didukung: final, 2022-02
- **[SP 800-218 Rev. 1](https://csrc.nist.gov/pubs/sp/800/218/r1/ipd):** didukung: initial public draft, 2025-12-17, belum final
- **[SP 800-218A (profil AI)](https://csrc.nist.gov/pubs/sp/800/218/a/final):** didukung: final, 2024-07
- **[NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final):** didukung: final, 2025-04
- **[OASIS STIX 2.1](https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html):** didukung: OASIS Standard, 2021-06-10
- **[OWASP ASVS](https://owasp.org/projects/asvs):** didukung: 5.0.0 stabil; tanggal rilis 2025-05-30 menurut [situs ASVS](https://asvs.owasp.org/)
- **[WCAG 2.2](https://www.w3.org/TR/WCAG22/):** didukung: W3C Recommendation, 2024-12-12
- **Entri katalog ISO/IEC: 27001, 27002, 27005, 27017, 27018, 27034-1, 27701, 15408-1, 20000-1, 22301, 42001, 23894, 25010 ([keluarga](https://www.iso.org/standard/iso-iec-27000-family), [27017](https://www.iso.org/standard/27017), [27701](https://www.iso.org/standard/27701), [42001](https://www.iso.org/standard/42001), [15408-1](https://www.iso.org/standard/15408-1)):** **belum diverifikasi saat pengambilalihan** (halaman katalog menolak akses otomatis); tahun edisi tidak ditulis di sini dan tidak boleh dianggap fakta
- **UU PDP ([halaman](https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022)):** halaman ada; teks pasal belum diverifikasi saat pengambilalihan
- **[PP 71/2019](https://jdih.komdigi.go.id/produk_hukum/view/id/695/t/common) dan [Perpres 82/2022](https://peraturan.bpk.go.id/Details/211029/perpres-no-82-tahun-2022):** judul dan nomor didukung (PP 71/2019 tentang penyelenggaraan sistem dan transaksi elektronik; Perpres 82/2022 tentang pelindungan infrastruktur informasi vital)

Tinjau UU ITE, hukum sektoral, dan aturan pelaksana terkini sebelum rilis apa pun.

## Gerbang berikutnya

Ikuti [alur pengembangan](../awcms/alur-pengembangan.id.md) repositori ini. Discovery dan UX, model privasi dan ancaman, data dan otorisasi, algoritma dan kontrak mendahului Gerbang 9; saat ini hanya issue riset yang berjalan. CI khusus repositori, pemeriksaan dokumentasi, dan koordinasi proyek divalidasi saat tinjauan; UAT konsumen dan Gerbang 15 mendahului produksi. Rollback adalah menghapus dokumen ini (tanpa efek runtime); fitur masa depan membutuhkan pemulihan, rollback, dan pemantauan yang teruji. Tidak ada klaim eksekusi CI atau uji untuk riset ini.

## Riset lanjutan: konsep fungsional dan lisensi terbuka

Status: hanya riset; tanpa gerbang implementasi, tanpa IP pihak ketiga, dan tanpa admisi dependensi.

### Register admisi lisensi

Teramati di branch default tiap proyek hulu pada 2026-11-28; ini bukan rilis yang dipin dan bukan persetujuan.

| Kandidat                                                                                    | Lisensi teramati dan disposisi                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ZAP](https://github.com/zaproxy/zaproxy/blob/main/LICENSE)                                 | Apache-2.0; kandidat; periksa add-on dan NOTICE                                                                                                                                                           |
| [Nuclei](https://github.com/projectdiscovery/nuclei/blob/dev/LICENSE.md)                    | MIT; kandidat, tanpa dependensi baru                                                                                                                                                                      |
| [Templat Nuclei](https://github.com/projectdiscovery/nuclei-templates/blob/main/LICENSE.md) | MIT untuk koleksi resmi; tinjau asal-usul, tanda tangan, dan keamanan secara terpisah; tanpa templat pihak ketiga yang tak dikenal                                                                        |
| [testssl.sh](https://github.com/testssl/testssl.sh)                                         | GPL-2.0 (README: GPLv2); tahan sampai tinjauan distribusi dan integrasi                                                                                                                                   |
| [Wazuh](https://github.com/wazuh/wazuh/blob/main/README.md)                                 | mesinnya AGPL-3.0-or-later; modul bersama tertentu GPL-2.0-only OR AGPL-3.0-or-later; sisanya GPLv2; periksa semua paket, indexer, dashboard, agen, dan rilis sebenarnya; tahan                           |
| [MVT](https://github.com/mvt-project/mvt/blob/main/LICENSE)                                 | MVT License 1.1 (adaptasi MPL 2.0) dengan pembatasan penggunaan berdasarkan persetujuan; tahan; persetujuan pemilik data yang eksplisit, terinformasi, dan tanpa paksaan; umpan IOC punya lisensi sendiri |

Tidak ada alat yang disetujui, dipasang, atau dibundel. Sebelum ADR apa pun: pin rilis atau tag dan digest, SBOM transitif, kewajiban lisensi dan NOTICE, ketentuan distribusi dan penggunaan jaringan, ketentuan dataset dan umpan, rencana dukungan dan keluar, serta tinjauan hukum. Pemisahan proses tidak menghapus kewajiban lisensi. Utamakan fondasi native yang disetujui; adapter eksternal hanya setelah gerbang.

### Metode ilmiah dan profesional (usulan)

- CVSS v4.0: skor dasar bukan risiko ([FAQ FIRST](https://www.first.org/cvss/faq)). EPSS memperkirakan probabilitas sebuah CVE yang diterbitkan dieksploitasi di dunia nyata dalam 30 hari ke depan ([FIRST EPSS](https://www.first.org/epss/), [halaman riset](https://www.first.org/epss/research)); ia bukan probabilitas kompromi sebuah aset tertentu. Makalah Jacobs dkk. 2021 ([DOI](https://doi.org/10.1145/3436242)) **belum diverifikasi saat pengambilalihan**; jangan memakai angka atau horizonnya sebagai fakta.
- Halaman [CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) dan [SSVC](https://www.cisa.gov/ssvc) ada dan dipakai sebagai konsep (eksploitasi yang diketahui, keputusan khusus pemangku kepentingan). Catat tanggal dan versi umpan; perlakukan data tidak diketahui atau basi sebagai tidak diketahui, bukan nol. Keputusan risiko menggabungkan paparan terverifikasi, dampak aset, kontrol, bukti eksploitasi, dan tinjauan manusia; tanpa rumus produksi karangan dan tanpa penutupan otomatis. Evaluasi pada dataset sintetis atau historis berizin yang dipisah menurut waktu (cakupan, efisiensi, presisi, recall, kalibrasi, beban analis) terhadap baseline keparahan saja; tidak ada hasil terukur yang diklaim.
- [NIST SP 800-115](https://csrc.nist.gov/pubs/sp/800/115/final) (pengujian dan penilaian keamanan, final 2008-09) untuk perencanaan penilaian; SP 800-61 Rev. 3 untuk respons insiden; ASVS 5.0.0; PROV-O; WCAG 2.2. ISO/IEC 27035, 27036-3, dan 27037 **belum diverifikasi saat pengambilalihan**.
- Notifikasi pelanggaran menurut UU PDP: pasal dan tenggatnya **belum diverifikasi saat pengambilalihan**. Pemicu, penerima, dan tenggat apa pun membutuhkan validasi manusia dan hukum; tanpa pengajuan otomatis dan tanpa aturan yang ditanam. Tinjauan hukum juga mencakup dasar hukum pemrosesan, DPIA, transfer data, pendaftaran sistem elektronik, persyaratan sektoral, UU ITE, PP 71/2019, Perpres 82/2022, dan KI.

### Uji keselamatan dan penerimaan yang diusulkan

ID bersifat sementara dan harus direkonsiliasi dengan ID CAP dan REQ yang ada; semua uji adalah usulan dan tidak ada CI yang dijalankan.

- SEC-001: aset terverifikasi dan grant lingkup bertanda tangan; kedaluwarsa dan pencabutan; periksa ulang sebelum setiap job; bukti DNS atau berkas saja bukan izin menyeluruh; hosting pihak ketiga atau bersama diizinkan secara terpisah.
- SEC-002: tolak tujuan, redirect, perubahan DNS, SSRF, dan target privat atau link-local yang tidak disetujui; tanpa uji luas atau mengganggu, tanpa eksploitasi, tanpa pengumpulan kredensial, tanpa callback eksternal; sandbox dengan fixture sintetis, anggaran sumber daya terbatas, sakelar henti, dan identitas worker independen.
- SEC-003: admisi, SBOM, versi, dan tanda tangan; tanpa templat atau shell sembarang dari pengguna.
- SEC-004: hash temuan dan bukti, keluaran yang disamarkan, akses bercakupan tenant, penanda basi, audit, uji ulang, dan alur false positive.
- SEC-005: keputusan risiko yang dapat dijelaskan dengan provenance dan ketidakpastian.
- SEC-008: bukti GRC dan tinjauan hukum. SEC-009: kronologi insiden, tenggat notifikasi yang dapat dikonfigurasi, persetujuan, dan latihan pemulihan. SEC-010: retensi dan penghapusan bukti terbatas, audit akses.
- SEC-011: issue GitHub hanya setelah otorisasi bercakupan dan penyamaran; tanpa aksi otomatis.
- SEC-012: AI hanya boleh membuat draf; tanpa rahasia atau telemetri pelanggan mentah; uji prompt-injection dan egress; sitasi dan abstain.
- SEC-013: metadata pemantauan endpoint hanya bila berizin. SEC-014: hanya laporan pemegang hak yang sah, tinjauan manusia, tanpa tindakan pembalasan. SEC-015: persetujuan pemilik perangkat, tanpa membaca komunikasi, tanpa jaminan forensik.
- Tidak ada aset atau data pelanggan nyata yang dipakai dalam riset.

### Keluaran riset lokal (usulan)

- #1536: kontrak inventaris dan grant lingkup, identitas temuan yang tak berubah, siklus hidup (baru, dipilah, diterima, diremediasi, uji ulang, ditutup, dibuka kembali), keputusan risiko terdokumentasi, linimasa insiden, dan pemetaan bukti GRC. Pisahkan advisori, bukti terverifikasi, dan false positive; penerimaan risiko dibatasi waktu, ditugaskan, dan ditinjau. Hanya kontrak generik; tanpa pelari pemindaian di jalur permintaan publik atau admin.
- #1534: sumber, versi, waktu, hash, dan keyakinan; lineage, replay, retensi, dan konflik; tanpa danau data pusat lintas tenant. Pakai ulang identity-access, workflow-approval, logging, reporting, data-lifecycle, domain-event-runtime, dan omes-control; periksa API, skema, dan uji sebenarnya sebelum admisi modul.
- Kandidat integrasi GitHub: instalasi repositori privat minimal, bukti disamarkan, pembuatan tiket yang terdeduplikasi dan idempoten, persetujuan eksplisit, dan pemetaan repositori terverifikasi; tidak pernah mendorong perbaikan otomatis.
- GRC membutuhkan kontrol, bukti, versi regulasi, dan risiko yang berbeda dengan pemilik yang bertanggung jawab; ia bukan sertifikasi. Akuntansi #1535 tidak berubah.

## Arah rekonstruksi independen (usulan, 2026-11-28)

Arah yang diusulkan: pakai kapabilitas orisinal, bukan dependensi yang belum disetujui. Ini menggantikan status tahan-sebagai-kandidat sebelumnya untuk testssl.sh, Wazuh, dan MVT (lihat register lisensi). Jangan memasang, menautkan, memvendor, memporting, menerjemahkan, atau menyalin sumber, struktur, UI, aturan, templat, IOC, atau dataset mereka; jangan memakainya sebagai oracle; tanpa rekayasa balik atas mereka maupun produk komersial mana pun. GPL dan AGPL bukan larangan komersial, dan implementasi independen adalah pilihan bisnis dan arsitektur, bukan pengecualian hukum. Persetujuan pemilik perangkat yang terinformasi dan tanpa paksaan berlaku apa pun implementasinya. ZAP dan Nuclei tetap kandidat yang belum disetujui; tidak ada dependensi yang diterima. Pakai hanya uraian fungsional publik dan standar independen; atestasi provenance kontributor, register sumber, kebutuhan independen, peninjau, pemeriksaan kemiripan dan dependensi/SBOM, versi/SHA/lisensi/pemberitahuan/paten/ketentuan data yang dipin, dan rencana keluar. Tanpa klaim clean-room formal atau kepatuhan. Tinjau KI dan kontrak lain. Tanpa materi terbatas dalam prompt agent.

### Standar independen dan lingkup

_Kolom:_ Topik — Rujukan dan status saat pengambilalihan

- **TLS:** [RFC 9846](https://www.rfc-editor.org/info/rfc9846/) (Juli 2026) menggantikan RFC 8446 dan RFC 5246; didukung. [BCP 195](https://www.rfc-editor.org/info/bcp195/) terdiri dari RFC 8996, 9325, dan 9852; RFC 9325 juga diperbarui RFC 10015, yang **bukan** anggota BCP 195. [RFC 9525](https://www.rfc-editor.org/rfc/rfc9525.html) (identitas layanan, November 2023) menggantikan RFC 6125. [NIST SP 800-52 Rev. 2](https://csrc.nist.gov/pubs/sp/800/52/r2/final) (Agustus 2019; halamannya menyatakan revisi direncanakan).
- **Logging dan pemantauan:** Denning (1987) ([DOI](https://doi.org/10.1109/TSE.1987.232894)): belum diverifikasi saat pengambilalihan. [SP 800-92](https://csrc.nist.gov/pubs/sp/800/92/final) (2006; Rev. 1 masih draf), [SP 800-137](https://csrc.nist.gov/pubs/sp/800/137/final) (2011), [SP 800-53](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final) Rev. 5 (Release 5.2.0 tanggal 2025-08-27 tercatat di halaman itu; ID kontrol AU-6, SI-7, dan SI-4 tidak diperiksa ulang), [RFC 5424](https://www.rfc-editor.org/info/rfc5424/) (Maret 2009), [model data log OpenTelemetry](https://opentelemetry.io/docs/specs/otel/logs/data-model/) (stabil; hanya rujukan).
- **Mobile:** [SP 800-124 Rev. 2](https://csrc.nist.gov/pubs/sp/800/124/r2/final) (2023-05) dan [SP 800-101 Rev. 1](https://csrc.nist.gov/pubs/sp/800/101/r1/final) (2014-05) sebagai batas lingkup, bukan akuisisi forensik.
- **Pengembangan aman:** SSDF 1.1 final; 1.2 adalah initial public draft, belum final.
- **Hukum:** UU PDP, UU ITE, PP 71/2019, tujuan, retensi, dan persetujuan, serta tinjauan hukum. Pemetaan ISO hanya bukti dan bukan sertifikasi.

Pakai API TLS runtime yang disetujui dan jangan pernah kriptografi baru; amati hanya versi yang dinegosiasikan, rantai, identitas, dan kedaluwarsa, dan perlakukan tidak diketahui sebagai tidak lulus. Pengamatan TLS 1.2 bukan kepatuhan BCP; tanpa uji paritas atau eksploit.

ID sementara: IND-01 postur TLS (worker konsumen), IND-02 metadata host (OMES), IND-03 normalisasi dan korelasi event (kontrak AWCMS dan ringkasan OMES), IND-04 bukti integritas (OMES), IND-05 postur mobile (discovery produk), IND-06 risiko, bukti, dan kasus (AWCMS atau konsumen). Tanpa klaim SIEM, XDR, atau forensik penuh dan tanpa klaim deteksi spyware. Grant bercakupan eksplisit, kedaluwarsa dan pencabutan, worker independen, data sintetis, tanpa I/O atau data privat tanpa izin, tanpa aksi tanpa persetujuan.

Sebuah spike referensi di luar repositori ini dilaporkan lulus 19 uji sintetis pada runtime non-Bun. Ia tidak dijalankan di repositori ini, tidak diverifikasi saat pengambilalihan, dan bukan bukti implementasi: ia hanya mencakup keputusan murni atas pengamatan yang diberikan, tanpa uji Bun, CI, TLS nyata, perangkat, RLS, atau produksi. Rekonsiliasi CAP dan REQ, provenance sumber, ADR, serta Gerbang 9 dan 15; tanpa kode produk baru dan tanpa deployment.

### Kebutuhan dan penerimaan lokal (usulan)

IND-03 dan IND-06, #1534 dan #1536: kontrak event netral orisinal (tenant, sumber, ID event, waktu event dan ingest, versi skema dan aturan, digest bukti, klasifikasi, dan grant persetujuan); pengelompokan deterministik yang bertipe dan terbatas; deduplikasi; penanganan event terlambat dan tak berurutan serta akuntansi karantina; provenance; temuan bercakupan dan tinjauan. Pakai lebih dulu logging, domain-event-runtime, reporting, identity-access, workflow-approval, dan data-lifecycle yang ada. Tanpa aturan atau dekoder pihak ketiga dan tanpa penyimpanan log pusat mentah. IND-01: kontrak observasi TLS netral dengan worker di konsumen; tanpa implementasi kriptografi dan tanpa pemindai dalam permintaan backend. Uji: ketidakcocokan tenant dan sumber, replay, tidak diketahui, malformed, pencabutan, tanpa egress yang tidak disetujui, bukti dan uji ulang; uji RLS, basis data, dan kontrak yang sebenarnya diperlukan.

## Verifikasi rujukan saat pengambilalihan (2026-11-28)

- Diperiksa dengan membuka sumbernya dan ditemukan konsisten dengan dokumen ini: RFC 9846, keanggotaan BCP 195, RFC 9525, RFC 5424, SP 800-61r3, SP 800-218 (1.1 final, Rev. 1 draf, 218A), SP 800-92, SP 800-124r2, SP 800-52r2, SP 800-137, SP 800-101r1, SP 800-115, halaman SP 800-53 Rev. 5, ASVS 5.0.0 dan tanggalnya, pernyataan EPSS dan CVSS, STIX 2.1, PROV-O, Lewis dkk., WCAG 2.2, halaman OpenTelemetry, halaman CISA KEV dan SSVC (keberadaan saja), lima halaman hukum Indonesia (judul saja), dan entri register lisensi terbuka untuk ZAP, Nuclei, templat Nuclei, testssl.sh, Wazuh, dan MVT.
- Ditandai belum diverifikasi saat pengambilalihan: entri katalog ISO beserta tahun edisinya, pasal dan tenggat UU PDP, Hall dan Llinas, Denning, Jacobs dkk., tahun NIST AI RMF 1.0 dan CSF 2.0, ID kontrol SP 800-53, dan pasal 40–41 UU 28/2014.
- Koreksi yang dilakukan: RFC 10015 bukan bagian BCP 195; SP 800-53 dinyatakan sebagai Rev. 5 dengan Release 5.2.0 bertanggal 2025-08-27; tanggal rilis ASVS kini bersumber; pernyataan horizon Jacobs dkk. dan tenggat pasal PDP tidak lagi ditulis sebagai fakta; pernyataan spike kini menyebut tidak dijalankan di sini; bagian khusus vendor diganti pernyataan netral, dan nama vendor, harga, jam layanan, pengungkapan pemindai, serta perbandingan antarhalaman vendor dihapus.
- Tidak ada rujukan yang ditambahkan. Semua butir desain, ID, dan uji tetap usulan.

## Changelog

### 2026-11-28 - v1.3.0

- Tinjauan pengambilalihan: pernyataan vendor dinetralkan, rujukan diperiksa ulang dan yang belum terverifikasi ditandai, koreksi seperti di atas, cermin berbahasa Indonesia ditambahkan.

### 2026-11-28 - v1.2.0

- Arah rekonstruksi independen menggantikan komponen yang belum disetujui; penerimaan lokal yang diusulkan.

### 2026-11-28 - v1.1.0

- Tindak lanjut konsep produk, disposisi lisensi, metodologi risiko, dan kriteria riset lokal.

### 2026-11-28 - v1.0.0

- Riset awal, kepemilikan lokal, dan kontrol.
