🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](architecture-scientific-basis.md)

<!-- i18n-source-hash: sha256:ced4adbe5772aa8e7ab6b8007846152b66e149f5dcd55208fd592859f5c652b2 -->

# Dasar ilmiah arsitektur AWCMS

- Version: 0.1.0
- Date: 2026-12-12
- Status: REFERENSI. Mencatat dasar terbit dari keputusan yang sudah diambil. Dokumen ini tidak mengambil keputusan, tidak mengubahnya, dan tidak menggantikan ADR mana pun.
- Scope: fondasi yang benar-benar ditegakkan di `main`, masing-masing dihitung atau dibaca ulang di repo, bukan disalin dari dokumen lain.
- Evidence snapshot: `main` pada commit `7b396344` (2026-12-12). Angka di §3 dihasilkan perintah yang dikutip di sebelahnya.
- Document changeset: versi pertama.

## 1. Dokumen ini apa, dan bukan apa

Setiap aturan di repo ini dipilih dengan alasan, dan sebagian besar alasan itu
sudah diterbitkan orang lain lebih dulu. Dokumen ini memetakan aturan ke karya
asalnya, supaya pembaca menilai aturannya dari isinya, bukan dari usianya di
repo.

Tiga batas cara membacanya, karena salah membaca ketiganya justru membuat
dokumen ini merugikan:

1. **ADR mengikat; sitasi tidak.** Bila dokumen ini berbeda dengan sebuah ADR,
   ADR yang menang dan dokumen inilah yang keliru. Sebuah makalah tidak bisa
   mengesahkan perubahan di sini — hanya ADR yang bisa, sesuai
   [`GOVERNANCE.md`](../../GOVERNANCE.md).
2. **Sitasi bukan bukti bahwa kodenya benar.** Ia menjelaskan maksudnya. Apakah
   maksud itu berlaku di repo ini ditentukan gerbang yang disebut di setiap
   baris, oleh tes, dan oleh review — bukan oleh rujukannya.
3. **Kesesuaian dengan literatur tidak diklaim bila memang tidak ada.** Bagian 4
   mendaftar tempat-tempat di mana repo ini sadar melakukan hal yang tidak akan
   didukung karya yang disitir, beserta alasannya. Bagian itu bagian paling
   jujur dari dokumen ini dan sebaiknya dibaca sebelum §3.

## 2. Bagaimana rujukan diverifikasi

Daftar rujukan membusuk tanpa suara: penulis, tahun, dan DOI yang masuk akal
bisa salah di setiap detail dan tetap terlihat benar. Karena itu setiap entri di
§5 membawa statusnya sendiri, dan status itu tentang apa yang benar-benar
dilakukan saat menyiapkan dokumen ini:

- **terverifikasi (pencarian, 2026-12-12)** — judul, penulis, tempat terbit, dan
  tahun dikonfirmasi terhadap daftar milik penerbit atau badan standarnya
  sendiri pada sesi ini.
- **catatan kanonik, tidak dibuka ulang** — disitir dari catatan bibliografi
  baku tanpa membuka halaman penerbit pada sesi ini. Ini karya-karya mapan yang
  detailnya stabil, tetapi statusnya menyatakan terang-terangan bahwa hari ini
  tidak ada pemeriksaan.

Tidak ada entri di §5 yang diklaim dibaca utuh saat menulis ini, dan tidak ada
temuan di repo ini yang bersandar pada rujukan saja.

## 3. Pilar-pilarnya, dan asal masing-masing

Setiap subbagian menyatakan apa yang benar-benar dilakukan repo, bagaimana itu
diperiksa, dan dasar terbitnya.

### 3.1 Modular monolith, bukan sistem terdistribusi

**Yang dilakukan repo.** 40 modul di bawah `src/modules/` (41 direktori; `_shared` tidak punya `module.ts` dan bukan modul), masing-masing
memiliki tabel, rute, job, dan fragmen kontraknya sendiri, dikomposisikan dalam
satu unit deploy. Kolaborasi antarmodul lewat capability port
([ADR-0011](../adr/0011-capability-ports-for-cross-module-collaboration.md)), dan
tidak ada modul yang menulis tabel modul lain — ditegakkan
`bun run modules:table-writes:check`.

**Dasarnya.** Kriteria dekomposisi Parnas adalah penyembunyian informasi: batas
modul seharusnya menyembunyikan keputusan yang mungkin berubah, bukan mencerminkan
satu langkah pada diagram alur. Itu pernyataan tentang _kopling_, dan terpenuhi
tanpa mendistribusikan sistem. Nasihat dari literatur microservices sendiri
menunjuk arah yang sama untuk sistem pada tahap ini: mulai dari monolith, dan
ekstraksi hanya atas bukti. [ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)
menetapkan modular monolith; ADR-0013 §7 (sebagian sudah digantikan, tetap
disitir untuk hal ini) menjaga ambang buktinya.

**Catatan.** Penyembunyian informasi membeli kemudahan berubah, bukan
kemandirian deploy maupun isolasi kegagalan. Repo ini punya yang pertama dan
tidak mengklaim dua lainnya.

### 3.2 Isolasi multi-tenant di dalam satu basis data

**Yang dilakukan repo.** **276 tabel berbeda** membawa sekaligus `ENABLE ROW
LEVEL SECURITY` dan `FORCE ROW LEVEL SECURITY` di 401 migrasi pada `sql/`
(dihitung dengan `grep -rhoE 'ALTER TABLE [a-z_."]+ (ENABLE|FORCE) ROW LEVEL
SECURITY' sql/*.sql`, lalu dihilangkan duplikat per nama tabel; kedua hitungan
sama-sama 276). Tenant disetel dengan `SET LOCAL` di dalam transaksi setelah
validasi UUID, dan itulah yang membuatnya aman di bawah pooling mode transaksi;
`bun run db:tenant-context:check` menggerbangi hal itu.

**Dasarnya.** Pola tenancy satu skema satu basis data dengan predikat penyaring
baris adalah yang termurah dari tiga pola data multi-tenant klasik dan yang
menskala untuk banyak tenant kecil; imbalannya, isolasi menjadi sifat predikat,
bukan sifat instans. `FORCE` penting karena PostgreSQL secara bawaan
mengecualikan pemilik tabel dari kebijakan RLS-nya sendiri, jadi tanpanya
kebijakan itu bukan batas seperti yang terlihat.
[ADR-0003](../adr/0003-postgresql-rls-multi-tenant.md).

**Catatan.** Dengan satu basis data, satu kebijakan yang hilang menjadi cacat
lintas-tenant, bukan cacat lokal. Repo ini menjawabnya dengan pertahanan
berlapis (`FORCE`, role `NOLOGIN` sempit tanpa `BYPASSRLS`, satu titik cekik
otorisasi) ketimbang pemisahan instans, dan itu biaya yang diterima sengaja,
bukan celah.

### 3.3 Default-deny, privilese minimum, bawaan yang gagal-aman

**Yang dilakukan repo.** Setiap endpoint non-publik menolak kecuali ada izin
yang diberikan secara positif; penolakan ABAC menang atas pemberian; satu titik
cekik mengevaluasi penangguhan, entitlement, cakupan platform, akses
terdelegasi, pendaftaran MFA, ABAC, dan pemisahan tugas sebelum izin apa pun
dibaca (`bun run access:chokepoint:check`). Setiap fungsi `SECURITY DEFINER`
memaku `search_path`-nya (`bun run db:function-search-path:check`).

**Dasarnya.** Prinsip desain Saltzer dan Schroeder, khususnya _fail-safe
defaults_ (keputusan akses berdasar izin, bukan pengecualian), _least
privilege_, _complete mediation_ (setiap akses diperiksa, lewat satu mekanisme),
dan _economy of mechanism_. Titik cekik itu adalah complete mediation;
`search_path` yang dipaku adalah prinsip sama yang diterapkan pada resolusi
nama, di mana tuas penyerang adalah objek yang menaungi, bukan pemeriksaan yang
hilang. [ADR-0004](../adr/0004-rbac-abac-default-deny.md).

### 3.4 RBAC dulu, lalu ABAC di atasnya

**Yang dilakukan repo.** Role membawa izin; evaluator ABAC dinamis menambahkan
kondisi atribut dengan presedensi penolakan dan cache
([ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)).

**Dasarnya.** Model RBAC memberi role sebagai satuan administrasi, dan itulah
sebabnya izin tidak diberikan kepada pengguna satu per satu. ABAC menjawab apa
yang tidak bisa diungkapkan RBAC — keputusan yang bergantung pada recordnya,
waktunya, atau relasinya — dan panduan NIST sendiri memasangkan keduanya, bukan
menggantikan salah satunya. Presedensi penolakan adalah fail-safe default §3.3
yang dinyatakan ulang untuk komposisi kebijakan.

**Catatan.** Panduan NIST juga tegas bahwa keluwesan ABAC berbiaya pada
keteraudi tan: satu himpunan kebijakan bisa menjadi sulit dinalar. Repo ini tidak
punya bukti terperiksa-mesin untuk himpunan kebijakannya; yang ada adalah tes,
log keputusan, dan gerbang penegakan izin. Itu mitigasi, bukan bukti.

### 3.5 Pemisahan tugas dan transaksi yang terbentuk baik

**Yang dilakukan repo.** Registry pemisahan tugas, digerbangi
`bun run identity-access:sod-registry:check`, menjaga aktor yang menyiapkan
tindakan berbeda dari yang menyetujuinya untuk kasus-kasus terdaftar. Data
akuntansi yang sudah diposting bersifat immutable dan dikoreksi hanya lewat
entri baru ([ADR-0005](../adr/0005-soft-delete-and-immutability.md)).

**Dasarnya.** Model integritas komersial Clark dan Wilson, yang dua
mekanismenya adalah _well-formed transactions_ (data berubah hanya lewat
prosedur yang memelihara invariannya) dan _separation of duty_ (tidak ada satu
orang yang bisa sekaligus memulai dan mengesahkan). Model inilah yang cocok
untuk sistem back-office atau ERP, di mana ancamannya adalah orang dalam yang
berwenang melakukan perubahan yang tidak berwenang, bukan model kerahasiaan
militer.

**Catatan.** Pemisahan tugas berlaku untuk kasus di dalam registry, bukan
global. Registry itulah pernyataan cakupannya; kasus yang tidak ada di dalamnya
tidak tercakup, dan gerbangnya memeriksa integritas registry, bukan
kelengkapannya.

### 3.6 Riwayat hanya-tambah, dan kenapa uang bukan float

**Yang dilakukan repo.** Record yang sudah diposting immutable; ledger bersifat
hanya-tambah dengan `SELECT`+`INSERT` dipaku dan
`UPDATE`/`DELETE`/`TRUNCATE` dicabut; uang disimpan sebagai `bigint`, bilangan
rasional, atau `numeric`, tidak pernah float biner.

**Dasarnya.** Aturan koreksi-lewat-entri-baru adalah sifat audit milik
pembukuan berpasangan itu sendiri, jauh mendahului komputasi, dan perlakuan
literatur pemrosesan transaksi atas log tahan-lama mengatakan hal yang sama
dengan alasan yang sama: riwayat yang bisa Anda tulis ulang bukan bukti. Float
biner dikecualikan karena pecahan desimal seperti 0,1 tidak punya representasi
biner eksak, sehingga penjumlahan mata uang berulang mengakumulasi galat —
aritmetika IEEE 754 itu benar, tetapi ia aritmetika yang salah untuk uang.

### 3.7 Outbox transaksional dan idempotency, bukan transaksi terdistribusi

**Yang dilakukan repo.** Efek eksternal ditulis ke outbox dalam transaksi yang
sama dengan perubahan state, lalu diklaim worker dengan `FOR UPDATE SKIP
LOCKED`, lease, backoff, dan jalur dead-letter. Mutasi berisiko tinggi wajib
memakai kunci idempotency. [ADR-0006](../adr/0006-offline-first-sync-outbox.md),
[ADR-0074](../adr/0074-push-delivery-is-a-second-outbox.md),
[ADR-0077](../adr/0077-one-outbox-sync-pull-reads-domain-events.md).

**Dasarnya.** Argumen Helland bahwa aplikasi yang melintasi lebih dari satu
lingkup serialisabilitas tidak bisa punya transaksi terdistribusi dan karena itu
harus dibangun dari _pesan at-least-once ditambah handler idempoten_; Sagas
untuk pekerjaan panjang yang dikompensasi transaksi berikutnya, bukan
di-rollback; serta literatur pola pesan untuk bentuk outbox dan dead-letter itu
sendiri.

**Catatan.** Ini memberi pengiriman at-least-once, bukan exactly-once.
Exactly-once tidak tercapai di sini dan tidak diklaim di mana pun di repo ini;
yang membuatnya _berperilaku_ seolah begitu adalah kunci idempotency, jadi
handler yang diam-diam kehilangan idempotency mengubah catatan teoretis ini
menjadi posting ganda.

### 3.8 Online-first, dengan offline sebagai ketahanan

**Yang dilakukan repo.** Online adalah jalur utama; operasi offline dan LAN
adalah mode ketahanan
([ADR-0035](../adr/0035-awcms-online-first-erp-saas-superset-repositioning.md),
menyempurnakan [ADR-0034](../adr/0034-awcms-family-direct-use-templates-and-derived-pathway-removal.md)).
Konflik sinkronisasi dicatat di tabel konflik untuk diselesaikan, dengan
penyelesaiannya diaudit.

**Dasarnya.** Teorema CAP sebagaimana diformalkan Gilbert dan Lynch: di bawah
partisi jaringan sebuah sistem memilih konsistensi atau ketersediaan, dan
pilihan itu keputusan desain, bukan kualitas. PACELC menambahkan bagian yang
lebih penting pada operasi normal — bahkan tanpa partisi, ada imbal-balik
latensi/konsistensi. Teorema CALM mempertajam kapan koordinasi bisa dihindari
sama sekali: komputasi monoton tidak memerlukannya.

**Catatan, dan yang ini penting.** Repo ini **tidak** mengimplementasikan
conflict-free replicated data type. ADR-0006 bernama "offline-first", yang
terbaca sebagai klaim lebih kuat daripada yang dilakukan kodenya: konflik
dideteksi dan diantrekan untuk diselesaikan, bukan digabung otomatis dengan
sifat konvergensi yang terbukti. CRDT disitir di sini sebagai standar untuk
mengukur celah itu, bukan sebagai sesuatu yang diimplementasikan.

### 3.9 API dan event yang berkontrak lebih dulu

**Yang dilakukan repo.** OpenAPI untuk REST dan AsyncAPI untuk domain event,
dimiliki per modul, dikomposisikan menjadi bundle deterministik, dan dijaga
sinkron oleh gerbang (`bun run api:spec:check` di antaranya). Kontrak, package,
dan module descriptor diversikan independen
([ADR-0008](../adr/0008-independent-contract-and-module-versioning.md),
[ADR-0026](../adr/0026-modular-openapi-ownership-and-composition.md)).

**Dasarnya.** Batasan uniform interface dan self-descriptive message pada REST
sebagaimana awalnya didefinisikan; versioning independen mengikuti dari
memperlakukan kontrak, bukan unit deploy, sebagai satuan kompatibilitas.

### 3.10 Zero trust, dan jaringan sebagai bukan bukti apa pun

**Yang dilakukan repo.** Tidak ada permintaan yang dipercaya karena ia internal;
panggilan ke penyedia lewat fetch aman-SSRF yang membuang header kredensial saat
lintas origin; tanda tangan webhook diverifikasi atas byte mentah dengan
perbandingan tahan-waktu, dan tenant berasal dari token tersimpan, bukan dari
payload.

**Dasarnya.** Arsitektur zero trust NIST: kepercayaan tidak pernah diberikan
karena lokasi jaringan, dan setiap permintaan diautentikasi serta diotorisasi
atas dirinya sendiri. Menurunkan tenant dari token tersimpan ketimbang dari
pesannya adalah prinsip yang sama di lapisan data: payload adalah pernyataan
pemanggil, bukan fakta.

### 3.11 Primitif autentikasi, lewat standar bukan lewat penemuan sendiri

**Yang dilakukan repo.** Passkey lewat WebAuthn dengan subset CBOR dan
allow-list algoritma (ES256, EdDSA, RS256); OAuth/OIDC dengan PKCE S256, nonce,
state sekali-pakai ter-hash yang terikat tenant; hashing kata sandi dengan
Argon2id; token sesi opak 256-bit yang disimpan hanya sebagai SHA-256
ber-namespace.

**Dasarnya.** Rekomendasi WebAuthn W3C; PKCE (RFC 7636) terhadap penyadapan
authorization code; OAuth 2.0 Security Best Current Practice (RFC 9700, BCP 240,
Januari 2025 — yang memperbarui RFC 6749, 6750, dan 6819 serta mendeprekasi
beberapa mode sebagai tidak aman); Argon2 (RFC 9106) sebagai fungsi memory-hard,
dipilih supaya keuntungan penyerang pada perangkat paralel dibatasi memori,
bukan aritmetika.

**Catatan.** Repo ini memaku verifier pada algoritma yang sudah diukurnya dan
menolak sisanya; itu sengaja, dan artinya algoritma baru adalah perubahan kode,
bukan perubahan konfigurasi. Sejak butir 8 #1608, tes-tes ini juga berjalan di
lantai Bun yang dinyatakan, sehingga klaim "lantai bisa memverifikasi passkey"
diperiksa di setiap pull request, bukan diasumsikan.

### 3.12 Performa: latensi ekor, dan kejujuran soal uji beban

**Yang dilakukan repo.** Batas terburuk per input dinyatakan sebagai maksimum
dan p99, bukan rata-rata (`tests/webauthn-gate-hardening.test.ts`). Uji beban
sekali-pakai repo ini dilabeli _indikatif_ dan tidak menetapkan baseline yang
diterima; `docs/awcms/load-testing.md` mencatat itu secara eksplisit.

**Dasarnya.** Uraian Dean dan Barroso tentang latensi ekor: pada skala besar
rata-rata menyembunyikan perilaku yang dialami pengguna, karena permintaan yang
menyebar menunggu komponen terlambatnya, sehingga ekor itulah layanannya. Hasil
Schroeder, Wierman, dan Harchol-Balter adalah alasan uji beban itu hanya
indikatif — model beban terbuka dan tertutup menghasilkan perilaku yang _sangat_
berbeda, dan harness tertutup (pengguna virtual tetap) tidak bisa dibaca sebagai
pernyataan kapasitas dunia terbuka. Hukum Little membatasi arti pengukuran
semacam itu.

**Catatan.** Angka p99 di repo ini adalah batas tes unit pada satu mesin, bukan
tingkat layanan produksi. Ia membuktikan gerbang regresi, bukan klaim kapasitas,
dan §4 menjaga pembedaan itu.

### 3.13 Rantai pasok: build sebagai bukti

**Yang dilakukan repo.** Setiap `uses:` di workflow dipaku ke SHA commit
40 karakter — diverifikasi dengan mencocokkan semua rujukan `uses:` dan tidak
menemukan satu pun pengecualian berbentuk tag pada commit ini. Image runtime
distroless, dipaku per digest, dan berjalan sebagai non-root. Rilis membawa dua
SBOM CycloneDX, tanda tangan keyless, dan atestasi provenance build; skrip
lifecycle dependensi tidak berjalan secara bawaan.

**Dasarnya.** Literatur dan praktik integritas rantai pasok: atestasi provenance
untuk _bagaimana_ sebuah artefak dibangun, model penandatanganan bersandar
transparency log sehingga tanda tangan dapat diverifikasi tanpa kunci
berumur-panjang penandatangannya, dan bill of materials terbaca-mesin sehingga
isi sebuah artefak menjadi fakta yang bisa dikueri. Memaku per digest ketimbang
per tag adalah soal rujukan yang bisa berubah: tag adalah nama, dan nama bisa
dipindahkan.

### 3.14 Gerbang-gerbangnya adalah fitness function

**Yang dilakukan repo.** 80 skrip `*:check` (dihitung di `package.json`)
berjalan dalam satu rantai `bun run check`, mencakup kontrak, kontrol akses,
tenancy, daur hidup data, dokumen, lisensi, dan lainnya. Beberapa di antaranya
mengawasi _konsistensi_ repo, bukan perilakunya — bahwa setiap langkah `ci.yml`
dicerminkan di runner lokal, bahwa sebuah workflow tidak menyebut berkas tes
yang tidak ber-DB-gate, bahwa dokumentasi tidak menggambarkan keadaan yang sudah
ditinggalkan kodenya.

**Dasarnya.** Gagasan architecture fitness function: sebuah karakteristik
arsitektur hanya terpelihara bila ada sesuatu yang dapat dieksekusi yang
mengukurnya, karena maksud memudar dan perhatian review terbatas. Gerbang
konsistensi repo ini adalah gagasan itu yang diterapkan pada dokumentasinya
sendiri, dan itulah sebabnya
[ADR-0062](../adr/0062-skills-are-gated-against-the-code-they-describe.md)
menggerbangi skill terhadap kode yang dideskripsikannya.

### 3.15 Keputusan dicatat, bukan diingat

**Yang dilakukan repo.** 192 ADR di `docs/adr/`, masing-masing immutable begitu
diterima dan digantikan hanya oleh ADR yang lebih baru.

**Dasarnya.** Architecture decision record dari Nygard: catat keputusan beserta
konteks dan konsekuensinya pada saat ia diambil, karena konteks itulah yang
dibutuhkan pembaca kelak dan justru itu yang paling dulu hilang. Immutability
ditambah supersession adalah aturan hanya-tambah §3.6 yang diterapkan pada tata
kelola.

## 4. Di mana repo ini menyimpang dari karya yang disitir

Didaftar supaya tidak ada pembaca yang harus menemukannya dengan cara tersesat
lebih dulu.

- **"Offline-first" menamai lebih dari yang dilakukan kodenya.** Lihat §3.8.
  Konflik diantrekan dan diselesaikan dengan jejak audit; tidak ada CRDT dan
  tidak ada bukti konvergensi otomatis. Judul ADR-0006 bersifat historis.
- **Exactly-once tidak diberikan, dan tidak diklaim.** At-least-once ditambah
  kunci idempotency (§3.7). Jaminannya hidup di handler.
- **Uji beban itu bukan benchmark.** Tidak ada baseline yang diterima,
  harness-nya tertutup, dan angka yang diterbitkan bersifat indikatif (§3.12).
  Pertanyaan kapasitas adalah issue riset terbuka, bukan angka yang sudah
  selesai.
- **p99 di tes bukan tingkat layanan.** Ia batas regresi per input pada satu
  mesin (§3.12).
- **ABAC tidak diverifikasi formal.** Tes, log keputusan, dan gerbang, bukan
  bukti (§3.4).
- **Pemisahan tugas bercakupan registry, bukan global.** Registry mendefinisikan
  himpunan tercakupnya (§3.5).
- **Satu basis data, jadi isolasi adalah predikat.** Diterima dengan pertahanan
  berlapis ketimbang instans per tenant (§3.2).
- **Modular monolith hanya memberi kemudahan berubah.** Bukan kemandirian
  deploy, bukan isolasi kegagalan (§3.1).
- **Riset keamanan di repo ini bersifat titik-waktu.** Tinjauan 2026-12-11
  adalah potret yang tindak lanjutnya dilacak sebagai issue; ia bukan klaim
  jaminan berkelanjutan. Lihat
  [`../research/security-performance-review-2026-12-11.id.md`](../research/security-performance-review-2026-12-11.id.md).

## 5. Bibliografi

Nilai status didefinisikan di §2. Bila sebuah karya tidak punya DOI, daftar
milik tempat terbitnya adalah catatannya.

| Rujukan                                                                                                                                                          | Dasar bagi                                          | Status                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Saltzer, J. H. dan Schroeder, M. D. (1975), The Protection of Information in Computer Systems, Proceedings of the IEEE 63(9):1278–1308                           | §3.3, §3.10                                         | catatan kanonik, tidak dibuka ulang                                                                                            |
| Parnas, D. L. (1972), On the Criteria To Be Used in Decomposing Systems into Modules, CACM 15(12):1053–1058                                                      | §3.1                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Conway, M. E. (1968), How Do Committees Invent?, Datamation 14(4):28–31                                                                                          | §3.1                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Clark, D. D. dan Wilson, D. R. (1987), A Comparison of Commercial and Military Computer Security Policies, IEEE Symposium on Security and Privacy                | §3.5                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Ferraiolo, D. F. dan Kuhn, D. R. (1992), Role-Based Access Controls, 15th National Computer Security Conference                                                  | §3.4                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Sandhu, R., Coyne, E. J., Feinstein, H. L. dan Youman, C. E. (1996), Role-Based Access Control Models, IEEE Computer 29(2):38–47                                 | §3.4                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Hu, V. C. dkk. (2014), NIST SP 800-162, Guide to Attribute Based Access Control (ABAC) Definition and Considerations                                             | §3.4                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Rose, S. dkk. (2020), NIST SP 800-207, Zero Trust Architecture                                                                                                   | §3.10                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| Gilbert, S. dan Lynch, N. (2002), Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services, ACM SIGACT News 33(2):51–59 | §3.8                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Abadi, D. (2012), Consistency Tradeoffs in Modern Distributed Database System Design (PACELC), IEEE Computer 45(2):37–42                                         | §3.8                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Hellerstein, J. M. dan Alvaro, P. (2020), Keeping CALM: When Distributed Consistency Is Easy, CACM 63(9); <https://doi.org/10.1145/3369736>                      | §3.8                                                | terverifikasi (pencarian, 2026-12-12)                                                                                          |
| Shapiro, M., Preguiça, N., Baquero, C. dan Zawirski, M. (2011), Conflict-Free Replicated Data Types, SSS 2011                                                    | §3.8 (sebagai standar yang tidak diimplementasikan) | catatan kanonik, tidak dibuka ulang                                                                                            |
| Helland, P. (2007), Life beyond Distributed Transactions: an Apostate's Opinion, CIDR                                                                            | §3.7                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Garcia-Molina, H. dan Salem, K. (1987), Sagas, ACM SIGMOD                                                                                                        | §3.7                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Hohpe, G. dan Woolf, B. (2003), Enterprise Integration Patterns, Addison-Wesley                                                                                  | §3.7                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Gray, J. dan Reuter, A. (1993), Transaction Processing: Concepts and Techniques, Morgan Kaufmann                                                                 | §3.6                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Lamport, L. (1978), Time, Clocks, and the Ordering of Events in a Distributed System, CACM 21(7):558–565                                                         | §3.7, §3.8                                          | catatan kanonik, tidak dibuka ulang                                                                                            |
| Fielding, R. T. (2000), Architectural Styles and the Design of Network-based Software Architectures, disertasi PhD, UC Irvine                                    | §3.9                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Dean, J. dan Barroso, L. A. (2013), The Tail at Scale, CACM 56:74–80                                                                                             | §3.12                                               | terverifikasi (pencarian, 2026-12-12); tempat terbit, volume, dan halaman dikonfirmasi, DOI tidak ditemukan pada pencarian itu |
| Schroeder, B., Wierman, A. dan Harchol-Balter, M. (2006), Open Versus Closed: A Cautionary Tale, USENIX NSDI '06, hlm. 239–252                                   | §3.12                                               | terverifikasi (pencarian, 2026-12-12)                                                                                          |
| Little, J. D. C. (1961), A Proof for the Queuing Formula L = λW, Operations Research 9(3):383–387                                                                | §3.12                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| IETF RFC 9700 (2025), Best Current Practice for OAuth 2.0 Security (BCP 240)                                                                                     | §3.11                                               | terverifikasi (pencarian, 2026-12-12); Januari 2025, memperbarui RFC 6749/6750/6819                                            |
| IETF RFC 7636 (2015), Proof Key for Code Exchange by OAuth Public Clients                                                                                        | §3.11                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| IETF RFC 9106 (2021), Argon2 Memory-Hard Function for Password Hashing and Proof-of-Work Applications                                                            | §3.11                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| W3C, Web Authentication: An API for accessing Public Key Credentials                                                                                             | §3.11                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| IEEE 754, Standard for Floating-Point Arithmetic                                                                                                                 | §3.6 (sebagai aritmetika yang sengaja dihindari)    | catatan kanonik, tidak dibuka ulang                                                                                            |
| Chong, F., Carraro, G. dan Wolter, R. (2006), Multi-Tenant Data Architecture, Microsoft Developer Network                                                        | §3.2                                                | catatan kanonik, tidak dibuka ulang                                                                                            |
| Nygard, M. (2011), Documenting Architecture Decisions                                                                                                            | §3.15                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| Nygard, M. (2018), Release It!, ed. ke-2, Pragmatic Bookshelf                                                                                                    | §3.14, pola ketahanan                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| Ford, N., Parsons, R. dan Kua, P. (2017), Building Evolutionary Architectures, O'Reilly                                                                          | §3.14                                               | catatan kanonik, tidak dibuka ulang                                                                                            |
| Evans, E. (2003), Domain-Driven Design, Addison-Wesley                                                                                                           | §3.1, batas modul                                   | catatan kanonik, tidak dibuka ulang                                                                                            |
| Kleppmann, M. (2017), Designing Data-Intensive Applications, O'Reilly                                                                                            | §3.7, §3.8                                          | catatan kanonik, tidak dibuka ulang                                                                                            |
| Bass, L., Clements, P. dan Kazman, R. (2021), Software Architecture in Practice, ed. ke-4, Addison-Wesley                                                        | §3.1, atribut kualitas                              | catatan kanonik, tidak dibuka ulang                                                                                            |

## 6. Dokumen terkait di repo ini

- [`../ARCHITECTURE.id.md`](../ARCHITECTURE.id.md) — apa yang ada di kode sekarang, dan celah yang tersisa.
- [`../adr/README.id.md`](../adr/README.id.md) — keputusan yang mengikat.
- [`modular-architecture-fitness-research.id.md`](modular-architecture-fitness-research.id.md) — pertanyaan bukti ekstraksi untuk §3.1, dengan bibliografinya sendiri.
- [`20_threat_model_security_architecture.id.md`](20_threat_model_security_architecture.id.md) — model ancaman di balik §3.3 dan §3.10.
- [`../research/security-performance-review-2026-12-11.id.md`](../research/security-performance-review-2026-12-11.id.md) — tinjauan titik-waktu dan issue tindak lanjutnya.

## Changelog

### 2026-12-12 - v0.1.0

- Versi pertama. Memetakan aturan arsitektur yang ditegakkan di `main` pada `7b396344` ke dasar terbitnya, dengan status verifikasi per rujukan (§2, §5) dan daftar eksplisit penyimpangan dari karya yang disitir (§4). Angka di §3 diturunkan ulang dari repo, bukan disalin dari dokumen lain.
