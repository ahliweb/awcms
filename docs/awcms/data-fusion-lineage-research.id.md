🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](data-fusion-lineage-research.md)

<!-- i18n-source-hash: sha256:83a332f9b97e8a8fc2052dc29595b02fb058f5c1c7e9f02512f4af12f29f4e68 -->

# Data fusion dan lineage untuk fondasi intelligence — fit/gap dan usulan spesifikasi

- Version: 0.1.0
- Date: 2026-12-01
- Status: riset USULAN, sebelum Gerbang 9. Tidak menggantikan ADR mana pun dan tidak mengizinkan implementasi produk atau deployment. Gerbang 9 dan Gerbang 15 tetap berlaku.
- Issue: #1534 (hanya riset). Tetangga yang tetap terpisah: #1535 (ledger dan pembukuan berbantuan AI), #1536 (kontrak security finding), #1544 (kepemilikan data modul dan integritas referensial aman-tenant).
- Evidence snapshot: `main` pada commit `7ab74de9df7d` (2026-12-01), hanya pembacaan statis; tidak ada bagian dokumen ini yang dijalankan terhadap database.
- Rujukan di repo ini: [rujukan intelligence independen](../research/independent-intelligence-reference-2026-11-28.md) (IND-03 normalisasi event, IND-06 risiko/bukti/kasus). Dokumen ini memperinci bagian metadata/lineage dan tidak mengulang register lisensinya.
- Kosakata status: **verified** (dibaca di kode atau sumber primer pada sesi ini), **assumed** (dinalar, belum dikonfirmasi), **planned** (dikerjakan saat implementasi, setelah Gerbang 9), **deferred** (sengaja ditunda).

## 1. Independensi dan kekayaan intelektual

Pemicunya adalah deskripsi publik sebuah produk komersial. Hanya konsep fungsional umum (katalog metadata, provenance, relasi antar-rekaman, aturan kualitas) dan standar terbuka yang dipakai. Tidak ada kode, UI, aset, SDK, data, aturan, atau rekayasa-balik vendor; tidak ada dependensi baru; tidak ada data nyata; tidak ada akses tanpa izin. Tidak ada klaim clean-room formal. Provenance kontributor teks ini: ditulis agen AI dari repositori dan sumber pada bagian 9; maintainer yang meninjau.

## 2. Baseline terverifikasi (yang sudah ada)

| Kapabilitas                      | Bukti (berkas:baris)                                                                                                                                                                                                                 | Status   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| Jejak audit per tenant           | `sql/007_awcms_audit_logging_schema.sql:1-16` (kolom actor, module_key, action, resource_type/id, severity, attributes jsonb, correlation_id); `sql/017_awcms_enforce_rls_force.sql:52` FORCE RLS                                    | verified |
| Audit append-only untuk role app | `sql/408_awcms_audit_events_append_only_for_app_role.sql:1-40` (UPDATE/DELETE/TRUNCATE dicabut dari `awcms_app`; purge berjalan sebagai `awcms_worker`)                                                                              | verified |
| Outbox event dengan kausalitas   | `sql/009_awcms_domain_event_runtime_schema.sql:101-125` (`event_sequence`, `aggregate_type/id/version`, `correlation_id`, `causation_id`, `producer_module`, `schema_ref`, `occurred_at` vs `recorded_at`, payload ≤ 64 KiB)         | verified |
| Idempotensi konsumen             | `sql/009_...:228-240` unik `(tenant_id, consumer_name, event_id)`; tabel delivery/replay di `:158`, `:269`                                                                                                                           | verified |
| Penjaga dan redaksi payload      | `src/modules/domain-event-runtime/domain/envelope.ts:27,100-125` (batas ukuran, kunci berbentuk kredensial ditolak); `domain/payload-redaction.ts:20`                                                                                | verified |
| Dedup lewat source event id      | `sql/154_awcms_omes_control_schema.sql:258-272` (`source_event_id`, unik `(tenant_id, server_id, source_event_id)`) — pola yang sudah ada untuk bukti dari sumber eksternal                                                          | verified |
| Kesegaran dihitung langsung      | `src/modules/reporting/domain/freshness.ts:1-60` (status diturunkan dari `lastSuccessAt` dan `now`, tidak disimpan; belum pernah sukses = stale); `module-contract.ts:578-604` (`ProjectionDescriptor`, `ProjectionFreshnessPolicy`) | verified |
| Staleness heartbeat              | `src/modules/omes-control/domain/staleness.ts:9-26` (tanpa heartbeat = stale)                                                                                                                                                        | verified |
| Retensi dan legal hold           | `sql/055_awcms_data_lifecycle_schema.sql:30` (legal hold), `:119` (manifest arsip), `:176` (run); `data-lifecycle/domain/legal-hold.ts:23-52`                                                                                        | verified |
| Grant/kebijakan ber-scope        | `sql/102_awcms_access_policies_schema.sql:65,152,162,189` (kebijakan dan event, FORCE RLS); ABAC lewat `authorizeInTransaction` (aturan AGENTS.md)                                                                                   | verified |
| Katalog metadata generik         | tidak ditemukan: tidak ada tabel dengan kolom `classification` atau `purpose` untuk dataset di `sql/` (grep berdasarkan nama saja)                                                                                                   | verified |
| Lineage antar-rekaman turunan    | tidak ditemukan selain `correlation_id`/`causation_id` pada event dan baris audit                                                                                                                                                    | verified |
| Mesin aturan kualitas            | tidak ditemukan                                                                                                                                                                                                                      | verified |

## 3. Fit/gap dan disposisi

| Kebutuhan                                 | Disposisi                                                                                                                                                                                       | Status   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Rekaman bukti dan event ber-identitas     | **Reuse** outbox/konsumen `domain-event-runtime` dan pola dedup `source_event_id`                                                                                                               | planned  |
| Katalog metadata (data apa yang ada)      | **Extend** dengan registri kecil per tenant yang dimiliki satu modul (kandidat: `reporting`, yang descriptor proyeksinya sudah divalidasi registri); admisi butuh ADR sendiri, belum diputuskan | planned  |
| Provenance nilai turunan                  | **Extend**: relasi provenance per rekaman berbentuk W3C PROV (entity, activity, agent; derived-from, generated-by) sebagai tabel PostgreSQL biasa                                               | planned  |
| Aturan kualitas                           | **Defer**: hanya pemeriksaan deklaratif (not-null, rentang, kesegaran, keunikan per sumber) setelah katalog ada; tanpa DSL aturan sekarang                                                      | deferred |
| Fusion lintas-tenant atau data lake pusat | **Ditolak**: tanpa warehouse lintas-tenant; berbagi apa pun butuh grant eksplisit, ber-scope, dan kedaluwarsa                                                                                   | planned  |
| Graph atau vector database                | **Defer** sampai evaluasi PostgreSQL pada bagian 5 gagal pada ambang terukur                                                                                                                    | deferred |

Pemilik (usulan): pemilik modul inang yang dipilih ditambah reviewer keamanan untuk `access`. Dependensi: ADR-0013 bagian 6 (satu penulis), ADR-0011 (port kapabilitas), registri retensi. Rollback: hapus berkas riset (tanpa efek runtime); untuk tabel di masa depan, expand/backfill/reconcile/contract dengan migrasi immutable setelah terapan. Monitoring (planned): lag ingest per sumber, jumlah karantina, jumlah konflik, jumlah sumber stale, memakai pola kesegaran-langsung di atas.

## 4. Rekaman fusion yang diusulkan (spesifikasi, bukan skema)

Atribut wajib per observasi: `tenant_id`, `source_id`, `source_record_id`, `observed_at` (kapan terjadi menurut sumber), `ingested_at` (diisi database, tidak pernah dari klien), `classification`, `purpose`, `confidence` (0..1, terbatas), `schema_version`, `evidence_digest`, `grant_id` (scope pengumpulan). Aturan (semua **usulan**):

1. Identitas: `(tenant_id, source_id, source_record_id)` unik; pengulangan dengan digest sama adalah no-op, dengan digest berbeda adalah konflik, tidak pernah menimpa.
2. `observed_at` tidak boleh di masa depan melebihi toleransi yang didokumentasikan; data terlambat sah tetapi keterlambatan dihitung.
3. Staleness dihitung saat baca dari `observed_at` dan jendela kesegaran sumber; tidak diketahui/belum pernah diamati adalah `stale`, tidak pernah `fresh` (aturan sama dengan `freshness.ts`).
4. Konflik antar-sumber diselesaikan dengan prioritas deterministik yang dideklarasikan (peringkat sumber, lalu `observed_at` lebih baru, lalu `confidence` lebih tinggi, lalu `source_id` terkecil); observasi yang kalah disimpan beserta alasannya, tidak dihapus.
5. Pembacaan butuh izin dan purpose yang cocok; purpose yang tidak di-grant memberi "tidak ditemukan" yang sama dengan rekaman yang tidak ada.
6. Pencabutan grant menghentikan pemakaian baru seketika; retensi mengikuti registri lifecycle dan legal hold.
7. Nilai atribut sensitif dimasking di log dan respons; digest, bukan payload, yang masuk ke event.

## 5. PostgreSQL sebelum graph atau vector (rencana evaluasi)

Hipotesis (**assumed**): kedalaman lineage di back-office bisnis dangkal dan terbatas, sehingga query rekursif PostgreSQL cukup. PostgreSQL mendokumentasikan `WITH RECURSIVE` dengan klausa `CYCLE` untuk deteksi siklus dan `SEARCH` untuk pengurutan ([PostgreSQL 18 queries-with](https://www.postgresql.org/docs/18/queries-with.html), dibuka pada sesi ini; verified). Evaluasi, dijalankan setelah Gerbang 9 pada data sintetis: edge lineage 10^4, 10^5, 10^6 per tenant; kedalaman 3, 8, 20; p95 untuk "semua leluhur X" dan "semua turunan X" dengan kedalaman terbatas; inspeksi plan dengan parameter tenant yang diikat seperti pemanggil nyata; biaya indeks komposit berawalan tenant. Aturan keputusan (usulan): graph store dipilih hanya bila p95 melewati anggaran interaktif yang ditetapkan pemilik pada volume realistis **dan** perubahan indeks/materialisasi PostgreSQL tidak memulihkannya. Vector search di luar cakupan: tidak ada kebutuhan fusion di sini yang memerlukan pencarian kemiripan; tinjau ulang hanya dengan use case retrieval konkret dan ADR.

## 6. Dataset sintetis dan skenario (spesifikasi)

Data fiktif. Baris contoh (jangan dimuat ke mana pun sekarang):

| source_id | source_record_id | observed_at | ingested_at | classification | purpose          | confidence | digest |
| --------- | ---------------- | ----------- | ----------- | -------------- | ---------------- | ---------- | ------ |
| src-a     | r1               | 10:00       | 10:01       | internal       | stock-count      | 0.9        | d1     |
| src-a     | r1               | 10:00       | 10:02       | internal       | stock-count      | 0.9        | d1     |
| src-a     | r1               | 10:00       | 10:03       | internal       | stock-count      | 0.9        | d2     |
| src-b     | r1'              | 10:05       | 10:06       | internal       | stock-count      | 0.6        | d3     |
| src-c     | r9               | 03:00       | 12:00       | restricted     | staff-attendance | 0.8        | d4     |

| ID  | Skenario                                                                        | Hasil yang diharapkan                                                                |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| L01 | baris 1 dan 2 (digest sama diulang)                                             | satu rekaman tersimpan; panggilan kedua no-op; respons idempoten                     |
| L02 | baris 3 (identitas sama, digest berbeda)                                        | konflik dicatat, yang asli tak berubah, entri audit ditulis                          |
| L03 | src-a vs src-b pada subjek yang sama                                            | pemenang deterministik menurut aturan 4, yang kalah disimpan dengan alasan           |
| L04 | tidak ada observasi melewati jendela                                            | status stale; sumber yang belum pernah diamati juga stale                            |
| L05 | baris 5 tiba terlambat sembilan jam                                             | diterima, dihitung terlambat, urut menurut `observed_at` bukan `ingested_at`         |
| L06 | tenant A membaca rekaman tenant B dengan id tebakan (id logis sama di keduanya) | tidak ditemukan, tak terbedakan dari tidak ada; FORCE RLS bertahan sebagai non-owner |
| L07 | pemanggil dengan izin baca tetapi tanpa grant purpose                           | penolakan seragam seperti L06                                                        |
| L08 | grant dicabut atau kedaluwarsa di antara dua pembacaan                          | pembacaan kedua ditolak                                                              |
| L09 | role tanpa izin ingest mengirim observasi                                       | ditolak secara default (ABAC default-deny)                                           |
| L10 | rekaman cacat (tanpa source_id, confidence 1.7, observed_at di masa depan)      | dikarantina dengan alasan terhitung; tanpa tulis parsial                             |
| L11 | siklus provenance A turunan-dari B turunan-dari A                               | siklus terdeteksi dan ditolak/ditandai, query berhenti                               |
| L12 | nilai restricted dalam payload                                                  | dimasking di log dan respons; event hanya membawa digest                             |
| L13 | retensi habis dengan legal hold aktif                                           | baris dipertahankan; tanpa hold, dipurge hanya oleh role worker                      |
| L14 | tenant volume tinggi melewati batas batch                                       | setiap baris akhirnya terproses; kegagalan satu tenant tidak menghentikan lain       |

Tiap kontrol di atas butuh tes yang memerah saat kontrolnya dirusak (bukti mutasi). Dokumen ini tidak menjalankan satu pun.

## 7. Jejak ancaman dan kontrol (usulan)

| Kebutuhan                  | Ancaman                                 | Kontrol                                           | Permukaan API/data/UX (masa depan) | Tes/bukti |
| -------------------------- | --------------------------------------- | ------------------------------------------------- | ---------------------------------- | --------- |
| Identitas sumber dan dedup | replay menggelembungkan fakta; rekayasa | identitas unik ditambah perbandingan digest       | endpoint ingest (idempoten)        | L01, L02  |
| Isolasi tenant             | baca lintas-tenant lewat id tebakan     | kolom tenant, FORCE RLS, FK komposit tenant       | semua tabel                        | L06       |
| Pembatasan purpose         | data dipakai di luar tujuan pengumpulan | purpose dalam grant dan pemeriksaan baca          | layar baca katalog                 | L07, L08  |
| Kejujuran kesegaran        | staleness senyap tampil sebagai terkini | status dihitung saat baca dari timestamp          | lencana kesegaran                  | L04, L05  |
| Integritas bukti           | bukti diedit                            | digest, append-only untuk role app (pola sql/408) | tampilan audit                     | L02       |
| Ketersediaan               | satu sumber buruk memblokir batch       | isolasi per sumber, sapuan terbatas               | job                                | L10, L14  |

## 8. Butir terbuka untuk pemilik

1. Modul mana yang menjadi inang katalog (reporting vs modul baru)? Keputusan itu butuh ADR admisi. ADR tersebut belum ditulis.
2. Anggaran latensi interaktif untuk query lineage (dibutuhkan aturan keputusan bagian 5).
3. Apakah `classification` memakai kosakata yang sudah ada; tidak ditemukan di `sql/`.
4. Tinjauan hukum atas purpose dan retensi menurut UU 27/2022 (halaman ada di peraturan.bpk.go.id; teks pasal tidak dibaca di sini: assumed, perlu verifikasi).

## 9. Register sumber dan lisensi

Semua standar dikutip sebagai konsep; tidak ada teks yang disalin. Identifier SPDX dari [SPDX License List](https://spdx.org/licenses/) (versi 3.29.0, 2026-09-16, dibuka pada sesi ini).

| Sumber                                                                                                | Versi/tanggal              | Lisensi/ketentuan             | Status per 2026-12-01                                                                         |
| ----------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------- |
| [W3C PROV-O](https://www.w3.org/TR/prov-o/)                                                           | Recommendation, 2013-04-30 | lisensi dokumen W3C (assumed) | verified (kelas Entity/Activity/Agent; wasGeneratedBy, used, wasDerivedFrom, wasAttributedTo) |
| [PostgreSQL 18 queries-with](https://www.postgresql.org/docs/18/queries-with.html)                    | 18                         | PostgreSQL Licence (assumed)  | verified (`CYCLE`, `SEARCH`)                                                                  |
| Hall dan Llinas (1997), [doi:10.1109/5.554205](https://doi.org/10.1109/5.554205)                      | 1997                       | penerbit                      | assumed (tidak dibuka; hanya konsep data fusion)                                              |
| [PostgreSQL 18 row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)                 | 18                         | PostgreSQL Licence (assumed)  | verified (pemeriksaan integritas melewati row security)                                       |
| UU 27/2022 PDP, [peraturan.bpk.go.id](https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022) | 2022                       | hukum publik                  | assumed (hanya keberadaan; pasal tidak dibaca)                                                |

Tidak ada perangkat lunak, model, dataset, atau SDK yang diadmisi dokumen ini; tidak ada yang perlu masuk SBOM.

## Changelog

### 2026-12-01 - v0.1.0

- Fit/gap awal, spesifikasi, skenario sintetis, dan register sumber untuk #1534. Bukti dipatok ke `7ab74de9df7d`.
