---
name: awcms-security-review
description: Jalankan security review modul AWCMS terhadap checklist keamanan. Gunakan sebelum merge modul sensitif atau saat diminta "security review <modul>". Memeriksa secret, auth, tenant/ABAC/RLS, audit, idempotency, masking, HMAC, dan AI read-only sesuai doc 12.
---

🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](SKILL.md)

<!-- i18n-source-hash: sha256:6fc613ad6cf4f9f5480286b5c35afa0c6a6c66e53491861b89692f0e0d0e5c10 -->

# AWCMS — Security Review Modul

Ikuti `docs/awcms/12_generator_prompt.md` (Prompt Security Review) dan `docs/awcms/13_final_master_index_traceability.md` (matrix security control).

## Checklist (per modul)

- [ ] Tidak ada hardcoded secret; provider credential dari env.
- [ ] Auth required kecuali endpoint public eksplisit.
- [ ] Tenant context diset; query tenant-scoped filter `tenant_id`.
- [ ] ABAC default deny + deny overrides allow (`awcms-abac-guard`). Verifikasi mekanis: jalankan `bun run access:chokepoint:check` dan `bun run access:permissions:enforcement:check`.
- [ ] RLS aktif pada semua tabel tenant-scoped.
- [ ] Audit high-risk tertulis + redaksi (`awcms-audit-log`).
- [ ] Idempotency pada mutation high-risk (`awcms-idempotency`).
- [ ] Soft delete default filter aktif untuk resource deletable; restore/purge berizin, diaudit, dan tidak berlaku pada posted/append-only entity.
- [ ] Data sensitif dimasking (`awcms-sensitive-data`); tidak bocor ke response/log/event.
- [ ] Error aman, tanpa stack trace.
- [ ] Sync HMAC + anti-replay bila modul sync (`awcms-sync-hmac`).
- [ ] AI read-only: no raw SQL, no mutation, no raw PII/tax identity, tool call diaudit.
- [ ] Stock lock (`FOR UPDATE`) & immutable posted transaction bila relevan.
- [ ] Consent dicek sebelum kirim (CRM); receipt token non-sequential.
- [ ] File checksum diverifikasi (sync/R2, tax export).

## Fokus per area

| Area        | Cek utama                                                                    |
| ----------- | ---------------------------------------------------------------------------- |
| Identity    | password hash modern, login lockout, failed login audit                      |
| POS         | idempotency, stock lock, atomic, immutable                                   |
| Tax         | NPWP/NIK/NITKU masked, export approval + audit                               |
| CRM         | consent, provider key env, phone/email masked                                |
| Sync        | HMAC, anti-replay, node inactive ditolak                                     |
| AI          | read-only, safe aggregate views, no raw PII                                  |
| Master data | soft delete hidden by default, restore conflict check, purge retention/legal |

## Aturan yang dapat diperiksa (dari tinjauan 2026-12-11)

Sumber: [`docs/research/security-performance-review-2026-12-11.md`](../../../docs/research/security-performance-review-2026-12-11.md). Setiap aturan menyebut perintah; hasil yang muncul adalah temuan untuk ditinjau, bukan kegagalan otomatis. ID merujuk isu publik yang terlacak di laporan itu.

**Tautan dan panggilan keluar**

- [ ] URL apa pun di email atau notifikasi dibangun dari basis yang dideklarasikan dan tepercaya (`resolveDeclaredBaseUrl` di `src/lib/http/site-origin.ts` atau domain primer terverifikasi tenant), tidak pernah dari header request. Tinjau: `rg -n "resolveDeclaredBaseUrl" src`.
- [ ] Setiap panggilan HTTP keluar lewat `ssrfSafeFetch` (`src/lib/auth/ssrf-guard.ts`) dengan batas ukuran respons dan sinyal abort. Tinjau: `rg -n '\bfetch\(' src/modules scripts --glob '!*.test.ts' | rg -v 'ssrfSafeFetch|fetch\("/api'` (D-SEC-01).
- [ ] Dispatcher berbasis lease menaikkan penghitung percobaan saat me-re-claim lease kedaluwarsa; bila tidak, pesan beracun berulang tanpa akhir. Tinjau setiap klausa re-claim `status = 'sending'` (D-PERF-01).

**Bentuk input dan penanganan error**

- [ ] Rute publik memvalidasi id, kursor, dan pengenal tenant (bentuk UUID atau tanggal) sebelum masuk SQL atau `withTenant`, sehingga input cacat dijawab 400, bukan 500 (A-SEC-06, C-SEC-03). Uji kontrak: kirim header tenant bukan UUID dan id path bukan UUID, harapkan 400.
- [ ] Correlation id dari klien hanya diterima bila cocok pola ketat dan panjang terbatas, selain itu dibuat ulang (A-SEC-07).
- [ ] Kolom apa pun yang menyimpan pesan error melewati satu sanitiser yang menyamarkan PII selain rahasia (B-SEC-03). Tinjau: `rg -n "error instanceof Error \? error.message" src`.
- [ ] Renderer HTML yang menerima URL dari data tersimpan memvalidasi skema saat render, tidak hanya saat tulis (C-SEC-02). Analitik memakai allow-list parameter query, bukan denylist (C-SEC-04).

**Kredensial**

- [ ] Satu validator kata sandi bersama memegang kebijakan (panjang, maksimum, daftar sandi umum); `MIN_PASSWORD_LENGTH` hanya punya satu definisi dan aturan tidak diimplementasikan ulang per rute (A-SEC-09). Tinjau: `rg -n "MIN_PASSWORD_LENGTH" src`.
- [ ] Recovery code minimal 80 bit dan disimpan dengan hash berkunci (A-SEC-08).

**Batas laju dan uang**

- [ ] Endpoint mutasi dan mahal terautentikasi, serta endpoint pencarian kontak persis, menerapkan `checkSharedRateLimit` berkunci principal (E-SEC-01, E-SEC-02). Tinjau: `rg -L checkSharedRateLimit src/pages/api/v1` dan bandingkan dengan daftar rute reporting atau kredensial mesin; catat setiap pengecualian bertanggal.
- [ ] Nilai uang tidak pernah melewati `Number()` atau floating point, termasuk saat disalin ke fakta workflow atau JSON (E-SEC-03). Tinjau: `rg -n "Number\((total|amount|cost|price)" src/modules`.
- [ ] Pembatas laju yang gagal-terbuka (Redis mati) didokumentasikan per rute sebagai pilihan sengaja, dengan kontrol kompensasi disebut (D-SEC-03).

## Output

Verdict (Approve / Request changes / Comment) + daftar temuan: critical, security, functional, data/migration, contract, testing gap, docs gap, saran patch. Critical finding **memblokir** go-live.
