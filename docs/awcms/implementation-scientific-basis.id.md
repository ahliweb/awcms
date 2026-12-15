🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](implementation-scientific-basis.md)

<!-- i18n-source-hash: sha256:0febbe3896431b4cd410a9fca57962af7d587e93061b97ecc9002c7e44e0d440 -->

# Dasar ilmiah implementasi AWCMS — library, fitur, skrip, basis data

- Version: 0.1.0
- Date: 2026-12-12
- Status: REFERENSI. Pendamping [`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md), yang membahas aturan arsitekturnya. Dokumen ini membahas apa yang benar-benar ditemukan di repo pada empat sumbu. Tidak mengikat apa pun dan tidak menggantikan ADR mana pun.
- Scope: `main` pada commit `7b396344` (2026-12-12). Setiap angka di bawah dihasilkan perintah yang dikutip di sebelahnya, pada checkout commit itu.
- Daftar otoritatif ada di tempat lain: dokumen ini menjelaskan dan menyitir; ia tidak menggantikan inventori tergenerasi yang disebut di §1.
- Document changeset: versi pertama.

## 1. Di mana daftar otoritatifnya, dan mengapa dokumen ini bukan salah satunya

Empat inventori di repo ini **digenerasi** dari kode dan diregenerasi oleh
gerbang. Itulah kebenaran tentang _apa yang ada_:

| Inventori tergenerasi                                      | Mencakup                   | Diregenerasi dan digerbangi                   |
| ---------------------------------------------------------- | -------------------------- | --------------------------------------------- |
| [`repo-inventory.md`](repo-inventory.md)                   | struktur repo              | `bun run repo:inventory:check`                |
| [`../../scripts/README.id.md`](../../scripts/README.id.md) | setiap skrip di `scripts/` | `bun run scripts:inventory:check`             |
| [`api-reference.md`](api-reference.md)                     | permukaan REST             | `bun run api:docs:check`                      |
| `module-composition-inventory.json`                        | komposisi modul            | `bun run modules:composition:inventory:check` |

Dokumen ini sengaja **tidak** mendaftar berkas, endpoint, atau skrip satu per
satu. Daftar tulis-tangan atas fakta tergenerasi menjadi basi di antara commit
yang menulisnya dan commit berikutnya yang mengubah kodenya, dan repo ini sudah
memperlakukan mode gagal itu sebagai cacat yang layak digerbangi. Yang ditulis
di sini justru bagian yang tidak bisa dihasilkan generator: _mengapa_
inventorinya tampak seperti itu, dan karya terbit apa yang menjadi dasar
pilihannya.

Karena itu angka diberikan sebagai pengukuran beserta perintah dan commit-nya,
bukan sebagai daftar yang dipelihara.

## 2. Library: permukaan dependensi berisi dua

**Yang ditemukan.** `package.json` pada commit ini mendeklarasikan **2
dependensi runtime** dan **9 dependensi pengembangan**:

- runtime: `astro ^7.4.14`, `@astrojs/node ^11.1.15`
- pengembangan: `typescript`, `prettier`, `prettier-plugin-astro`,
  `@playwright/test`, `@axe-core/playwright`, `@changesets/cli`, `ajv`, `yaml`,
  `@types/bun`

Itulah seluruh permukaan pihak ketiga dari platform ERP dan konten 40 modul.
Tidak ada framework web, tidak ada ORM, tidak ada query builder, tidak ada
library validasi, tidak ada library tanggal, tidak ada library kripto, dan tidak
ada klien HTTP di antara dependensi runtime.

**Yang menggantikannya.** Primitif milik runtime sendiri, dihitung dengan
`grep -rl <simbol> src/ scripts/ --include='*.ts'` pada commit ini:

| Primitif           | Berkas | Menggantikan                          |
| ------------------ | -----: | ------------------------------------- |
| `Bun.SQL`          |    586 | ORM atau query builder                |
| `node:crypto`      |     75 | library kripto                        |
| `Bun.CryptoHasher` |     13 | pembantu hashing                      |
| `Bun.password`     |      5 | library hashing kata sandi (Argon2id) |
| `Bun.serve`        |      3 | library server HTTP                   |

**Dasarnya.** Setiap dependensi adalah keputusan percaya yang transitif dan satu
entri pada permukaan serang, dan kompromi rantai pasok satu dekade terakhir
datang lewat dependensi yang masing-masing tampak wajar. Menjaga permukaan
runtime pada dua paket adalah bentuk mitigasi terkuat yang tersedia, dan itu
juga yang membuat pemakuan serta atestasi pada
`architecture-scientific-basis.id.md` §3.13 bisa dikerjakan: provenance untuk
dua paket adalah pernyataan yang benar-benar bisa diperiksa.

Biayanya eksplisit dan dibayar di repo ini: fitur yang biasanya disediakan
library ditulis di sini, jadi menjadi tanggungan repo ini untuk mengujinya dan
membuatnya benar. `Bun.SQL` muncul di 586 berkas hanya aman karena predikat
tenancy, pengikatan parameter, dan aturan kepemilikan tabel sendiri digerbangi
(`bun run db:tenant-context:check`, `bun run db:jsonb-binding:check`,
`bun run modules:table-writes:check`), bukan diserahkan ke setiap tempat
pemanggilan.

**Catatan.** "Dependensi sedikit" bukan "tanpa risiko rantai pasok": Astro
membawa pohon transitifnya sendiri, dan `bun run deps:audit:check`,
`bun run deps:license:check`, serta `bun run deps:held-back:check` ada justru
karena dua paket terdeklarasi itu bukan keseluruhan ceritanya.

## 3. Fitur: 40 modul, dan aturan yang menjaganya tidak melebur

**Yang ditemukan.** 41 direktori di bawah `src/modules/`, yang **40 di antaranya
modul** — `_shared` tidak punya `module.ts` dan bukan modul. Dengan pengelompokan
yang dipakai [`../ARCHITECTURE.id.md`](../ARCHITECTURE.id.md):

- **Fondasi:** `identity-access`, `tenant-admin`, `profile-identity`,
  `module-management`, `logging`, `sync-storage`, `workflow-approval`,
  `reporting`, `email`, `domain-event-runtime`
- **Website dan konten:** `blog-content`, `theming`, `media-library`,
  `site-search`, `seo-distribution`, `comments`, `newsletter`,
  `social-publishing`, `visitor-analytics`, `form-drafts`, `tenant-domain`,
  `site-profile`, `website-engagement`, `data-lifecycle`
- **Bisnis dan ERP:** `inventory`, `procurement`, `tax`, `hr-workforce`,
  `hr-commission`, `booking`, `crm-leads`, `crm-follow-up`
- **Pesan dan kanal:** `omnichannel-inbox`, `channel-accounts`,
  `telegram-delivery`, `telegram-engagement`, `whatsapp-delivery`,
  `push-delivery`
- **Lainnya:** `idn-admin-regions`, `omes-control`

**Dasarnya.** Modul di sini bukan konvensi folder; ia descriptor yang
mendeklarasikan tabel, rute, job, konsumer event, izin, dan fragmen kontrak
modulnya, dan deklarasi itu diperiksa terhadap kodenya
(`bun run modules:dag:check`, `bun run modules:routes:check`,
`bun run modules:jobs:check`, `bun run domain-events:consumers:check`). Inilah
kriteria penyembunyian informasi pada `architecture-scientific-basis.id.md` §3.1
yang dibuat dapat dieksekusi: batasnya ditegakkan gerbang, bukan diingat
pereview, karena batas yang tidak diukur apa pun adalah batas yang terkikis.

Arah dependensinya adalah graf asiklik terdeklarasi, dan itulah yang membuat 40
modul menjadi komposisi ketimbang bola lumpur; sebuah siklus adalah kegagalan
gerbang, bukan bahan diskusi desain.

**Catatan.** Jumlah modul bukan kematangan kapabilitas. Beberapa modul sengaja
tipis, dan `../ARCHITECTURE.id.md` bagian status implementasi adalah dokumen yang
menyatakan mana saja — dokumen ini tidak, dan tidak boleh dibaca sebagai klaim
kelengkapan.

## 4. Skrip: 217 titik masuk, 80 di antaranya gerbang

**Yang ditemukan.** `package.json` mendeklarasikan **217 skrip** dan `scripts/`
memuat **187** berkas `.ts`/`.mjs`. **80** skrip berakhiran `:check`
(`grep -cE '^\s+"[a-z0-9:-]+:check":' package.json`), dan semuanya berjalan
dalam satu rantai di bawah `bun run check`.

Tiga keluarga layak disebut, karena bukan itu yang diharapkan pembaca dari
sebuah direktori skrip:

1. **Gerbang kontrak dan registry** — permukaan OpenAPI/AsyncAPI, izin,
   komposisi modul, registry daur hidup data, registry pemisahan tugas. Semuanya
   menegaskan bahwa deklarasi dan kode sepakat.
2. **Gerbang invarian basis data** — konteks tenant, work class, `search_path`
   fungsi, indeks foreign key, pengikatan jsonb, transaksi yang menelan galat.
   Semuanya menegaskan sifat SQL yang tidak terlihat type checker.
3. **Gerbang konsistensi-diri** — bahwa setiap langkah `ci.yml` dicerminkan di
   runner lokal, bahwa sebuah workflow tidak menyebut berkas tes root yang tidak
   ber-DB-gate, bahwa dokumentasi tidak menggambarkan keadaan yang sudah
   ditinggalkan kodenya, bahwa skill cocok dengan kode yang dideskripsikannya
   ([ADR-0062](../adr/0062-skills-are-gated-against-the-code-they-describe.md)).

**Dasarnya.** Semua ini adalah architecture fitness function: pengukuran yang
dapat dieksekusi atas karakteristik yang ingin dipertahankan, dengan premis
bahwa maksud memudar dan perhatian review terbatas. Keluarga ketiga yang paling
menarik, dan dasarnya adalah argumen yang sama yang diterapkan secara
reflektif — dokumentasi dan konfigurasi CI adalah artefak yang melenceng dari
kode persis seperti kode melenceng dari desainnya, jadi keduanya pun
digerbangi. Repo ini pernah tersandung kelencengan itu dan kini menggerbanginya;
`bun run check:docs` yang menolak penanda konflik yang ter-commit adalah akibat
langsungnya.

**Catatan.** 80 gerbang adalah biaya sekaligus kontrol: rantainya panjang, dan
`bun run check` bukan loop cepat. Pembungkus CI lokal ada karena menjalankan
seluruh rantai di workstation tidak selalu langkah yang tepat, dan gerbang yang
rutin dilewati tidak melindungi apa pun.

## 5. Basis data: 401 migrasi, 298 tabel, dan satu role per job

**Yang ditemukan,** semuanya pada commit ini:

| Ukuran                                 | Nilai | Perintah                                                                  |
| -------------------------------------- | ----: | ------------------------------------------------------------------------- |
| Migrasi terterap di `sql/`             |   401 | `ls sql/*.sql \| wc -l`                                                   |
| Tabel berbeda yang dibuat              |   298 | `grep -rhoE 'CREATE TABLE (IF NOT EXISTS )?awcms_[a-z_]+' sql/*.sql`      |
| Tabel ber-`ENABLE` **dan** `FORCE` RLS |   276 | `grep -rhoE 'ALTER TABLE … (ENABLE\|FORCE) ROW LEVEL SECURITY' sql/*.sql` |
| Ekstensi PostgreSQL                    |     3 | `pgcrypto`, `pg_trgm`, `btree_gist`                                       |

**Migrasi immutable begitu diterapkan.** Koreksi adalah berkas baru, tidak
pernah penyuntingan berkas lama. Ini aturan hanya-tambah
`architecture-scientific-basis.id.md` §3.6 yang diterapkan pada riwayat skema,
dan itulah yang membuat lingkungan yang sudah ter-deploy dan yang baru mencapai
skema sama lewat jalan yang sama.

**Satu role `NOLOGIN` per job, bukan satu superuser aplikasi.** Role seperti
`awcms_booking_expiry`, `awcms_abac_policy_version_bump`, dan
`awcms_channel_claim_locator` ada supaya job terjadwal memegang tepat privilese
yang dibutuhkan satu tugasnya, dan
`bun run db:expected-privileges:check` memaku himpunan grant-nya sehingga
pelebaran menjadi kegagalan gerbang, bukan perubahan diam-diam. Ini privilese
minimum di lapisan basis data; alternatifnya — setiap job sebagai
`awcms_app` — akan membuat kompromi role aplikasi setara kompromi total.

**Ketiga ekstensi itu dipilih, bukan kebetulan.** `pgcrypto` untuk primitif
kriptografis di dalam basis data, `pg_trgm` untuk kemiripan trigram di belakang
pencarian, dan `btree_gist` untuk exclusion constraint yang menggabungkan
kesetaraan dengan rentang — mekanisme yang menegakkan "tidak ada dua booking
bertumpang waktu pada sumber daya yang sama" sebagai invarian basis data, bukan
sebagai logika aplikasi yang berlomba. Mengungkapkan aturan tumpang itu sebagai
constraint adalah prinsip well-formed transaction §3.5: invariannya dipegang
penyimpan data, jadi tidak ada jalur kode yang bisa melewatinya.

**Catatan.** 298 tabel dibuat dikurangi 276 yang ber-RLS paksa bukan berarti 22
tabel tenant tanpa perlindungan: selisihnya mencakup tabel bercakupan platform
dan tabel rujukan yang tenancy tingkat-baris bukan model yang tepat untuknya.
Tabel mana masuk kelas mana dijawab `bun run db:work-class:check` dan registry
work-class, bukan dengan mengurangkan dua angka ini. Pembaca yang tergoda
melakukan pengurangan itu sebaiknya menjalankan gerbangnya.

## 6. Yang tidak ditetapkan dokumen ini

- Ia **bukan** inventori. Dokumen tergenerasi di §1 adalah inventorinya, dan
  mereka menang pada setiap ketidaksepakatan tentang apa yang ada.
- Angkanya adalah **pengukuran pada satu commit**, bukan figur yang dipelihara.
  Semuanya akan salah begitu kodenya bergerak, dan itulah sebabnya setiap angka
  membawa perintahnya: pembaca bisa menjalankannya ulang ketimbang
  memercayainya.
- **Tidak ada klaim performa di sini.** Jumlah dependensi, jumlah modul, dan
  jumlah tabel tidak mengatakan apa pun tentang latensi atau kapasitas; lihat
  `architecture-scientific-basis.id.md` §3.12 dan §4 untuk alasan angka uji
  beban repo ini hanya indikatif.
- Rujukan di §7 dibagi dengan dokumen pendampingnya, yang membawa bibliografi
  penuh dan status verifikasi per rujukan.

## 7. Rujukan khusus dokumen ini

Rujukan arsitektur ada di
[`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md) §5,
beserta status verifikasinya. Karya yang menjadi sandaran dokumen ini di luar
daftar itu:

| Rujukan                                                                                                                                                             | Dasar bagi                      | Status                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------- |
| Ford, N., Parsons, R. dan Kua, P. (2017), Building Evolutionary Architectures, O'Reilly                                                                             | §4, fitness function            | catatan kanonik, tidak dibuka ulang |
| Parnas, D. L. (1972), On the Criteria To Be Used in Decomposing Systems into Modules, CACM 15(12):1053–1058                                                         | §3, batas modul                 | catatan kanonik, tidak dibuka ulang |
| Saltzer, J. H. dan Schroeder, M. D. (1975), The Protection of Information in Computer Systems, Proceedings of the IEEE 63(9):1278–1308                              | §5, privilese minimum per role  | catatan kanonik, tidak dibuka ulang |
| Clark, D. D. dan Wilson, D. R. (1987), A Comparison of Commercial and Military Computer Security Policies, IEEE Symposium on Security and Privacy                   | §5, invarian dipegang penyimpan | catatan kanonik, tidak dibuka ulang |
| Torres-Arias, S., Afzali, H., Kuppusamy, T. K., Curtmola, R. dan Cappos, J. (2019), in-toto: Providing farm-to-table guarantees for bits and bytes, USENIX Security | §2, provenance rantai pasok     | catatan kanonik, tidak dibuka ulang |
| PostgreSQL Global Development Group, dokumentasi PostgreSQL: Row Security Policies; `pgcrypto`; `pg_trgm`; `btree_gist`; Exclusion Constraints                      | §5                              | catatan kanonik, tidak dibuka ulang |

## 8. Dokumen terkait

- [`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md) — aturan arsitektur dan bibliografi penuhnya.
- [`../ARCHITECTURE.id.md`](../ARCHITECTURE.id.md) — apa yang ada di kode sekarang, dan celah yang tersisa.
- [`repo-inventory.md`](repo-inventory.md), [`../../scripts/README.id.md`](../../scripts/README.id.md), [`api-reference.md`](api-reference.md) — inventori tergenerasi.
- [`../research/security-performance-review-2026-12-11.id.md`](../research/security-performance-review-2026-12-11.id.md) — tinjauan keamanan dan performa titik-waktu.

## Changelog

### 2026-12-12 - v0.1.0

- Versi pertama. Mencatat yang ditemukan di `main` pada `7b396344` untuk library (2 dependensi runtime), fitur (40 modul), skrip (217 titik masuk, 80 gerbang), dan basis data (401 migrasi, 298 tabel, 276 ber-RLS paksa, 3 ekstensi), masing-masing dengan perintah yang menghasilkan angkanya dan dasar terbit pilihannya. Menunjuk inventori tergenerasi sebagai yang otoritatif ketimbang menyatakannya ulang.
