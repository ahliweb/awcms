🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](module-graph-reconciliation-specification.md)

<!-- i18n-source-hash: sha256:d01ecd797a7b96d7033a06d6fed1bd3d0ad2e80a846ea981570b1db4cb884670 -->

# Graf dependensi modul — spesifikasi rekonsiliasi

- Version: 0.1.0
- Date: 2026-12-01
- Status: spesifikasi USULAN, sebelum Gerbang 9. Tidak men-supersede ADR mana pun dan tidak menyetujui gerbang. Tidak ada kode, berkas fixture, dependensi, atau perubahan gerbang oleh dokumen ini.
- Related issue: #1543 (acceptance: fixture sintetis, tanpa pengecualian tersembunyi, rencana presisi/recall dan overhead)
- Builds on: [`modular-architecture-fitness-research.id.md`](modular-architecture-fitness-research.id.md) (usulan riset, merge di #1546). Dokumen itu memuat blob baseline, daftar fixture F01-F07, dan bibliografi; dokumen ini mengukur gerbang yang ada terhadap kode dan mengubah usulan menjadi desain yang dapat diimplementasikan dan dinilai.
- Evidence snapshot: `origin/main` pada `f5ccee96` (2026-12-01). Butir bertanda MEASURED dijalankan di checkout sekali-pakai pada commit itu; butir bertanda STATIC hanya dibaca.
- Di luar lingkup: #1544 (kepemilikan data), #1545 (jaminan transaksi dan event, dispesifikasikan terpisah), modul baru apa pun, perubahan ADR-0011, ADR-0013, atau ADR-0043.

## 1. Jenis edge adalah graf yang berbeda

Isu meminta pembedaan DAG siklus hidup, impor sumber, capability, pemanggilan, event, dan edge data. Kode sudah memisahkan tiga di antaranya; tabel ini menetapkan kosakata di bawah dan menunjukkan letak masing-masing.

| Jenis edge                                  | Tempat dideklarasikan atau teramati                   | Arti                                                         | Gerbang saat ini                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Siklus hidup (`dependencies`)               | `ModuleDescriptor.dependencies`                       | urutan boot dan enablement tenant; siklus adalah error keras | `modules:dag:check` (`scripts/validate-module-graph.ts`, algoritma di `src/modules/_shared/module-dependency-graph.ts`) |
| Capability (`consumes`)                     | `ModuleDescriptor.capabilities.consumes[].providedBy` | relasi tingkat-sumber yang sengaja tidak menyiratkan urutan  | tidak ada yang memeriksanya terhadap impor; hanya dipakai sebagai izin oleh `tests/module-boundary.test.ts`             |
| Impor sumber (nilai/tipe/re-export/dinamis) | `import`/`export ... from`/`import()` antar berkas    | kopling nyata kode satu modul ke modul lain                  | `tests/module-boundary.test.ts` (parsial, lihat bagian 2)                                                               |
| Panggilan (wiring runtime)                  | panggilan lewat port dan composition root             | perilaku; tak terlihat oleh gerbang impor statis             | tidak ada; ADR-0011 mengizinkan panggilan langsung bila dicatat (daftar pengecualian)                                   |
| Event publish/consume                       | registry event, registry consumer                     | kopling asinkron                                             | `domain-events:consumers:check`; pemeriksaan AsyncAPI                                                                   |
| Data baca/tulis/rujukan                     | SQL, FK, grant                                        | kepemilikan tabel                                            | `modules:table-writes:check`; isu terpisah #1544                                                                        |

Meratakan semuanya menjadi satu graf adalah kegagalan yang diperingatkan riset, dan bagian 3 mengukurnya: graf `dependencies` plus `consumes` memuat siklus yang sah karena `consumes` tidak menyiratkan urutan.

## 2. Apa yang dibaca gerbang yang ada, terverifikasi

Semua STATIC kecuali dinyatakan lain. Berkas dan baris pada snapshot.

| #   | Gerbang                                                                | Membaca                                                                                                                                                                                                  | Tidak membaca (terverifikasi)                                                                                                                                                     | Penjaga non-vakum                                                        |
| --- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| G1  | `modules:dag:check`                                                    | hanya registry descriptor: self-dependency, duplikat, key hilang, siklus lewat algoritma Kahn; plus nama direktori `src/lib/<x>` terhadap key modul dan 6 alias                                          | berkas sumber apa pun; ia "tanpa I/O" menurut desain (`scripts/validate-module-graph.ts:1-10`). Ia melaporkan `OK` untuk modul yang mengimpor modul lain tanpa mendeklarasikannya | gagal bila `src/lib` mendaftar 0 namespace (`:115`)                      |
| G2  | `tests/module-boundary.test.ts`, lapisan modul                         | per baris, `from "../../<dir>/` di `src/modules/*/**/*.ts` kecuali `_shared` (pola `:236`, pindai `:256-296`)                                                                                            | lihat bagian 3: `import()` dinamis, impor side-effect, kedalaman relatif lain, tanda kutip tunggal, berkas non-`.ts`                                                              | `edges.length > 10` (`:376`), peta direktori-ke-key lengkap (`:358-366`) |
| G3  | `tests/module-boundary.test.ts`, lapisan rute                          | per baris, `from "<any>/modules/<dir>/` (pola `:239`, pindai `:306-345`) di `src/pages/**/*.{ts,astro}` kecuali `/admin/**`, edge diatribusikan ke pemilik rute lewat `api.routes`                       | impor dinamis dan side-effect; `/admin/**` (diikat di tempat lain); rute tanpa pemilik (rute platform)                                                                            | `edges.length > 50` (`:450`)                                             |
| G4  | `tests/lib-namespace-ownership.test.ts` (bersama G1)                   | nama `src/lib/<x>` terhadap key modul                                                                                                                                                                    | apa yang diimpor berkas `src/lib`                                                                                                                                                 | pengecualian terbukti terdeteksi, bukan buta                             |
| G5  | `scripts/lib/job-import-graph.ts` (+ `tests/job-import-graph.test.ts`) | keterjangkauan tingkat-berkas dari entri job: impor relatif statis, re-export, side-effect, dinamis literal; melaporkan dinamis non-literal, relatif tak terselesaikan, specifier bare, dan celah proses | impor type-only sengaja tidak diikuti (terhapus sebelum Bun berjalan). Ia menjawab "apa yang dapat dimuat proses ini", bukan "modul mana berkopling ke modul mana"                | dipaku oleh tes pohon fixture                                            |
| G6  | `modules:compose:check`, `modules:composition:inventory:check`         | komposisi descriptor dan kesegaran inventaris                                                                                                                                                            | impor                                                                                                                                                                             | menghitung modul                                                         |
| G7  | `modules:routes:check`                                                 | kepemilikan prefiks rute                                                                                                                                                                                 | impor                                                                                                                                                                             | menghitung rute                                                          |
| G8  | `modules:table-writes:check`                                           | penulis-tunggal SQL literal, 48 pengecualian tercatat                                                                                                                                                    | SQL dinamis (dinyatakan di luar cakupan di headernya)                                                                                                                             | menghitung tabel                                                         |

Mekanisme pengecualian (G2, `tests/module-boundary.test.ts:112`) adalah daftar entri `{from, to, reason}`: enam pada snapshot (`tenant_admin->identity_access`, `blog_content->seo_distribution`, `omes_control->workflow`, `procurement->workflow`, `hr_workforce->workflow`, `hr_workforce->identity_access`). Tes kedua gagal bila edge yang dikecualikan tak ada lagi atau alasannya lebih pendek dari 40 karakter (`:433`). Dua izin fondasi memperlebarnya menurut kebijakan: `logging` untuk modul dan `logging` plus `identity_access` untuk rute (`:106`, `:254`), masing-masing dipaku tes yang gagal bila daftarnya tumbuh. Tidak ada field `owner`, `risk`, `evidence`, atau `expiry`; beberapa alasan berakhir dengan kalimat informal "Revisit if ...", yang paling dekat dengan pemicu tinjauan.

## 3. Rekonsiliasi terukur (analisis sekali-pakai, MEASURED)

Metode. Skrip sekali-pakai (tidak di-commit; berada di luar repositori) membaca setiap berkas `.ts` di `src/modules/<dir>/**` kecuali `_shared` (992 berkas), membuang komentar dengan `stripComments` milik repositori, mengumpulkan specifier impor lima jenis (statis, type-only, re-export, dinamis literal, `require` literal), menyelesaikan specifier relatif ke berkas, dan memetakan path target ke key modul dari descriptor. Ia juga memutar ulang regex G2 yang persis pada berkas yang sama. Waktu jalan 1 dtk di bawah pembatas CI mesin. Skrip memakai regex sendiri, jadi ia aproksimasi, bukan orakel; angka di bawah menggambarkan pohon ini pada commit ini dan akan bergeser. Apakah resolver ter-commit sepakat dengannya adalah persis yang akan diukur bagian 6.

| Besaran                                                                    | Nilai (MEASURED)                                                                                                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| modul terdaftar / direktori ber-`module.ts`                                | 40 / 40                                                                                                                                                            |
| berkas dipindai di `src/modules` (tanpa `_shared`)                         | 992, semua `.ts` (tidak ada `.tsx` atau `.astro` di sana)                                                                                                          |
| specifier impor per jenis                                                  | 2119 statis, 571 type-only, 29 dinamis literal, 8 re-export, 0 `require`, 0 dinamis non-literal                                                                    |
| specifier relatif yang tak terselesaikan ke berkas                         | 0                                                                                                                                                                  |
| edge siklus hidup terdeklarasi (`dependencies`) / edge `consumes`          | 141 / 18                                                                                                                                                           |
| edge sumber modul-ke-modul aktual, resolusi penuh                          | 88                                                                                                                                                                 |
| edge aktual yang ditemukan regex G2                                        | 85                                                                                                                                                                 |
| edge yang dilewatkan regex G2                                              | 3: `booking->hr_workforce`, `hr_workforce->email`, `omnichannel_inbox->channel_accounts`; masing-masing hanya terjangkau lewat `import("../../<dir>/...")` literal |
| edge aktual yang tidak terdeklarasi, tidak di-consume, dan bukan `logging` | 6, persis enam pengecualian terdokumentasi bagian 2 (satu lawan satu)                                                                                              |
| siklus pada graf siklus hidup terdeklarasi                                 | 0 (konsisten dengan G1)                                                                                                                                            |
| komponen terhubung kuat pada graf sumber aktual (ukuran > 1)               | 1: `blog_content` dan `seo_distribution`                                                                                                                           |
| komponen terhubung kuat pada `dependencies` plus `consumes`                | 2: `{channel_accounts, email, identity_access}` dan `{blog_content, social_publishing}`; sah menurut desain karena `consumes` tidak menyiratkan urutan             |

Membaca tabel. (a) Satu-satunya siklus sumber aktual, `blog_content` dan `seo_distribution`, tercakup pengecualian terdokumentasi; tak ada gerbang yang mencetaknya, jadi tak seorang pun melihatnya kecuali membaca daftar pengecualian. Laporan komponen terhubung kuat akan menampilkannya dan baseline akan memakunya. (b) Tiga edge yang dilewatkan G2 semuanya sudah terdeklarasi sekarang, jadi belum ada yang salah; tetapi titik butanya nyata, seperti ditunjukkan putaran mutasi di bawah. (c) Daftar pengecualian saat ini jujur: setiap edge aktual tak-terdeklarasi dikecualikan dan tak ada yang lain.

Putaran mutasi, MEASURED, berkas sementara dihapus setelahnya (working tree bersih). Modul `booking` tidak mendeklarasikan dependensi ke `tax`.

| Perubahan sementara di `src/modules/booking/application/`                | Hasil `bun test tests/module-boundary.test.ts`                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `import { x } from "../../tax/module"` (statis, kedalaman 2)             | GAGAL, edge `booking -> tax` dilaporkan: kontrol bekerja untuk bentuk ini |
| impor sama satu direktori lebih dalam (`sub/…`, `"../../../tax/module"`) | LULUS, tak terdeteksi                                                     |
| `import("../../tax/module")` (dinamis literal)                           | LULUS, tak terdeteksi                                                     |

Di luar `src/modules` (MEASURED, hitungan kasar string literal yang memuat `/modules/<dir>/`; mencakup komentar dan string, jadi batas atas):

| Area                  | Berkas | Berkas yang mengimpor modul | Gerbang atas arah                                                                                                                  |
| --------------------- | ------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `src/pages`           | 699    | 686                         | G3, kecuali `/admin/**` dan rute tanpa pemilik                                                                                     |
| `src/lib`             | 182    | 24 (12 modul berbeda)       | tidak ditemukan lewat grep `tests/` dan `scripts/`; ADR-0043 membatasi nama `src/lib`, bukan apa yang diimpornya. Pembacaan STATIC |
| `scripts`             | 201    | 81 (34 modul)               | tidak ada untuk kopling modul (G5 soal keterjangkauan proses)                                                                      |
| `src/modules/_shared` | 51     | 0                           | belum diperlukan                                                                                                                   |

Tidak ada alias path untuk diselesaikan: `tsconfig.json` tidak punya `paths` dan `astro.config.mjs` tidak mendefinisikan alias (STATIC). Separuh "alias" dari F03 karena itu vakum saat ini; barrel hanya ada sebagai 8 re-export yang dihitung di atas.

## 4. Usulan celah (tertarget, tertaut bukti)

Tiap butir menyebut bukti terukur atau statis dan perluasan terkecil. Tidak ada larangan menyeluruh, dan tak ada yang diterapkan sebelum Gerbang 9.

| #   | Celah                                                                    | Bukti                                                                 | Perluasan usulan                                                                                                                                                                                                                                                                                                   | Tidak mengubah                                                                            |
| --- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| P1  | Pengumpulan edge lapisan modul adalah regex pada satu bentuk impor       | bagian 3: 3 edge terlewat; mutasi kedalaman-3 dan dinamis lolos       | Kumpulkan edge dengan menyelesaikan specifier ke berkas lalu memetakan berkas ke modulnya, untuk bentuk statis, type-only, re-export, dan dinamis literal. Resolver G5 kandidat untuk dipakai ulang; ia harus mendapat flag untuk mempertahankan impor type-only, karena kebijakan G2 adalah kopling tipe dihitung | aturan terdeklarasi-atau-dikecualikan; 6 pengecualian; daftar fondasi                     |
| P2  | Tidak ada laporan siklus sumber                                          | bagian 3: satu SCC tak terlihat oleh semua gerbang                    | Hitung komponen terhubung kuat atas graf sumber aktual dan bandingkan dengan baseline SCC berisi persis siklus yang diterima; SCC baru atau yang lebih besar gagal; baseline adalah entri register (bagian 5)                                                                                                      | semantik `modules:dag:check`; dependensi opsional yang sah tetap valid                    |
| P3  | Impor tak terselesaikan dan non-literal dilewati diam-diam               | bagian 3: 0 saat ini, tetapi pemindai tak akan menyadari yang pertama | Laporkan sebagai `unresolved`/`dynamic` dan gagalkan atau tandai run tidak lengkap (G5 sudah punya kosakatanya); tak pernah hijau pada resolusi yang gagal                                                                                                                                                         | tak ada yang dilarang; satu entri izin terdokumentasi per situs diperbolehkan             |
| P4  | Himpunan pindai dapat menyusut tanpa pemberitahuan                       | cakupan jenis berkas hanya `.ts`; penjaga `> 10` dan `> 50`           | Tegaskan jumlah berkas terpindai per lingkup terhadap filesystem (penjaga drift), sehingga glob kosong atau parsial merah, bukan hijau                                                                                                                                                                             | penjaga yang ada tetap                                                                    |
| P5  | Arah `src/lib` -> `modules` tak punya gerbang dan tak ada pernyataan ADR | 24 berkas mengimpor 12 modul (pembacaan STATIC impor dan ADR-0043)    | Pertanyaan pemilik (bagian 9), bukan usulan melarang: putuskan apakah arah itu disengaja; bila ya, catat; bila tidak, inventarisasi dan jadwalkan                                                                                                                                                                  | tak ada sampai pemilik memutuskan                                                         |
| P6  | Catatan pengecualian tak punya owner, risk, evidence, atau expiry        | bagian 2: hanya `{from, to, reason}`                                  | Tambah field bagian 5, isi ulang enam entri, pertahankan aturan "alasan minimal 40 karakter"                                                                                                                                                                                                                       | keenam edge itu sendiri; tak ada pengecualian dihapus (invarian bootstrap dan auth tetap) |

Aturan pengecualian-tersembunyi (acceptance): setelah P1 edge baru hanya muncul sebagai entri atau deklarasi. Pemeriksaan yang menjaminnya adalah tes yang ada "every import is declared, foundational, or documented" dijalankan atas himpunan edge P1, plus penjaga drift P4. Tidak ada allow-list baru yang mencocokkan lewat pola.

## 5. Register pengecualian (bentuk usulan)

| Field                | Aturan                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `kind`               | `source_edge` atau `source_cycle` (baseline SCC); tak ada jenis lain di isu ini                                         |
| `from`, `to`         | key modul; untuk siklus, daftar anggota terurut                                                                         |
| `rationale`, `ref`   | minimal 40 karakter (dipertahankan) plus rujukan ADR atau isu                                                           |
| `owner`              | peran bernama, bukan orang                                                                                              |
| `risk` dan `control` | apa yang bisa salah dan apa yang membatasinya (mis. pemeriksaan `resolveModuleEnabled` yang disebut di alasan saat ini) |
| `evidence`           | tes atau gerbang yang menjaga kontrol tetap benar                                                                       |
| `reviewTrigger`      | kondisi atau tanggal, menggantikan kalimat informal "Revisit if ..."                                                    |

Kondisi gagal: entri yang edge atau siklusnya tak ada lagi (dipertahankan dari sekarang), pemicu kedaluwarsa, field hilang, entri yang melebar (siklus dengan anggota baru tidak cocok dengan baseline-nya).

## 6. Desain fixture, metrik, dan rencana overhead

Semua ID sementara (usulan). Fixture adalah pohon sumber sintetis kecil yang dibangun di direktori sementara, pola yang sudah dipakai `tests/job-import-graph.test.ts`; tak ada berkas produksi dan tak ada kode eksternal disalin. Tiap fixture membawa berkas label berisi edge dan siklus yang benar, sehingga hasil dinilai terhadap label dan bukan terhadap keluaran alat lain.

| ID  | Fixture                                                                                             | Label (kebenaran)                    | Gerbang yang ada, diharapkan (dan di mana MEASURED)                                                                                            | Kandidat, diharapkan                                                        |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| F01 | siklus siklus-hidup terdeklarasi; key hilang; self-dependency; duplikat                             | registry tak valid                   | G1 gagal (tercakup tesnya sendiri)                                                                                                             | tak berubah                                                                 |
| F02 | siklus sumber tersembunyi A ke B ke C ke A, tiap hop dideklarasikan lewat `consumes`                | satu SCC ukuran 3, tidak di baseline | tak ada gerbang yang melaporkannya (STATIC; bagian 3 menunjukkan satu-satunya SCC nyata tak terlihat)                                          | laporan SCC menggagalkan siklus baru yang tak disetujui                     |
| F03 | impor privat lewat path relatif kedalaman-3, dinamis literal, re-export, dan type-only              | empat edge tak terdeklarasi          | statis kedalaman-2 gagal (MEASURED); kedalaman-3 dan dinamis lolos (MEASURED); re-export cocok regex `from` (STATIC); type-only cocok (STATIC) | keempatnya dilaporkan; yang tak terselesaikan dilaporkan sebagai unresolved |
| F04 | capability opsional di-consume, panggilan composition-root, impor port `_shared`                    | nol pelanggaran                      | lulus                                                                                                                                          | lulus; tanpa dependensi buatan                                              |
| F05 | kode domain tersembunyi di bawah direktori `src/lib/<domain>`                                       | pelanggaran namespace                | G1 dan G4 gagal                                                                                                                                | tak berubah                                                                 |
| F06 | pengecualian diterima, lalu pengecualian yang sama dengan pasangan melebar atau anggota siklus baru | sempit lulus, melebar gagal          | hanya pengecualian tingkat-pasangan; siklus tak punya bentuk entri                                                                             | yang sempit lulus; setiap mutasi pelebaran gagal                            |
| F07 | himpunan pindai kosong; resolusi gagal; glob terpotong                                              | tidak boleh hijau                    | parsial: penjaga `> 10` dan `> 50` (STATIC)                                                                                                    | masing-masing merah atau ditandai tidak lengkap                             |
| F08 | `import(variable)` non-literal; `require`                                                           | edge tak diketahui                   | dilewati (STATIC)                                                                                                                              | dilaporkan sebagai dinamis; gagal atau menandai tidak lengkap               |

Metrik, didefinisikan sebelum mengukur. Atas fixture berlabel: presisi TP / (TP + FP), recall TP / (TP + FN), jumlah `unresolved`, dan beban positif-palsu (peringatan yang harus ditepis maintainer). Karena fixture kecil, angkanya hanya menggambarkan fixture; untuk memperkirakan perilaku pada pohon nyata, ambil sampel acak berstrata edge nyata per lingkup (jumlah disepakati dengan pemilik), beri label dengan tangan, laporkan perkiraan dengan interval kepercayaannya dan nyatakan terang bahwa itu sampel. Belum ada angka presisi atau recall; dokumen ini tidak melaporkannya.

Bukti mutasi. Untuk tiap aturan: lebarkan atau hapus, fixture bernama harus merah, pulihkan. Operator yang dijalankan: buang cabang type-only, buang cabang dinamis, potong glob, ganti baseline dengan `true`, lebarkan pasangan, lebarkan baseline SCC, buang penjaga drift, kembalikan himpunan edge kosong. Aturan tanpa mutasi merah belum diuji.

Overhead CI. Biaya saat ini, MEASURED di bawah pembatas mesin: `modules:dag:check` 1 dtk, `modules:compose:check` 1 dtk, `modules:routes:check` 1 dtk, `modules:table-writes:check` 1 dtk, dan tiga berkas tes terkait batas (36 tes) 193 ms waktu tes, 1 dtk dinding; analisis sekali-pakai juga 1 dtk. Ini run lokal tunggal, bukan distribusi CI. Rencananya: catat besaran yang sama untuk kandidat (dinding dan CPU, run berulang, perangkat keras sama, cache dingin dan hangat) dan laporkan selisihnya; apakah selisih dapat diterima adalah keputusan pemilik, tak ada batas ditetapkan di sini.

Gerbang yang direncanakan sebelum implementasi (daftar penuh yang masih harus dilewati implementasi, menurut dokumen riset): `modules:dag:check`, `modules:compose:check`, `modules:table-writes:check`, `modules:routes:check`, `modules:composition:inventory:check`, `domain-events:consumers:check`, `family:conformance:check`, pemeriksaan API dan AsyncAPI, `lint`, `typecheck`, `test`, dan `check` penuh dengan perintah dan hasil persis dicatat. Graphify tetap penasihat (isu tertutup #805); tak ada parser atau dependensi baru diterima.

## 7. Pemetaan acceptance

| Butir acceptance                                                                                                                  | Status setelah dokumen ini                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Fixture sintetis mendeteksi edge dan siklus ilegal baru; dependensi opsional yang sah tetap valid                                 | didesain (bagian 6), tiga perilaku baseline MEASURED lewat mutasi; fixture belum diimplementasikan, jadi belum terpenuhi |
| Tidak ada pengecualian tersembunyi atau tak-ditinjau baru; tak ada larangan menyeluruh pada panggilan langsung yang diizinkan ADR | aturan dinyatakan (bagian 4 dan 5); tak ada yang menegakkannya sampai P1, P4, dan P6 mendarat                            |
| Laporkan presisi dan recall pada fixture berlabel, tes mutasi dan overhead CI, non-vakum; gerbang penuh direncanakan              | definisi, operator, overhead baseline, dan daftar gerbang ditulis; tak ada pengukuran kandidat, jadi belum terpenuhi     |

Hasil: pekerjaan tingkat-dokumen selesai dan acceptance tingkat-implementasi terbuka. Isu karena itu tetap terbuka.

## 8. Risiko usulan

Resolver yang mengikuti impor type-only akan melaporkan lebih banyak edge daripada G5 untuk tujuannya sendiri; keduanya tak boleh digabung menjadi satu fungsi dengan satu kebijakan. Menghitung impor dinamis literal sebagai kopling dapat menandai lazy load yang dimaksudkan opsional; masing-masing dideklarasikan sebagai capability atau dicatat, dan itulah intinya. Baseline SCC dapat menjadi stempel karet bila hanya tumbuh; pertahankan tes yang gagal saat baseline menambah anggota, seperti yang sudah dilakukan daftar fondasi.

## 9. Keputusan yang diminta dari pemilik

1. Apakah isu atomik pertama setelah Gerbang 9 hanya P1 plus P4 (melihat edge dan menjaga pemindaian jujur), dengan P2 dan P6 menyusul?
2. Apakah arah `src/lib` ke `modules` dicatat sebagai disengaja atau diinventarisasi sebagai utang (P5)?
3. Apakah impor type-only tetap dihitung sebagai kopling (kebijakan G2 saat ini), juga untuk laporan SCC?
4. Ukuran sampel dan tingkat kepercayaan untuk perkiraan presisi pohon nyata, dan siapa yang memberi label.
5. Siapa peran pemilik untuk pengecualian dan baseline SCC.
6. Selisih CI yang dapat diterima, setelah terukur.

## 10. Apa yang bukan dokumen ini

Dokumen ini tidak menambah kode, tes, berkas fixture, dependensi, atau gerbang. Angka di bagian 3 berasal dari skrip sekali-pakai dan satu set putaran mutasi pada satu commit; ia bukti tentang pohon ini hari ini, bukan benchmark dan bukan jaminan untuk keadaan lain. Ia tidak mengklaim kepatuhan dan tidak menyetujui gerbang. Implementasi mengikuti Gerbang 9, isu atomik, seluruh pemeriksaan repo, changeset bila perilaku berubah, dan dokumentasi Inggris dan Indonesia.

## Changelog

### 2026-12-01 - v0.1.0

- Spesifikasi untuk #1543: kosakata jenis edge, pembacaan terverifikasi delapan gerbang yang ada, rekonsiliasi terukur graf terdeklarasi dan aktual dengan tiga putaran mutasi, enam celah tertarget, bentuk register pengecualian, desain fixture berlabel, metrik, operator mutasi dan rencana overhead, pemetaan acceptance, keputusan pemilik.
