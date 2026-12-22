---
name: pengetahuan-ringkas
description: "Gunakan SEBELUM membaca banyak berkas untuk menjawab pertanyaan arsitektur, hubungan antarberkas, alur data, 'di mana X didefinisikan', 'apa yang memanggil Y', atau 'apa dampak mengubah Z'. Membaca peta knowledge graph graphify di graphify-out/ lebih dulu agar hemat token, lalu memverifikasi ke berkas sumber."
---

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](SKILL.md)

<!-- i18n-source-hash: sha256:45ed082036075653958d03bfe6abad6af9aa58e736945c0f58c12bee89b37351 -->

<!-- pengetahuan-ringkas:v1 -->

# Pengetahuan Ringkas (graphify + Obsidian)

## Metadata

- Version: `v1.3.0`
- Last updated: `2026-12-03`
- Changeset: `Menambahkan metode hemat token (kapan graf dipakai dan tidak, urutan berjenjang, anggaran query dan TRUNCATED), ringkasan delta, GRAPH_TREE.html, dan panduan Obsidian dan alternatif.`

- Penyesuaian repo ini, yang harus dipertahankan saat versi naik: tabel artefak (label komunitas tidak dilacak, `manifest.json` dan `cost.json` dilacak) dan alur Obsidian lewat staging ([ADR-0124](../../../docs/adr/0124-obsidian-vault-location-dedicated-knowledge-directory.md)).

Repo ini punya knowledge graph di `graphify-out/`. Tujuannya satu: menjawab pertanyaan struktur dengan membaca peta kecil, bukan puluhan berkas, sehingga token AI lebih hemat.

## Kapan graf menghemat token dan kapan tidak

Graf dibaca sebagai peta kecil lebih dulu. Untuk pertanyaan lintas berkas atau lintas komponen, graf SEBAIKNYA dibaca lebih dulu, kecuali salah satu kondisi di bawah terpenuhi; bila graf dilewati karena kondisi itu, sebut kondisinya di laporan atau PR.

Cocok dipakai:

- pertanyaan struktur dan hubungan: "apa yang memanggil X", "bagaimana A terhubung ke B", "apa dampak mengubah Z";
- "di mana X didefinisikan" saat lokasinya belum diketahui;
- orientasi awal di repo yang belum dikenal.

Kondisi pengecualian (baca berkas langsung, graf tidak dijadikan dasar):

1. Pertanyaan tentang satu berkas yang lokasinya sudah diketahui, atau berkas itu akan diubah.
2. Pertanyaan tentang angka yang dibuat generator atau metrik hidup: baca keluaran generatornya.
3. Pertanyaan tentang status repo lain: verifikasi ke sumber hidup repo itu.
4. Graf lebih tua dari perubahan yang relevan: bandingkan tanggal commit graf dengan `git log -1 -- <berkas>`; perbarui graf atau baca berkas.
5. Pertanyaan butuh isi berkas utuh (graf hanya menunjuk lokasi), atau korpusnya kecil.
6. Graf berstatus kode saja (`STATUS.md` ada) padahal pertanyaannya tentang dokumen.

## Urutan kerja

1. Buka `graphify-out/GRAPH_REPORT.md` (god node, komunitas, pertanyaan yang disarankan).
2. Tanyakan ke graf:
   - `graphify query "<pertanyaan>"` untuk konteks luas (tambah `--dfs` untuk menelusuri satu jalur, `--context C` untuk menyaring jenis edge, `--budget N` untuk mengubah batas token).
   - `graphify path "A" "B"` untuk jalur terpendek antara dua konsep.
   - `graphify explain "X"` untuk penjelasan satu node beserta tetangganya.
3. Buka hanya berkas sumber yang dikutip `source_file` pada hasilnya.
4. Hasil berlabel `INFERRED` atau `AMBIGUOUS` WAJIB dibuka ke sumbernya sebelum dijadikan dasar.
5. Di agent: `/graphify query "<pertanyaan>"` setara dengan perintah di atas.

Jangan menjalankan `graphify query --help`: teks itu dijalankan sebagai kueri. Gunakan `graphify --help`.

## Anggaran query dan pesan TRUNCATED

- `graphify query` membatasi keluaran pada 2000 token bila `--budget` tidak diberikan (diverifikasi pada graphify 0.9.35).
- Bila terpotong, kepala jawaban berisi `[!] TRUNCATED: showing X of Y nodes`. Jawaban itu belum lengkap: node yang tidak tampil bukan berarti tidak ada.
- Langkah berurutan: persempit kueri dengan nama konsep yang spesifik, tambah `--dfs` atau `--context`, lalu naikkan `--budget`. Jangan membuka ulang semua berkas hanya karena terpotong.
- Angka penghematan portofolio (rasio benchmark, titik impas) ada di rekap statistik graf portofolio, bukan di berkas ini. Angka itu batas atas dan estimasi, bukan pengukuran.

## Graf adalah peta, bukan sumber kebenaran

- Verifikasi setiap klaim ke `source_file` yang dikutip sebelum dijadikan dasar keputusan atau perubahan.
- Edge `INFERRED` dan `AMBIGUOUS` bukan fakta; hanya `EXTRACTED` yang tertulis eksplisit di sumber.
- Bila graf dan berkas berbeda, berkas yang benar dan graf yang basi.

## Status graf: kode saja atau penuh

- Bila `graphify-out/STATUS.md` ada, graf baru berisi **kode (AST)**: dokumen (Markdown, PDF, gambar) belum diekstrak. Untuk pertanyaan tentang dokumen, jalankan dulu `/graphify . --update` lewat skill `graphify`, lalu hapus `graphify-out/STATUS.md` dan commit hasilnya bersama perubahan terkait. Ekstraksi dokumen memakai LLM (agent sendiri atau Gemini bila kunci tersedia) dan memakan token sekali di awal; hasilnya di-cache.
- Bila `STATUS.md` memuat `Mode: lokal-saja`, graf terlalu besar untuk di-commit: bangun lokal dengan `graphify update .` dan jangan di-commit (`graph.json` dan `GRAPH_REPORT.md` diabaikan git).
- Tanpa `STATUS.md`, graf dianggap sudah memuat dokumen.
- Graf kode murni tidak memerlukan API key dan tidak memakai LLM: `graphify update .`.

## Memperbarui graf

- Setelah menambah, menghapus, atau mengubah substansial berkas, perbarui graf **dalam commit yang sama** dengan perubahannya.
  - Hanya kode berubah: `graphify update .` (tanpa LLM).
  - Dokumen berubah: `/graphify . --update` (hanya berkas baru/berubah yang diekstrak ulang).
- Perapian kata dan komentar tidak perlu memperbarui graf.
- Bila graf baru lebih kecil karena berkas dihapus, graphify menolak menimpa; ulangi dengan `--force` hanya setelah memastikan pengecilan itu disengaja.

### Delta untuk dokumen besar

Untuk dokumen besar yang hanya bertambah beberapa baris, ekstraksi ulang penuh boros dan dapat menyusutkan graf.

- Cek dulu `git diff --shortstat <commit-graf-terakhir> -- <berkas>`; berkas tanpa diff tidak diekstrak (manifest lokal sering basi).
- Ekstraksi hanya baris yang ditambahkan, pertahankan node dan edge lama dokumen itu, dan baca setiap berkas sampai baris terakhir bila diekstrak utuh.
- Jangan `--force` bila update gagal, dan jangan menghapus berkas dengan glob `graphify-out/.graphify_*.json` karena `.graphify_labels.json` (nama komunitas) ikut terhapus.
- Buang node lama yang terisolasi sisa penggabungan, pakai ulang label komunitas lama bila irisan anggotanya cukup besar (Jaccard 0,5 atau lebih), dan catat manifest setelah merge.

## Larangan

- Jangan mengedit isi `graphify-out/` dengan tangan.
- Jangan memasang `graphify hook install`: hook mengubah `graph.json` setelah commit sehingga working tree kotor, dan hanya menyegarkan kode.
- Jangan memasukkan rahasia, token, atau data pribadi ke berkas yang masuk graf; graphify melewatkan berkas sensitif, tetapi tetap periksa.

## Retensi lokal

Di mesin lokal, graf sebuah repo hanya boleh ada dalam **dua keadaan**: graf terakhir yang sudah selesai (`graphify-out/` yang dilacak Git) dan proses update yang sedang berjalan. Selesai berarti keadaan baru menggantikan yang terakhir; gagal berarti proses dibuang.

- Jangan menyimpan salinan atau cadangan lain dari `graphify-out/` (mis. `graphify-out.bak`, `graph.json.old`, salinan per tanggal, klon cadangan per run).
- Bila update gagal atau hasilnya buruk, kembalikan dari Git (`git restore graphify-out/` atau `git checkout -- graphify-out/`), jangan menyimpan salinan manual.
- Hapus sisa proses yang tertinggal sebelum memulai update baru.

## Repo yang diarsipkan

Jangan membangun atau memperbarui graf, dan jangan membuat vault Obsidian, di repo yang sudah diarsipkan (read-only di GitHub), termasuk di salinan lokalnya. Graf yang sudah ada di repo arsip dibiarkan apa adanya dan tidak diperbarui.

## Artefak: dilacak Git vs tidak

| Berkas                                                               | Dilacak | Catatan                                                                    |
| -------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------- |
| `graphify-out/graph.json`                                            | Ya      | Dibaca `graphify query` dan agent lain tanpa membangun ulang; path relatif |
| `graphify-out/GRAPH_REPORT.md`                                       | Ya      | Ringkasan god node dan komunitas                                           |
| `graphify-out/STATUS.md`                                             | Ya      | Penanda graf kode saja; dihapus setelah ekstraksi dokumen                  |
| `graphify-out/manifest.json`, `cost.json`                            | Ya      | State inkremental dan akumulasi token                                      |
| `graphify-out/.graphify_*` (termasuk `.graphify_labels.json{,.sig}`) | Tidak   | Perantara build; `graph:artifacts:check` menolak bila dilacak              |
| `graphify-out/cache/`                                                | Tidak   | Berisi mtime/hash lokal atau dibuat ulang                                  |
| `graphify-out/graph.html`, `GRAPH_TREE.html`                         | Tidak   | Visual lokal, dibuat ulang dari `graph.json`                               |
| `graphify-out/obsidian-staging/`                                     | Tidak   | Tempat singgah ekspor Obsidian                                             |

`.graphifyignore` mengatur cakupan graf (sintaks gitignore). Tambahkan baris di sana bila ada folder besar yang bukan objek pertanyaan; jangan mengecualikan kode milik repo.

## Obsidian dan alternatif visual (opsional, lokal)

- `bun run knowledge:obsidian:pull` mengekspor graf ke `graphify-out/obsidian-staging/`: satu catatan per node, catatan `_COMMUNITY_*` per komunitas, dan `graph.canvas`. Jangan menjalankan `graphify export obsidian` tanpa `--dir` ke folder staging itu.
- `bun run knowledge:obsidian:export` memeriksa isi staging, lalu menulis ulang `knowledge/generated/graphify/`. Folder itu diabaikan Git; jangan diedit.
- Buka folder `knowledge/` dengan aplikasi Obsidian (Open folder as vault), bukan akar repo. Aplikasi harus dipasang pemilik mesin; skill ini tidak memasangnya. Aturan lengkapnya ada di [`docs/awcms/knowledge-graph.md`](../../../docs/awcms/knowledge-graph.md).
- Telusur dari `GRAPH_REPORT.md` ke god node, lalu catatan komunitas, lalu tetangga node. Node terisolasi atau jembatan antarkomunitas layak diperiksa, tetapi bukan fakta.
- Vault dengan ribuan berkas berat di graph view; filter per folder atau pakai canvas. Vault dapat tertinggal dari `graph.json`: bandingkan stempel waktu, ekspor ulang bila lebih tua.
- Tanpa Obsidian: `graphify export html` menghasilkan `graph.html`, `graphify tree` menghasilkan `GRAPH_TREE.html`, dan `graphify export callflow-html` menghasilkan diagram alur panggilan. Semuanya lokal dan tidak di-commit.
- Untuk graf kode saja, vault graf jarang berguna bagi pertanyaan dokumen; gunakan `graphify query`.

## Bila CLI `graphify` tidak ada

Pasang paket `graphifyy`: `uv tool install graphifyy` atau `pipx install graphifyy`. Graf kode tidak memerlukan API key. Skill agent `graphify` bisa dipasang dengan `graphify install`.

## Changelog

### 2026-12-03 - v1.3.0

- Menambahkan §Kapan graf menghemat token dan kapan tidak (dengan kondisi pengecualian), urutan kerja berjenjang, §Anggaran query dan pesan TRUNCATED, ringkasan delta untuk dokumen besar, `GRAPH_TREE.html` pada tabel artefak, dan panduan Obsidian beserta alternatif tanpa Obsidian. §Retensi lokal tidak berubah.

### 2026-11-09 - v1.2.0

- Menambahkan §Retensi lokal: maksimal dua keadaan graf per repo, tanpa salinan atau cadangan lain.
- Menambahkan §Repo yang diarsipkan: tanpa graf baru, pembaruan graf, atau vault Obsidian.

### 2026-11-09 - v1.1.0

- Menambahkan mode graf lokal-saja (`STATUS.md` berisi `Mode: lokal-saja`).

### 2026-11-09 - v1.0.0

- Baseline skill `pengetahuan-ringkas`.
