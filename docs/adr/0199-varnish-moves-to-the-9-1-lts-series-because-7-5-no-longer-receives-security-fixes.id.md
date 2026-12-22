🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0199-varnish-moves-to-the-9-1-lts-series-because-7-5-no-longer-receives-security-fixes.md)

<!-- i18n-source-hash: sha256:d6defeaa96b7c9ee60750bc58342ed7eb809619bb7c8507e61d22225bf6a7e5d -->

# ADR-0199 — Varnish pindah ke seri 9.1 LTS, karena 7.5 tidak lagi menerima perbaikan keamanan

- **Status:** Diterima
- **Tanggal:** 2026-12-22
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 2026-12-22 lewat dialog pilihan baku (isu #2220).
- **Terkait:** [ADR-0042](0042-varnish-edge-cache-auto-activation.id.md) (edge cache, tidak diubah ADR ini), [`docs/awcms/dependency-governance.md`](../awcms/dependency-governance.id.md) (versi mayor membutuhkan ADR dan matriks kompatibilitas), PR #2204 (kenaikan ke 8.0 yang digantikan ini)

## Konteks

`infra/varnish/docker-compose.varnish.yml` mem-pin `varnish:7.5`. Halaman rilis vendor, dibaca 2026-12-22, mencantumkan tiga seri yang masih didukung:

| Seri      | Didukung sampai |
| --------- | --------------- |
| 9.1 (LTS) | 2028-04-30      |
| 9.0       | 2027-04-30      |
| 6.0       | 2027-04-30      |

7.5 tidak termasuk, begitu pula 8.0 yang ditawarkan Dependabot di #2204. Docker Official Image hanya dibangun untuk 9.1 dan 9.0.

Sejak 9.0 proyek aslinya berlanjut dengan nama Vinyl Cache, sedangkan Varnish Software memakai nama Varnish Cache. Image `varnish` di Docker Hub mengikuti Varnish Software, jadi nama image-nya tidak berubah.

## Keputusan

1. Repositori mem-pin `varnish:9.1.1` dengan tag dan digest indeks.
2. `infra/varnish/default.vcl` tidak berubah. Apa yang boleh di-cache, berapa lama, dan siapa yang boleh mem-purge tetap persis seperti ADR-0042.
3. Rilis patch 9.1 mengikuti aturan biasa untuk image: satu pull request masing-masing, dengan pemeriksaan `docker run`. Seri mayor baru membutuhkan ADR sendiri.
4. ADR ini hanya mengubah repositori. Memindahkan deployment yang sedang berjalan adalah langkah operator (di bawah).

## Matriks kompatibilitas

Diukur 2026-12-22 dengan `default.vcl` dari `main` dan argumen `varnishd` yang sama dengan berkas compose.

**VCL di depan backend tiruan, di jaringan Docker tertutup**

| Pemeriksaan                                                                                    | 7.5.0 | 8.0.2 | 9.1.1 |
| ---------------------------------------------------------------------------------------------- | ----- | ----- | ----- |
| VCL terkompilasi dan `varnishadm ping` menjawab                                                | ya    | ya    | ya    |
| Halaman bertag: `MISS`, lalu `HIT`                                                             | ya    | ya    | ya    |
| Tidak pernah di-cache: tanpa tag, `Set-Cookie`, `/admin`, `/api`, `Authorization`, cookie sesi | ya    | ya    | ya    |
| Purge dengan `POST` dan `BAN`: permintaan berikutnya `MISS`                                    | ya    | ya    | ya    |
| Purge ditolak: token salah 403, kunci tidak sah 400, dan halamannya tetap `HIT`                | ya    | ya    | ya    |
| Purge kunci lain membiarkan halamannya di cache                                                | ya    | ya    | ya    |
| Header `Surrogate-*` tidak pernah sampai ke klien                                              | ya    | ya    | ya    |
| `GET http://a` dikirim dengan `Host: b`: host yang diterima aplikasi                           | `b`   | `a`   | `a`   |

Hanya baris terakhir yang berbeda. Browser tidak mengirim bentuk itu ke server biasa, dan 8.0 ke atas mengikuti RFC 9112 §3.2.2.

**Aplikasi sungguhan di belakang image**

Dibangun dari repositori ini, di atas PostgreSQL 18.7 dengan peran berhak minimum, `EDGE_CACHE_MODE=on`, dan purge dikirim oleh `bun run edge-cache:purge`.

| Pemeriksaan                                                                                                    | 7.5.0       | 9.1.1       |
| -------------------------------------------------------------------------------------------------------------- | ----------- | ----------- |
| Artikel terbit, indeks blog, dan feed: `MISS`, lalu `HIT`                                                      | ya          | ya          |
| Tidak pernah `HIT`: `/admin` dengan atau tanpa login, artikel yang dibaca dengan cookie sesi, `/api/v1/health` | ya          | ya          |
| Artikel diubah: pembaca masih melihat judul lama sampai job purge berjalan                                     | ya          | ya          |
| Job melaporkan `sent=2 failed=0`: permintaan berikutnya `MISS` dengan judul baru, lalu `HIT`                   | ya          | ya          |
| 5.000 permintaan untuk artikel yang sudah di-cache                                                             | 5.000 `HIT` | 5.000 `HIT` |
| Memori container sesudah permintaan itu                                                                        | 56 MiB      | 61 MiB      |

Belum diukur: beban di server sungguhan, dan cache yang mendekati batas 256 MB.

## Konsekuensi

- Lapisan cache menerima perbaikan keamanan sampai 2028-04-30.
- Tidak ada apa pun di repositori ini yang memperingatkan saat seri yang di-pin habis masa dukungannya. 7.5 melewati tanggal itu tanpa ketahuan; ini ditemukan saat meninjau #2204. Sampai ada yang memeriksanya, tanggal di atas adalah pengingatnya.
- Lapisan Cloudflare di depan Varnish tidak terpengaruh, begitu pula batas usia salinan di sana (celah C14).

## Memindahkan deployment yang sedang berjalan

Cache disimpan di memori, jadi mengganti container akan mengosongkannya. Permintaan pertama untuk tiap halaman sampai ke aplikasi sampai cache terisi lagi.

1. Tarik image baru dan buat ulang container Varnish saja.
2. Jalankan uji penerimaan di [`docs/awcms/environments.md`](../awcms/environments.id.md) §Uji penerimaan. Container yang menyala bukan bukti bahwa purge bekerja.
3. **Untuk kembali:** pulihkan baris image sebelumnya dan buat ulang container-nya. Tidak ada data yang terlibat.

## Alternatif yang dipertimbangkan

- **9.0.** Didukung setahun lebih singkat daripada 9.1, tanpa keuntungan yang ditemukan.
- **8.0 (#2204).** Juga tidak didukung lagi.
- **Tetap di 7.5.** Tidak ada pekerjaan sekarang, dan tidak ada lagi perbaikan keamanan.
- **6.0.** Masih didukung, tetapi lebih tua daripada yang berjalan hari ini, dan image resminya tidak lagi dibangun.

## Referensi

- Tanggal rilis dan dukungan vendor: <https://www.varnish.org/releases/>
- Catatan kenaikan ke 8.0: <https://www.varnish.org/docs/whats-new/upgrading-8.0/>
- Seri yang dibangun untuk image resmi: <https://github.com/docker-library/official-images/blob/master/library/varnish>
- Vinyl Cache dan Varnish Cache: <https://vinyl-cache.org/organization/on_vinyl_cache_and_varnish_cache.html>
