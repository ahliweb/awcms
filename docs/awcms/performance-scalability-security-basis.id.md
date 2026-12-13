🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](performance-scalability-security-basis.md)

<!-- i18n-source-hash: sha256:d7d865633f29a669476c4c2647f45e33fa0b966cc6d8eddb0267586009067276 -->

# Dasar ilmiah performa, skalabilitas, dan keamanan di AWCMS

- Version: 0.1.0
- Date: 2026-12-12
- Status: REFERENSI. Ketiga dari tiga pendamping, bersama [`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md) (aturannya) dan [`implementation-scientific-basis.id.md`](implementation-scientific-basis.id.md) (library, fitur, skrip, basis data). Tidak mengikat apa pun dan tidak menggantikan ADR mana pun.
- Scope: `main` pada commit `7b396344` (2026-12-12), setiap angka dihasilkan perintah atau gerbang yang disebut di sebelahnya.
- Document changeset: versi pertama.

## 1. Mengapa ketiganya berada dalam satu dokumen

Performa, skalabilitas, dan keamanan biasanya ditulis terpisah, dan begitulah
ketiganya akhirnya saling bertentangan. Di repo ini ketiganya berbagi mekanisme:
pembatas laju adalah kontrol keamanan sekaligus kontrol kejenuhan; batas pool
koneksi adalah batas skalabilitas sekaligus hal yang mencegah satu job
melaparkan aplikasi; edge cache adalah perangkat latensi yang kesalahan
konfigurasinya adalah cacat isolasi tenant. Memperlakukannya sebagai satu subjek
adalah penataan yang jujur, karena imbal-baliknya diambil di antara ketiganya,
bukan di dalam masing-masing.

Literatur sepakat pada satu kerangka yang dipakai dokumen ini sepanjang isinya:
ketiganya adalah **atribut kualitas**, hanya terukur terhadap skenario yang
dinyatakan, dan atribut yang tidak diukur adalah cita-cita. Karena itu Bagian 5
berbicara tentang apa yang _tidak_ ditetapkan.

## 2. Performa: yang diukur, dan yang hanya dinyatakan

**Diukur dan digerbangi.** Batas terburuk per input di
`tests/webauthn-gate-hardening.test.ts` dinyatakan sebagai **maksimum dan p99**,
bukan rata-rata, atas korpus input terburuk, dan suitenya sekarang juga berjalan
di lantai Bun yang dinyatakan (butir 8 #1608), sehingga batas itu berlaku pada
runtime terlambat yang dijanjikan repo ini. Terukur di Bun 1.3.0 pada commit
ini: 201 lulus, 2 dilewati, 0 gagal pada kelima berkas WebAuthn.

**Dasarnya.** Uraian Dean dan Barroso tentang latensi ekor adalah alasan
rata-rata ditinggalkan di sini: permintaan yang menyebar menunggu komponen
terlambatnya, jadi pada skala besar ekor itulah layanannya, dan rata-rata
menyembunyikan persis perilaku yang dirasakan pengguna. Melaporkan maksimum di
samping p99 juga menjaga dari kegagalan yang pernah benar-benar terjadi di repo
ini — rata-rata yang tampak sehat sementara pencilan adalah cerita
sebenarnya.

**Caching, dan di mana ia boleh menolong.** Edge cache Varnish
([ADR-0042](../adr/0042-varnish-edge-cache-auto-activation.md)) melayani
permukaan publik yang di-resolve per host
([ADR-0061](../adr/0061-host-resolved-public-surfaces-are-edge-cacheable.md)),
dan `bun run edge-cache:surfaces:check` menggerbangi permukaan mana yang boleh
di-cache sama sekali. Evaluator ABAC men-cache keputusan
([ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)).

**Dasarnya.** Caching adalah kemenangan latensi termurah dan paling berbahaya
pada sistem multi-tenant, karena kunci cache yang melewatkan tenant mengubah
fitur performa menjadi penyingkapan lintas-tenant. Menggerbangi _permukaan mana_
yang boleh di-cache, ketimbang memercayai header setiap handler, adalah complete
mediation yang diterapkan pada caching.

**Catatan — yang paling mungkin disalahbaca.** Angka p99 di repo ini adalah
**batas tes unit pada satu mesin**. Ia gerbang regresi. Ia bukan tingkat
layanan, bukan persentil produksi, dan bukan bukti tentang perilaku di bawah
konkurensi.

## 3. Skalabilitas: sumber daya berbatas, dan satu pertanyaan terbuka

**Yang ditemukan.** Empat mekanisme, masing-masing dengan gerbang atau
issue-nya:

- **Pooling koneksi di bawah mode transaksi PgBouncer.** Tenant disetel dengan
  `SET LOCAL` _di dalam_ transaksi, dan itulah yang membuat pooling mode
  transaksi aman; `bun run db:tenant-context:check` menggerbanginya. Job
  terjadwal mendapat batas pool dan menit mulai yang distagger (#1733, mendarat
  sebagai #1948) supaya armada job tidak bisa menghabiskan pool yang dibutuhkan
  aplikasi.
- **Pekerjaan yang bisa diklaim horizontal.** Outbox diklaim dengan
  `FOR UPDATE SKIP LOCKED` ditambah lease, backoff, dan dead-letter, jadi
  menambah worker menambah throughput tanpa koordinator dan tanpa pemrosesan
  ganda.
- **Penskalaan baca di edge.** Permukaan publik dilayani dari edge cache, dan
  itulah satu-satunya bagian sistem yang dirancang menyerap lonjakan trafik
  tanpa menyentuh PostgreSQL.
- **Paralelisme saat uji.** CI menjalankan tes integrasi dalam 5 shard; itu
  sifat pipeline, bukan sifat runtime, dan disebut di sini hanya supaya tidak
  disalahartikan sebagai penskalaan runtime.

**Dasarnya.** Pengklaiman antrean dengan `SKIP LOCKED` adalah cara baku
mengeluarkan konsumer yang bersaing dari satu tabel tanpa lock terdistribusi,
dan ia bekerja karena satu-satunya koordinasi yang dibutuhkan bersifat
tingkat-baris. Hukum Little membatasi apa yang bisa diberikan semua ini:
throughput, konkurensi, dan latensi bukan tiga tombol independen, sehingga batas
pool sekaligus merupakan batas skalabilitas dan jaminan stabilitas. Teorema CALM
menjelaskan kenapa outbox menskala begitu mudah — komputasi klaim-dan-tandai
bersifat monoton, jadi tidak perlu koordinasi di luar barisnya.

**Pertanyaan terbukanya, dinyatakan terang-terangan.** Issue #1968 — _ukur dan
kurangi transaksi O(tenant × consumer) per tick_ — masih terbuka, dan itulah
batas skalabilitas yang jujur dari desain sekarang: biaya per tick dispatcher
bertumbuh dengan jumlah tenant dikali jumlah consumer. Repo ini belum mengukur
di mana itu menjadi kendala pengikat. Sampai #1968 selesai, arsitektur ini
diketahui menskala baik pada _ukuran_ tenant dan punya plafon yang belum terukur
pada _jumlah_ tenant.

**Catatan.** Satu instans PostgreSQL memegang semua tenant
(`architecture-scientific-basis.id.md` §3.2). Beban baca bisa didorong ke edge;
beban tulis tidak. Tidak ada sharding, dan tidak ada yang mengklaimnya.

## 4. Keamanan: kontrol berlapis, dan tinjauan titik-waktu

**Yang ditemukan.**

| Kontrol                     | Keadaan pada commit ini                                                        | Gerbang                                  |
| --------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------- |
| Row-level security          | 276 tabel ber-`ENABLE` **dan** `FORCE`                                         | `bun run db:work-class:check`            |
| Titik cekik otorisasi       | satu, dievaluasi sebelum izin apa pun dibaca                                   | `bun run access:chokepoint:check`        |
| Role basis data job         | satu role `NOLOGIN` per job, grant dipaku                                      | `bun run db:expected-privileges:check`   |
| Fungsi `SECURITY DEFINER`   | `search_path` dipaku pada semuanya                                             | `bun run db:function-search-path:check`  |
| Kesiapan rilis              | 58 pemeriksaan, 6 di antaranya `critical` (keluar non-nol)                     | `bun run security:readiness`             |
| Analisis statis dan rahasia | gitleaks, `bun audit`, OpenGrep dengan aturan terpin yang disalin, betterleaks | leg `keamanan / sast-rahasia-dependensi` |

**Analisis statis sengaja mengecualikan CodeQL.**
[ADR-0173](../adr/0173-static-analysis-runs-on-opengrep-with-a-pinned-copied-rule-set-and-a-shrink-only-baseline-and-codeql-is-retired.md)
mempensiunkannya dan menggantinya dengan OpenGrep pada aturan terpin yang
disalin dengan baseline yang hanya boleh menyusut. Sifat hanya-menyusut itu
separuh yang penting: baseline yang hanya boleh mengecil tidak bisa dipakai
untuk meloloskan temuan baru, dan itulah mode gagal baku analisis statis yang
ber-baseline.

**Dasarnya.** Pertahanan berlapis tanpa satu kontrol pun dipercaya cukup:
`FORCE` RLS karena pemiliknya kalau tidak akan dikecualikan dari kebijakannya;
satu titik cekik karena complete mediation menuntut satu mekanisme; satu role
per job karena privilese minimum di lapisan basis data berarti kompromi satu job
bukan kompromi aplikasi; `search_path` yang dipaku karena resolusi nama adalah
permukaan serang yang berbeda dari kuerinya sendiri. Primitif autentikasinya
adalah standar, bukan penemuan sendiri, dengan alasan yang diberikan di
`architecture-scientific-basis.id.md` §3.11.

**Tinjauan itu, dan arti angkanya.** Tinjauan titik-waktu 2026-12-11
([`../research/security-performance-review-2026-12-11.id.md`](../research/security-performance-review-2026-12-11.id.md))
menghasilkan **51 temuan publik** (11 medium, 31 low, 9 info) dan **16 dilaporkan
privat** lewat proses advisory di [`../../SECURITY.md`](../../SECURITY.md). Pada
commit ini **13 dari 51 issue publik tertutup**, 2 di antaranya dari 11 yang
medium. Tidak ada temuan yang menggambarkan jalur serangan, dan tinjauan itu
mencatat 0 critical dan 0 high.

**Catatan, dan ini lebih penting daripada angkanya.** Sebuah tinjauan adalah
potret oleh satu pereview terhadap satu commit. Ia bukan klaim jaminan, ia tidak
berubah menjadi klaim itu seiring waktu, dan 38 issue yang terbuka adalah
pekerjaan terbuka, bukan risiko yang diterima. §7 tinjauan itu juga mencatat dua
dokumen yang sengaja dibiarkan basi menunggu temuan B-SEC-01 (#1973) — jadi
pembaca yang menemukan `database-pooling.md` dan `deployment-profiles.md`
menggambarkan lock job bercakupan transaksi telah menemukan ketidaktepatan yang
sudah diketahui dan dilacak, bukan yang baru.

## 5. Yang tidak ditetapkan

Dituliskan karena setiap butir di sini adalah hal yang bisa diasumsikan pembaca
semata-mata dari adanya mesinnya:

- **Tidak ada baseline performa yang diterima.**
  `docs/awcms/load-testing.md` menyatakannya langsung: satu-satunya run sejauh
  ini bersifat lokal, dan tidak ada baseline yang dicatat. Angka yang
  diterbitkan bersifat _indikatif_.
- **Harness uji bebannya tertutup.** Schroeder, Wierman, dan Harchol-Balter
  menunjukkan model beban terbuka dan tertutup berperilaku _sangat_ berbeda,
  sehingga harness pengguna-virtual-tetap tidak bisa dibaca sebagai pernyataan
  kapasitas dunia terbuka. Itulah sebabnya labelnya indikatif, bukan sekadar
  perumusan yang hati-hati.
- **p99 di tes bukan persentil produksi** (§2).
- **Skalabilitas jumlah tenant belum terukur** (§3, issue #1968).
- **Tidak ada sharding, tidak ada penskalaan tulis** (§3).
- **ABAC tidak diverifikasi formal** — tes, log keputusan, dan gerbang, bukan
  bukti.
- **Cakupan tinjauan keamanan bersifat titik-waktu, oleh satu pereview** (§4).
- **16 temuan privat masih dalam proses advisory**; statusnya tidak diterbitkan
  di sini dan harus dibaca dari advisory-nya sendiri.

## 6. Rujukan khusus dokumen ini

Bibliografi bersama, beserta status verifikasi per rujukan, ada di
[`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md) §5.
Karya yang paling menjadi sandaran dokumen ini:

| Rujukan                                                                                                                                     | Dasar bagi                                   | Status                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| Dean, J. dan Barroso, L. A. (2013), The Tail at Scale, CACM 56:74–80                                                                        | §2, ekor di atas rata-rata                   | terverifikasi (pencarian, 2026-12-12); tempat terbit, volume, dan halaman dikonfirmasi |
| Schroeder, B., Wierman, A. dan Harchol-Balter, M. (2006), Open Versus Closed: A Cautionary Tale, USENIX NSDI '06, hlm. 239–252              | §5, alasan uji beban bersifat indikatif      | terverifikasi (pencarian, 2026-12-12)                                                  |
| Little, J. D. C. (1961), A Proof for the Queuing Formula L = λW, Operations Research 9(3):383–387                                           | §3, batas pool dan throughput                | catatan kanonik, tidak dibuka ulang                                                    |
| Hellerstein, J. M. dan Alvaro, P. (2020), Keeping CALM: When Distributed Consistency Is Easy, CACM 63(9); <https://doi.org/10.1145/3369736> | §3, kenapa outbox tak perlu koordinasi       | terverifikasi (pencarian, 2026-12-12)                                                  |
| Saltzer, J. H. dan Schroeder, M. D. (1975), The Protection of Information in Computer Systems, Proceedings of the IEEE 63(9):1278–1308      | §4, privilese minimum dan complete mediation | catatan kanonik, tidak dibuka ulang                                                    |
| Rose, S. dkk. (2020), NIST SP 800-207, Zero Trust Architecture                                                                              | §4                                           | catatan kanonik, tidak dibuka ulang                                                    |
| Hu, V. C. dkk. (2014), NIST SP 800-162, Guide to Attribute Based Access Control                                                             | §4, §5                                       | catatan kanonik, tidak dibuka ulang                                                    |
| Bass, L., Clements, P. dan Kazman, R. (2021), Software Architecture in Practice, ed. ke-4, Addison-Wesley                                   | §1, atribut kualitas dan skenario            | catatan kanonik, tidak dibuka ulang                                                    |
| Nygard, M. (2018), Release It!, ed. ke-2, Pragmatic Bookshelf                                                                               | §3, bulkhead dan circuit breaker             | catatan kanonik, tidak dibuka ulang                                                    |
| Gregg, B. (2020), Systems Performance, ed. ke-2, Addison-Wesley                                                                             | §2, metode pengukuran                        | catatan kanonik, tidak dibuka ulang                                                    |
| Jain, R. (1991), The Art of Computer Systems Performance Analysis, Wiley                                                                    | §5, apa yang boleh diklaim sebuah pengukuran | catatan kanonik, tidak dibuka ulang                                                    |

## 7. Dokumen terkait

- [`architecture-scientific-basis.id.md`](architecture-scientific-basis.id.md) — aturan arsitektur dan bibliografi penuhnya.
- [`implementation-scientific-basis.id.md`](implementation-scientific-basis.id.md) — library, fitur, skrip, dan basis data.
- [`20_threat_model_security_architecture.id.md`](20_threat_model_security_architecture.id.md) — model ancamannya.
- [`load-testing.id.md`](load-testing.id.md) — harness-nya, dan tidak adanya baseline.
- [`../research/security-performance-review-2026-12-11.id.md`](../research/security-performance-review-2026-12-11.id.md) — tinjauan dan issue tindak lanjutnya.

## Changelog

### 2026-12-12 - v0.1.0

- Versi pertama. Mencatat performa (batas p99/maksimum, edge cache, cache keputusan ABAC), skalabilitas (pooling mode transaksi, pengklaiman `SKIP LOCKED`, batas pool, pertanyaan O(tenant × consumer) yang masih terbuka di #1968), dan keamanan (276 tabel ber-RLS paksa, satu titik cekik, satu role per job, 58 pemeriksaan kesiapan dengan 6 critical, OpenGrep dengan baseline hanya-menyusut dan CodeQL dipensiunkan ADR-0173) di `main` pada `7b396344`, masing-masing dengan gerbang dan dasar terbitnya, plus daftar eksplisit apa yang tidak ditetapkan.
