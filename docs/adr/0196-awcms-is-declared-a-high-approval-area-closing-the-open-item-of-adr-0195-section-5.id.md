🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md)

<!-- i18n-source-hash: sha256:c5c6dde6ddf69b2b3171a6509a8921107460b7f13be8083b79a3293ec98def6e -->

# ADR-0196 — `awcms` dinyatakan Area Approval Tinggi, menutup butir terbuka ADR-0195 §5

- **Status:** Diterima
- **Tanggal:** 2026-12-21
- **Pengambil keputusan:** ahliweb (pemilik), diputuskan 2026-12-21 lewat dialog pilihan baku
- **Mengamendemen:** [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) §5 saja: ia menyelesaikan butir terbuka yang tercatat di sana. Ia tidak mengubah keputusan terdahulu dan tidak men-supersede apa pun.
- **Terkait:** [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.id.md) (langkah 9, 15, 17 dan jalur darurat), [`docs/awcms/templates/gate-record.md`](../awcms/templates/gate-record.id.md), [`docs/awcms/incident-postmortem.md`](../awcms/incident-postmortem.id.md), [`docs/awcms/branch-protection.md`](../awcms/branch-protection.id.md).

**Hanya dokumen dan tata kelola.** Tidak ada modul, migrasi, rute, path OpenAPI, kanal AsyncAPI, dependensi, tooling, atau check CI yang ditambahkan. **Perilaku hari ini tidak berubah:** ADR ini mencatat sebagai klasifikasi yang dinyatakan perilaku ketat yang sudah berlaku.

## Konteks

[ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) §5 menyelaraskan peran persetujuan manusia dengan standar hulu, yang membatasi aturan "agent bukan pemutus" ke repo di **Area Approval Tinggi**. Ia menyisakan satu butir terbuka: pemilik belum menyatakan apakah `awcms` termasuk. Sampai itu, perilaku ketat berlaku. [ADR-0176](0176-the-ci-security-leg-gains-a-per-ecosystem-l1-layer-with-signature-verified-pinned-tools-and-a-shrink-only-baseline.id.md) sudah menyebut repo ini area approval tinggi secara informal (baris Penerimaan, 2 Desember 2026); klasifikasi formal dimulai sejak ADR ini.

## Keputusan

**`awcms` dinyatakan Area Approval Tinggi.** Alasan dari pemilik: repo ini memuat autentikasi, ABAC dan RLS (isolasi tenant), serta modul keuangan dan payroll, tempat keputusan yang salah mahal akibatnya.

Di Area Approval Tinggi, **keputusan manusia wajib dan tercatat** di gerbang 9, gerbang 15, dan merge atau deploy. Agent mengisi checklist dan mengumpulkan bukti; ia **tidak pernah menjadi pemutus**.

### Konsekuensi per gerbang

| Titik                       | Yang diwajibkan                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gerbang 9 (spesifikasi)     | Manusia mencatat keputusan di berita acara gerbang. Pemeriksa adalah akun manusia berbeda dari penulis; pemilik tunggal menandainya `self-review`. Agent boleh mengisi checklist dan mengumpulkan bukti tetapi tidak pernah pemutus tunggal.                                                                                                                                                                                    |
| Gerbang 15 (kesiapan rilis) | Tindakan pemilik sendiri. Agent menyusun bukti (rantai pasok, catatan latihan rollback, hasil latihan restore) dan tidak pernah memutuskan gerbang 15 atau rilis produksi.                                                                                                                                                                                                                                                      |
| Merge dan deploy            | Manusia memutuskan, dan keputusan dicatat di pull request atau issue. **Instruksi eksplisit pemilik di sesi (misalnya "merge PR ini kalau CI hijau") yang dicatat di PR atau issue menurut `AGENTS.md` EKS-19 (siapa, apa, kapan, bukti) ADALAH keputusan manusia itu.** Agent tidak merge atas inisiatif sendiri, tidak pernah menyetujui pull request-nya sendiri, dan tidak merge bila ada check wajib yang belum `SUCCESS`. |
| Jalur darurat (insiden)     | Agent boleh menyiapkan perbaikan darurat. Deploy perbaikan itu adalah tindakan pemilik sendiri, tinjauan manusia setelah-fakta dicatat di issue insiden, dan tidak ada check wajib yang dilewati.                                                                                                                                                                                                                               |

### Yang tidak berubah

- AI tidak menyetujui pull request-nya sendiri atau rilis produksi. ADR ini tidak memperkenalkan bypass.
- Check wajib, branch protection, dan ruleset tidak dilonggarkan dan tidak diubah oleh perubahan ini.
- `AGENTS.md` butir 10 (EKS-15) dan blok templat orkestrator tidak disentuh.
- Angka yang belum ditetapkan pemilik (ambang pemindaian, RPO dan RTO, usia catatan latihan, tenggat tinjauan dan postmortem, retensi, definisi "sesi yang sama" untuk `self-review`) tetap **belum ditetapkan pemilik**; ADR ini tidak mengarang satu pun.

### Batas jujur: aturan proses, bukan penegakan teknis

Ruleset pada `main` saat ini punya `required_approving_review_count: 0` dan satu aktor bypass Admin (lihat [`branch-protection.md`](../awcms/branch-protection.id.md)). Jadi pull request wajib tetapi persetujuan eksplisit tidak, dan admin dapat merge melewati aturan. **Klasifikasi ini aturan proses; GitHub tidak menegakkannya.** Celah itu dicatat di sini sebagai celah. ADR ini tidak mengubah ruleset.

## Butir terbuka

1. **Apakah jumlah review wajib dinaikkan di atas 0 (dan apakah bypass Admin dipersempit) adalah keputusan pemilik**, diambil terpisah dan, bila diambil, dicatat di `branch-protection.md`. Sampai itu, keputusan manusia dalam ADR ini dicatat lewat checklist dan berita acara gerbang, tidak ditegakkan platform.
2. Angka yang tercantum di "Yang tidak berubah".

## Konsekuensi

- **Positif:** butir terbuka tertutup; setiap gerbang punya pemutus manusia yang dinyatakan; agent dan peninjau tidak perlu menebak.
- **Negatif / trade-off:** aturan bertumpu pada disiplin sampai platform menegakkannya (lihat batas jujur). Pemilik tunggal yang meninjau pekerjaannya sendiri adalah `self-review`, lebih lemah daripada pemeriksa terpisah.
- **Netral:** tidak ada perubahan perilaku hari ini.

## Alternatif yang dipertimbangkan

1. **Menyatakan `awcms` bukan Area Approval Tinggi.** Ditolak pemilik: auth, ABAC/RLS, dan keuangan/payroll membuat persetujuan yang salah mahal akibatnya.
2. **Membiarkan butir terbuka.** Ditolak: perilaku ketat sudah berlaku, dan butir terbuka mengundang pelonggaran diam-diam.
3. **Sekaligus menaikkan `required_approving_review_count` dalam perubahan ini.** Ditolak: itu setelan repo dan keputusan terpisah pemilik (butir terbuka 1).

## Referensi

- [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md) §5.
- [ADR-0083](0083-this-template-deploys-to-one-environment.id.md): template ini di-deploy ke satu lingkungan produksi tanpa staging, sehingga merge dan deploy adalah titik keputusan.
- [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.id.md), [`docs/awcms/branch-protection.md`](../awcms/branch-protection.id.md)
