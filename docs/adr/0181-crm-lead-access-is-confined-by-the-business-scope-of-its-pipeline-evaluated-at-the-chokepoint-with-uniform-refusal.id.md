🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.md)

<!-- i18n-source-hash: sha256:a68f56e0e86ea3fa74829dfcf3651bc58135d4fc1f5c0af88b71174fa4bfc0de -->

# ADR-0181 — Akses lead CRM dibatasi oleh business scope pipeline-nya, dievaluasi di chokepoint, dengan penolakan seragam

- **Status:** Diterima
- **Tanggal:** 2026-12-06
- **Pengambil keputusan:** ahliweb (pemilik). Diterima pemilik pada 2026-12-07 (keputusan pemilik di bawah; dicatat di Issue #1739). Pemilik memecah ini dari #1685 pada 2026-12-06 (dicatat di Issue #1685); ADR ini adalah langkah "ADR dulu" dari Issue #1739. Tanpa kode dan tanpa migrasi dalam perubahan ini.
- **Terkait:** Issue [#1739](https://github.com/ahliweb/awcms/issues/1739) (keputusan ini), Issue #1685 (intake kredensial mesin, tetap di sana), [ADR-0153](0153-reusable-lead-prospect-pipeline-is-a-pre-customer-context-that-never-owns-the-customer.id.md) (pipeline milik sebuah business scope; lead milik tepat satu pipeline), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) I1 (business scope adalah satuan akses), [ADR-0060](0060-business-scope-hierarchy-provided-by-tenant-admin.id.md) (fakta scope di chokepoint, hierarki `office`), [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.id.md) (satu chokepoint per handler), [ADR-0078](0078-a-grant-carries-its-own-scope.id.md) dan [ADR-0080](0080-a-scoped-grant-covers-only-what-its-role-confers.id.md) (grant ber-scope), catatan port Issue #180 (`businessScopeFacts`).

## Konteks

`crm_leads` hari ini berlaku tenant-wide. Setiap permission `crm_leads.*` dibaca sebagai "lead mana pun milik tenant" (README, "Deferred": "no lead is confined by business scope"). Sebuah pipeline sudah membawa `(scope_type, scope_id)` buram (`sql/342`, nullable, dengan `CHECK` format), dan sebuah lead milik tepat satu pipeline yang id-nya immutable (`sql/344`). Namun tidak ada yang membaca scope itu sebagai fakta otorisasi. Akibatnya: operator yang aksesnya dibatasi tenant ke satu brand atau kantor (baris `awcms_business_scope_assignments` non-tenant yang aktif, atau grant ber-scope) tetap dapat melihat daftar, membaca, menyunting, meng-assign, menggabung, mengonversi, dan menganonimkan lead brand lain. Baris lead membawa nama tampilan dan titik kontak tersamar, sehingga ini celah kerahasiaan antar brand dalam satu tenant, bukan sekadar kerapian.

Yang sudah ada untuk dibangun di atasnya, diverifikasi di `origin/main`:

- `evaluateAccess` menerima opt-in `resourceAttributes.requiredScopeType/Id` plus `businessScopeFacts` (`identity-access/domain/access-control.ts`). Tanpa opt-in, tidak ada yang berubah. Dengan opt-in dan tanpa fakta yang mencakup, ia menolak (`business_scope_unresolved`). Cakupan berupa exact, descendant, ancestor, atau fakta tenant-wide; `scopeFactQualifies` (ADR-0080) hanya dapat menghapus cakupan, tidak pernah menambah.
- `authorizeInTransaction` me-resolve fakta (`resolveBusinessScopeFacts`) **hanya bila guard ikut opt-in dan `hierarchyPort` diberikan**. Port nyata base adalah `officeScopeHierarchyPortAdapter`, yang hanya me-resolve `office` dan menjawab `resolved: false` untuk tipe scope lain.
- Tiga modul sudah membatasi baris dengan cara ini (`channel_accounts`, `omnichannel_inbox`, `whatsapp_delivery`): `callerIsScopeConfined`, `coveredScopesFor` (kandidat dibatasi 200, pemotongan hanya menyembunyikan baris), dan "tenant-wide berarti tidak terkurung **dan** memegang key lewat grant tenant-wide" (`holdsTenantWidePermissionKey`, karena ADR-0080 menjaga key grant ber-scope tetap setingkat tenant di chokepoint).
- Bahaya interaksi yang ditemukan saat membaca: uji pengurungan itu **lintas modul**. Assignment non-tenant aktif mana pun mengurung pemanggil untuk setiap modul yang bertanya. Orang yang terkurung untuk brand A WhatsApp dan hari ini juga punya `crm_leads.leads.read` akan, setelah perubahan ini, berhenti melihat lead tenant-wide dan lead setiap scope lain. Itu arah yang dimaksud, tetapi perubahan perilaku yang terlihat, dan bagian migrasi di bawah menanganinya eksplisit.
- `scope_type/scope_id` pipeline **tidak punya penjaga immutability**: tidak ada jalur kode yang meng-UPDATE-nya hari ini, tetapi database tidak menolak UPDATE. Scope lead yang diturunkan darinya hanya sestabil kolom itu.

## Keputusan

### 1. Sumber fakta: scope pipeline milik lead, satu sumber

Lead tidak punya scope sendiri. Scope-nya **adalah** `awcms_crm_pipelines.(scope_type, scope_id)` dari `pipeline_id`-nya. Tidak ada kolom scope yang disalin ke lead (opsi A yang ditolak di bawah). Pipeline dengan `scope_type IS NULL` adalah **pipeline tenant-wide**, sehingga lead-nya adalah lead tenant-wide.

Karena scope lead kini bergantung pada kolom pipeline, slice implementasi harus membuat `scope_type`/`scope_id` pipeline **immutable begitu ada lead yang merujuknya** (trigger bergaya `sql/344`, untuk setiap role termasuk pemilik tabel), dan tetap menolak scope yang tidak dapat di-resolve port hierarki saat pipeline dibuat. Scope yang kelak berhenti ter-resolve (kantor dinonaktifkan atau dihapus) membuat lead pipeline itu **tak terlihat oleh pemanggil terkurung** (fail-closed, ADR-0060), tidak pernah terlihat oleh semua orang.

### 2. Siapa melihat apa

| Pemanggil                                                                                               | Lead pipeline ber-scope                                                               | Lead pipeline tenant-wide |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------- |
| **Tenant-wide**: tidak terkurung DAN memegang key permission lewat grant tenant-wide                    | ya                                                                                    | ya                        |
| **Terkurung**: assignment non-tenant aktif yang belum berakhir, **termasuk yang belum dimulai** (#1270) | hanya bila assignment yang sudah dimulai atau grant ber-scope mencakup scope pipeline | **tidak pernah**          |
| Tidak keduanya (tanpa grant)                                                                            | tidak (chokepoint menolak sebelum semua ini)                                          | tidak                     |

"Terkurung" dan "tenant-wide" memakai ulang definisi persis `channel_accounts` (`callerIsScopeConfined`, `holdsTenantWidePermissionKey`). Keduanya tidak diimplementasikan ulang di sini; implementasi memindahkannya ke helper bersama di `identity-access` bila ada konsumen ketiga, alih-alih menyalin untuk keempat kalinya.

Relasi cakupan untuk lead adalah **`exact` dan `descendant`**: memegang sebuah kantor mencakup lead kantor di bawahnya. `ancestor` **tidak** diterima (orang kantor anak tidak boleh melihat lead unit induk) dan default paling ketat (`exact` saja) hanya dilebarkan oleh `descendant`, karena tenant memodelkan region di atas cabangnya dan kalau tidak harus meng-assign tiap cabang manual.

### 3. Presedensi deny

Pemeriksaan scope adalah **konjungsi** yang ditambahkan ke keputusan yang ada, bukan alternatifnya:

1. Urutan chokepoint yang ada tidak berubah: sesi, tenant, modul aktif, key RBAC, ABAC (policy `deny` eksplisit tetap menang), gerbang platform-scope, SoD untuk aksi high-risk.
2. Cakupan scope dievaluasi **dalam panggilan `authorizeInTransaction` yang sama** (`requiredScopeType/Id` plus `hierarchyPort`), sehingga deny scope dan deny ABAC sama-sama ditulis ke decision log oleh satu-satunya tempat yang menulisnya. Tidak ada handler yang menyusun keputusan scope sendiri (ADR-0063).
3. Tidak ada di lapisan scope yang dapat mengubah deny menjadi allow: `evaluateAccess` mengembalikan `allowed: false` pada scope tak tercakup dan `scopeFactQualifies` hanya mengurangi. Ownership grant (ADR-0063) melebarkan **himpunan permission**, bukan scope; ia tidak mencakup lead di luar scope pemanggil. (Akses lead khusus pemilik adalah sumbu lain, tidak diputuskan di sini.)
4. Aksi high-risk (`anonymize`, `merge`, `conversions`) mensyaratkan **scope yang dipegang `resolved`** (aturan yang ada): kantor yang dihapus atau basi tidak pernah mengotorisasinya.

### 4. Baca dan tulis satu lead: satu penolakan seragam

Untuk setiap rute beralamat id lead (`GET`, `PATCH`, `move`, `assign`, `touches`, `candidates`, `conversions`, `manual-conversions`, `merge` (kedua lead), `restore`, `anonymize`, serta `contact-link-evidence` dan `merges` berkunci lead):

- Handler memuat lead, menurunkan scope pipeline-nya, lalu memutuskan cakupan lewat chokepoint. Lead yang tidak ada, terhapus, teranonimkan, **atau di luar scope pemanggil** dijawab **`404` yang sama** dengan body, header, dan bentuk waktu yang tak terbedakan (pencarian dan keputusan berjalan dengan urutan sama di setiap kasus). `403` tidak dipakai untuk scope, sehingga `403` tidak pernah berarti "ada, tetapi bukan untukmu". Ini aturan "tanpa oracle keberadaan" yang ditetapkan audit program ini.
- Decision log tetap mencatat alasan sebenarnya (`business_scope_unresolved`) untuk operator yang membaca log; hanya respons ke pemanggil yang seragam.
- **Replay `Idempotency-Key`** berkunci identitas pemanggil seperti sekarang, dan replay permintaan yang ditolak memutar ulang `404` yang sama. Pemanggil tidak dapat mengetahui sebuah lead ada dengan me-replay key yang pernah berhasil untuk orang lain.
- **Merge** menyebut dua lead dan sudah dibatasi pada satu pipeline, jadi satu scope: keduanya tercakup atau jawabannya `404`. **Assign**: pemanggil harus mencakup scope lead; pemilik baru harus layak menurut aturan yang sama dengan penerima assignment di `omnichannel_inbox` (pemegang tenant-wide, atau orang yang assignment-nya yang sudah dimulai mencakup scope). Lead tidak pernah diserahkan kepada orang yang tidak dapat melihatnya.
- **Intake** (`POST /leads`) menyebut sebuah pipeline; scope pipeline itu harus tercakup pemanggil. Jawaban duplikat-sumber (`duplicate: true`, yang hari ini mengembalikan lead yang ada) hanya boleh mengembalikan lead bila lead itu tercakup; bila tidak, jawabannya `409` seragam tanpa data lead dan tanpa id. Sinyal sisa ("kunci event sumber ini ada") diterima dan dicantumkan di Risiko.

### 5. Endpoint daftar: pipeline tercakup dulu, lalu satu query keyset

`GET /leads`, `lookup`, `candidates`, screen loader, dan daftar contact-link-evidence milik pemanggil terkurung **tidak** memfilter setelahnya. Mereka:

1. Me-resolve scope tercakup pemanggil sekali per permintaan (assignment dan grant ber-scope yang dipegang, plus turunan lewat port, paling banyak 200 kandidat, dimemo per permintaan, pemotongan hanya menyembunyikan baris, seperti `coveredScopesFor`), memutuskan per **scope pipeline yang berbeda**, bukan per lead.
2. Me-resolve **id pipeline** tercakup (satu query atas `awcms_crm_pipelines` menurut pasangan scope; katalog pipeline kecil dan sudah dibatasi 200 pada jalur daftar).
3. Menjalankan query keyset yang ada dengan `AND pipeline_id = ANY($covered)` dan, untuk pemanggil tenant-wide, tanpa predikat tambahan. Pemanggil terkurung tidak pernah mendapat lead pipeline tenant-wide (pipeline `scope_type IS NULL` dikecualikan dari himpunan tercakup secara konstruksi).

Bila himpunan tercakup kosong, query tidak dijalankan dan halamannya kosong (pemanggil terkurung tanpa cakupan tidak melihat apa-apa, bukan semuanya). `includeDeleted`, cursor, hitungan, dan "total" apa pun dihitung atas **himpunan tersaring yang sama**; hitungan tanpa filter tidak pernah dikembalikan ke pemanggil terkurung.

### 6. Anggaran query dan indeks

- Biaya tambahan daftar terkurung: sejumlah statement tetap (terkurung? scope yang dipegang, key grant ber-scope, resolusi hierarki per scope yang dipegang hingga batas, pipeline tercakup) yang **tidak tumbuh bersama jumlah lead**, ditambah query halaman dan pembacaan titik kontak yang ada. Pemanggil tenant-wide hanya menambah cek terkurung (dimemo).
- Predikat halaman `tenant_id = $1 AND pipeline_id = ANY($2) ORDER BY created_at DESC, id DESC` dilayani `awcms_crm_leads_pipeline_category_idx` yang ada hanya bila kategori stage difilter. Tanpa filter kategori, planner akan menelusuri `awcms_crm_leads_list_idx` dan membuang baris scope lain, yang memburuk seiring ukuran tenant. Slice implementasi karena itu menambah indeks parsial `(tenant_id, pipeline_id, created_at DESC, id DESC) WHERE deleted_at IS NULL` (dan padanan daftar-terhapus dari `sql/430`) **hanya bila** tes plan menunjukkan kebutuhannya; asersi plan mengukur planner dengan `enable_seqscan` dibiarkan menyala (pelajaran bahwa "no Seq Scan" di bawah `enable_seqscan=off` itu hampa).
- Tes anggaran (pola `*-query-budget.integration.test.ts`): jumlah query daftar terkurung identik pada 10 dan 1000 lead, dan tumbuh hanya menurut scope berbeda yang dipegang hingga batas.

### 7. Migrasi grant dan pemanggil yang ada

- **Tanpa migrasi data.** Role, grant, dan assignment yang ada tidak disentuh; setiap permission `crm_leads` hari ini tenant-wide, sehingga pemanggil tenant-wide yang tidak terkurung melihat persis apa yang kini mereka lihat.
- **Perubahan perilaku ada pada pemanggil terkurung**, yang kini melihat semuanya dan akan melihat scope mereka saja. Agar ini perubahan terencana dan bukan kejutan: (a) slice mengirim **laporan dampak** baca-saja (`bun run crm-leads:scope-impact:report`, hanya dry-run) yang mendaftar, per tenant, pemanggil terkurung pemegang key `crm_leads.*` dan berapa lead pipeline tenant-wide atau tak tercakup yang akan berhenti mereka lihat; (b) PR dan catatan rilis menyebut perubahannya; (c) **saklar rollback** `CRM_LEADS_SCOPE_ENFORCED` (default `true`, dibaca sebelum query apa pun sehingga OFF tidak berbiaya, preseden `SCOPE_NARROWING_ENABLED` ADR-0080) ada untuk satu rilis lalu dihapus. Karena OFF bersifat fail-open, saklar itu dilaporkan `security:readiness` selama OFF dan proses mencatat peringatan saat start.
- Tenant yang ingin kolam lead regional mempertahankan **pipeline tenant-wide** dan memberi operator kolam itu key `crm_leads` tenant-wide sambil membiarkan mereka tidak terkurung; ini dapat diekspresikan hari ini dan jawaban terdokumentasi untuk "lead bersama".
- Tenant yang dibuat sebelum slice tidak butuh backfill permission (tidak ada permission baru). Pemilik mempertahankan key yang ada (Keputusan pemilik 3), jadi tidak ada permission baru dan tidak perlu backfill.

### 8. Yang tidak disentuh ADR ini

Intake kredensial mesin (#1685), akses khusus pemilik, `crm_follow_up` (konsumennya membaca lead lewat `CrmLeadPort` sebagai aktor sistem; apakah tugas follow-up mewarisi scope lead adalah keputusan terpisah: mewarisi, lewat ADR tersendiri (Keputusan pemilik 2)), bucket pelaporan, dan perubahan apa pun pada payload event.

### 9. Rencana tes (yang harus dibuktikan slice, lewat mutasi)

Tiap kontrol di bawah mendapat tes yang **memerah saat kontrolnya dirusak** dan ditunjukkan merah di PR, sesuai aturan audit program. Tes yang menguji role database login sebagai role itu.

| Mutasi (sementara)                                                                  | Yang harus memerah                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| hapus predikat `pipeline_id = ANY(covered)` dari daftar                             | tes daftar terkurung (lead scope lain ada, harus tak ada) dan hitungan                                                                                                                                |
| perlakukan pipeline `scope_type IS NULL` sebagai tercakup untuk pemanggil terkurung | tes lead tenant-wide                                                                                                                                                                                  |
| terima relasi `ancestor`                                                            | tes unit induk (pemanggil kantor anak tidak boleh melihat lead induk)                                                                                                                                 |
| hapus syarat grant tenant-wide (key dari grant ber-scope diperlakukan tenant-wide)  | tes pemanggil dengan grant ber-scope saja                                                                                                                                                             |
| jawab `403` (atau body berbeda) untuk lead tak tercakup                             | tes penolakan seragam atas setiap rute beralamat id, membandingkan status, body, header                                                                                                               |
| hierarki tak ter-resolve dianggap tercakup / pemotongan menampilkan lebih banyak    | tes kantor tak ter-resolve dan tes melebihi batas                                                                                                                                                     |
| biarkan assignment yang baru dimulai nanti dihitung tak terkurung                   | tes pengurungan belum dimulai (#1270)                                                                                                                                                                 |
| hapus trigger immutability scope pipeline                                           | UPDATE scope pipeline yang dirujuk sebagai role app harus gagal                                                                                                                                       |
| lewati pemeriksaan scope pada satu rute                                             | **gerbang statis** (bergaya `access-chokepoint-check`) yang mendaftar setiap rute `crm-leads` pembaca atau penulis lead dan mensyaratkan helper scope, serta menegaskan hitungannya sendiri bukan nol |

Plus: tes properti atas fungsi cakupan murni (tidak ada input yang mengubah scope tak tercakup menjadi tercakup), tes anggaran query dan plan bagian 6, dan tinjauan keamanan independen (ini modul akses).

## Opsi yang ditolak

**A. Menyalin `scope_type/scope_id` ke setiap lead saat intake.** Filter lebih cepat, tanpa join. Ditolak sebagai desain utama: dua sumber untuk satu fakta. Scope pipeline dan scope lead-nya dapat berselisih setelah perbaikan data, dan salinan basi salah ke arah mengizinkan. Disimpan sebagai **cadangan** bila tes anggaran dan plan bagian 6 gagal dengan filter id pipeline, dan saat itu hanya bersama trigger immutability dan constraint yang mengikat salinan ke pipeline.

**B. Row-level security database menurut scope (GUC sesi berisi scope tercakup pemanggil).** Pertahanan berlapis, tetapi hierarki di-resolve port aplikasi dengan timeout dan batas, sehingga GUC itu tetap dihitung aplikasi dan dipercaya; RLS menambah tempat kedua yang harus diselaraskan dengan chokepoint, dan GUC yang salah set gagal terbuka atau kosong tanpa baris decision-log yang terlihat. Tidak diadopsi sekarang. RLS isolasi tenant (`FORCE`) tidak berubah; dapat ditinjau ulang bila konsumen kedua butuh pengurungan baris di bawah aplikasi.

**C. Menyaring setelah mengambil halaman.** Merusak paginasi keyset (halaman pendek atau kosong), bocor lewat hitungan dan waktu, dan boros. Ditolak.

**D. Memutuskan per lead lewat chokepoint pada daftar.** N keputusan per halaman, N baris decision-log, dan jumlah query yang tumbuh bersama halaman. Ditolak untuk daftar (per scope berbeda sebagai gantinya). Rute satu-lead sudah memutuskan sekali.

**E. Hanya policy ABAC dinamis (ADR-0033) dengan atribut scope pada lead.** Menuntut setiap tenant menulis policy, dan tanpa policy default-nya akses tenant-wide hari ini, sehingga celah tetap terbuka secara default. Ditolak sebagai kontrol utama; tenant tetap boleh menambah policy `deny` di atasnya, dan itu tetap menang.

**F. Scope lead dari channel account atau source touch.** Lead dapat punya touch dari beberapa brand, sehingga scope-nya berubah seiring touch datang. ADR-0153 sudah menyatakan lead milik tepat satu pipeline. Ditolak.

**G. Memperlakukan lead tanpa scope sebagai terlihat oleh setiap pemanggil terkurung.** Fail-open untuk baris yang tidak dimiliki pemegang scope mana pun. Ditolak; lead tenant-wide milik pemanggil tenant-wide.

## Konsekuensi

- Positif: pengurungan brand/kantor menjadi nyata untuk lead, dengan semantik yang sudah dikenal operator dari channel accounts dan inbox; default-deny dan deny-overrides-allow tak tersentuh; tanpa permission baru.
- Biaya: setiap rute beralamat id mendapat langkah muat-lalu-putuskan; daftar terkurung mendapat himpunan statement terbatas yang tak bergantung jumlah lead; satu trigger dan mungkin satu indeks.
- Negatif: pemanggil terkurung kehilangan visibilitas saat rollout (terencana, dilaporkan, dapat disaklar satu rilis). Saklar rollback pada dasarnya fail-open dan itulah sebabnya ia berumur pendek dan dilaporkan.

## Risiko

- **Sinyal keberadaan lewat dedupe intake.** `409` seragam tetap memberi tahu pemanggil terkurung bahwa kunci event sumber ada di scope lain. Diterima: tidak membawa data lead, dan alternatifnya (diam-diam membuat lead kedua) merusak jaminan intake idempoten ADR-0153.
- **Cakupan port hierarki.** Hanya `office` yang ter-resolve. Pipeline ber-scope tipe lain tak terlihat oleh pemanggil terkurung sampai ada resolver-nya; tenant harus men-scope pipeline ke kantor. Ditampilkan di laporan dampak.
- **Pengurungan lintas modul.** Pengurungan untuk brand WhatsApp kini juga mengurung CRM. Ini disengaja (satu definisi, bukan satu per modul) dan tugas komunikasi utama migrasi.
- **Pemotongan pada 200 kandidat** menyembunyikan baris, tidak menampilkan lebih banyak; pemanggil dengan lebih dari 200 scope yang dipegang melihat subset. Batas sama dengan modul lain.

## Keputusan pemilik (2026-12-07)

Pemilik menjawab kelima pertanyaan terbuka pada 2026-12-07 (dicatat di Issue #1739) dan memilih opsi yang disarankan pada setiap butir:

1. **Saklar rollback**: kirim `CRM_LEADS_SCOPE_ENFORCED` untuk satu rilis.
2. **`crm_follow_up`**: tugas atau aturan follow-up mewarisi scope lead untuk siapa yang boleh melihatnya, diputuskan di ADR tersendiri.
3. **Pemisahan permission**: pertahankan key `crm_leads.leads.*` yang ada tanpa backfill; tanpa key "lihat lead tenant-wide" tersendiri.
4. **Cakupan descendant**: `exact` + `descendant`, bukan `exact` saja.
5. **Duplikat intake untuk pemanggil terkurung**: `409` seragam tanpa data lead.

## Status implementasi (Issue #1739)

Diimplementasikan di branch `security/1739-crm-leads-business-scope`; keputusan di atas tidak berubah. Yang diselesaikan implementasi, agar pembaca berikutnya tidak perlu menemukannya lagi:

- **Di mana.** `crm-leads/application/lead-scope.ts` adalah satu-satunya tempat; setiap rute beralamat id memanggilnya sebelum pelari idempoten-nya, setiap daftar meneruskan pipeline tercakup ke query halamannya, dan loader admin mencapainya lewat aktor yang sama (`CrmLeadsScreenContext` membawa field bentuk-permintaan, sehingga layar yang melupakannya tidak dapat dikompilasi). Dua pertanyaan yang diajukan setiap modul pembatas baris (terbatas? scope apa yang dipegang, dengan turunannya?) pindah ke `identity_access/application/business-scope-confinement.ts` ("konsumen keempat" pada bagian 2); `channel_accounts` kini memanggilnya, bukan salinannya sendiri, dengan SQL yang sama.
- **Pemanggil seluruh-tenant tidak ditanya.** Evaluator menolak scope yang dipersyaratkan bila tak ada fakta yang mencakupnya, dan operator seluruh-tenant biasanya tak punya assignment sama sekali, jadi pemanggil seluruh-tenant (tidak terbatas DAN memegang kunci seluruh tenant) melewati pertanyaan scope; setiap pemanggil lain menanyakannya.
- **Scope pipeline yang tak ter-resolve** menyembunyikan lead-nya dari pemanggil terbatas (bagian 1) lewat resolve eksplisit per scope berbeda, karena evaluator sendirian tetap akan menerima scope tepat dari assignment usang untuk aksi non-berisiko-tinggi.
- **Pembuatan pipeline** tidak memeriksa scope sebelum perubahan ini (ADR berkata "tetap menolak", yang mengandaikan sudah): kini ia menjawab `422 SCOPE_UNRESOLVED` untuk scope yang tak dapat di-resolve hierarchy port. `sql/740` adalah trigger immutabilitas bagian 1.
- **Tanpa indeks.** Uji plan (`crm-leads-scope-query-budget.integration.test.ts`) menunjukkan `awcms_crm_leads_pipeline_category_idx` yang ada melayani `pipeline_id = ANY(covered)` lewat awalan `(tenant_id, pipeline_id, ...)`: tanpa sequential scan, entri indeks terbaca dalam kelipatan kecil baris tercakup meski lead tercakup adalah yang tertua. Bagian 6 hanya mengizinkan indeks bila perlu, jadi tidak ada yang ditambah.
- **Mem-publish revisi pipeline mengikuti scope pipeline (HIGH-1 audit pra-merge).** `POST /pipelines/{id}/revisions` membaca lead pipeline (`409 STAGES_IN_USE` menyebut stage yang terisi), memindahkannya (`stage_migrated`) dan menjawab berapa banyak, jadi ia permukaan lead dan TIDAK dikecualikan dari gerbang. Ia memutuskan `pipelineVisible` dengan guard `configure` SEBELUM runner idempoten: pemanggil yang terkurung pada satu kantor mendapat `404 Pipeline` yang sama dengan id tak dikenal untuk pipeline kantor lain DAN untuk pipeline seluruh tenant, tanpa kunci stage, tanpa hitungan, dan tanpa lead berpindah (juga pada replay `Idempotency-Key`). Pemanggil terkurung karenanya tidak dapat mem-publish revisi pipeline di luar scope-nya. Draf pertama gerbang mengecualikan rute ini ("baris lead tidak dibaca balik"); itu keliru.
- **Gerbang statis** `bun run crm-leads:scope:check` (dalam `bun run check`): rute dan loader DITEMUKAN dari pohon, jadi rute baru tercakup pada hari ia mendarat; ia menegaskan hitungannya sendiri tidak nol dan sama dengan hitungan yang ditemukan dikurangi pengecualian tertulis. Ia menerima SATU bentuk handler (`export const <METHOD> =`; `export async function`, `ALL`/`OPTIONS`/`HEAD`, re-export dan default export adalah temuan, tidak pernah dapat dikecualikan) dan menghitung helper hanya bila ia DIPANGGIL dalam kode yang dapat berjalan (dinilai setelah `Bun.Transpiler`: bukan di komentar, string, `if (false)` yang terlipat, setelah `return`, fungsi lokal yang tak dipakai, atau pernyataan tingkat-atas lain). Ia tidak dapat menilai apakah hasil panggilan dipakai; tes integrasi yang menilainya.
- **Bukti mutasi** sembilan kontrol bagian 9 dicatat pada pull request (setiap kontrol dirusak, tes yang disebut memerah, kontrol dipulihkan).
- **Terbatas, dengan dua biaya jujur.** Batas 200 membatasi DAFTAR (pemotongan hanya menyembunyikan); satu lead diputuskan chokepoint tanpa batas. Jumlah pernyataan daftar terbatas tidak tumbuh menurut jumlah lead tetapi tumbuh lebih dari linear menurut scope yang dipegang dan punya pipeline (setiap keputusan scope adalah panggilan chokepoint penuh; fakta business scope sengaja tidak dimemo). Terukur: 30 pernyataan untuk satu scope, 75 untuk tiga.
- **Tindak lanjut, tidak dikerjakan di sini (keputusan pemilik 2):** `crm_follow_up` mewarisi scope lead adalah ADR-nya sendiri (dilacak di isu terpisah).
- **Satu rilis.** `CRM_LEADS_SCOPE_ENFORCED` dan tiga suaranya (`security:readiness`, `config:validate`, log error pada pemakaian pertama) dihapus pada rilis setelah ini terbit.

## Adendum (Issue #1820, 8 Desember 2026): batasnya 25, dan arti pemotongan

Keputusan pemilik 8 Desember 2026 (mitigasi sekarang, memoisasi nanti). "Batas 200" pada butir di atas **digantikan oleh 25** (`MAX_COVERED_PIPELINES`): daftar terkurung mempertimbangkan paling banyak 200 kandidat scope yang dipegang tetapi menyaring pada paling banyak **25 pipeline tercakup** (yang aktif lebih dulu, lalu menurut id). Terukur sebagai pernyataan yang dieksekusi, biaya daftar sekitar keputusan x scope dipegang x 3,2: 401 untuk sepuluh scope, 2.501 untuk tiga puluh dan 4.841 untuk enam puluh setelah dibatasi; kasus terburuk sekitar 16.000 (25 keputusan x 200 kandidat), dibanding sekitar 10^5 pada batas lama. Semantiknya, agar pembaca berikutnya tidak menebak:

- Pemotongan hanya MENYEMBUNYIKAN lead dari daftar dan dari hitungan per tahap (keduanya memakai himpunan tercakup yang sama); tidak pernah menampilkan lebih, dan dicatat sekali per permintaan (`crm_leads.scope.covered_truncated`: id tenant, batas, jumlah kandidat, tanpa orang).
- Daftar yang MENYEBUT pipeline (`?pipelineId=`, filter pipeline di layar, dan hitungan per tahap pipeline bernama) memutuskan pipeline itu langsung lewat keputusan chokepoint yang sama, sehingga pipeline tercakup di luar batas tetap terdaftar dan terhitung tepat. Satu lead diputuskan chokepoint tanpa batas, seperti sebelumnya.
- Baris ALLOW dari probe kandidat daftar tidak ditulis ke decision log (`recordDecision: false`); deny selalu ditulis, dan keputusan satu-lead tetap mencatat keduanya.
- `includeDeleted`: setiap baris dinilai menurut keadaannya sendiri. Baris hidup mengikuti cakupan `leads.read`; baris terhapus mengikuti key yang membuka daftar terhapus (`leads.restore`, atau `leads.delete`). Key yang membuka pintu tidak pernah memperluas apa yang ditampilkan `leads.read` dan tidak melangkahi deny ABAC-nya (butir 3).
- Memoisasi fakta scope pemanggil di chokepoint (yang akan menghapus ketergantungan pada scope yang dipegang) adalah perubahan chokepoint dan butuh ADR sendiri; TIDAK diputuskan di sini.
