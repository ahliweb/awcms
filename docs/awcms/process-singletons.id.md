🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](process-singletons.md)

<!-- i18n-source-hash: sha256:d3138ee0b549793fe59bcb1e3d6aa82edd0960828258fefbd857466f5194e61d -->

# Singleton tingkat-proses dan gerbang klasifikasinya

> Issue #1507, [ADR-0172](../adr/0172-more-than-one-application-process-per-node-is-supervised-inside-the-image-behind-an-opt-in-count-and-is-gated-on-the-state-that-assumes-one-process.md) Keputusan 4.

Dengan `APP_PROCESS_COUNT` di atas 1, setiap proses memiliki salinan sendiri dari
tiap `Map`, `Set`, `WeakMap` tingkat-modul dan `let` yang dapat ditugaskan ulang.
Untuk kebanyakan itu tidak berbahaya; untuk sebagian kecil itu berefek pada
kebenaran atau keamanan. Halaman ini menjelaskan tabel yang menyatakan mana
yang mana, dan gerbang yang menjaganya jujur.

## Tabel

[`src/lib/server/process-singleton-registry.ts`](../../src/lib/server/process-singleton-registry.ts)
memuat satu baris per singleton, berkunci `path#nama`, dengan kelas dan alasan
dalam bahasa Inggris dan Indonesia. Kelasnya:

| Kelas                | Arti                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pure_or_derived`    | Nilai murni atau turunan, registri yang diisi saat boot dari kode, penanda peringatan-sekali, memo per-request, state sisi peramban, atau kapasitas per proses menurut desain. Memori x N. |
| `bounded_staleness`  | Dapat berbeda antarproses untuk waktu terbatas (TTL, jendela kegagalan).                                                                                                                   |
| `needs_coordination` | Dapat meloloskan request yang akan ditolak proses lain, atau tak bermakna antarproses. Tiap baris menyebut `followUp`-nya.                                                                 |

Kunci tenant tetap ada di setiap cache apa pun kelasnya (ADR-0172 Keputusan 6).

## Hitung ulang

Audit di balik ADR menghitung "33 `Map` tingkat-modul yang ditemukan lewat grep".
Pemindai gerbang, yang memakai definisi lebih luas (di bawah), menemukan **89**
pada 1 Desember 2026: 44 koleksi dan 45 `let` yang dapat ditugaskan ulang.
Selisihnya adalah definisinya, bukan pertumbuhan.

## Perlu koordinasi hari ini (lima baris)

| Singleton                                  | Efek dengan N proses                                                         | Tindak lanjut                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `rate-limit.ts#buckets`                    | Setiap batas dikalikan N tanpa Redis                                         | ADR-0066 dan #1503: Redis wajib di atas satu proses        |
| `policy-cache.ts#cache`                    | Stale-allow kebijakan ABAC yang dinonaktifkan                                | #1482 (PR #1487): pemeriksaan versi per-request yang tepat |
| `public-form-challenge.ts#burned`          | Satu token tantangan dapat ditebus sekali per proses                         | PENDING: isu baru (penyimpanan burn bersama)               |
| `client-fingerprint.ts#ephemeralIpHashKey` | Tanpa `AUTH_IP_HASH_SECRET` alamat yang sama di-hash berbeda per proses      | PENDING: isu baru (wajibkan secret di atas satu proses)    |
| `timing-token.ts#ephemeralTimingSecret`    | Tanpa secret timing, token yang diterbitkan satu proses gagal di proses lain | PENDING: isu baru (wajibkan secret di atas satu proses)    |

## Apa yang dilihat gerbang

`bun run runtime:singletons:check` (bagian dari `bun run check`) memindai setiap
berkas `src/**/*.ts` non-uji untuk deklarasi yang dimulai di kolom 0 yang berupa:

- `let` apa pun;
- `const` `new Map`/`Set`/`WeakMap`/`WeakSet` yang dimutasi berkas yang sama
  (`.set`, `.add`, `.delete`, `.clear`), atau yang diekspor dengan tipe mutabel
  (anotasi `ReadonlySet`/`ReadonlyMap` berarti "tak pernah dimutasi");
- `const` `[]` atau `{}` yang dimutasi berkas yang sama.

Gerbang ini dua arah: singleton tanpa baris gagal, dan baris yang singletonnya
sudah hilang juga gagal. Ia pemindaian sintaks. Ia **tidak** melihat state di
dalam instance kelas atau closure, objek `const` yang propertinya ditugaskan
ulang dari berkas lain, frontmatter `.astro` (per request), atau `scripts/` (job
adalah container terpisah, ADR-0172 Keputusan 5). Ia mencegah singleton baru
masuk tanpa klasifikasi; ia tidak membuktikan klasifikasinya benar.

## Menambah singleton

Tambahkan barisnya dalam perubahan yang sama, dengan kelas dan kedua alasan.
Bila kelasnya `needs_coordination`, sebut isu yang memiliki perbaikannya.
