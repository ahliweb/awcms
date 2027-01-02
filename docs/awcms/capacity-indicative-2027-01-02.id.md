🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](capacity-indicative-2027-01-02.md)

<!-- i18n-source-hash: sha256:7d200f0d8fd8657bdd5bfb00531570433f4c06b12a06f1cfa076015ad64f1914 -->

# Hasil kapasitas di runner GitHub-hosted, sampai 2 Januari 2027 (INDIKATIF; bukan bukti NFR)

> **Angka ini indikatif, bukan baseline untuk NFR ADR-0161 mana pun.** App,
> PostgreSQL (tmpfs, `fsync=off`), dan tiga generator k6 berbagi satu VM
> GitHub-hosted, tanpa CDN (keputusan pemilik 9 Desember 2026, isu #1283).
> Setiap laju di bawah adalah laju yang sanggup dipikul, bukan batasnya.

Metode dan alat: [`load-testing.md`](load-testing.md). Target:
[ADR-0161](../adr/0161-capacity-targets-are-measured-nfrs-and-the-scale-path-is-staged.md).
Angka workstation sebelumnya, yang memang mencapai batas, ada di
[`capacity-baseline-2026-11-22.md`](capacity-baseline-2026-11-22.md).

## Metode dan environment

Workflow **Load test (manual, indicative)** di `main`, runner `ubuntu-latest`
dengan 4 CPU logis, environment sementara (`Dockerfile.production`,
`APP_ENV=production`, role RLS `awcms_app` dan `awcms_setup`), satu tenant
sintetis dengan 50 post. Profil `baseline` (ramp 60 detik, tahan 2 menit, turun
15 detik), 3 generator di VM yang sama, `edge_cache=off`, satu proses app, tanpa
CPU pin, basis CPU saturasi `process`.

| Skenario      | Run                                                                      | Tanggal (UTC) | Commit      |
| ------------- | ------------------------------------------------------------------------ | ------------- | ----------- |
| `public-page` | [48462934930](https://github.com/ahliweb/awcms/actions/runs/48462934930) | 10 Des 2026   | `92d669ac`  |
| `admin-read`  | [53274984188](https://github.com/ahliweb/awcms/actions/runs/53274984188) | 2 Jan 2027    | `64007f653` |
| `api-write`   | [53275000609](https://github.com/ahliweb/awcms/actions/runs/53275000609) | 2 Jan 2027    | `64007f653` |

Run `public-page` lebih lama daripada dua lainnya dan mengukur commit yang lebih
lama, di mana satu tampilan halaman adalah dua request HTTP (redirect locale).

## Hasil

Latensi adalah nilai generator terburuk. Rerata request/detik dihitung atas
seluruh run, termasuk waktu tunggu sebelum mulai dan kedua ramp, sehingga lebih
rendah daripada target selama target tetap tercapai.

| Skenario                             | Target per detik | Request | Rerata request/s | p50 ms | p95 ms | p99 ms | 5xx | Dropped | Puncak CPU k6 | Puncak CPU host | Diterima |
| ------------------------------------ | ---------------- | ------- | ---------------- | ------ | ------ | ------ | --- | ------- | ------------- | --------------- | -------- |
| `public-page` (2 request per tayang) | 300 tayang       | 99.004  | 475,9            | 1,8    | 2,9    | 4,5    | 0%  | 0       | 5,2%          | 36%             | ya       |
| `admin-read`                         | 300 panggilan    | 49.508  | 238,7            | 5,3    | 6,6    | 8,4    | 0%  | 0       | 4,5%          | 48%             | ya       |
| `api-write`                          | 150 panggilan    | 24.714  | 119,0            | 9,0    | 11,5   | 14,0   | 0%  | 0       | 3,5%          | 72%             | ya       |

Run `api-write` diterima hanya dengan `--cpu-basis process`: puncak CPU host 72%
berada di atas batas 70% pada basis bawaan.

Tidak ada run yang melihat HTTP 429. "Diterima" berarti generator bukan
batasnya. Itu tidak berarti batas aplikasi ditemukan: run ini lulus threshold
pada laju yang diminta.

**Skenario 1, halaman publik lewat CDN, tidak dijalankan.** Tidak ada
environment ber-CDN dan tidak ada yang disetujui untuk beban, jadi tidak ada
angka CDN maupun hit ratio.

**Tidak tercatat untuk ketiga run ini:** CPU aplikasi, CPU database, dan koneksi
database. Harness belum mengumpulkannya saat run berjalan. Sejak isu #1283
menambahkan sampler-nya (lihat [`load-testing.md`](load-testing.md) §Membaca
hasil), run berikutnya melaporkannya.

## Terhadap nilai awal ADR-0161

| Nilai awal ADR-0161                                                                        | Bukti                                                                                                                                                     | Putusan                                                                                                                   |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Origin 2.000 rps per node 2 vCPU, p95 < 500 ms, edge cache aktif pada >= 99%               | Hanya tanpa cache: 300 tayang/s pada p95 2,9 ms di VM 4 CPU, batas tidak tercapai. Run workstation menemukan batas tanpa cache di 300 sampai 400 tayang/s | **Terbuka.** Belum terbukti dan belum perlu direvisi: baris ini dibuktikan dengan edge cache aktif (amendemen 2026-12-01) |
| Baca admin p95 <= 500 ms, tulis <= 900 ms, pada jumlah pengguna per tenant yang dinyatakan | p95 6,6 ms pada 300 baca/s, 11,5 ms pada 150 tulis/s                                                                                                      | **Masih dalam batas di sini, belum final:** tmpfs dengan `fsync=off`, dan jumlah pengguna serentak tidak dinyatakan       |
| Lonjakan 10x dalam 60 detik, 5xx <= 1%                                                     | Tidak dijalankan di runner. Run workstation: 30 ke 300 iterasi/s dengan 5xx 0%                                                                            | **Terbuka.** Belum pernah ada lonjakan di atas batas berkelanjutan                                                        |
| Hit ratio >= 99%                                                                           | Tidak ada                                                                                                                                                 | **Terbuka:** butuh CDN                                                                                                    |

Di workstation, dengan app dibatasi 2 CPU, baca admin gagal pada 600 baca/s.

**Tidak ada nilai ADR-0161 yang direvisi atas bukti ini**, dan tidak ada yang
terbukti. Baris ketersediaan di ADR dibuktikan oleh pemantauan uptime, bukan uji
beban.

## Yang masih diperlukan

- Environment ber-CDN yang disetujui untuk beban (#1281 memilih environment
  sementara per run, yang tidak ber-CDN), untuk skenario 1 dan hit ratio.
- Host app dan disk database yang mirip produksi untuk angka origin per node,
  dengan edge cache aktif.
- Jumlah pengguna serentak per tenant yang dinyatakan untuk baris admin.
