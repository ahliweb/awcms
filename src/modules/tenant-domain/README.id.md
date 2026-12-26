🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](README.md)

<!-- i18n-source-hash: sha256:73e751f6272053029b8999d36267da498ba997ae0913df9ebb4d51a191dd3225 -->

# tenant_domain

Pemetaan hostname/subdomain tenant → tenant untuk **perutean publik berbasis
host**, diport dari awcms-micro (epic #555). Terdaftar sebagai modul
`type: "domain"` di `src/modules/index.ts`.

Modul ini membuat sebuah tenant bisa mendaftarkan hostname/subdomain publik yang
mengarah kepadanya, membuktikan kepemilikan (manual-dulu), dan memilih satu
domain **primary** yang aktif. Ia adalah sambungan data + resolver yang kelak
akan dibaca oleh keluarga rute konten publik yang diresolusi dari host (permukaan
bergaya `/news`) untuk menjawab "header `Host` ini milik tenant yang mana?"
**tanpa** `tenantCode` di dalam path.

Ia bersifat **aditif**: perutean berbasis path `/blog/{tenantCode}` yang sudah
ada dari ADR-0009 tidak disentuh dan tetap menjadi mekanisme untuk rute-rute
tersebut. `src/middleware.ts` tidak dimodifikasi — resolusi host adalah urusan
per-rute-publik, jadi jaminan login / Turnstile / CSP tidak berubah.

## Apa yang sudah dikirim

| Area            | Detail                                                                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Skema           | `awcms_tenant_domains` (migrasi **046**) — bercakupan tenant, `ENABLE`+`FORCE ROW LEVEL SECURITY`, satu primary per tenant; migrasi **1040**: satu baris terverifikasi per hostname di seluruh deployment, satu baris hidup per hostname dan tenant (tak peka huruf besar-kecil).          |
| Izin            | migrasi **047** — `tenant_domain.domains.{read,create,update,delete,verify,set_primary}`.                                                                                                                                                                                                  |
| Pencarian host  | migrasi **048** — `awcms_resolve_tenant_domain_lookup(text)` `SECURITY DEFINER`, dimiliki oleh peran khusus `awcms_domain_bootstrap` ber-`NOLOGIN`/`NOSUPERUSER`/`NOBYPASSRLS` dengan policy `FOR SELECT` bercakupan; `EXECUTE` dicabut dari `PUBLIC`, hanya diberikan kepada `awcms_app`. |
| API manajemen   | `GET/POST /api/v1/tenant/domains`, `GET/PATCH/DELETE .../{id}`, `POST .../{id}/verify`, `POST .../{id}/set-primary`.                                                                                                                                                                       |
| Layar admin     | `/admin/tenant/domains` (pembacaan SSR + mutasi `fetch` sisi klien, digerbangi `tenant_domain.domains.read`).                                                                                                                                                                              |
| Resolver publik | `src/lib/tenant/public-host-tenant-resolver.ts` (aditif; hidup berdampingan dengan ADR-0009).                                                                                                                                                                                              |
| DNS opsional    | `infrastructure/cloudflare-dns-adapter.ts` — digerbangi env, aman-bila-absen, **tidak disambungkan ke rute mana pun**.                                                                                                                                                                     |

## Model data (`awcms_tenant_domains`)

- `hostname` (mentah, huruf besar-kecil dipertahankan) + `normalized_hostname`
  (`lower(btrim(...))`, dijaga tetap sinkron oleh sebuah CHECK). Dua indeks unik
  parsial (migrasi 1040): satu baris hidup per hostname **di dalam satu tenant**,
  dan satu baris **terverifikasi** per hostname di seluruh deployment (`active`,
  atau `suspended` dengan `verified_at`). Klaim berstatus `pending_verification`
  atau `failed` tidak menahan apa pun: tenant lain boleh menambahkan hostname
  yang sama, dan yang membuktikan kendali atas zonanya yang mendapatkannya.
  Soft delete membebaskan hostname.
- `domain_type` (`subdomain`|`custom_domain`), `route_mode`
  (`canonical`|`legacy_blog`, diletakkan untuk kompatibilitas ke depan, belum
  dikonsumsi resolver mana pun).
- `status` (`pending_verification`|`active`|`suspended`|`failed`); soft delete
  (`deleted_at`/`deleted_by`/`delete_reason`) adalah state "tidak meresolusi"
  yang terpisah, tidak dilipat ke dalam enum.
- `is_primary` + `redirect_to_primary`; satu primary aktif per tenant (indeks
  unik parsial).
- `verification_method` + `verification_record_name`/`verification_record_value`
  (rekaman DNS **publik** yang dipublikasikan tenant — tidak pernah rahasia).
  `verification_token_hash` adalah hash bearer-token internal dan **tidak
  pernah** di-select/dikembalikan oleh kode mana pun di modul ini.

**Tidak ada kolom yang pernah menyimpan kredensial API penyedia DNS.**
Token/zone milik adapter Cloudflare hanya berasal dari variabel env
`TENANT_DOMAIN_CLOUDFLARE_*`.

## API manajemen domain tenant

Semua endpoint terautentikasi, bercakupan tenant, dan digerbangi di chokepoint
identity-access (`authorizeInTransaction`, ABAC default-deny) di dalam
`withTenant`. Setiap kueri berjalan di bawah RLS `FORCE` (pertahanan berlapis di
atas filter `tenant_id` eksplisit) — **tidak pernah** lewat fungsi
`SECURITY DEFINER` (itu dicadangkan untuk resolver publik anonim).

- `hostname` bersifat **immutable** setelah dibuat (mengarahkan ulang berarti
  hapus + buat ulang) dan `is_primary` tidak pernah bisa disetel lewat `PATCH`
  generik — satu-satunya jalan menuju primary adalah `POST .../set-primary` yang
  atomik. `PATCH` tidak pernah bisa menyetel `status: "active"` (pakai verify).
- `409 HOSTNAME_CONFLICT` saat create berarti tenant ini sudah punya hostname itu;
  hostname yang dipakai tenant lain diterima sebagai klaim, tanpa petunjuk apa
  pun. Saat verify artinya bukti DNS benar tetapi hostname sudah terverifikasi di
  tempat lain: tidak ada yang berubah, percobaan diaudit, dan bisa diulang setelah
  pemegangnya melepas hostname. Id yang tak dikenal/lintas-tenant/terhapus →
  `404` generik.
- `verify` dan `set-primary` membutuhkan `Idempotency-Key` dan diaudit, meski
  keduanya tidak diklasifikasikan `HIGH_RISK` (postur yang sama dengan aksi
  pembalik-status lainnya). `verify` mencari rekaman TXT buatan server di luar
  transaksi mana pun dan hanya mengaktifkan bila cocok persis (ADR-0106).
- `set-primary` bersifat atomik (lepas-yang-lama-lalu-setel-yang-baru di dalam
  satu transaksi) dan memetakan balapan primary-pertama-kali yang konkuren ke
  `409 CONCURRENT_UPDATE`.

## Resolver host publik (sambungannya)

`resolvePublicTenantFromRequest(sql, request|host, config, deps?)`
mengorkestrasi:

0. `mode === "tenant_code_legacy"` → `null` seketika (operator memilih keluar
   dari tebakan tenant-bawaan apa pun).
1. pencarian host (`resolvePublicTenantByHost`) — hanya ketika
   `mode === "host_default"`, lewat fungsi `SECURITY DEFINER` migrasi 048.
2. `PUBLIC_DEFAULT_TENANT_ID` → 3. `PUBLIC_DEFAULT_TENANT_CODE` → 4.
   `awcms_setup_state.tenant_id` → 5. `null`.

Langkah 2–4 (fallback yang aman) berjalan untuk setiap mode **kecuali**
`tenant_code_legacy`; mode yang tidak disetel (bawaan offline/LAN) tetap
mempertahankan fallback penuh. Hanya
`domain_status === 'active' && tenant_status === 'active'` yang meresolusi —
setiap kasus lain mengembalikan `null` yang identik, dalam tepat satu perjalanan
pulang-pergi ke basis data (tanpa kanal-samping waktu). `X-Forwarded-Host` hanya
dibaca ketika `config.trustProxy` bernilai true.

## Belum tersedia (ditunda, terdokumentasi)

- **Rute konten publik yang diresolusi dari host.** Resolver + fungsi pencarian
  - direktori + API admin sudah lengkap dan teruji, tetapi belum ada rute publik
    yang mengonsumsi `resolvePublicTenantFromRequest` — itu butuh rute render
    publik blog_content/news_portal disalurkan melaluinya (news_portal menunda
    rute `/news/**`-nya sendiri karena alasan yang sama). Menyambungkannya adalah
    tindak lanjut yang bersih; sambungannya stabil.
- **Otomasi DNS Cloudflare untuk domain KUSTOM.** Paruh verifikasi TXT/CNAME
  milik adapter itu masih belum punya pemanggil — bukti kepemilikan domain kustom
  tetap manual (`POST /api/v1/tenant/domains/{id}/verify`).

  **Subdomain** platform MEMANG diotomasi: lihat §Rekonsiliasi DNS subdomain di
  bawah.

## Rekonsiliasi DNS subdomain

`bun run tenant-domain:dns:sync` merekonsiliasi baris `domain_type = 'subdomain'`
yang aktif menjadi rekaman A/CNAME penyaji di zona Cloudflare terkelola, lewat
`ensureServingRecord` pada port `TenantDomainDnsProvider`. Menambah subdomain
tenant adalah sebuah INSERT; jalannya berikutnya membuatnya meresolusi.

Mengapa sebuah job alih-alih panggilan di dalam `POST /api/v1/tenant/domains`:
penulisan DNS itu lambat dan dimiliki pihak luar, jadi menaruhnya dalam request
seorang tenant akan memblokir pada Cloudflare, dan sebuah kegagalan akan
meninggalkan baris yang domainnya tidak pernah meresolusi tanpa apa pun yang
mencoba ulang. Satu jalan bersifat idempoten, jadi ia juga menyembuhkan rekaman
yang disunting tangan di dasbor.

Dua perilaku yang layak diketahui:

- Rekaman yang melenceng **dipindahkan** (`PUT`), tidak pernah ditemani rekaman
  kedua — dua rekaman A untuk satu hostname akan me-round-robin trafik antara
  target lama dan baru, yang terbaca sebagai gangguan intermiten alih-alih salah
  konfigurasi.
- **Tidak ada yang pernah dihapus.** Domain yang disuspensi atau ter-soft-delete
  dilewati, menyisakan rekaman basi yang menunjuk ke platform (terlihat, tak
  berbahaya) alih-alih membiarkan sebuah job otomatis mengeluarkan penulisan DNS
  yang destruktif.

Domain kustom dikecualikan secara konstruksi: mereka adalah hostname yang tidak
dimiliki platform, jadi rekamannya bukan hak kita untuk ditulis.

Konfigurasi (semuanya aman-bila-absen — tidak disetel berarti job keluar tanpa
menyentuh basis data): `TENANT_DOMAIN_DNS_PROVIDER=cloudflare`, kredensial
`TENANT_DOMAIN_CLOUDFLARE_*`, dan `TENANT_DOMAIN_SERVING_TARGET`. Dengan sengaja
tidak ada target bawaan: menebaknya akan mengarahkan setiap subdomain tenant ke
alamat yang salah. `--dry-run` melaporkan perubahan yang diniatkan.

Worker hanya memegang `SELECT` pada `awcms_tenant_domains` (`sql/069`) — job itu
tidak menulis balik apa pun, jadi worker yang dikompromikan tidak bisa mengubah
pemetaan hostname->tenant yang memutuskan konten milik siapa yang disajikan
kepada seorang pengunjung.

## Kepemilikan hostname, dan yang tersisa

Hostname menjadi milik tenant yang membuktikan kendali atas zona DNS-nya
(ADR-0106): nilai TXT dibuat server untuk setiap baris, jadi hostname yang sudah
dihapus tidak bisa diambil alih tenant yang sekadar menambahkannya lagi, juga
ketika DNS-nya masih menunjuk ke platform. Klaim yang tidak membuktikan apa pun
tidak menghalangi siapa pun.

Yang tersisa: hostname terverifikasi tetap milik tenantnya sampai tenant itu
menghapus pemetaannya, juga setelah domainnya dijual. Pemilik baru domain itu
mendapat `409 HOSTNAME_CONFLICT` saat verify, dan operator menyelesaikannya dengan
tenant lama. Buktinya tidak diulang setelah aktivasi.
Baris log `tenant_domain.verification_conflict` menyebut tenant yang ditolak dan
hostname-nya.

Baris yang diaktifkan sebelum ADR-0106 tidak pernah dibuktikan lewat DNS, dan
tetap memegang hostname-nya. Kueri ini, dijalankan sebagai operator, menampilkan
baris seperti itu:

```sql
SELECT id, tenant_id, normalized_hostname, status
FROM awcms_tenant_domains
WHERE deleted_at IS NULL AND status IN ('active', 'suspended')
  AND (verification_method IS DISTINCT FROM 'dns_txt'
    OR verification_record_value IS NULL);
```

## Pengujian

- `tests/tenant-domain-module.test.ts` — paritas deskriptor ↔ migrasi 047.
- `tests/tenant-domain-validation.test.ts` — validasi create/update.
- `tests/tenant-domain-dns-config.test.ts` — konfigurasi provider/timeout.
- `tests/cloudflare-dns-adapter.test.ts` — validasi masukan rekaman DNS + resolver
  yang aman-bila-absen.
- `tests/public-host-tenant-resolver.test.ts` — `normalizePublicHost` +
  percabangan urutan resolusi (dependensi di-mock, tanpa DB).
- `tests/integration/tenant-domain.integration.test.ts` — digerbangi DB: CRUD
  direktori/verify/set-primary, klaim tak terbukti dan satu baris terverifikasi, pemakaian ulang
  setelah soft-delete, satu-primary-per-tenant, dan **RLS dibuktikan di bawah
  `awcms_app`** (SELECT langsung mengembalikan 0 baris tanpa konteks tenant;
  pencarian `SECURITY DEFINER` meresolusi domain aktif dan tidak pernah
  mengekspos kolom rahasia).
- `tests/integration/tenant-domain-routes.integration.test.ts` — digerbangi DB:
  handler nyata dengan dua tenant yang menginginkan satu hostname.
