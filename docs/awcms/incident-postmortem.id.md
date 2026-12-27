🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](incident-postmortem.md)

<!-- i18n-source-hash: sha256:6181d36b1f152fe8e2098e4db8ee6296a2fc709788c5a340a85327d9dc7b879c -->

# Standar insiden dan postmortem

> Bagaimana insiden produksi ditangani, dicatat, dan dipelajari. Ia melengkapi
> jalur darurat dan langkah 18 di [`alur-pengembangan.md`](alur-pengembangan.id.md)
> serta register di [`post-release-reviews.md`](post-release-reviews.id.md). Ia
> mengadopsi butir standar internal yang menyangkut keamanan dan operasi
> ([ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) §3).

- **Versi alur:** v2.1.2.
- **Angka.** Tenggat dan lama retensi berasal dari [ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md): tinjauan setelah-fakta 2 hari kerja setelah merge; postmortem 5 hari kerja (SEV-1) atau 10 (SEV-2), tanpa tenggat untuk SEV-3; berita acara gerbang dan insiden paling sedikit 24 bulan. Tenggat menurut hukum untuk kegagalan pelindungan data pribadi adalah **3 x 24 jam** (bagian 8) dan mendahului semuanya.
- **Tanpa rahasia, alamat IP, atau data pribadi** di issue insiden, komentar, atau
  postmortem. Sebut nama variabel dan hitungannya, tidak pernah nilainya.

- **Pernyataan hukumnya adalah pembacaan proyek atas hukum, bukan nasihat hukum:** [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md).

## 1. Definisi

- **Insiden:** peristiwa yang sedang atau telah merusak ketersediaan, integritas,
  atau kerahasiaan layanan atau data produksi, atau hampir melakukannya
  (**near miss**).
- **Issue insiden:** issue GitHub berlabel `insiden`, catatan tunggal satu
  insiden. Ia issue pelacak, bukan unit kerja.
- **Postmortem:** tinjauan tertulis tanpa menyalahkan atas satu insiden (§5).

## 2. Keparahan (kualitatif)

Keparahan dinilai secara kualitatif; tidak ada angka ambang yang dikarang. Penilaian
awal adalah milik komandan insiden dan dapat dinaikkan atau diturunkan dengan alasan
tertulis di issue insiden.

| Tingkat | Deskripsi                                                                                               | Postmortem |
| ------- | ------------------------------------------------------------------------------------------------------- | ---------- |
| SEV-1   | Produksi mati, data hilang atau bocor, atau pelanggaran keamanan aktif                                  | wajib      |
| SEV-2   | Fungsi inti terdegradasi tanpa data hilang atau bocor, atau risiko SEV-1 yang ditahan di detik terakhir | wajib      |
| SEV-3   | Dampak kecil, ada jalan memutar, atau near miss                                                         | opsional   |

Insiden yang memicu jalur darurat selalu berpostmortem, berapa pun keparahannya.

## 3. Peran

| Peran    | Tugas                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| Komandan | Memimpin penanganan, menilai keparahan, memutuskan tindakan darurat                                         |
| Pencatat | Menulis linimasa dan keputusan di issue insiden saat berlangsung                                            |
| Pemutus  | Akun manusia yang menyetujui tindakan berisiko; deploy perbaikan adalah tindakan pemilik sendiri (alur §15) |

Pemilik tunggal memegang ketiga peran dan issue insiden menyatakannya. **Agent boleh
menjadi pencatat atau menyiapkan perbaikan. Ia tidak pernah menjadi pemutus**, tidak
menyetujui PR-nya sendiri, dan setiap tindakannya di luar repo dicatat di issue
insiden (EKS-18 dan EKS-19 di `AGENTS.md`).

## 4. Penanganan

```mermaid
flowchart TD
    D[Insiden terdeteksi] --> I[Buat issue insiden: label insiden, dampak, waktu mulai, penanggung jawab]
    I --> S{Keparahan}
    S -->|SEV-1 atau SEV-2| M[Mitigasi dulu: rollback atau perbaikan darurat]
    S -->|SEV-3| T[Tangani biasa, catat]
    M --> J{Perlu merge?}
    J -->|Ya| E[Jalur darurat di alur]
    J -->|Tidak| R[Pulih]
    E --> R
    R --> PM[Postmortem]
    T --> PM3[Postmortem opsional]
    PM --> A[Tindakan menjadi issue dengan pemilik dan tenggat]
    A --> L[Pembelajaran kembali ke langkah asal, lalu gerbang 9]
```

Aturan:

1. Issue insiden dibuat **sebelum atau bersamaan dengan mitigasi pertama**.
2. **Isi minimal issue insiden:** dampak (siapa dan apa yang terkena, dalam kata),
   waktu mulai (UTC dan zona lokal), keparahan, penanggung jawab, tautan ke pull
   request yang memperbaikinya, dan tautan ke rencana rollback-nya.
3. Memulihkan layanan didahulukan atas pencarian akar masalah pada SEV-1 dan SEV-2.
4. Linimasa memakai UTC beserta zona lokal, dan setiap peristiwa menunjuk sumbernya
   (log, komentar, commit).
5. Insiden keamanan yang **belum diperbaiki** tidak dirinci di issue publik; ikuti
   [`../../SECURITY.md`](../../SECURITY.md) dan tulis issue setelah perbaikan.
6. Tinjauan manusia setelah-fakta yang diwajibkan jalur darurat dicatat di issue
   insiden: siapa, kapan, hasil. `awcms` adalah Area Approval Tinggi (ADR-0196),
   sehingga keputusan manusia ini (peninjau selain penulis, atau `self-review`
   pemilik tunggal) wajib dan tercatat. Pemilik tunggal menandainya `self-review`.

## 5. Postmortem tanpa menyalahkan

Templat singkat, disalin ke komentar tersemat pada issue insiden:

```text
Postmortem: <nomor issue insiden>
- Ringkasan: dua atau tiga kalimat.
- Dampak: siapa dan apa, berapa lama, dalam kata (tanpa data pribadi).
- Linimasa: UTC dan zona lokal, tiap baris dengan sumbernya.
- Akar masalah: lima mengapa atau teknik setara; faktor sistem, proses, atau
  kontrol, tidak pernah orang.
- Yang berjalan baik:
- Tindakan: masing-masing menjadi issue ber-ID dengan pemilik dan tenggat.
- Kembali ke asal: langkah alur (dan artefak: spesifikasi, uji, butir gerbang)
  yang harus berubah agar kontrol yang gagal diperbaiki di sana, bukan ditambal
  di tempat; perubahan spesifikasi lewat gerbang 9 lagi.
```

1. Tindakan yang hanya tertulis di postmortem dan tidak punya issue dianggap belum
   ada.
2. Postmortem menyebut peran, bukan orang, sebagai penyebab.
3. Postmortem jatuh tempo 5 hari kerja (SEV-1) atau 10 hari kerja (SEV-2) setelah insiden berakhir; retensinya paling sedikit 24 bulan ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)).
4. Bila insiden terkait sebuah rilis, entri di
   [`post-release-reviews.md`](post-release-reviews.id.md) **menautkan issue
   insiden** dan tidak menyalinnya (alur langkah 18).

## 6. Label dan bentuk issue

- Bila label `insiden` belum dibuat, buat issue tanpa label dan tulis `[insiden]` di
  judul (untuk issue gerbang, `[gerbang:9]` atau `[gerbang:15]`).
- Labelnya `insiden`. **Membuatnya adalah tindakan di luar repo** yang dilakukan
  pemilik (atau orchestrator atas instruksi pemilik); repo ini tidak membuatnya.
  Hal yang sama berlaku untuk `gerbang:9` dan `gerbang:15`.
- Tindakan lanjutan adalah issue biasa yang menautkan issue insiden.
- Issue insiden ditutup setelah postmortem (bila wajib) terbit dan setiap tindakan
  punya issue.

## 7. Rahasia bocor

Anggap rahasia yang terekspos di repo, log, issue, atau artefak **sudah dipakai pihak
lain**.

1. **Rotasi lebih dulu**, sebelum membersihkan apa pun. Rotasi adalah pekerjaan
   pemilik; agent tidak menerima nilai rahasia.
2. **Catat tanpa nilai:** nama variabel, lokasi, dan hitungan.
3. **Telusuri penyalahgunaan** di log penyedia dan layanan sejak waktu terekspos;
   catat hasilnya tanpa nilai.
4. **Bersihkan** berkas dan artefak. Menulis ulang riwayat git adalah keputusan
   pemilik; rotasi tetap wajib walau riwayat ditulis ulang.
5. **Pindai ulang** (leg [`keamanan.yml`](../../.github/workflows/keamanan.yml)) dan
   tutup dengan postmortem.

## 8. Data pribadi bocor

Insiden yang memaparkan data pribadi berkeparahan setidaknya SEV-2 dan berpostmortem.
Komandan melaporkannya kepada pemilik **dan kepada tenant yang terdampak** seketika,
paling lambat 24 jam setelah T0, indikasi pertama yang kredibel ([runbook kegagalan
data](payroll-breach-notification-runbook.id.md), bagian 5).

- **Siapa yang memberi tahu:** pengendali, biasanya tenant. Ia memberi pemberitahuan tertulis
  kepada orang yang terdampak dan kepada otoritas **dalam 3 x 24 jam** (UU 27/2022 Pasal 46).
  Operator adalah prosesornya dan memasok faktanya.
- **Isinya:** data apa, kapan dan bagaimana terjadinya, dan apa yang sedang dilakukan.
  Pemberitahuan pertama boleh ditandai "awal" dan dilengkapi kemudian.
- **Tanpa ambang:** teksnya tidak menyebut risiko minimum, jadi setiap kegagalan yang pasti
  diberitahukan, termasuk hilangnya integritas atau ketersediaan.
- **Pemberitahuan kepada masyarakat** bila pelayanan publik terganggu atau kepentingan
  masyarakat terdampak serius.
- Tenggat postmortem tidak menggantikan yang ini. Simpan berkas insiden semacam itu 5 tahun
  (saran proyek; tidak ada teks yang menetapkan masanya).

Pasalnya ada di dokumen rujukan, bagian 5.3. Untuk data
penggajian pakai
[`payroll-breach-notification-runbook.id.md`](payroll-breach-notification-runbook.id.md).
Alamat otoritas masih butuh orang.

## 9. Belum diputuskan pemilik

1. Angka: hanya tenggat tindakan. Yang lain ditetapkan ADR-0197.
2. Apakah `self-review` setelah-fakta pemilik tunggal harus dilakukan di hari atau
   sesi yang berbeda dari penulisan perbaikan.
3. Apakah jumlah review wajib dinaikkan di atas 0 (alur §15, ADR-0196). `awcms`
   adalah Area Approval Tinggi, sehingga keputusan manusia di bawah wajib, tetapi
   platform belum menegakkannya.

## Status dokumen

- **Versi:** 1.1.0 (27 Desember 2026).
- **Changeset (dokumen):** 1.1.0: bagian 8 menyatakan 3 x 24 jam dan siapa yang memberi tahu
  (ADR-0201). 1.0.0: dokumen baru untuk PR 2 ADR-0195: bentuk issue insiden,
  keparahan, peran, templat postmortem singkat tanpa menyalahkan, dan tautan ke jalur
  darurat serta register post-release. Angka: ADR-0197.
