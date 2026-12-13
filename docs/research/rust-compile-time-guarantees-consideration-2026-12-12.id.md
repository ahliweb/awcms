🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](rust-compile-time-guarantees-consideration-2026-12-12.md)

<!-- i18n-source-hash: sha256:2767121e99abf5244ef1ab487c5236172e47588212a00610f2bee426bc587f28 -->

# Jaminan waktu-kompilasi Rust — apa yang bisa dipindahkan ke AWCMS, dan apa yang tidak

- Version: 0.1.0
- Date: 2026-12-12
- Status: RISET / PERTIMBANGAN. Memberi rekomendasi tetapi tidak memutuskan apa pun. Mengadopsi Rust di mana pun di repo ini memerlukan ADR dan keputusan pemilik, karena [`../../AGENTS.md`](../../AGENTS.md) menjadikan repo ini **Bun-only** dan aturan itu tidak dikesampingkan oleh dokumen riset.
- Scope: pertanyaan yang diajukan — pengecekan waktu-kompilasi Rust yang lengkap, penghapusan kesalahan manajemen memori, dan kelebihan lainnya, dinilai untuk repo _ini_ pada `main` `7b396344`.
- Kesimpulan satu baris: **jangan adopsi Rust sekarang; adopsi disiplin tingkat-tipe yang dipopulerkan Rust, yang bisa dipindahkan hari ini dan sebagian sudah ada.** Alasannya di §2 dan §6.
- Document changeset: versi pertama.

## 1. Yang sebenarnya dijamin Rust

Menyatakan ini dengan tepat itu penting, karena ringkasan populernya ("Rust
tidak punya bug memori") sekaligus terlalu kuat dan terlalu lemah.

**Mekanismenya.** Sistem tipe Rust melacak _ownership_: setiap nilai punya satu
pemilik, dan peminjamannya berupa satu referensi mutable atau sejumlah referensi
bersama, tidak pernah keduanya sekaligus. Lifetime membuat kompilator menolak
referensi yang bisa hidup lebih lama daripada yang ditunjuknya. Nilai dilepas
secara deterministik saat pemiliknya keluar dari scope, jadi tidak ada garbage
collector dan tidak ada `free` manual. `Send` dan `Sync` memperluas disiplin yang
sama melintasi thread, dan itulah sebabnya Rust aman juga menyingkirkan data
race — jaminan yang tidak diberikan C dan C++ bahkan dengan disiplin memori yang
sempurna.

**Yang terbukti, dan oleh siapa.** Jaminan itu bukan klaim niat baik: RustBelt
memberi bukti keamanan formal dan terperiksa-mesin pertama untuk subset Rust
yang realistis, dibangun di Coq di atas kerangka Iris, dan — bagian yang penting
untuk sistem nyata — bukti itu _dapat diperluas_, dengan menyatakan kondisi
verifikasi yang harus dipenuhi sebuah library yang memakai `unsafe` agar
terhitung sebagai perluasan bahasa yang aman. Para penulisnya memverifikasi
beberapa library yang banyak dipakai dengan cara itu.

**Batas jujurnya.**

- `unsafe` adalah pintu keluar, dan di dalamnya jaminan menjadi tanggungan
  pemrogram. Keamanan nyata sebuah sistem adalah keamanan blok `unsafe`-nya dan
  abstraksi di atasnya.
- Keamanan memori bukan kebenaran. Rust tidak akan menghentikan bug otorisasi,
  predikat tenant yang hilang, kueri N+1, atau periode retensi yang salah.
- Rust mencegah kebocoran hanya sebagian: siklus referensi lewat `Rc` tetap
  bocor, dan `mem::forget` itu aman.
- Deadlock, race logika atas satu baris basis data, dan overflow integer pada
  build release tidak tercakup.

**Bukti lapangannya.** Google melaporkan kerentanan keamanan memori Android
turun dari sekitar **76% dari seluruh kerentanan pada 2019 menjadi sekitar 24%
pada 2024**, dan di bawah 20% pada 2025 (provisional), seiring kode baru beralih
ke bahasa yang aman-memori; Google juga melaporkan laju rollback untuk perubahan
Rust berukuran sedang dan besar di Android sekitar seperempat laju C++. Bacalah
angka pertama itu dengan cermat: ia porsi **dari seluruh kerentanan**, bukan
porsi dari kode, dan penurunannya mengikuti kode baru yang ditulis dalam bahasa
aman-memori, bukan kode lama yang ditulis ulang.

## 2. Mengapa manfaat utamanya tidak berlaku untuk repo ini

Repo ini TypeScript yang dieksekusi Bun, pada runtime ber-garbage-collector
dengan array ber-pemeriksaan batas dan tanpa aritmetika pointer. **Kelas cacat
yang disingkirkan sistem ownership Rust adalah kelas yang secara struktural
tidak bisa dimiliki repo ini.**

Itu bukan spekulasi tentang kodenya; itu yang dikatakan buktinya. Tinjauan
keamanan dan performa titik-waktu 2026-12-11
([`security-performance-review-2026-12-11.id.md`](security-performance-review-2026-12-11.id.md))
menghasilkan 51 temuan publik dan 16 privat, dengan **0 critical dan 0 high**.
Pokok persoalannya adalah otorisasi, isolasi tenant, pembatasan laju, PII di
teks galat, rencana kueri, jendela retensi, dan validasi header. Tidak satu pun
berupa use-after-free, double free, buffer overflow, atau data race atas memori.

Jadi "Rust mencegah bug memori" itu benar, dan tidak memberi repo ini apa pun
secara langsung. Setiap kasus yang jujur untuk Rust di sini harus bersandar pada
properti _lainnya_, dan itulah yang diperiksa §3 dan §5.

## 3. Kelebihan Rust lainnya, dan apakah masing-masing bisa dipindahkan

| Properti Rust                                                   | Bisa dipindahkan ke repo ini hari ini?   | Caranya                                                                         |
| --------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------- |
| Membuat keadaan ilegal tidak terwakilkan (sum type, tanpa null) | **Ya, dan sebagian besar belum dipakai** | branded type dan discriminated union di TypeScript — lihat §4                   |
| `Result` ketimbang exception untuk kegagalan yang diharapkan    | **Ya, dan sudah menjadi gaya rumah**     | 166 berkas sudah mengembalikan bentuk `{ ok: true \| false }`                   |
| `match` ekshaustif, diperiksa saat kompilasi                    | **Ya, nyaris tidak dipakai**             | cabang default bertipe `never`; baru 2 berkas melakukannya                      |
| `#[must_use]` — hasil yang diabaikan jadi peringatan            | Sebagian                                 | tingkat lint, bukan tingkat tipe, di TypeScript                                 |
| Destruksi deterministik (RAII)                                  | Secara konsep                            | sudah dicerminkan `SET LOCAL` di dalam transaksi dan lease-lalu-lepas di outbox |
| Tanpa data race antarthread (`Send`/`Sync`)                     | Tidak berlaku                            | model server di sini bukan threading memori-bersama                             |
| Tanpa jeda GC, latensi terduga                                  | Hanya dengan penulisan ulang             | dan profil latensi di sini didominasi PostgreSQL, bukan GC                      |
| Abstraksi tanpa biaya, throughput kelas C                       | Hanya dengan penulisan ulang             | belum ada jalur panas terukur yang membenarkannya — lihat §5                    |
| Satu toolchain (cargo, clippy, miri)                            | Tidak berlaku                            | repo sudah punya rantai `bun run check` berisi 80 gerbang                       |

## 4. Yang sebaiknya diambil repo ini dari Rust, secara konkret

Empat temuan dari membaca kode pada commit ini, masing-masing gagasan Rust yang
bisa diungkapkan di TypeScript tanpa dependensi baru dan tanpa perubahan stack.

**4.1 Branded type untuk nilai tervalidasi — celah bernilai tertinggi.**
**Tidak ada branded atau nominal type di `src/` pada commit ini** (dicari
`__brand` dan `Brand<`). Setiap pengenal tervalidasi tetap berupa `string`
setelah divalidasi, jadi sistem tipe tidak bisa membedakan UUID yang sudah
diperiksa dari yang belum. Jawaban Rust adalah newtype: `struct TenantId(Uuid)`,
yang tidak bisa dilewati sebuah string mentah.

Ini bukan perbaikan abstrak. Temuan A-SEC-06 (#1958, kini tertutup) justru
_header tenant yang belum tervalidasi mencapai jalur kode yang mengasumsikannya
UUID_. `TenantId` ber-brand menjadikan itu galat kompilasi di setiap tempat
pemanggilan selamanya, ketimbang panggilan validasi yang harus diingat setiap
rute baru. Argumen yang sama berlaku bagi konteks tenant yang disetel dengan
`SET LOCAL` dan bagi array grant terpaku di #2053.

**4.2 Pemeriksaan ekshaustif di tempat yang varian barunya tidak boleh terlewat
diam-diam.** Baru 2 berkas memakai pemeriksaan ekshaustif bertipe `never`.
Setiap tempat yang bercabang atas work class, disposisi, status lead, atau
tingkat assurance adalah tempat di mana menambah varian seharusnya memecahkan
build ketimbang jatuh ke `default`.

**4.3 Formalkan konvensi `Result` yang sudah ada.** 166 berkas mengembalikan
`{ ok: true ... } | { ok: false ... }`. Itu _memang_ `Result` milik Rust, ditulis
dengan tangan. Memberinya satu tipe bersama dan satu pembantu akan membuat
konvensinya dapat diperiksa ketimbang diulang-ulang, dan akan berpasangan baik
dengan `bun run db:transaction-swallow:check`, yang ada justru karena galat yang
ditelan adalah mode gagal yang hendak dicegah konvensi ini.

**4.4 Pertimbangkan `exactOptionalPropertyTypes`.** `tsconfig.json`
meng-extend `astro/tsconfigs/strict` dan menambahkan `noUncheckedIndexedAccess`
serta `noImplicitOverride`, yang sudah kuat. `exactOptionalPropertyTypes` adalah
flag sisa yang memindahkan "tidak ada" dan "ada tetapi undefined" dari tak
terbedakan menjadi terbedakan — sedekat-dekatnya TypeScript pada `Option<T>`
Rust sebagai tipe nyata, bukan konvensi. Ia perlu dinilai dulu untuk churn yang
akan ditimbulkannya, bukan dinyalakan buta.

Tidak satu pun dari keempatnya memerlukan Rust. Keempatnya adalah alasan sistem
tipe Rust dikagumi, diterapkan pada bahasa yang dipakai repo ini.

## 5. Di mana Rust benar-benar cocok, kalau ada

Dinilai terhadap repo ini, bukan secara umum:

- **Jalur panas terikat-CPU, dikompilasi ke WebAssembly.** Kandidat yang masuk
  akal adalah pekerjaan kriptografis atau CBOR di verifier WebAuthn.
  Melawannya: kode itu sengaja kecil, tanpa dependensi, dan sudah diukur dengan
  batas p99 dan maksimum, sementara jalur WASM akan menambah satu toolchain,
  satu implementasi kedua yang harus dijaga sinkron, dan permukaan rantai pasok
  baru — melawan anggaran dependensi §2 yang berisi dua paket runtime. **Belum
  dibenarkan bukti yang ada.**
- **Sidecar untuk pekerjaan numerik atau streaming berkelanjutan.** Tidak ada di
  repo ini yang saat ini menunjukkan bentuk itu. Bila issue #1968 (biaya
  dispatcher O(tenant × consumer) yang belum terukur) ternyata terikat-CPU
  ketimbang terikat-basis-data, pengukuran itu — bukan preferensi — akan menjadi
  bukti nyata pertama untuk komponen native.
- **Tooling di luar unit deploy.** Pembangkit beban atau alat fixture bisa
  memakai Rust tanpa menyentuh aturan Bun-only, karena ia tidak dikirim. Ia tetap
  menjadi toolchain kedua yang harus dipasang para pemelihara.

Pola pada ketiganya: **kasus untuk Rust di sini harus dimulai dari sebuah
pengukuran, dan pengukuran semacam itu belum ada.** Metode repo ini sendiri
(§3.12 [`../awcms/architecture-scientific-basis.id.md`](../awcms/architecture-scientific-basis.id.md))
menyatakan klaim kapasitas memerlukan pengukuran loop-terbuka dan baseline yang
diterima, dan keduanya belum ada; mengadopsi sebuah bahasa atas kekuatan dugaan
yang belum terukur akan melanggar standar yang sama yang diterapkan repo ini
pada klaim performanya sendiri.

## 6. Rekomendasi

1. **Jangan memasukkan Rust ke `src/` sekarang.** Jaminan yang membuatnya
   terkenal menjawab kelas cacat yang tidak dimiliki stack ini (§2), dan
   biayanya — toolchain kedua, bahasa kedua bagi setiap pemelihara, build yang
   terbelah, permukaan rantai pasok yang lebih besar — bersifat segera dan pasti
   sementara manfaatnya belum terukur.
2. **Adopsi §4.1 lebih dulu** (branded type untuk pengenal tervalidasi). Itu
   satu-satunya butir yang punya cacat terdokumentasi di belakangnya (#1958) dan
   biayanya murah.
3. **Lalu §4.2 dan §4.3**, yang kecil dan menaikkan lantainya.
4. **Nilai §4.4** untuk churn-nya sebelum dinyalakan.
5. **Tinjau ulang Rust hanya atas bukti**, dan biarkan pengukuran #1968 menjadi
   pemicunya. Bila jalur panas terikat-CPU ditemukan, komponen WASM untuk satu
   jalur itu adalah langkah terkecil yang mungkin membayar — bukan penulisan
   ulang.

Butir 1–5 mana pun yang mengubah standar repo memerlukan ADR sesuai
[`../../GOVERNANCE.md`](../../GOVERNANCE.md); butir 1 khususnya adalah aturan
tetap di `AGENTS.md` dan hanya pemilik yang bisa mengubahnya.

## 7. Bibliografi

Nilai status mengikuti [`../awcms/architecture-scientific-basis.id.md`](../awcms/architecture-scientific-basis.id.md) §2.

| Rujukan                                                                                                                                                                                       | Dasar bagi                                   | Status                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jung, R., Jourdan, J.-H., Krebbers, R. dan Dreyer, D. (2018), RustBelt: Securing the Foundations of the Rust Programming Language, PACMPL 2(POPL), art. 66; <https://doi.org/10.1145/3158154> | §1, bukti formalnya                          | terverifikasi (pencarian, 2026-12-12)                                                                                                               |
| Jung, R., Jourdan, J.-H., Krebbers, R. dan Dreyer, D. (2021), Safe Systems Programming in Rust, CACM 64(4)                                                                                    | §1                                           | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Jung, R. dkk. (2020), Stacked Borrows: An Aliasing Model for Rust, PACMPL 4(POPL)                                                                                                             | §1, disiplin aliasing                        | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Astrauskas, V., Matheja, C., Poli, F., Müller, P. dan Summers, A. J. (2020), How Do Programmers Use Unsafe Rust?, PACMPL 4(OOPSLA)                                                            | §1, batas `unsafe`                           | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Evans, A. N., Campbell, B. dan Soffa, M. L. (2020), Is Rust Used Safely by Software Developers?, ICSE                                                                                         | §1                                           | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Xu, H., Chen, Z., Sun, M., Zhou, Y. dan Lyu, M. R. (2021), Memory-Safety Challenge Considered Solved? An In-Depth Study with All Rust CVEs, ACM TOSEM 31(1)                                   | §1, batas empirisnya                         | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Google (2024–2025), pelaporan keamanan Android tentang porsi kerentanan keamanan memori dan laju rollback Rust                                                                                | §1, bukti lapangan                           | terverifikasi (pencarian, 2026-12-12): 76% (2019) ke sekitar 24% (2024), di bawah 20% pada 2025 provisional; porsi dari kerentanan, bukan dari kode |
| Wadler, P. (1990), Linear Types Can Change the World!, Programming Concepts and Methods                                                                                                       | §3, tipe affine/linear di belakang ownership | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| Strom, R. E. dan Yemini, S. (1986), Typestate: A Programming Language Concept for Enhancing Software Reliability, IEEE TSE 12(1)                                                              | §4.1, §4.2                                   | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| US ONCD (2024), Back to the Building Blocks: A Path Toward Secure and Measurable Software                                                                                                     | §1, konteks kebijakan bahasa aman-memori     | catatan kanonik, tidak dibuka ulang                                                                                                                 |
| CISA dan NSA (2023), The Case for Memory Safe Roadmaps                                                                                                                                        | §1                                           | catatan kanonik, tidak dibuka ulang                                                                                                                 |

## 8. Dokumen terkait

- [`../awcms/architecture-scientific-basis.id.md`](../awcms/architecture-scientific-basis.id.md) — aturan arsitektur dan dasarnya.
- [`../awcms/implementation-scientific-basis.id.md`](../awcms/implementation-scientific-basis.id.md) — permukaan dua dependensi yang ditimbang §5 dokumen ini.
- [`../awcms/performance-scalability-security-basis.id.md`](../awcms/performance-scalability-security-basis.id.md) — standar pengukuran yang diterapkan §5.
- [`security-performance-review-2026-12-11.id.md`](security-performance-review-2026-12-11.id.md) — himpunan temuan yang disandari §2.

## Changelog

### 2026-12-12 - v0.1.0

- Versi pertama. Menilai jaminan waktu-kompilasi berbasis ownership milik Rust (dengan bukti RustBelt dan data lapangan Android Google, keduanya terverifikasi) terhadap kelas cacat nyata repo ini, menemukan manfaat utama keamanan memori tidak berlaku untuk stack TypeScript ber-garbage-collector, dan sebagai gantinya mengenali empat praktik tingkat-tipe yang bisa dipindahkan — branded type (tidak ada pada commit ini), pemeriksaan ekshaustif (2 berkas), konvensi `Result` (sudah di 166 berkas), dan `exactOptionalPropertyTypes` — dengan rekomendasi untuk tidak mengadopsi Rust sampai ada pengukuran yang membenarkannya.
