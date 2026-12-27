🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](security-finding-contract-research.md)

<!-- i18n-source-hash: sha256:82a442892fdedd4202de69710384e94d5b780a063e555680dad36c4ccb67073f -->

# Kontrak netral security finding dan remediasi — fit/gap dan usulan spesifikasi

- Version: 0.1.0
- Date: 2026-12-01
- Status: riset USULAN, sebelum Gerbang 9. Tidak menggantikan ADR mana pun, tidak mengadmisi modul, dan tidak mengizinkan scanner, pemindaian, instalasi, atau deployment. Gerbang 9 dan Gerbang 15 tetap berlaku.
- Issue: #1536 (hanya riset). Tetangga yang tetap terpisah: #1534 (data fusion dan lineage), #1535 (ledger dan pembukuan AI), #1544 (kepemilikan data modul).
- Evidence snapshot: `main` pada commit `f5ccee96585a` (2026-12-01), hanya pembacaan statis; tidak ada SQL atau tes di bawah yang dijalankan untuk dokumen ini.
- Rujukan: [rujukan intelligence independen](../research/independent-intelligence-reference-2026-11-28.md) (tes keselamatan SEC-001..SEC-015; IND-01/03/06; disposisi lisensi). Dokumen ini menspesifikasikan kontrak finding generik dan tidak mengulang register itu.
- Kosakata status: **verified** (dibaca di kode atau sumber primer pada sesi ini), **assumed**, **planned** (setelah Gerbang 9), **deferred**.

## 1. Independensi dan kekayaan intelektual

Dipicu deskripsi publik sebuah produk keamanan komersial. Hanya konsep generik (scope grant, finding, evidence, keputusan risiko, retest) dan standar terbuka yang dipakai. Tidak ada kode, UI, aset, SDK, aturan, template, IOC, atau data vendor; tidak ada rekayasa-balik; tidak ada alat pihak ketiga sebagai oracle; tidak ada dependensi baru; tidak ada target nyata; tidak ada pemindaian sistem apa pun. Ini **bukan** desain scanner atau SOC: tanpa pemindai di jalur permintaan aplikasi, tanpa pemblokiran otomatis, tanpa push perbaikan otomatis. Tidak ada klaim clean-room formal. Disposisi lisensi di dokumen sebelumnya dibawa apa adanya dan **tidak diverifikasi ulang** di sini; tidak ada alat yang disetujui. Ditulis agen AI dari repositori dan sumber pada bagian 9; wajib ditinjau maintainer.

## 2. Baseline terverifikasi

Temuan negatif lebih dulu: **tidak ada objek finding, scope-grant, evidence, atau retest.** Pencarian nama "finding" di `sql/` dan `src/` hanya menemukan komentar dan hasil tak terkait (misalnya rujukan temuan audit di komentar migrasi).

| Kapabilitas                                   | Bukti (berkas:baris)                                                                                                                                                                                                                                                                                                         | Status   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Jejak audit dengan severity                   | `sql/007_awcms_audit_logging_schema.sql:1-16` (`severity` info/warning/critical, `resource_type/id`, `correlation_id`); append-only bagi role app `sql/408_awcms_audit_events_append_only_for_app_role.sql:1-40`; API tulis `src/modules/logging/application/audit-log.ts:56`; redaksi `src/modules/_shared/redaction.ts:93` | verified |
| Audit pembacaan sensitif                      | `sql/224_awcms_sensitive_read_windows.sql:1-20` dan `src/modules/logging/application/sensitive-read-audit.ts:48-72` (sekali per aktor, jenis, dan jendela; pertumbuhan log logaritmik)                                                                                                                                       | verified |
| Siklus hidup dengan persetujuan               | `sql/013_awcms_workflow_approval_schema.sql:62,119,163,212` (himpunan status definisi, instance, task); `sql/252_...:7-71,101-120` log keputusan append-only, identitas instance immutable; `sql/301_awcms_workflow_engine_binding.sql:1-14` verdict terikat di database                                                     | verified |
| Segregasi tugas                               | `sql/029_awcms_sod_schema.sql:54-129`; `src/modules/identity-access/domain/sod-rule-registry.ts`                                                                                                                                                                                                                             | verified |
| Outbox event, idempotensi per konsumen        | `sql/009_awcms_domain_event_runtime_schema.sql:101-125,228-240`                                                                                                                                                                                                                                                              | verified |
| Dedup bukti dari sumber eksternal             | `sql/154_awcms_omes_control_schema.sql:258-272` unik `(tenant_id, server_id, source_event_id)`                                                                                                                                                                                                                               | verified |
| Worker diautentikasi kunci, bukan sesi        | `src/modules/omes-control/domain/worker-identity.ts:1-30` (bukti Ed25519, nonce dan timestamp di header; "permukaan berisiko tertinggi"); ADR-0122 baris 31-32: tanpa rahasia mentah di tabel, role least-privilege                                                                                                          | verified |
| Tabel siklus hidup sebagai data               | `src/modules/omes-control/domain/contracts/state-machine.ts:1-25` (himpunan status dan transisi tertutup sebagai data, pemeriksa generik)                                                                                                                                                                                    | verified |
| Bukti kendali atas sebuah sumber daya         | `src/modules/tenant-domain/domain/domain-verification-challenge.ts:1-18` (ADR-0106: nama dan nilai challenge dicetak server, tidak pernah diterima dari pemanggil; record pilihan pemanggil tidak membuktikan apa pun)                                                                                                       | verified |
| Penjaga tujuan keluar                         | `src/lib/auth/ssrf-guard.ts:1-30` (hanya HTTPS, tanpa kredensial tertanam, resolve DNS dan tolak rentang terblokir; jendela residual DNS-rebinding antara resolve dan connect dinyatakan di berkas dan ADR-0028)                                                                                                             | verified |
| Kesegaran tidak pernah "segar" secara default | `src/modules/reporting/domain/freshness.ts:1-60`                                                                                                                                                                                                                                                                             | verified |
| Retensi dan hold                              | `sql/055_awcms_data_lifecycle_schema.sql:30,119,176`; `src/modules/data-lifecycle/application/legal-hold-service.ts:1-12` (buat dan lepas diaudit `critical`)                                                                                                                                                                | verified |
| Observasi TLS runtime, scanner                | tidak ada di repo ini (disengaja, IND-01 hidup di worker konsumen)                                                                                                                                                                                                                                                           | verified |

## 3. Fit/gap dan disposisi

| Kebutuhan                          | Disposisi                                                                                                                                                         | Status   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Scope grant untuk aset             | **Baru**, meniru pola bukti yang dicetak server ADR-0106 dan kedaluwarsa/pencabutan pengecualian SoD; per tenant, kedaluwarsa, dapat dicabut                      | planned  |
| Identitas dan siklus hidup finding | Rekaman **baru** dengan siklus hidup sebagai data (pola `state-machine.ts`) dan persetujuan lewat workflow-approval; butuh ADR admisi (modul inang belum dipilih) | planned  |
| Penyimpanan evidence               | **Extend** pendekatan digest-plus-bukti-teredaksi `omes-control` dan modul audit; tidak pernah rahasia mentah atau log mentah                                     | planned  |
| Keputusan risiko                   | **Baru** sebagai rekaman keputusan manusia dengan masukan dan kedaluwarsa; tanpa rumus; memakai audit dan persetujuan                                             | planned  |
| Event ke konsumen                  | **Reuse** `domain-event-runtime`                                                                                                                                  | planned  |
| Laporan                            | **Reuse** proyeksi dan kesegaran `reporting`                                                                                                                      | planned  |
| Pemindaian, probing TLS, SIEM      | **Di luar cakupan di sini**; worker sisi konsumen dengan identitas sendiri (arah IND-01/IND-03) — bukan di jalur permintaan                                       | deferred |
| Pertukaran STIX/TAXII              | **Defer** adapter terpisah (bagian 6)                                                                                                                             | deferred |
| Pembuatan tiket GitHub             | **Defer**; hanya kontrak (bagian 5)                                                                                                                               | deferred |

Pemilik (usulan): pemilik modul inang (belum ditunjuk) dan reviewer keamanan untuk `access`. Dependensi: ADR-0011, ADR-0013 bagian 6, pola ADR-0106, workflow-approval, SoD, data-lifecycle. Rollback: revert dokumen ini; modul di masa depan dikirim `experimental`, expand/backfill/reconcile/contract, migrasi terapan immutable, tidak ada aksi otomatis yang perlu dibatalkan. Monitoring (planned): finding terbuka per status dan usia, scope grant mendekati kedaluwarsa, jumlah feed basi, laju replay, pengiriman di luar scope yang ditolak.

## 4. Kontrak yang diusulkan (spesifikasi, bukan skema)

**Scope grant.** `tenant_id`, rujukan aset, jenis, `proof` (hasil challenge yang dicetak server, tidak pernah dari pemanggil), `valid_from`, `valid_to`, `status` aktif atau dicabut, pemberi, rujukan persetujuan. Aturan: kedaluwarsa dan pencabutan diperiksa pada saat setiap pemakaian, bukan hanya saat pembuatan; bukti kendali satu hostname bukan izin untuk hosting pihak ketiga atau bersama; grant tidak pernah melebar sendiri; grant yang dicabut menghentikan pengiriman baru seketika sambil menyimpan riwayat.

**Identitas finding.** `fingerprint = hash(tenant_id, asset, check_id, location_class)` dihitung server; pelapor tidak dapat memilihnya. Observasi berulang dengan fingerprint sama menempelkan evidence ke finding yang ada (dedup) dan tidak pernah membuat yang kedua. Fingerprint sama setelah `closed` membuka kembali dengan alasan tercatat.

**Siklus hidup (tabel data).** new → triaged → remediating → retest → closed; status samping: accepted (penerimaan risiko, terbatas waktu), false_positive (butuh reviewer), reopened. Tiap transisi mencantumkan izin yang dibutuhkan dan aturan pemisahan aktor: yang memperbaiki tidak dapat menutup, yang menerima risiko bukan pemilik remediasi, penilaian false-positive butuh orang kedua untuk severity tinggi. Status terminal final di database, seperti `sql/252` untuk baris workflow.

**Evidence.** Dua kelas dipisahkan: `verified` (dikumpulkan di bawah grant sah, dengan digest, sumber, versi, dan observed-at) dan `advisory` (feed pihak ketiga, klaim, tidak terverifikasi). Evidence advisory tidak pernah dapat sendirian menutup finding atau membenarkan penerimaan risiko. Evidence immutable; koreksi adalah evidence baru.

**Keputusan risiko.** Rekaman manusia dengan field: vektor dan versi CVSS (hanya severity), nilai EPSS dan tanggal feed, flag KEV dan tanggal feed, dampak aset dan kontrol kompensasi, keputusan, pemutus, kedaluwarsa. Fakta yang diverifikasi pada sesi ini: skor dasar CVSS bukan risiko ([FIRST FAQ](https://www.first.org/cvss/faq)); EPSS memperkirakan probabilitas sebuah CVE yang dipublikasikan dieksploitasi di dunia nyata dalam 30 hari ke depan, bukan probabilitas kompromi aset tertentu ([FIRST EPSS](https://www.first.org/epss/)); KEV mendaftar kerentanan yang dieksploitasi di dunia nyata dan ditawarkan sebagai masukan prioritisasi ([CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)). Nilai feed yang hilang atau basi adalah `unknown`, bukan nol. Tanpa penutupan otomatis dan tanpa rumus produksi buatan.

**Retest.** Retest adalah observasi baru di bawah grant sah; penutupan butuh retest terverifikasi oleh orang selain pelaksana perbaikan, atau penerimaan risiko eksplisit.

**Retensi.** Finding dan evidence mengikuti registri lifecycle dengan batas bawah; legal hold mengalahkan purge; purge hanya oleh role worker.

**Tautan insiden dan GRC.** Finding dapat ditautkan ke rekaman insiden dan rujukan kontrol hanya lewat pengenal; tenggat notifikasi menurut hukum (3 x 24 jam, bagian 8) **tidak** dikodekan di sini.

## 5. Kontrak ekspor tiket (GitHub, ditunda)

Tiket dibuat hanya setelah persetujuan manusia eksplisit, untuk repositori yang dipetakan dan diverifikasi bagi tenant, dengan isi teredaksi, idempoten menurut fingerprint finding plus target, satu tiket per finding, tanpa push perbaikan otomatis, dan event audit. Hasil provider yang gagal atau tidak diketahui direkonsiliasi, tidak diulang buta; panggilan lewat outbox, bukan di dalam transaksi database.

## 6. Evaluasi STIX/TAXII

Terverifikasi: STIX 2.1 adalah OASIS Standard 2021-06-10 dan mendefinisikan objek Vulnerability, Report, Observed Data, Indicator, Course of Action, Grouping, Note, dan Opinion, konsep Confidence, dan penandaan TLP ([STIX 2.1](https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html)). TAXII 2.1 adalah OASIS Standard yang disetujui 2021-06-10, mendefinisikan collection lewat HTTPS dengan JSON, tidak menspesifikasikan channel, dan menyerahkan kontrol akses kepada komunitas berbagi ([TAXII 2.1](https://docs.oasis-open.org/cti/taxii/v2.1/os/taxii-v2.1-os.html)). Disposisi usulan: **defer** sebagai adapter terpisah. Kontrak internal di atas tetap netral dan dapat dipetakan (finding ke Vulnerability/Report, evidence ke Observed Data, keputusan risiko ke Opinion/Note, pengelompokan ke Grouping). Pemicu tinjau ulang: mitra pertukaran atau regulator bernama yang mewajibkannya, dengan perjanjian berbagi data, kebijakan TLP, dan tinjauan hukum; pustaka atau server adalah dependensi yang butuh lisensi, SBOM, dan tinjauan ADR.

## 7. Skenario sintetis (spesifikasi)

Aset dan nilai fiktif. Tiap skenario butuh tes yang memerah saat kontrolnya dirusak.

| ID  | Skenario                                                              | Hasil yang diharapkan                                                          |
| --- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| F01 | observasi sama dikirim dua kali                                       | satu finding, evidence menempel sekali, respons idempoten                      |
| F02 | fingerprint sama dengan evidence baru setelah `closed`                | finding dibuka kembali dengan alasan tercatat                                  |
| F03 | observasi untuk aset tanpa grant                                      | ditolak seragam; tanpa kebocoran keberadaan                                    |
| F04 | observasi setelah grant kedaluwarsa atau dicabut                      | ditolak pada saat itu; riwayat sebelumnya utuh                                 |
| F05 | proof grant dipilih pemanggil                                         | ditolak; hanya proof yang dicetak server dihitung                              |
| F06 | tenant A membaca atau mengubah finding tenant B dengan id tebakan     | tidak ditemukan; FORCE RLS bertahan sebagai role non-owner                     |
| F07 | pelaksana perbaikan mencoba menutup finding sendiri                   | ditolak pemisahan peran, diaudit                                               |
| F08 | evidence hanya-advisory dipakai menutup finding                       | ditolak                                                                        |
| F09 | keputusan risiko dengan feed EPSS/KEV basi                            | nilai feed ditampilkan unknown; keputusan butuh manusia, tidak diisi default   |
| F10 | CVSS 9,8 pada aset tanpa eksposur dan dengan kontrol kompensasi       | skor saja tidak pernah menentukan prioritas; rekaman keputusan membawa konteks |
| F11 | penerimaan risiko melewati kedaluwarsa                                | finding kembali ke triaged; reviewer diberi tahu                               |
| F12 | ekspor tiket tanpa persetujuan, atau ke repositori yang tak dipetakan | ditolak; tidak ada yang keluar                                                 |
| F13 | ekspor tiket diulang setelah hasil provider tidak diketahui           | direkonsiliasi; paling banyak satu tiket                                       |
| F14 | evidence berisi nilai berbentuk rahasia                               | ditolak atau dimasking; tidak pernah disimpan mentah                           |
| F15 | banjir pengiriman dari satu sumber                                    | dibatasi laju per sumber; tenant lain tak terpengaruh                          |
| F16 | purge finding di bawah legal hold                                     | ditolak; tanpa hold, purge hanya oleh role worker                              |

Tes PostgreSQL nyata, RLS, dan mutasi direncanakan setelah Gerbang 9; tidak ada yang dijalankan di sini.

## 8. Butir yang tidak diverifikasi pada sesi ini

- Nomor pasal UU PDP dan tenggat notifikasi (issue menyebut UU PDP pasal 46 dan "PP 33/2026"): tidak dibuka di sesi itu. **Dibaca kemudian, pada 27 Desember 2026:** pemberitahuan tertulis oleh pengendali kepada orang yang terdampak dan otoritas dalam 3 x 24 jam (UU 27/2022 Pasal 46); PP 33/2026 berlaku mulai 16 Januari 2027. Ini pembacaan proyek atas hukum, bukan nasihat hukum: [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md) bagian 5.3. Tidak dikodekan di kontrak.
- Rincian ISO/IEC 27035-1/-2:2023, 27036-3:2023, 27037:2012 dan OWASP ASVS 5.0.0: tidak dibuka ulang di sini; dokumen sebelumnya mencatat pemeriksaannya sendiri.
- Disposisi lisensi ZAP, Nuclei, testssl.sh, Wazuh, dan MVT: dibawa dari dokumen sebelumnya, tidak diverifikasi ulang.

## 9. Register sumber dan lisensi

Hanya konsep; tidak ada teks disalin. Identifier SPDX menurut [SPDX License List](https://spdx.org/licenses/) 3.29.0 (2026-09-16, dibuka pada sesi ini).

| Sumber                                                                              | Versi/tanggal                    | Ketentuan                         | Status per 2026-12-01                           |
| ----------------------------------------------------------------------------------- | -------------------------------- | --------------------------------- | ----------------------------------------------- |
| [NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final)              | Final, April 2025                | publikasi Pemerintah AS (assumed) | verified (menggantikan Rev. 2)                  |
| [NIST SP 800-115](https://csrc.nist.gov/pubs/sp/800/115/final)                      | Final, September 2008            | publikasi Pemerintah AS (assumed) | verified                                        |
| [OASIS STIX 2.1](https://docs.oasis-open.org/cti/stix/v2.1/os/stix-v2.1-os.html)    | OASIS Standard, 2021-06-10       | OASIS IPR (belum ditinjau)        | verified (daftar objek); sisanya tidak dibaca   |
| [OASIS TAXII 2.1](https://docs.oasis-open.org/cti/taxii/v2.1/os/taxii-v2.1-os.html) | OASIS Standard, 2021-06-10       | OASIS IPR (belum ditinjau)        | verified (100.000 karakter pertama)             |
| [FIRST CVSS FAQ](https://www.first.org/cvss/faq)                                    | CVSS v4.0 terkini                | ketentuan FIRST (belum ditinjau)  | verified                                        |
| [FIRST EPSS](https://www.first.org/epss/)                                           | halaman 2026-12-01               | ketentuan FIRST (belum ditinjau)  | verified                                        |
| [Katalog CISA KEV](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)    | katalog hidup                    | ketentuan feed belum ditinjau     | verified (deskripsi dan field)                  |
| Jacobs dkk. (2021), [doi:10.1145/3436242](https://doi.org/10.1145/3436242)          | 2021                             | penerbit                          | assumed (tidak dibuka; tidak ada angka dipakai) |
| [OWASP ASVS](https://owasp.org/projects/asvs)                                       | 5.0.0 menurut dokumen sebelumnya | CC BY-SA (assumed)                | assumed (dibawa dari dokumen sebelumnya)        |

Tidak ada perangkat lunak yang diadmisi; tidak ada yang perlu masuk SBOM. Feed di masa depan (EPSS, KEV, basis data kerentanan) butuh versi atau tanggal snapshot, ketentuan, dan pemilik sebelum dipakai.

## Changelog

### 2026-12-01 - v0.1.0

- Fit/gap awal, kontrak netral, evaluasi STIX/TAXII, skenario sintetis, dan register sumber untuk #1536. Bukti dipatok ke `f5ccee96585a`.
