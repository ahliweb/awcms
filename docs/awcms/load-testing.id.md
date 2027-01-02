🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](load-testing.md)

<!-- i18n-source-hash: sha256:53a38b81df4ffd8fc9c919cdd0f8b1c81a3eb9c7e81ef3d85b5ebd67e568f89a -->

# Uji beban terdistribusi (Issue #1283, ADR-0161)

> Sebuah **prosedur**, bukan hasil. **Tidak ada baseline di environment yang
> disetujui dan mirip produksi yang tercatat.** Angka yang ada adalah angka
> lokal atau angka runner GitHub-hosted, keduanya bukan bukti NFR (§Baseline
> terukur).

## Untuk apa

ADR-0161 menjadikan target kapasitas sebagai NFR terukur: laju request edge
dengan hit ratio 99% atau lebih, **p95 di bawah 500 ms** di origin, baca admin
dan API p95 500 ms serta tulis 900 ms, dan **lonjakan 10x trafik dalam 60 detik
dengan 5xx paling banyak 1%**. Satu-satunya uji HTTP sebelumnya (Juli 2026)
terbatas sekitar 800 rps oleh klien uji, sehingga tidak mengatakan apa pun
tentang aplikasinya. Harness ini ada agar hasil dapat dipercaya: ia mengirim
beban dari beberapa generator dan menolak run yang batasnya berasal dari
generator.

## Di mana beban boleh berjalan

Hanya terhadap **environment sementara per run** (keputusan pemilik pada #1281,
opsi A): app terpisah ditambah PostgreSQL sekali pakai berisi data sintetis,
dibuat untuk satu run dan dihancurkan setelahnya. Tidak ada environment uji
beban permanen, dan beban tidak pernah dikirim ke deployment yang hidup
(ADR-0083, [`environments.md`](environments.md)).

```mermaid
flowchart LR
    Up[loadtest:env:up] --> DB[(PostgreSQL sekali pakai\ntmpfs, bertanda, secret acak)]
    Up --> App[container app\nDockerfile.production]
    Up --> Seed[tenant, owner, post sintetis]
    Run[loadtest:run\nN generator k6] --> App
    Run --> Sat[sampling CPU / jaringan /\niterasi yang dijatuhkan per generator]
    Run --> Files[berkas summary + saturation per generator]
    Files --> Merge[loadtest:merge]
    Merge --> Verdict{batas berasal dari\nsistem yang diuji?}
    Verdict -->|ya| Accept[catat angkanya]
    Verdict -->|tidak| Reject[jangan catat; tambah generator]
    Accept --> Down[loadtest:env:down]
    Reject --> Down
```

## Pengaman

- Database dibuat oleh proyek compose yang sama yang menyalakan app. Tooling
  **tidak pernah membaca `DATABASE_URL`** atau credential lain dari pemanggil;
  proses anak migrasi mendapat environment yang dibangun dari nol.
- Sebelum menulis apa pun, tooling memeriksa bahwa database bernama
  `awcms_lt_<run id>` dan memiliki komentar `awcms-loadtest-ephemeral:<run id>`
  yang ia tulis sendiri. Selain itu, proses dibatalkan.
- Seed hanya berbicara HTTP dan menolak target non-loopback. Kedua port yang
  dipublikasikan mengikat ke `127.0.0.1`.
- Setiap credential acak per run. Berkas credential bermode `0600` di dalam
  direktori `0700` di bawah `$XDG_RUNTIME_DIR` (atau `~/.cache` bila variabel itu
  kosong, tidak pernah direktori temp bersama OS) dan dihapus oleh `down`. Berkas
  env hanya disusun dari nilai yang dibangkitkan dan dari database run ini
  sendiri, tidak pernah dari respons HTTP. Tidak ada rahasia yang dicetak,
  di-log, atau di-commit.
- `loadtest:run` menolak mulai kecuali `LOADTEST_TARGET_APPROVED` sama dengan run
  id, dan `setup()` k6 dibatalkan kecuali tenant yang di-seed **untuk run ini**
  menjawab di target. URL yang salah ketik gagal di situ, sebelum ada beban.
- `loadtest:run` menolak `--base-url` yang hostnya bukan loopback atau alamat
  privat (RFC 1918, `localhost`, `*.localhost`, `::1`) kecuali host itu
  diulang dengan `--confirm-remote-target <host>`. Perkakas tidak dapat tahu
  host mana produksi, jadi apa pun yang dapat dirutekan memerlukan langkah
  kedua yang eksplisit itu. Jangan pernah mengarahkannya ke produksi.
- App berjalan sebagai `APP_ENV=production` dengan role least-privilege
  `awcms_app` dan `awcms_setup` diaktifkan, sehingga RLS benar-benar teruji
  seperti di produksi, bukan dilewati oleh superuser.

## Prosedur

Prasyarat: Docker dengan plugin compose, Bun, dan [k6](https://k6.io) di setiap
mesin generator (atau `--k6-docker`, yang menjalankan `grafana/k6` di jaringan
host). Jalankan dari root repo.

```bash
# 1. Buat environment (mencetak URL target; menulis berkas env 0600).
bun run loadtest:env:up -- --run-id lt-baseline1 --posts 50

# 2. Muat credential ke shell (berkasnya tidak dicetak).
set -a; . "$XDG_RUNTIME_DIR/awcms-loadtest-lt-baseline1/loadtest.env"; set +a

# 3. Tiga generator di mesin ini, halaman publik, ramp lalu tahan.
bun run loadtest:run -- --run-id lt-baseline1 --base-url "$LOADTEST_BASE_URL" \
  --tenant-code "$LOADTEST_TENANT_CODE" --scenario public-page \
  --profile baseline --target-rps 1500 --generators 3

# 4. Gabungkan, baca vonisnya.
bun run loadtest:merge -- --run-id lt-baseline1 --generators 3

# 5. Hancurkan semuanya (container, database, image, berkas env).
bun run loadtest:env:down -- --run-id lt-baseline1
```

**Skenario** (`--scenario`): `public-page` (indeks blog dan post, dapat
di-cache, tanpa login), `admin-read` (`GET /api/v1/offices`, terautentikasi,
per tenant, tidak dapat di-cache), `api-write` (`POST /api/v1/blog/posts`,
membuat draf sintetis). **Profil** (`--profile`): `smoke` (15 detik, untuk
memeriksa kabel; tidak pernah diterima sebagai baseline), `baseline` (ramp 60
detik, tahan, bawaan 5 menit, `--hold` untuk mengubah), `spike` (laju normal 2
menit, 10x dalam 60 detik, tahan, kembali). `--target-rps` adalah laju
**agregat**; tiap generator menjalankan bagiannya.

**Lebih dari satu mesin.** Generator di mesin terpisah menjalankan perintah yang
sama dengan `--run-id`, `--total-generators`, dan `--start-at <epoch ms>` yang
sama, masing-masing dengan `--generator-id` sendiri (`g1`, `g2`, ...) dan
credential di environment-nya sendiri, mengarah ke target yang dapat dijangkau
mesin itu. Lalu salin setiap `<gen>.summary.json` dan `<gen>.saturation.json`,
ditambah `resources.json` dari mesin yang menjalankan environment, ke satu
direktori `loadtest/results/<run id>/` dan jalankan `loadtest:merge` dengan
`--generators N`. Environment sementara mengikat ke loopback, jadi run
multi-mesin memerlukan operator membukanya dengan sengaja (misalnya satu
terowongan SSH per generator); pembukaan itu keputusan operator, bukan alat.

Empat skenario pada issue dipetakan sebagai: (1) halaman publik lewat CDN dan
(2) halaman yang sama di origin adalah satu skenario, `public-page`, dengan
`--base-url` menunjuk hostname CDN atau origin; hit ratio CDN berasal dari
analitik CDN, bukan k6; (3) `admin-read`; (4) `api-write`. Run lewat CDN
memerlukan hostname CDN di depan environment yang disetujui pemilik untuk itu;
environment sementara yang hanya loopback tidak dapat menyediakannya.

## Membaca hasil

`loadtest:merge` mencetak satu laporan dan keluar `0` hanya bila hasil
**diterima**.

| Bidang                  | Arti                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| mean rps                | Request dibagi durasi run, dijumlahkan lintas generator. Ringkasan k6 tidak memuat puncak sesaat.                                                                  |
| latensi p50/p90/p95/p99 | Ditampilkan sebagai rata-rata berbobot request dari generator dan sebagai **generator terburuk**. Persentil tidak dapat digabung persis; yang terburuk menentukan. |
| laju 5xx                | Diagregasi lintas generator. HTTP 429 dihitung terpisah dan membuat run tidak diterima: pembatas laju, bukan kapasitas, yang membentuknya.                         |
| threshold k6            | p95 di bawah 500 ms (tulis 900 ms) dan 5xx paling banyak 1%: bentuk ADR-0161.                                                                                      |
| saturasi klien          | Per generator: puncak CPU, puncak jaringan terhadap kecepatan NIC, dan iterasi yang dijatuhkan (k6 tidak dapat menjaga laju kedatangan).                           |

**Penerimaan.** Hasil diterima hanya bila setiap generator yang diharapkan
melapor, tidak ada generator yang melampaui batasnya (bawaan: CPU 70%, jaringan
70% dari kecepatan NIC, iterasi yang dijatuhkan 1%; `--max-cpu`, `--max-net`
pada `loadtest:merge`), dan tidak ada HTTP 429. Kecepatan NIC yang tidak
diketahui dihitung tidak diterima (berikan `--link-mbps` ke `loadtest:run` bila
kernel tidak dapat melaporkannya, misalnya di VM). **Run yang tidak diterima
bukan baseline**: tambah generator atau turunkan target sampai batasnya jelas
berada di sisi aplikasi.

**Host pengembangan bersama.** Pemeriksaan CPU membaca CPU seluruh host,
sehingga di mesin yang berbagi dengan tetangga ia menolak setiap run karena
alasan yang tak terkait generator. `loadtest:merge --cpu-basis process` menilai
CPU proses k6 milik run itu (dicocokkan dari nama biner `k6` dan run id, dibaca
dari `/proc`; persentase dari kapasitas seluruh host) dan mencetak puncak CPU
host serta load average di sampingnya. Ia sepenuhnya opt-in, angka yang tak
dapat diatribusikan dihitung tidak diterima, dan laporannya diberi label "Local,
not an NFR measurement": tetangga masih dapat membuat app kekurangan CPU. Pakai
basis `host` bawaan untuk run yang dimaksudkan untuk dihitung. Laporan juga
menampilkan iterasi di samping permintaan: redirect locale membuat satu
tampilan halaman publik menjadi dua permintaan.

Bila environment berjalan di mesin yang sama dengan `loadtest:run` (kasus lokal
dan workflow), run juga mengambil sampel container aplikasi dan database
(`docker stats`) serta koneksi ke database run (`pg_stat_activity`) sejak beban
dimulai, menulis `resources.json`, dan `loadtest:merge` mencetak rerata dan
puncak CPU (100% adalah satu core) serta puncak jumlah koneksi. Jarak
antarsampel adalah 5 detik ditambah waktu satu kali pengumpulan. Pengambilan
sampel itu sendiri memakan sedikit CPU di host tersebut dan di container
database. Ia tidak pernah mengubah putusan diterima. Mesin generator yang tidak
menjalankan environment melaporkan "not collected"; baca angkanya di host
aplikasi. Metrik latensi HTTP di dalam app belum terpasang (ADR-0161, issue
#1287), sehingga latensi hanya berasal dari k6.

### Membandingkan dengan ADR-0161

| Nilai awal ADR-0161                                               | Cara membandingkan                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Origin dinamis 2.000 rps per node 2 vCPU pada p95 di bawah 500 ms | Laju `public-page` tertinggi di origin yang diterima dan lolos threshold, dibagi vCPU node |
| Baca admin p95 paling banyak 500 ms, tulis paling banyak 900 ms   | p95 `admin-read` dan `api-write` pada konkurensi yang dinyatakan                           |
| Lonjakan 10x dalam 60 detik, 5xx paling banyak 1%                 | Profil `spike`: threshold lolos dan laju 5xx tetap dalam batas                             |
| Hit ratio 99% atau lebih                                          | Analitik CDN saat run lewat CDN; tidak terukur di setup sementara                          |

Menurut amandemen ADR-0161 tanggal 2026-12-01 (Issue #1509), baris pertama dibuktikan sebagai rps origin per node 2 vCPU dengan cache tepi aktif pada rasio hit yang dinyatakan (99% atau lebih untuk halaman publik). Uji tanpa cache dicatat sebagai plafon kasus terburuk, bukan lulus atau gagal baris itu.

Catat, untuk tiap nilai, apakah ia bertahan atau perlu direvisi, beserta
tanggal, perangkat keras host app dan generator, dan run id.

### Membandingkan dua run

`loadtest:merge` menulis `merged.json` (hasil terstruktur: rps rata-rata, latensi
p50/p90/p95/p99 generator terburuk, laju 5xx, rasio dropped, flag accepted).
Untuk membandingkan dua run, misalnya sebelum dan sesudah perubahan:

```bash
bun run loadtest:compare -- --before lt-before1 --after lt-after1
```

Perintah ini mencetak selisih tiap metrik beserta vonis (`better`, `worse`, atau
`same` dalam pita noise 5%). Run dilaporkan **tidak langsung sebanding** (kode
keluar 1, tabel tetap dicetak) bila skenario, profil, target laju, atau jumlah
generator berbeda, atau bila salah satu run tidak diterima: run yang ditolak
bukan baseline. Persentil membandingkan generator terburuk (batas konservatif).
Bandingkan hanya run dari environment dan perangkat keras yang sama.

## Menjalankannya di GitHub (manual, indikatif)

Keputusan pemilik 9 Desember 2026 (#1283, #1508, #1632): harness dapat
dijalankan tanpa workstation lewat workflow **Load test (manual, indicative)**
(`.github/workflows/loadtest.yml`). Hanya `workflow_dispatch` (tab Actions, "Run workflow"; tidak
pernah pada push, pull request, atau jadwal), memakai environment sementara yang
sama dan empat perintah yang sama (`loadtest:env:up`, `loadtest:run`,
`loadtest:merge`, `loadtest:compare`), tidak membaca secret repositori, dan
menghancurkan environment di akhir. Hanya satu run beban berjalan pada satu
waktu.

**Setiap angka yang dihasilkan bersifat indikatif.** Aplikasi, PostgreSQL
(tmpfs, `fsync=off`), dan generator k6 berbagi satu VM kecil GitHub-hosted yang
punya tetangga, dan tidak ada CDN. Hasilnya menunjukkan pergerakan relatif antara
dua run pada tipe runner yang sama (sebelum dan sesudah perubahan, N=1 versus N=2
proses). Ini **bukan** baseline ADR-0161, bukan setara produksi, dan vonis
"bertahan / direvisi" per nilai ADR-0161 tetap menunggu environment #1281.
Ringkasan job menyatakannya pada setiap run.

| Input           | Arti                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenario`      | `public-page`, `admin-read`, atau `api-write`                                                                                                               |
| `profile`       | `smoke` (hanya cek sambungan), `baseline`, atau `spike`                                                                                                     |
| `target_rps`    | Laju agregat, 1 sampai 5000                                                                                                                                 |
| `hold`          | Lama tahan profil `baseline`, misalnya `2m`                                                                                                                 |
| `generators`    | Generator k6 pada runner, 1 sampai 4                                                                                                                        |
| `posts`         | Pos terbit sintetis, 1 sampai 500                                                                                                                           |
| `edge_cache`    | `off` (origin tanpa cache, kasus terburuk), `auto`, atau `on`                                                                                               |
| `process_count` | `APP_PROCESS_COUNT` kontainer aplikasi, 1 sampai 4 (#1508, ADR-0172)                                                                                        |
| `app_cpus`      | Pin CPU kontainer aplikasi, `0` bila tanpa pin (pakai `2` untuk membandingkan N=1 dengan N=2)                                                               |
| `cpu_basis`     | `process` (bawaan di sini: CPU proses k6) atau `host`; lihat §Membaca hasil                                                                                 |
| `baseline_ref`  | Ref git opsional yang diukur lebih dulu sebagai "sebelum", lalu dibandingkan dengan ref yang dijalankan lewat `loadtest:compare` (#1632); kosong = satu run |

Input divalidasi dan hanya sampai ke shell lewat environment. Setiap run
mengunggah `loadtest-results/` sebagai artifact (berkas ringkasan dan saturasi
per generator, `merged.json`, laporan teks, dan `compare.report.txt`, disimpan
30 hari) dan menampilkan laporannya di ringkasan job.

- **#1632 (lompatan 307 locale dan dua transaksi per tampilan publik):** jalankan
  dengan `scenario=public-page`, `edge_cache=off`, `target_rps` tetap, dan
  `baseline_ref` berisi commit sebelum PR #1706. Perbandingan hanya bermakna bila
  kedua run diterima; `loadtest:compare` menyatakannya dan keluar dengan kode 1
  bila tidak.
- **#1508 (penskalaan `APP_PROCESS_COUNT`):** jalankan dua kali pada ref yang sama
  dengan `app_cpus` sama (misalnya `2`) dan `process_count` 1 lalu 2, lalu
  bandingkan kedua laporan merged secara manual: workflow membandingkan ref
  dengan ref, bukan dua pengaturan. Uji koherensi lintas dua proses nyata pada
  #1508 adalah uji integrasi dan tidak dijalankan workflow ini.
- Checkout `baseline_ref` membangun image aplikasinya sendiri dengan salinan
  harness-nya sendiri; ref yang lebih lama dari flag `--process-count` /
  `--app-cpus` mengabaikannya (aplikasi "sebelum" lalu berjalan dengan satu proses
  tanpa pin).

## Batas environment sementara

Satu host, satu PostgreSQL di tmpfs dengan `fsync=off`, tanpa CDN, tanpa Varnish,
dan tanpa Redis (`EDGE_CACHE_MODE=off` kecuali `--edge-cache` diberikan). Perilaku
database yang terikat disk dan hit ratio CDN karena itu **tidak** terwakili, dan
data sintetisnya satu tenant dengan post terbit sejumlah `--posts`. Sebutkan hal
itu di setiap laporan. Bila pemilik menyetujui environment kedua untuk run CDN,
itu keputusan tersendiri di bawah ADR-0083.

## Baseline terukur

**Belum ada baseline di environment yang disetujui** (isu #1283 langkah 3 dan
4). Ada dua kumpulan angka, keduanya berlabel dan keduanya bukan bukti NFR:

- [`capacity-baseline-2026-11-22.id.md`](capacity-baseline-2026-11-22.id.md):
  workstation lokal, menemukan batas pertama origin tanpa cache (pool database
  interactive).
- [`capacity-indicative-2027-01-02.id.md`](capacity-indicative-2027-01-02.id.md):
  runner GitHub-hosted, `public-page`, `admin-read`, dan `api-write`, beserta
  status tiap nilai ADR-0161.

### Uji coba lokal, 15 November 2026 (BUKAN pengukuran NFR)

Dicatat hanya untuk menunjukkan harness berjalan ujung ke ujung dan apa yang
ditolaknya. Environment-nya adalah environment sementara di atas, pada
workstation developer (20 CPU logis) yang **dipakai bersama build dan tes lain
yang tak terkait**: load average berkisar 22 sampai 143 selama run. Tiga
generator k6 (`--k6-docker`) berjalan di host yang sama dengan aplikasi dan
database, sehingga generator dan sistem yang diuji berebut CPU. Tenant sintetis
dengan 50 post, tanpa CDN, tanpa edge cache, PostgreSQL di tmpfs. Profil
`baseline` dengan `--hold 60s`.

| Skenario                    | Target rps | Rata-rata rps | p95 ms | p99 ms | 5xx   | Terlewat | Diterima |
| --------------------------- | ---------- | ------------- | ------ | ------ | ----- | -------- | -------- |
| `public-page` (smoke)       | 150        | 243           | 429    | 699    | 12,9% | 5,6%     | tidak    |
| `public-page`               | 40         | 33            | 13     | 41.735 | 2,4%  | 39,3%    | tidak    |
| `admin-read`                | 40         | 27            | 10     | 23     | 0%    | 0%       | tidak    |
| `api-write` (post sintetis) | 20         | 14            | 25     | 36     | 0%    | 0%       | tidak    |

**Tidak satu pun diterima**: pemeriksaan saturasi melaporkan puncak CPU
generator 78% sampai 93% (batas 70%). Sampler itu membaca CPU seluruh host,
sehingga di workstation bersama ini ia tak bisa membedakan generator dari
tetangganya; pemeriksaan itu bekerja sebagaimana mestinya dan menolak angkanya.
Perlakukan semua angka di atas sebagai petunjuk tentang harness saja. Jangan
dibandingkan dengan ADR-0161.

Satu pengamatan layak ditindaklanjuti, tanpa menarik kesimpulan kapasitas: pada
150 rps di halaman blog publik, aplikasi mencatat `database.pool.rejected`
untuk work-class `interactive` (8 aktif, antrean 32 penuh) dan menjawab 5xx.
Render publik tanpa cache memakai satu koneksi pool per permintaan, sehingga
dengan `EDGE_CACHE_MODE=off` batas origin ditentukan pool dan antreannya itu.
Apakah itu berlaku di environment yang disetujui, dan apakah batas work-class
perlu ditinjau, menjadi urusan run di environment yang disetujui. p99 yang
panjang pada baris kedua bertepatan dengan beban host terberat dan tidak muncul
pada skenario lain.

Bila run di environment yang disetujui sudah dilakukan, tambahkan tabelnya di
sini (tanggal, environment, metode, run id, diterima ya/tidak, angka per
skenario, dan vonis bertahan/revisi per nilai ADR-0161) dalam pull request yang
sama, dalam dua bahasa.

## Terkait

- ADR-0161 (target kapasitas adalah NFR terukur; diterima 2026-11-12, dokumennya mendarat lewat pull request-nya sendiri), [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
- [`environments.md`](environments.md), [`edge-cache-architecture.md`](edge-cache-architecture.md), [`database-capacity-runbook.md`](database-capacity-runbook.md)
- Kode: `loadtest/` (`k6/awcms.js`, `run.ts`, `merge-results.ts`, `lib/`, `ephemeral/`)
