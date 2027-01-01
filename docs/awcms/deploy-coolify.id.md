🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](deploy-coolify.md)

<!-- i18n-source-hash: sha256:1ce2f32d180fb59a25411547d460071d681b97356a2032801e871126fb8d89f5 -->

# Deploy Coolify

> **Deployment repo ini: SATU environment** (host produksi),
> `APP_ENV=production`. Tidak ada environment ter-deploy kedua —
> [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md). Alasannya
> bukan penghematan: repo ini **template**, dan deployment hidupnya ada untuk
> menunjukkan serta memvalidasi template, bukan melayani bisnis. Yang akan
> "di-stage" adalah templatenya sendiri, dan itu divalidasi rantai gerbang CI
> plus suite integrasi ber-Postgres — bukan salinan kedua yang harus dirawat
> (satu set secret lagi, satu database lagi yang butuh backup, satu antrean
> migrasi lagi).
>
> **`staging` bukan lagi profil deployment.** Ia dihapus dari kosakatanya —
> `ModuleDeploymentProfile` di `src/modules/_shared/module-contract.ts` kini
> `development`, `production`, `offline-lan` (tiga, bukan empat; lihat
> [`deployment-profiles.md`](deployment-profiles.md)). Yang **tidak** hilang
> adalah kontrak isolasinya: ia berpindah rumah ke
> [`environments.md`](environments.md) §Kontrak isolasi environment kedua
> (database sendiri, secret sendiri, integrasi keluar mati) dan kini berlaku
> bagi **environment kedua apa pun** yang seseorang dirikan di samping
> produksinya, apa pun namanya. Untuk siapa pun yang menjalankan lebih dari satu
> environment, satu aturan tidak boleh dilanggar: **satu app Coolify per
> environment**, bukan satu app dengan dua domain. Environment yang berbagi app
> berbagi env var, dan itulah cara environment kedua tanpa sengaja menulis ke
> data produksi. Seluruh panduan di dokumen ini (dua pola deploy, topologi, opsi
> PostgreSQL, checklist keamanan) berlaku per environment, berapa pun jumlah
> yang Anda jalankan.
>
> **Verifikasi ke control-plane, bukan ke `curl`.** Per 11 Agustus 2026
> `https://awcms.example.com` menjawab 200 sepanjang waktu — sementara baris
> aplikasi produksinya (`<app-uuid>`) **tidak ada** di tabel
> `applications` Coolify (bukan soft-delete) dan tidak ada database produksi di
> `standalone_postgresqls`. Container `awcms-staging-varnish` memasang rule
> Traefik yang mencocokkan `awcms-staging.example.com` **dan**
> `awcms.example.com`, jadi domain produksi sedang dilayani deployment lain
> di atas database `awcms_staging`. **200 di domain produksi bukan bukti
> produksi hidup**; yang membuktikan adalah `applications` dan
> `standalone_postgresqls`. Sumber daya bernama `awcms-staging-*` itu sedang
> dibongkar sebagai pekerjaan infrastruktur terpisah — namanya di sini adalah
> nama sumber daya pada 11 Agustus 2026, bukan nama sebuah profil.

> **Status dokumen:** panduan target sebagian. Repo `awcms` belum punya `docker-compose.yml` yang nyata, tapi `Dockerfile.production` SUDAH ada — nyata di root repo (multi-stage, non-root user `bun`, healthcheck) dan sudah dipakai aktif oleh `build` job `.github/workflows/release.yml` untuk build+push image ke `ghcr.io/ahliweb/awcms` setiap rilis (lihat [`release-process.md`](release-process.md) untuk deskripsi status yang akurat). Karena itu, **Pola 1 dan Pola 2 di bawah (build dari `Dockerfile.production`) sudah bisa dipakai hari ini** — dokumen ini mengadaptasi panduan operasional Coolify yang sudah terbukti di basis `awcms-mini` untuk detail khusus Coolify (topologi VPS, opsi PostgreSQL, checklist keamanan) yang masih standar target sampai dipraktikkan sungguhan terhadap deployment nyata.

Panduan operasional untuk deploy AWCMS ke [Coolify](https://coolify.io) memakai `Dockerfile.production` sebagai jalur artefak rilis berbasis registry + deployment sisi-server, berdampingan dengan `docker-compose.yml` yang tetap menjadi jalur LAN-first/offline yang direkomendasikan (lihat [`deployment-profiles.md`](deployment-profiles.md) §production (online) — image registry). Dokumen ini **tidak menggantikan** dokumen itu — dokumen ini menambahkan detail khusus Coolify: topologi satu VPS, topologi multi aplikasi dalam satu VPS, opsi PostgreSQL, kapasitas praktis, dan checklist keamanan.

**Tiga concern terpisah, bukan satu langkah "CI-push".** Repo ini dulu mendeskripsikan jalur ini dengan label yang mengonflasi itu; issue #224/ADR-0022 `ahliweb/awcms-one` harus menegaskan batas ini secara eksplisit setelah workflow CI sebuah repo turunan menyimpan kredensial deploy produksi dan memanggil API deploy produksi langsung dari `workflow_dispatch`:

1. **CI checks** — `.github/workflows/ci.yml` (job `quality`, `e2e-smoke`, `integration-tests`, `minimum-supported`, `hygiene`) membangun, menguji, dan men-scan repo di setiap push/PR. Berjalan dengan `permissions: contents: read` dan tidak menyimpan kredensial produksi apa pun.
2. **Artifact publication** — job `build` di `.github/workflows/release.yml` membangun `Dockerfile.production` dan push image (plus image jobs) ke `ghcr.io/ahliweb/awcms`/`ghcr.io/ahliweb/awcms-jobs`, terautentikasi hanya dengan `GITHUB_TOKEN` yang efemeral dan ter-scope ke repo (`packages: write`). `sign-attest-publish` — digerbangi di belakang GitHub Environment `release` yang disetujui maintainer (lihat [`release-process.md`](release-process.md)) — lalu menandatangani digest dengan cosign, meng-attest provenance/SBOM, mempublikasikan GitHub Release, dan memindahkan tag `:latest`. Tidak satu pun dari ini menjangkau host produksi — ia hanya mempublikasikan dan meng-attest artefak di registry.
3. **Production activation** — langkah terpisah yang dikendalikan host, yang menarik image yang sudah dipublikasikan lalu mengaktifkannya: pull milik Coolify sendiri (Pola 2 di bawah), atau operator yang menjalankan `docker compose -f docker-compose.prod.yml up`/`docker run` secara manual. **Baik `ci.yml` maupun `release.yml` tidak melakukan langkah ini maupun menyimpan kredensial untuk API deploy produksi** — GitHub Actions di repo ini membangun dan mempublikasikan artefak; ia tidak pernah mengaktifkannya di produksi.

Pola 1 Coolify di bawah melipat (1)+(2)+(3) ke dalam pipeline build-and-run milik Coolify sendiri pada satu VPS; Pola 2 menjaga CI tetap pada (1)+(2) dan menyerahkan (3) ke Coolify yang menarik image yang sudah dipublikasikan.

## Dua pola deploy di Coolify

### Pola 1 — Build dari repo GitHub

Coolify meng-clone repo dan menjalankan `docker build -f Dockerfile.production` sendiri pada setiap deploy (build di server Coolify atau build server terpisah bila dikonfigurasi).

1. Coolify → **New Resource** → **Application** → **Public/Private Repository** (GitHub) → pilih repo `ahliweb/awcms` (atau fork/repo turunan).
2. **Build Pack**: pilih **Dockerfile**, arahkan ke `Dockerfile.production` (bukan `Dockerfile` default — repo ini tidak punya `Dockerfile` di root, hanya `Dockerfile.production`).
3. **Port**: `4321` (image `EXPOSE 4321`, `ENV PORT=4321`).
4. **Health Check Path**: `/api/v1/health` (lihat §Health check di bawah). **Jangan** mengatur _perintah_ health check Coolify (`curl`, `wget`, `sh -c ...`): image tidak punya satu pun biner itu (§Image runtime distroless). Yang bekerja adalah pengecekan path dan `HEALTHCHECK` bentuk-exec milik image sendiri.
5. Set environment variable (§Environment variable minimal di bawah) sebelum deploy pertama.
6. Jalankan migration one-shot (§Migration one-shot di bawah) **sebelum** deploy pertama container app terhadap database baru.
7. Deploy. Coolify build image, jalankan container, cek health check path.

Cocok untuk: iterasi cepat, tidak perlu registry terpisah, Coolify mengelola build pipeline sepenuhnya.

### Pola 2 — Pull image dari registry

CI (GitHub Actions atau lainnya) yang men-build `docker build -f Dockerfile.production` dan push ke registry (GHCR, Docker Hub, dsb.); Coolify hanya pull + run image jadi.

1. CI: `docker build -f Dockerfile.production -t ghcr.io/<org>/awcms:<tag> . && docker push ghcr.io/<org>/awcms:<tag>`.
2. Coolify → **New Resource** → **Application** → **Docker Image** → isi nama image + tag, kredensial registry bila privat.
3. Langkah **Port**/**Health Check Path**/environment variable/migration sama seperti Pola 1.

Cocok untuk: image immutable per rilis, build sekali dipakai di banyak environment, atau saat build server Coolify ingin dijaga ringan.

Repo ini SUDAH punya workflow CI/CD registry otomatis untuk ini: `.github/workflows/release.yml`'s `build` job men-build `Dockerfile.production` dan push ke `ghcr.io/ahliweb/awcms` pada setiap tag rilis (lihat [`release-process.md`](release-process.md)) — operator memakai image itu langsung di Coolify tanpa perlu menyiapkan pipeline build-push sendiri, kecuali ingin registry/tagging berbeda.

**Tag image tidak berawalan `v`.** Workflow membuang prefiksnya (`VERSION="${GITHUB_REF_NAME#v}"`), jadi tag Git `v7.0.1` menghasilkan `ghcr.io/ahliweb/awcms:7.0.1` — bukan `:v7.0.1`, yang tidak ada dan akan gagal pull. Tersedia juga `:sha-<12 karakter pertama commit>` dan `:latest`; untuk deployment yang bisa dilacak, isi Coolify dengan versi eksplisit, bukan `latest`.

## Topologi single VPS / same Docker host

Pola default yang direkomendasikan untuk satu VPS kecil-menengah: Coolify, aplikasi, dan PostgreSQL berjalan sebagai container Docker pada host yang sama, dalam network internal Docker/Coolify yang sama.

```mermaid
flowchart TB
  subgraph VPS["Satu VPS / Docker host"]
    Coolify["Coolify (control-plane container)"]
    App["awcms (app container)"]
    DB[("PostgreSQL (container)")]
    Coolify -->|deploy/manage| App
    App -->|internal network, internal hostname| DB
  end
  Internet(("Internet")) -->|":443 HTTPS"| App
  Internet -.->|"tidak perlu — dashboard Coolify\nbila dibutuhkan, batasi akses"| Coolify
```

Poin kunci:

- **Database tidak perlu public port** bila hanya diakses oleh app pada host/network Docker yang sama — gunakan hostname internal Coolify, bukan IP publik VPS, di `DATABASE_URL`.
- Public port database (`5432`) hanya dibuka bila benar-benar dibutuhkan (mis. akses admin dari luar untuk keperluan operasional) — dibatasi firewall/IP allowlist/VPN, dan memakai SSL bila koneksinya melewati jaringan publik.
- Dashboard Coolify sendiri sebaiknya dibatasi (firewall/VPN/IP allowlist) jika VPS menghadap internet langsung.
- Single VPS berarti single point of failure — bila host mati, Coolify, semua app, dan database di dalamnya ikut mati. Ini adalah trade-off yang disengaja untuk MVP/demo/production kecil-menengah/klien single-server, bukan rekomendasi untuk beban tinggi atau kebutuhan HA (lihat §Kapan perlu memisahkan ke VPS/managed database lain). Untuk platform ERP produksi (transaksi finansial, payroll), pertimbangkan HA/managed database lebih awal dari klien CMS setara — dampak downtime pada proses bisnis kritikal (posting transaksi, payroll run) umumnya lebih tinggi.

## Topologi multi aplikasi dalam satu VPS

Satu instance Coolify bisa mengelola beberapa aplikasi/proyek pada VPS yang sama — umum untuk operator yang menghosting beberapa klien atau beberapa instance AWCMS (mis. per-klien deployment terisolasi) pada satu server.

```mermaid
flowchart TB
  subgraph VPS["Satu VPS"]
    Coolify["Coolify"]
    subgraph AppA["Aplikasi A"]
      A1["app container A"]
      DBA[("database A\n(cluster sendiri ATAU\nschema+user sendiri)")]
      A1 --> DBA
    end
    subgraph AppB["Aplikasi B"]
      B1["app container B"]
      DBB[("database B")]
      B1 --> DBB
    end
    Coolify --> AppA
    Coolify --> AppB
  end
```

Aturan wajib per aplikasi:

- **Domain/subdomain sendiri**, env var/secret sendiri, deployment config sendiri di Coolify (project/app terpisah, bukan satu app dengan banyak domain).
- **Database terpisah per aplikasi**, atau minimal schema + role terpisah dengan privilege terbatas bila berbagi satu cluster PostgreSQL (lihat §Opsi PostgreSQL di bawah). Jangan pernah berbagi satu database/schema antar aplikasi yang berbeda — untuk ERP multi-klien, ini juga berarti data finansial/HR satu klien tidak pernah berbagi database fisik dengan klien lain kecuali kebijakan isolasi eksplisit mengizinkan.
- **`IDEMPOTENCY_HMAC_SECRET` wajib di produksi** (>= 32 karakter, mis. `openssl rand -base64 48`; ADR-0145). Ia me-key HMAC setiap request hash idempotency. Tanpanya mutasi idempoten ditolak (fail closed) dan `config:validate` gagal. Rotasi: setel nilai baru lalu redeploy; retry atas request yang tercatat sebelum perubahan menjawab `409 IDEMPOTENCY_CONFLICT` (aman, tak pernah eksekusi ganda), jadi rotasi saat sepi.
- **Jangan reuse secret** antar aplikasi: `AUTH_IP_HASH_SECRET`, `IDEMPOTENCY_HMAC_SECRET`, `AWCMS_SYNC_HMAC_SECRET`, `AUTH_MFA_SECRET_ENCRYPTION_KEY`, `AUTH_MFA_RECOVERY_PEPPER_KEYS`, kredensial integrasi eksternal (payment gateway/marketplace/Coretax/logistik), dan password role database harus unik per aplikasi.
- **Jangan berbagi role superuser/`postgres` default** untuk runtime app manapun — setiap aplikasi tetap memakai model dua-peran (§Model dua-peran di `deployment-profiles.md`): role migrasi privileged terpisah dari role app least-privilege (`awcms_app` atau role app-specific lain per aplikasi).
- **App-to-DB memakai internal network/internal hostname**, bukan URL publik, sama seperti topologi single-app di atas.
- **Backup dan restore per aplikasi/database** — retensi dan jadwal boleh berbeda per aplikasi, tapi setiap aplikasi harus bisa di-restore secara selektif tanpa menyentuh data aplikasi lain (lihat §Backup di bawah).

## Opsi PostgreSQL untuk multi aplikasi

| Opsi                                          | Deskripsi                                                                                                     | Cocok untuk                                                                                                                        | Trade-off                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Satu cluster, banyak database**          | Satu container/instance PostgreSQL, tiap aplikasi punya `CREATE DATABASE` + role sendiri di cluster yang sama | Beberapa aplikasi kecil-menengah pada VPS dengan resource terbatas                                                                 | Hemat resource (satu proses Postgres); blast radius lebih besar — cluster down/corrupt berdampak ke semua aplikasi; perlu disiplin role/permission per database agar tidak lintas akses |
| **2. Satu container PostgreSQL per aplikasi** | Setiap aplikasi punya container Postgres sendiri, sepenuhnya terisolasi                                       | Klien/data yang perlu dipisah lebih tegas (mis. compliance keuangan per klien), aplikasi dengan beban/skema yang sangat berbeda    | Isolasi terbaik; lebih boros resource (RAM/CPU/disk per instance Postgres, bukan satu shared)                                                                                           |
| **3. PostgreSQL eksternal/managed**           | Database di luar VPS Coolify — managed DB provider atau server Postgres terpisah                              | Production lebih besar, kebutuhan HA/replication/compliance tinggi (umum untuk data finansial/payroll ERP), atau beban query berat | Tidak berbagi resource dengan Coolify/app lain; butuh koneksi jaringan aman (TLS, firewall/VPC) ke luar VPS; biaya operasional managed service                                          |

Aturan yang berlaku di ketiga opsi: role runtime aplikasi selalu least-privilege (bukan superuser/owner cluster), `FORCE ROW LEVEL SECURITY` tetap diterapkan sesuai model dua-peran, dan migrasi selalu dijalankan sebagai langkah terpisah dengan role privileged — lihat [`deployment-profiles.md`](deployment-profiles.md) §Model dua-peran basis data untuk detail lengkap yang berlaku sama persis di Coolify.

## Batas kapasitas praktis (rule-of-thumb, bukan SLA)

| Resource VPS      | Perkiraan kapasitas aman                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| 2 CPU / 4 GB RAM  | 1-3 aplikasi ringan + 1 PostgreSQL kecil                                                          |
| 4 CPU / 8 GB RAM  | 3-8 aplikasi ringan/sedang + 1-3 PostgreSQL/database aktif                                        |
| 8 CPU / 16 GB RAM | Beberapa aplikasi lebih serius — tetap wajib monitoring resource dan backup terpisah per aplikasi |

Angka di atas adalah **rule-of-thumb**, bukan jaminan (SLA). Kapasitas nyata bergantung pada beban query, ukuran database, frekuensi build, dan retensi backup/log yang aktif secara bersamaan pada host yang sama. Untuk modul ERP dengan beban laporan/reconciliation berat (mis. laporan keuangan bulanan, rekonsiliasi payroll), rencanakan resource lebih konservatif dibanding estimasi CMS-only.

### Menjalankan lebih dari satu replika aplikasi

Tabel di atas soal CPU/RAM per VPS untuk _beberapa aplikasi berbeda_ pada satu host. Menaikkan **replika/instance dari aplikasi YANG SAMA** (mis. Coolify horizontal scaling, atau beberapa container app di belakang satu load balancer) adalah dimensi berbeda — setiap replika membuka pool koneksinya sendiri ke PostgreSQL/PgBouncer yang sama. Sebelum menaikkan jumlah replika, jalankan (begitu tersedia):

```bash
DATABASE_CAPACITY_APP_INSTANCES_MAX=<jumlah replika target> \
bun run database:capacity:check
```

Read-only, murni aritmatika config — tidak menyentuh Coolify/PostgreSQL apa pun. Detail rumus dan contoh perhitungan: `database-capacity-runbook.md` (menyusul).

## Kapan perlu memisahkan database atau aplikasi ke VPS/managed database lain

Pertimbangkan memisahkan (database eksternal/managed, atau VPS terpisah) bila salah satu dari berikut mulai terjadi:

- Traffic tinggi atau query database yang berat/lambat.
- Database bertumbuh cepat mendekati batas disk VPS.
- Butuh high availability/replication yang tidak praktis dijalankan sebagai container tunggal di satu VPS.
- Kebutuhan retensi backup/compliance/audit yang ketat (umum untuk data finansial/payroll/pajak).
- Resource VPS (CPU/RAM/disk/I/O) mulai penuh secara konsisten.
- Proses build/deploy satu aplikasi mulai mengganggu performa aplikasi lain pada VPS yang sama.
- Butuh isolasi blast radius yang lebih tegas antar klien/aplikasi (mis. kontrak SLA klien mensyaratkan infrastruktur terpisah).

## Build host: CPU tanpa AVX (pin `@astrojs/compiler-rs`)

Binding native prebuilt `@astrojs/compiler-binding-linux-x64-gnu` **0.5.3**
(dibawa `@astrojs/compiler-rs` 0.5.3, yang di-resolve astro 7.4.12) menjalankan
instruksi AVX dan mati dengan `SIGILL` saat `astro build` pada CPU x86-64 tanpa
AVX (VPS Xeon/Opteron lama, sebagian model CPU emulasi atau nested
virtualisation). Karena itu template mem-pin `@astrojs/compiler-rs` ke **0.5.2**
lewat `overrides` di `package.json` (astro menerima `^0.5.2`), dan mencatat pin
itu di tabel "Override transitif yang di-pin" di `dependency-governance.id.md` (Issue #1367)
beserta syarat pelepasannya: rilis binding yang berjalan pada baseline x86-64.
Jangan menghapus override atau menjalankan `bun update` atasnya selama host
build tidak punya AVX. Periksa host dengan `grep -c avx /proc/cpuinfo` (0 berarti
tanpa AVX).

## Environment variable minimal

Nilai berikut wajib disuntikkan lewat Coolify environment variable (bukan dibakar ke image) untuk setiap aplikasi/deployment. Lihat `.env.example` (menyusul) untuk daftar lengkap dan komentar tiap variabel:

| Variabel                                               | Wajib                 | Catatan                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                         | Ya                    | Role app least-privilege (`awcms_app` atau setara), **bukan** role migrasi. Hostname internal bila app+DB satu network.                                                                                                                                                                |
| `APP_URL`                                              | Ya                    | URL publik aplikasi. Wajib menurut `scripts/validate-env.ts` bersama `APP_ENV` dan `DATABASE_URL` — dan hanya ketiganya.                                                                                                                                                               |
| `AUTH_COOKIE_SECURE`                                   | Ya                    | `true` untuk deployment Coolify (selalu di belakang HTTPS).                                                                                                                                                                                                                            |
| `IDEMPOTENCY_HMAC_SECRET`                              | Ya                    | Minimal 32 karakter, mis. `openssl rand -base64 48` (ADR-0145). Me-key HMAC setiap request hash idempotency. Produksi menolak boot, dan `config:validate` gagal, tanpa ini.                                                                                                            |
| `SETUP_BOOTSTRAP_TOKEN`                                | Sampai setup berjalan | Minimal 32 karakter, mis. `openssl rand -hex 32`. Lihat §Setup pertama.                                                                                                                                                                                                                |
| `APP_ENV`                                              | Ya                    | Deployment repo ini: selalu `production`. Sebuah environment kedua yang berdiri di samping produksi juga memakai `production` — yang memisahkannya adalah database/secret/integrasi keluar, bukan label — dan environment yang berbeda **tidak pernah** berbagi app Coolify yang sama. |
| `AWCMS_SYNC_HMAC_SECRET`, `AWCMS_SYNC_ENABLED`, `R2_*` | Kondisional           | Wajib diisi bila sync/R2 dipakai — lihat `bun run config:validate` (`deployment-profiles.md` §Validasi konfigurasi) yang menegakkan aturan kondisional ini saat boot.                                                                                                                  |

`bun run config:validate` menolak dengan pesan jelas bila variabel wajib hilang atau kondisional tidak konsisten — jalankan sendiri sebelum mengandalkan deploy Coolify pertama kali, **dari checkout repo**, bukan dari dalam container app (image runtime tidak mengirim `scripts/` — lihat §Dispatcher terjadwal). Ia juga bisa memeriksa berkas env langsung: `bun scripts/validate-env.ts --file <path>`.

> **`bun run production:preflight` TIDAK ADA di repo ini.** Orkestrator yang dirujuk doc 07 belum diimplementasikan dan terdaftar sebagai target ditunda di [`scripts/README.md`](../../scripts/README.md) §Ditunda — menjadwalkannya akan gagal, bukan memblokir deploy. Yang nyata hari ini: `bun run config:validate` (kontrak env, tanpa DB) dan `bun run security:readiness` (rangkaian check terhadap DB hidup, exit non-zero bila ada `critical` gagal — jumlah checknya tumbuh, jangan hafalkan angkanya; `runSecurityReadinessChecks()` di `scripts/security-readiness.ts` adalah daftar yang berlaku).

Bila rilis mengubah `src/modules/omes-control/contracts/v1/` atau worker host OMES dinaikkan, jalankan juga `bun run omes:contract:preflight` dari checkout repo (tambahkan `-- --worker <descriptor.json> --require-digest` untuk mengevaluasi worker). Ia offline dan read-only, dan menolak kontrak ter-vendor yang bukan yang dideklarasikan `domain/contracts/compatibility.ts`, atau worker di luar rentang yang dideklarasikan; kapabilitas tak dikenal dilaporkan sebagai `unsupported_capability`. Lihat README `omes_control`, bagian "Kompatibilitas kontrak worker dan preflight deploy".

## Migration one-shot

Sama seperti dijelaskan di [`deployment-profiles.md`](deployment-profiles.md) §Model dua-peran basis data: `Dockerfile.production` **tidak** menjalankan migrasi — role runtime image (`awcms_app`) tidak punya hak DDL/GRANT.

Terhadap database yang sudah hidup, **§Backup di bawah adalah langkah nol** — backup diambil dan dibuktikan bisa di-restore lebih dulu, karena migrasi di sini forward-only dan repo ini tidak punya environment pendahulu untuk melatihnya ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)).

Di Coolify, jalankan migrasi sebagai langkah terpisah **sebelum** deploy pertama app terhadap database baru:

- **One-off command di Coolify** (bila tersedia untuk resource application/database Anda): jalankan `bun run db:migrate` dengan `DATABASE_URL` privileged (role migrasi/superuser), bukan URL runtime app.
- **Manual dari checkout lokal**: `DATABASE_URL=<url-privileged-migrasi> bun run db:migrate` menunjuk ke hostname/port database Coolify (internal bila dijalankan dari host yang sama, atau public port sementara bila dijalankan dari luar — pastikan port ditutup lagi setelahnya bila dibuka khusus untuk migrasi).
- **CI job terpisah** sebelum trigger deploy Coolify, bila pipeline CI/CD registry sudah disiapkan operator (di luar scope dokumen ini).

Setiap aplikasi/database pada topologi multi-app punya migrasi one-shot sendiri — jangan menjalankan migrasi satu aplikasi terhadap database aplikasi lain.

### Setup pertama

Database baru belum punya tenant dan akun. `POST /api/v1/setup/initialize` membuat yang pertama, satu kali saja. Di produksi ia hanya berjalan untuk pemegang `SETUP_BOOTSTRAP_TOKEN` server itu:

1. Buat token (`openssl rand -hex 32`), isi sebagai `SETUP_BOOTSTRAP_TOKEN` di aplikasi, lalu deploy.
2. Tulis masukan setup ke `setup.json` (mode 600, berisi password owner): `tenantCode`, `tenantName`, `officeCode`, `officeName`, `ownerDisplayName`, `ownerLoginIdentifier`, `ownerPassword`.
3. Kirim keduanya. `read` menunggu token tanpa menampilkannya, dan header dibaca dari berkas, sehingga token tidak masuk riwayat shell dan daftar proses:

```bash
umask 077
read -rs SETUP_BOOTSTRAP_TOKEN
printf 'X-Setup-Bootstrap-Token: %s\n' "$SETUP_BOOTSTRAP_TOKEN" > setup-header
curl --fail-with-body -X POST "$APP_URL/api/v1/setup/initialize" \
  -H "Content-Type: application/json" -H @setup-header -d @setup.json
rm setup-header setup.json
unset SETUP_BOOTSTRAP_TOKEN
```

4. Hapus `SETUP_BOOTSTRAP_TOKEN` dari aplikasi. Ia tidak dipakai lagi.

`403 SETUP_TOKEN_REQUIRED` berarti token tidak ada, terlalu pendek, atau berbeda. Baris log server `setup.bootstrap_token.refused` menyebut apakah server tidak punya token yang bisa dipakai (`not_configured`) atau kedua nilai berbeda (`mismatch`). Deployment yang setup-nya sudah berjalan tidak perlu apa pun dari bagian ini.

Nyalakan penyedia captcha setelah setup, bukan sebelumnya: repo ini tidak punya halaman setup yang bisa menjawab tantangannya.

### Drift skema: versi app yang berjalan harus cocok dengan migrasi yang diterapkan (Issue #1733)

App meng-query tabel yang dibuat migrasinya. Pada 2026-12-06 produksi menjawab
`relation does not exist` sekitar 177 kali per jam untuk `awcms_tax_snapshots`
(`sql/172`), `awcms_procurement_document_events` (`sql/174`) dan
`awcms_inventory_low_stock_signals` (`sql/169`): image lebih baru daripada
skemanya, karena migrasi berjalan sebagai langkah terpisah (di atas) dan tak ada
yang memaksanya.

Prosedur, setiap rilis, sebelum deploy dinyatakan selesai:

1. Jalankan `bun run db:migrate` dengan role migrasi dari checkout **commit yang
   sama dengan image** (setelah backup di bagian berikut). Ia hanya menerapkan
   yang kurang dan idempoten.
2. Konfirmasi: `GET /api/v1/modules/<moduleKey>/health` (terautentikasi) harus
   menampilkan `migrations_applied` `pass`. Bila gagal, detailnya kini menyebut
   lima file tertunda pertama dan sisanya.
3. Setelah instalasi pertama, atau setelah menemukan drift, terapkan SEMUA file
   tertunda berurutan; jangan memilih tiga tabel saja, karena file berikutnya
   mengandaikan yang sebelumnya.

Jangan mengubah migrasi yang sudah diterapkan untuk "memperbaiki" drift: file
terapan immutable dan runner memeriksa checksum-nya.

## Health check — dua endpoint, dua pertanyaan

Endpoint: `GET /api/v1/health` — dipakai sebagai **Health Check Path** di konfigurasi Coolify application (lihat §Dua pola deploy di atas). Coolify memakai endpoint ini untuk menentukan container sehat sebelum menandai deploy sukses/sebelum mengarahkan traffic.

```bash
curl https://awcms.example.com/api/v1/health
```

Setiap aplikasi pada topologi multi-app dicek lewat endpoint health-nya masing-masing — tidak ada health check bersama lintas aplikasi. Perhatikan batas buktinya: endpoint ini membuktikan **container yang menjawab domain itu** sehat, bukan container mana yang menjawab. Untuk pertanyaan "apakah deployment X benar-benar hidup", jawabannya ada di `applications`/`standalone_postgresqls` Coolify — lihat catatan verifikasi di kepala dokumen ini.

### Ini LIVENESS, dan ia menjawab 200 sementara database terbakar

`/api/v1/health` sengaja tidak menyentuh satu pun dependensi. Coolify, `HEALTHCHECK` container, dan probe backend Varnish semuanya memakainya, dan ketiganya benar melakukannya: mereka MERESTART atau MENGALIHKAN, dan merestart aplikasi tidak memperbaiki database — probe yang menggilir container sepanjang gangguan database mengubah satu insiden menjadi dua.

Konsekuensinya adalah yang disebut temuan **D10** putaran 17 Agustus 2026: **rilis yang databasenya tak terjangkau ditandai sukses lalu dialihkan.** Tidak ada apa pun di jalur deploy yang menanyakan apakah container baru benar-benar bisa melayani.

### Endpoint readiness, dan di mana kini ia dibaca

`GET /api/v1/database/pool/health` sama-sama tanpa autentikasi dan melaporkan `databaseReachable`, `circuitBreakerState`, saturasi per work class, serta kapasitas pool proses ini.

```bash
curl -s https://awcms.example.com/api/v1/database/pool/health
# {"status":"healthy","databaseReachable":true,"circuitBreakerState":"closed", …}
```

- **`ops/synthetic-check.sh` membacanya** (tiap 10 menit, dari luar, memberi alert sekali pada transisi) — itulah pembaca otomatis yang diminta D10, dan ia memanggil manusia alih-alih merestart container.
- **Jalankan sendiri sebagai langkah terakhir deploy**, sebelum deploy dinyatakan selesai. `status` harus `healthy`; `databaseReachable` harus `true`; `circuitBreakerState` tidak boleh `open`. `200` dari domain bukan bukti rilisnya bekerja — container yang menjawabnya bisa jadi yang lama, dan ia menjawab `/api/v1/health` dalam kondisi apa pun.

**JANGAN arahkan Health Check Path Coolify ke endpoint readiness.** Konfigurasi itu tidak ada di repo ini, jadi tidak ada yang bisa menegakkan pilihan tersebut dari sini — justru karena itu ia ditulis: ia menggerakkan restart, dan readiness adalah urusan jalur yang memanggil manusia.

## Backup — wajib, dan wajib SEBELUM migrasi

`deploy/backup/backup-postgres.sh` dan `deploy/backup/restore-postgres.sh` **ada di repo ini** (Bash murni, membungkus `pg_dump`/`pg_restore`; header komentar masing-masing skrip memuat perintah lengkapnya). Keduanya berlaku sama persis di Coolify — untuk jadwal berkala, lewat scheduled task Coolify (bila tersedia) atau cron di VPS.

**Sebelum setiap `bun run db:migrate` terhadap deployment hidup, ambil DAN verifikasi backup.** Ini bukan saran. Repo ini men-deploy ke satu environment ([ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)): tidak ada environment pendahulu yang menerima `sql/NNN` lebih dulu, sementara migrasi di sini forward-only (tidak ada `down`). ADR-0083 §Konsekuensi mencatat **backup yang sudah diverifikasi bisa di-restore** sebagai yang menggantikan latihan pra-produksi yang hilang itu — mitigasi, bukan pengganti setara, jadi jangan melewatinya.

Database PostgreSQL Coolify tidak mem-publish port, jadi kedua skrip dijalankan sebagai **container one-shot** yang berbagi network namespace container DB (DSN-nya karena itu `127.0.0.1`), memakai image PostgreSQL yang **versinya setara server** — `pg_dump` yang lebih lama menolak server yang lebih baru:

```bash
# 1. ambil backup (format custom + sidecar .sha256, diverifikasi saat itu juga)
docker run --rm --network container:<container-db> \
  -v /var/backups/awcms:/backup \
  -v /opt/awcms/deploy/backup:/scripts:ro \
  -e DATABASE_URL="postgres://<owner>:<pw>@127.0.0.1:5432/<db>" \
  -e BACKUP_DIR=/backup \
  postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc bash /scripts/backup-postgres.sh

# 2. buktikan dump itu benar-benar bisa di-restore — drill verify-only:
#    restore ke database sekali pakai, diperiksa, lalu di-DROP.
#    TANPA --target skrip ini tidak pernah menyentuh database live.
docker run --rm --network container:<container-db> \
  -v /var/backups/awcms:/backup \
  -v /opt/awcms/deploy/backup:/scripts:ro \
  -e DATABASE_URL="postgres://<owner>:<pw>@127.0.0.1:5432/<db>" \
  postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc bash /scripts/restore-postgres.sh /backup/awcms_<db>_<timestamp>.dump
```

Langkah 2 tidak opsional: `backup-postgres.sh` hanya membuktikan **berkasnya** terbaca, `restore-postgres.sh` yang membuktikan **isinya** kembali menjadi database — termasuk bahwa tabel ber-`FORCE ROW LEVEL SECURITY` selamat melewati round-trip. Isolasi tenant yang hilang saat restore adalah kegagalan senyap: semuanya tampak sehat, tak ada satu pun tenant yang terpisah. Role di `DATABASE_URL` adalah role **owner/privileged** yang sama dengan yang menjalankan migrasi (drill membuat dan men-drop database scratch-nya sendiri), bukan `awcms_app`. Catat nama berkas dump, `sha256`-nya, dan waktu drill di catatan deploy. Prosedur lengkap beserta konteks migrasinya: [`database-migrations.md`](database-migrations.md) §Langkah 0.

Pada topologi multi-app: setiap aplikasi/database punya jadwal backup dan `BACKUP_DIR` sendiri, sehingga restore satu aplikasi tidak pernah menyentuh dump aplikasi lain. Retensi (`BACKUP_RETENTION_DAYS`) boleh berbeda per aplikasi sesuai kebutuhan masing-masing (perhatikan kewajiban retensi legal untuk data finansial/pajak/payroll bila relevan). Lakukan restore drill berkala (`restore-postgres.sh` tanpa `--target` selalu restore ke database disposable, bukan menimpa database live) untuk setiap aplikasi/database yang dianggap penting.

Backup storage/R2 (bila dipakai) mengikuti scope R2 bucket/prefix per aplikasi yang sudah diatur lewat `R2_BUCKET` dan variabel R2 lain di environment variable masing-masing aplikasi — jangan berbagi bucket/prefix antar aplikasi tanpa pemisahan path yang jelas.

## Dispatcher terjadwal

`bun run email:dispatch` dan dispatcher sejenis (sync objects, posting transaksi/integrasi eksternal — lihat [`deployment-profiles.md`](deployment-profiles.md) §Dispatcher terjadwal untuk detail lengkap) adalah CLI, bukan endpoint.

**Bukan `docker exec` ke container app.** `Dockerfile.production` menghasilkan image **runtime saja**: stage `runtime` hanya menyalin `node_modules`, `dist/`, dan `package.json` — `scripts/` tidak ikut. Jadi `docker exec <container-app> bun run email:dispatch` gagal dengan `Module not found "scripts/email-dispatch.ts"`; ia tidak mengirim satu email pun sambil terlihat "terjadwal". Sejak Issue #1785 image ini juga **tidak punya shell sama sekali** (distroless, §Image runtime distroless di bawah), jadi tidak ada yang bisa di-`docker exec` bahkan untuk perintah sekali pakai. Ini bentuk image yang disengaja dan tidak perlu diubah — masalah dan pola yang sama persis dengan migrasi, lihat [`environments.md`](environments.md) §Menjalankan migrasi: container one-shot, bukan `docker exec`.

Jalankan sebagai **container one-shot** dari checkout repo pada **tag rilis yang sedang di-deploy**, berbagi network namespace container DB supaya DSN-nya `127.0.0.1`:

```bash
# Sekali per deploy: siapkan checkout pada tag rilis yang BENAR-BENAR berjalan
# (vX.Y.Z, bukan `main` — job harus cocok dengan skema yang di-deploy).
git clone --depth 1 --branch vX.Y.Z https://github.com/ahliweb/awcms.git /opt/awcms-jobs
cd /opt/awcms-jobs && bun install --frozen-lockfile --production

# Tiap tick (dari runner yang dijadwalkan):
docker run --rm --network container:<container-db> \
  -v /opt/awcms-jobs:/app -w /app \
  --env-file /opt/awcms-jobs/.env.jobs \
  oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 \
  bun run email:dispatch
```

`.env.jobs` memuat env yang sama dengan app untuk fitur bersangkutan — untuk email: `WORKER_DATABASE_URL` (dipakai lebih dulu oleh `getWorkerDatabaseClient`, jatuh ke `DATABASE_URL` bila kosong), `EMAIL_ENABLED`, `EMAIL_PROVIDER`, dan kredensial provider. Pakai role runtime app/worker; **jangan** user owner/migrasi. `bun install` dijalankan sekali saat deploy ke volume yang sama, bukan tiap tick.

Runner itulah yang dijadwalkan lewat **Scheduled Task** Coolify (bila plan/versi mendukung) atau cron di VPS host setiap 1-2 menit — pola yang sama persis dipakai worker purge cache tepi (`environments.md` §Cache tepi (ADR-0042)). Sama seperti backup, pada topologi multi-app setiap aplikasi punya checkout, `.env.jobs`, dan jadwal sendiri — tidak ada dispatcher bersama lintas aplikasi. Bila fitur terkait `false`, perintah ini no-op (exit 0) sehingga aman dijadwalkan meski belum diaktifkan.

Job lain (audit purge, sync objects, dsb.) dijadwalkan dengan pola container one-shot yang sama persis, hanya beda nama command — lihat [`deployment-profiles.md`](deployment-profiles.md) §Job registry untuk daftar lengkap job dan mana yang on-demand (bukan cron berulang).

### Rollout: job yang dijalankan lewat `ops/run-job.sh` kini memakai `WORKER_DATABASE_URL`

`ops/awcms-jobs.env-global` (bernama `ops/awcms-jobs.env-allowlist` sampai Issue #1120) digenerasi dari apa yang dibaca kode, dan sampai Issue #1119 ia diam-diam melewatkan `WORKER_DATABASE_URL` (hanya dibaca sebagai `process.env[name]`), ketiga variabel `PUSH_VAPID_*`, dan beberapa lainnya. Host yang mengisi `WORKER_DATABASE_URL` karena itu menjalankan setiap job `run-job.sh` di koneksi `DATABASE_URL` (`awcms_app`). Setelah allowlist hasil regenerasi dideploy, job-job itu berjalan sebagai role least-privilege **`awcms_worker`**. Itu perilaku yang dimaksud dan terdokumentasi, tetapi di host produksi ini adalah pergantian role:

1. **Verifikasi grant sebelum mendeploy ulang allowlist.** Untuk tabel tiap job jalankan `has_table_privilege('awcms_worker', '<tabel>', 'SELECT,INSERT,UPDATE,DELETE')` (dengan privilege yang dibutuhkan job itu), atau jalankan satu tick manual per job dengan DSN worker (`--dry-run` bila job punya).
2. **Pantau tick pertama** di `$AWCMS_JOB_LOG`, terutama `push:dispatch`, `booking:holds:expire` dan `booking:reminders:dispatch`, `tenant-domain:dns:sync`, serta `idn-regions:*` bila dijadwalkan. Grant yang kurang tampak sebagai `permission denied for table …`, dan job masih bisa keluar dengan kode 0.
3. **Jangan rollback dengan mengosongkan `WORKER_DATABASE_URL` atau mengarahkannya ke `DATABASE_URL`.** Itu menghilangkan isolasinya lagi; perbaiki grant-nya (migrasi untuk role di `sql/`).

Host yang meneruskan seluruh berkas env (compose `env_file:`) tidak pernah terdampak.

### Menyalakan intake komisi (ADR-0147, Issue #1189)

Setelah `bun run db:migrate` (`sql/316`, `sql/317`) dan mengganti `ops/run-job.sh` serta `ops/awcms-jobs.crontab` dengan salinan rilis ini, tersisa empat langkah, berurutan:

1. **Backfill permission untuk tenant yang sudah ada.** `hr_commission.intake.read` dan `hr_commission.intake.configure` hanya sampai ke tenant yang dibuat setelah migrasi; jalankan `bun run identity-access:permissions:backfill` (dry-run secara bawaan, `--tenant <kode>`) lalu berikan ke role yang semestinya. Tidak ada yang memberikan keduanya secara bawaan.
2. **Nyalakan intake per tenant** dengan `PUT /api/v1/hr-commission/intake/settings` (`hr_commission.intake.configure`), menyebut aktor sistem intake (`intakeActorTenantUserId`, pengguna tenant aktif: setiap akrual dan baris audit yang diposting membawanya, bukan klaim consumer event). Sebelum itu ia mati dan poster tidak mengklaim apa pun.
3. **Ketahui jendela void.** Void hanya diposting untuk akrual yang dibuat intake ini, dan baris pembuktinya disimpan 90 hari (baris posted lain 30). Void yang tiba lebih lambat ditolak sebagai `no_intake_origin`, tampil di `GET /api/v1/hr-commission/intake/exceptions`, dan perlu manusia; penanda "dibuat lewat intake" di sisi buku besar adalah tindak lanjut bila jendela lebih panjang diperlukan. Bila aktor sistem intake dinonaktifkan, poster tidak mengklaim apa pun dan settings melaporkan `actor_inactive`.
4. **Pantau tick pertama** `hr-commission:intents:post` di `$AWCMS_JOB_LOG`; ia berjalan sebagai `awcms_app`, jadi container job memerlukan `DATABASE_URL`, yang diatur `run-job.sh`.

### Deploy KEDUA berkas env hasil generate di samping `run-job.sh` (Issue #1120)

`ops/run-job.sh` memilih environment sebuah job dari **dua** berkas hasil generate, dan menolak menjalankan job apa pun kecuali keduanya dapat dibaca dan konsisten:

| Berkas                      | Isi                                                                                           | Sampai ke                                      |
| --------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `ops/awcms-jobs.env-global` | semua variabel yang dibaca kode, tanpa yang khusus tooling, khusus web, dan terbatas per job  | **setiap** container job                       |
| `ops/awcms-jobs.env-scoped` | baris `<target-job> <VAR>`: secret yang hanya dibaca job tersebut (`JOB_SCOPED` di generator) | job yang target `bun run`-nya cocok **persis** |

Salin keduanya di samping `run-job.sh` pada host (atau arahkan `AWCMS_JOBS_ENV_GLOBAL` dan `AWCMS_JOBS_ENV_SCOPED` ke berkas tersebut). Sejak Issue #1131 (L5) image jobs membawa kedua berkas yang sama beserta `run-job.sh`, dan runner menolak berjalan bila salinan host berbeda dari milik image; lihat bagian berikutnya.

**Apa yang dibatasi per job, apa yang khusus web, dan apa yang tetap global.** `JOB_SCOPED` memuat secret yang dibaca beberapa job saja: kunci push dan kredensial FCM (`push:dispatch`, `push:auth-secret:*`), ring Telegram dan token bot (`telegram:dispatch`, `telegram:chat:rekey`), kedua ring titik kontak crm_leads dan login milik job rekey-nya (hanya `crm-leads:contacts:rekey`, Issue #1683), token WhatsApp dan ring hash penerima (`whatsapp:dispatch`, `booking:reminders:dispatch`), token DNS Cloudflare (`tenant-domain:dns:sync`), token Mailketing (`email:*`), connection string Redis (`redis:health`), token purge edge-cache (hanya `edge-cache:purge`), token GitHub OMES, login role-app langsung `APP_DIRECT_DATABASE_URL` (hanya `hr-commission:intents:post`, `omnichannel-inbox:sla` dan `channel-accounts:oauth-state:sweep`, untuk deployment dengan `DATABASE_PGBOUNCER=true`; Issue #2102), dan dua pasang kredensial R2 (pasangan news-media diberikan ke `blog:publish:scheduled` dan `news-media:reconcile`; pasangan `sync-storage` diberikan ke `sync:objects:dispatch`, dan juga ke `blog:publish:scheduled` karena pemeriksaan kesiapan managed-media membandingkan kedua pasangan; pasangan media privat, `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` dan `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY` (ADR-0186), hanya diberikan kepada `news-media:reconcile` (ia merekonsiliasi bucket privat; tidak ada container job lain yang menerimanya), sedangkan NAMA bucket privat, `NEWS_MEDIA_R2_PRIVATE_BUCKET`, adalah konfigurasi biasa yang boleh dibaca job). Secret yang tidak dibaca job mana pun (kunci enkripsi MFA, SSO, parameter URL dan pelanggan komentar, ring hash langganan balasan komentar (`COMMENTS_EMAIL_HASH_KEYS`, ADR-0179), secret timing komentar, secret HMAC sync, secret Turnstile, dan salt hash visitor-analytics) bersifat khusus web dan tidak sampai ke container job mana pun. Sebuah job menerima secret hanya bila import graph-nya mencapai berkas yang membacanya, sehingga modul konfigurasi yang mencampur pengaturan dengan secret dipecah: `blog:ads:ingest` dan `blog:legacy:import` tidak menerima kredensial R2, `blog:publish:scheduled` tidak menerima token purge, dan `analytics:purge` tidak menerima salt, karena masing-masing hanya mengimpor bagian tanpa secret (`media-r2-public-config.ts`, `media-reference-safety.ts`, `edge-cache/mode.ts`, `visitor-analytics-settings.ts`). Yang tetap di daftar global adalah konfigurasi biasa ditambah tiga secret (Issue #1132 memutuskan dua baris terakhir): `WORKER_DATABASE_URL`, yang dibutuhkan setiap job yang membuka database; `DATABASE_URL`, yang ditahan `ops/run-job.sh` saat dijalankan dari setiap job yang tidak pernah membuka koneksi `awcms_app` selama container aplikasi memiliki `WORKER_DATABASE_URL` yang tidak kosong (client worker hanya jatuh ke `DATABASE_URL` bila itu kosong, sehingga host tanpa role worker tidak berubah, dan skrip sekali-jalan yang sengaja berjalan sebagai `awcms_app`, seperti `telegram:chat:rekey`, `blog:legacy:import`, dan backfill, tetap menerimanya; tepat satu job terjadwal yang menerimanya, `hr-commission:intents:post` (ADR-0147, Issue #1189), yang memostingkan antrean intake komisi ke buku besar akrual sehingga harus berjalan sebagai satu-satunya role yang diizinkan batas payroll, sedangkan consumer event yang mengisi antrean itu tetap worker dengan `INSERT` saja, dan `appConnectionTargets()` menurunkan daftarnya dari import closure tiap target ke blok yang dihasilkan di `run-job.sh`); dan `IDEMPOTENCY_HMAC_SECRET`, yang tetap global **berdasarkan keputusan tercatat**: satu-satunya kode yang meng-hash request dan terjangkau dari job terjadwal adalah adapter `BookingPort` milik booking, yang diimpor registry modul dan memang dimaksudkan dipanggil job konsumen (misalnya consumer domain-event yang melakukan booking), sehingga penelusuran tingkat-berkas tidak bisa memisahkan pemanggil dari sekadar pemuat. Kunci yang hilang bersifat nyaring, bukan senyap (produksi melempar `IdempotencyConfigurationError`). Risiko sisa: container job yang diretas dan memegang kunci serta `SELECT` milik `awcms_worker` atas `awcms_idempotency_keys` dapat menguji tebakan isi request berentropi rendah secara offline. Menyempitkannya memerlukan adapter yang dimuat secara lazy; setelah itu batasi kunci ke `domain-events:dispatch`. Mengganti `run-job.sh` diperlukan agar penahanan `DATABASE_URL` berlaku, dan pemeriksaan drift image di bawah memastikan salinan host sama dengan image. Beberapa nama yang hanya tampak seperti secret (URL publik, TTL, kunci publik) juga tetap, masing-masing dengan alasan tertulis di `GLOBAL_SECRETS`. `bun run jobs:env-allowlist:check` gagal bila nama lain yang cocok dengan pola mirip-secret (`SECRET`, `TOKEN`, `_KEY(S)`, `PASSWORD`, `CREDENTIAL`, `PRIVATE`, `SALT`, `_URL`, `_DSN`, `ACCESS_KEY`, `PEPPER`, `HMAC`, `_AUTH`) tertinggal di daftar global tanpa alasan seperti itu.

**Urutan deploy: ganti ketiga berkas sekaligus.** Berkas global yang baru sengaja TIDAK bernama `awcms-jobs.env-allowlist`, agar kedua generasi runner tidak tertukar:

1. Salin `awcms-jobs.env-global` dan `awcms-jobs.env-scoped` ke host, **di samping** `run-job.sh` yang ada dan `awcms-jobs.env-allowlist` lama. Belum ada yang berubah.
2. Ganti `run-job.sh` dengan yang baru. Mulai tick berikutnya runner membaca kedua berkas baru.
3. Hapus `awcms-jobs.env-allowlist` lama setelah tick-tick pertama terlihat benar (lihat log). Berkas itu tidak dibaca lagi.

Kedua berkas hasil generate memuat baris `# awcms-jobs-env-fingerprint:` yang sama, yaitu digest nama dan grant dalam pasangan itu. Runner membandingkan keduanya dan menolak bila berbeda atau bila salah satunya tidak ada, sehingga pasangan dari rilis yang berbeda tidak dapat berjalan. Mode gagal, semuanya tertutup bukan terbuka:

- **Runner baru, salah satu berkas baru hilang:** runner menolak dengan `global env file not readable` atau `job-scoped env file not readable`.
- **Runner baru, berkas global basi yang masih memuat secret terbatas** (berkas scoped baru bersama daftar lengkap lama): runner menolak dengan `<VAR> is in BOTH the global file and the scoped file`. Sebelum pemeriksaan ini kombinasi tersebut menyerahkan semua secret ke `email:dispatch`.
- **Runner lama, berkas baru:** runner lama hanya membaca `awcms-jobs.env-allowlist`, sehingga ia tetap berjalan dengan daftar lengkap lamanya dan **mengabaikan berkas baru**. Ini aman tetapi berarti penyempitan belum terjadi: secret push dan Telegram masih sampai ke setiap job sampai `run-job.sh` sendiri diganti (langkah 2).
- **Runner baru, berkas dari rilis berbeda** (misalnya berkas scoped rilis sebelumnya bersama berkas global rilis ini): runner menolak dengan `fingerprint mismatch`, menyebut kedua berkas dan digest masing-masing (`none` bila berkas itu mendahului fingerprint). Sebelum pemeriksaan ini pasangan tersebut berjalan dengan exit 0 dan membuat `whatsapp:dispatch`, `email:dispatch`, dan lainnya berjalan tanpa secret provider.
- **Berkas CRLF atau terpotong:** carriage return di salah satu berkas, baris yang bukan tepat dua kolom, atau berkas scoped tanpa satu pun grant juga menolak menjalankan job, begitu pula berkas global yang tidak memuat satu variabel pun.

Generate ulang dengan `bun run jobs:env-allowlist:generate`; `bun run jobs:env-allowlist:check` (bagian dari `bun run check`) gagal bila salah satu berkas basi. `tests/jobs-env-scoped-reach.test.ts` menelusuri import tiap package script dan gagal bila job yang menjangkau pembaca sebuah secret terbatas tidak diberi secret itu (job akan diam-diam memakai default kode), bila job yang diberi tidak dapat menjangkau pembacanya (grant basi), atau bila secret khusus web dapat dijangkau dari sebuah job. Jalankan CLI operator yang butuh secret terbatas (misalnya `push:auth-secret:rekey`) lewat `run-job.sh` seperti biasa; perintah yang butuh variabel khusus web (`config:validate`, `security:readiness`, `telegram:webhook:register`) dijalankan dengan environment lengkap deployment.

**Catatan pembaruan: role `awcms_channel_reply` (`sql/1005`, Issue #2333).** Migrasi membuatnya tanpa LOGIN dan tidak ada job yang memakainya, jadi aplikasi tidak perlu dikonfigurasi. `security:readiness` menguji role ini. Pemeriksaan produksi tetap memakai `DATABASE_URL` aplikasi dan mengisi `SECURITY_READINESS_PROBE_DATABASE_URL` dengan login superuser ke basis data yang sama, hanya untuk perintah itu (lihat [`production-readiness.id.md`](production-readiness.id.md) §Login probe); setelah itu tidak ada lagi yang perlu dilakukan. Di luar produksi, pemeriksaan tanpa variabel itu melewati pengujian ini dengan peringatan. Bila ingin menjalankannya di sana, daftarkan dulu login itu di `SECURITY_READINESS_DEDICATED_ROLE_MEMBERS`, lalu `GRANT awcms_channel_reply TO <login probe>`; login itu juga harus bisa menulis baris uji, yang dibatalkan lagi sesudahnya.

**Ring kunci rekening pembayaran (ADR-0137, Issue #959).** `HR_PAYOUT_ENCRYPTION_KEYS` dan `HR_PAYOUT_HASH_KEYS` hanya dibutuhkan di tempat payroll dinyalakan (adendum DPIA sudah dicatat, #1449). Formatnya `keyId:base64`, 32 byte acak per kunci (lihat `.env.example`), tidak berbagi kunci dengan rahasia lain, dan hanya untuk aplikasi web. Cadangkan terpisah dari database: tanpa kunci enkripsi, setiap rekening harus dimasukkan ulang. Jangan pernah memakai ulang id kunci untuk kunci lain. Rotasi, dan yang harus dilakukan untuk tenant yang ditangguhkan: [`hr-payroll.id.md`](hr-payroll.id.md) bagian 7.1.

**Catatan upgrade: bukti lokasi (`sql/1160` sampai `sql/1162`, Issue #2402).** Jalankan `bun run db:migrate` sebelum kode baru dimulai. Bila kodenya dimulai lebih dulu, tenant yang saklarnya tersimpan menyala merekam putusan lagi, dan persetujuan permintaan penghapusan atas orang yang punya putusan gagal sampai migrasinya berjalan. `sql/1161` mematikan setiap saklar tersimpan. Segera jalankan kueri di [`hr-payroll.id.md`](hr-payroll.id.md) bagian 4.3 dan simpan hasilnya: kueri itu mendaftar tenant yang dimatikan, dan sebuah tenant hilang dari hasil begitu ada yang mengubah setelannya. `sql/1162` memindai `awcms_idempotency_keys` sekali di bawah kunci, jadi setiap penulisan ber-`Idempotency-Key` menunggu: pada instalasi yang sangat besar, jalankan migrasi di saat sepi (sama seperti `sql/1170`).

**Catatan pembaruan: rahasia webhook (`sql/1085`, `sql/1086`, Issue #2352).** Jalankan migrasi sebelum kode baru mulai: webhook masuk ditolak sampai `sql/1085` diterapkan. Ganti `ops/run-job.sh` di host dari rilis yang sama, karena job rotasi kunci membutuhkan login sendiri (lihat di bawah).

**Catatan pembaruan: role web berhenti membaca ciphertext kanal (`sql/1340`, Issue #2352).** Jalankan 12.1.0 lebih dulu: versi itu memuat `sql/1085`, `sql/1086`, dan kode yang memakainya, sehingga tetap bekerja selama migrasi ini diterapkan. Versi yang lebih lama dari 12.1.0 yang masih berjalan sesudah migrasi menolak webhook bertanda tangan sampai aplikasi web baru mulai. Dengan `CHANNEL_ACCOUNTS_ENABLED=true`, setel `WORKER_DATABASE_URL` ke login `awcms_worker` sebelum migrasi: `email:dispatch`, `whatsapp:dispatch`, dan `whatsapp:media:fetch` tanpa variabel itu kembali ke `DATABASE_URL`, dan `awcms_app` tidak bisa lagi membuka kredensial kanal tenant. Pada fallback itu:

- `email:dispatch` tidak mengirim apa pun dari pengirim milik tenant: setiap pesan semacam itu ditahan (`SECRET_STORE_UNAVAILABLE`, event log `email.dispatch.sender_credential_refused`), digagalkan permanen begitu umurnya lebih dari satu jam, dan job tetap keluar dengan kode 0. Pesan dari pengirim deployment tidak terpengaruh.
- `whatsapp:dispatch` dan `whatsapp:media:fetch` menahan pesan dan berkas tenant; tidak ada yang dikirim atau diambil, dan batas biasa lamanya sebuah item ditahan tetap berlaku.
- Job yang punya role basis data sendiri, misalnya `telegram-engagement:dispatch`, tidak pernah memakai fallback itu dan tidak terpengaruh.

Kembali ke 12.1.0 tidak perlu perubahan basis data, tetapi `security:readiness` versi itu lalu gagal pada pemeriksaan hibah role runtime, dengan laporan bahwa `awcms_app` tidak punya `SELECT` pada `awcms_channel_secrets`. Temuan itu memang diharapkan: aplikasi 12.1.0 bekerja dengan hibah kolom. Kembali lebih jauh memerlukan migrasi maju yang memberi lagi `SELECT` tingkat tabel.

**Catatan pembaruan: akhir layanan tenant (`sql/1171`, `sql/1172`, Issue #1698).** Jalankan migrasi sebelum kode baru mulai. Bila kodenya mulai lebih dulu, suspend dan restore tenant gagal sampai migrasi dijalankan. Siapa yang memegang izin barunya ada di [runbook akhir layanan](tenant-end-of-service-runbook.id.md).

**Perintah khusus operator ditolak oleh `run-job.sh` (Issue #1131).** `bench:booking`, `config:validate`, `security:readiness`, `subject-data:coverage:check`, dan `telegram:webhook:register` (`OPERATOR_ONLY_TARGETS` di generator) membutuhkan variabel yang tidak pernah disalin runner, atau merupakan gerbang CI. Di dalam container job, `security:readiness` tidak dapat me-resolve platform tenant dan mencetak laporan yang tampak sungguhan, sehingga `ops/run-job.sh <target>` kini keluar dengan kode 1 untuk perintah-perintah itu sebelum memanggil docker, dengan menyebut alasannya. Daftarnya adalah blok hasil generate di dalam `run-job.sh` di antara penanda `# BEGIN GENERATED` dan `# END GENERATED` (generate ulang dengan `bun run jobs:env-allowlist:generate`; `bun run jobs:env-allowlist:check` gagal bila blok itu basi), jadi ganti `run-job.sh` dari rilis yang sama dengan berkas env. Runner juga menolak target yang bukan nama package script biasa (path seperti `./scripts/security-readiness.ts`, opsi, atau apa pun yang berisi spasi atau `;`), karena `bun run <path>` akan menjalankan berkas dan melewati penolakan berdasarkan nama. Jalankan perintah-perintah ini dengan environment lengkap deployment, seperti sebelumnya.

### Berkas rahasia khusus job untuk `social-publishing:token-exchange` (ADR-0174 slice S2)

Aplikasi web menolak start bila `SOCIAL_META_APP_SECRET` (atau `_NEXT`) atau `SOCIAL_TOKEN_DATABASE_URL` ada di lingkungannya, sedangkan runner menyalin rahasia job dari container web, sehingga ketiganya tidak pernah sampai ke job lewat jalur itu. Untuk satu job dedicated-role ini, runner membaca berkas di host:

`${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/social-publishing:token-exchange.env`, baris `NAMA=nilai`, pemilik = user yang menjalankan `run-job.sh`, **mode 0600 atau lebih ketat**:

```
SOCIAL_TOKEN_DATABASE_URL=postgres://awcms_social_token:<rahasia>@<host>:5432/awcms   # wajib
SOCIAL_META_APP_SECRET=<app secret Meta>                                              # opsional
SOCIAL_META_APP_SECRET_NEXT=<nilai rotasi>                                            # opsional
SOCIAL_META_APP_SECRET_INSTAGRAM=<secret App Instagram>                               # opsional (Issue #1147; job refresh tidak memerlukannya)
```

Runner **menolak** (exit non-nol, menyebut berkas atau nama variabel, tidak pernah nilainya) bila berkas hilang atau symlink, modenya membuka akses grup/other (atau ada bit execute), pemiliknya bukan user runner, ada baris cacat atau ber-CR, muncul variabel di luar ketiga di atas (`DATABASE_URL`, `WORKER_DATABASE_URL`, `SETUP_DATABASE_URL` mendapat pesan sendiri), ada variabel berulang, atau `SOCIAL_TOKEN_DATABASE_URL` hilang atau kosong. Nilai ditambahkan ke berkas env sementara 0600 milik runner dan diteruskan ke container job lewat `--env-file`; tidak pernah di-echo, dicatat, atau ditaruh di baris perintah. Job lain tidak membaca direktori itu. Daftarnya ada di `JOB_SECRET_FILE` dalam `scripts/jobs-env-allowlist.ts` (hanya job dedicated-role yang boleh terdaftar); `tests/jobs-runner-secret-file.test.ts` menjalankan runner asli terhadap `docker` palsu. Pasang: `install -d -m 0700 /etc/awcms/job-secrets` dan buat berkas dengan `umask 077`.

**`social-publishing:token-refresh` (ADR-0174 slice S3) punya berkasnya SENDIRI**, `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/social-publishing:token-refresh.env`, dengan aturan yang sama (mode 0600 atau lebih ketat, pemilik runner, bukan symlink, tanpa pengulangan, tanpa login bersama) dan tepat satu variabel:

```
SOCIAL_TOKEN_DATABASE_URL=postgres://awcms_social_token:<rahasia>@<host>:5432/awcms   # wajib; login yang sama dengan pertukaran
```

Belum ada secret klien penyedia yang terdaftar: belum ada konektor yang mendaftarkan refresher, dan secret yang kelak dibutuhkan sebuah konektor ditambahkan ke entri `JOB_SECRET_FILE` ini dalam perubahan konektor itu, sehingga job refresh tidak memegang yang tidak ia pakai. Kedua job sengaja berkas terpisah: bocornya satu berkas bukan bocornya secret opsional job lain. Sampai konektor mendaftarkan refresher, job ini no-op, tetapi runner tetap menolaknya tanpa berkas itu, seperti job terdaftar mana pun.

**`channel-accounts:secrets:rekey` (Issue #2352) juga punya berkas sendiri**, `${AWCMS_JOB_SECRET_DIR:-/etc/awcms/job-secrets}/channel-accounts:secrets:rekey.env`, dengan aturan yang sama dan tepat satu variabel:

```
CHANNEL_SECRETS_REKEY_DATABASE_URL=postgres://awcms_channel_secret_rekey:<rahasia>@<host>:5432/awcms   # wajib
```

Operator membutuhkannya hanya untuk rotasi kunci: beri role itu `LOGIN` dan kata sandi (`ALTER ROLE awcms_channel_secret_rekey LOGIN PASSWORD '...'`), tulis berkasnya, jalankan job sampai keluar dengan 0, lalu kembalikan role ke `NOLOGIN PASSWORD NULL` dan hapus berkasnya. Key ring tetap datang dari container web.

### Batas waktu keras, jejak dilewati, dan umur sukses terakhir job terjadwal (Issue #2002)

Setiap baris crontab membungkus `run-job.sh` dengan `flock -n`. Sebelum perubahan
ini, job yang menggantung memegang kuncinya selamanya, setiap tick berikutnya
dilewati, dan tidak ada yang memberi tahu.

- **Batas waktu.** `run-job.sh` menjalankan kontainer job di bawah
  `timeout --signal=TERM --kill-after=30s` dan memberinya nama
  (`awcms-job-<job>-<epoch>-<pid>`). Batas bawaannya **dua kali interval cron
  terpendek job, tidak pernah di bawah 300 detik**: baris crontab hasil generator
  meneruskan interval itu sebagai `AWCMS_JOB_INTERVAL_SECONDS` (interval ada di
  `schedule` deskriptor, yang tidak terlihat oleh `run-job.sh`). Setel
  `AWCMS_JOB_MAX_SECONDS` untuk menetapkan batas secara langsung,
  `AWCMS_JOB_MIN_MAX_SECONDS` untuk menggeser lantai 300 dtk, atau
  `AWCMS_JOB_DEFAULT_MAX_SECONDS` (bawaan 21600) untuk eksekusi manual yang tidak
  punya interval. Saat batas terlewati runner keluar dengan `124` (atau `137`
  setelah KILL), mencatat `TIMEOUT: ...` dan menjalankan `docker rm -f` pada nama
  kontainernya SENDIRI, karena `timeout` hanya mematikan klien docker. Job yang
  menggantung kini berakhir, `flock`-nya dilepas, dan tick berikutnya berjalan.
- **Jejak dilewati.** Baris memakai `flock -n -E 111`. `flock -n` saja keluar
  dengan 1 baik saat kunci dipegang maupun saat job sendiri keluar dengan 1,
  sehingga kegagalan akan keliru dicatat sebagai dilewati; `111` hanya
  dikembalikan untuk kunci yang dipegang. `||` di ujung baris menambahkan
  `<stempel waktu> run-job: SKIPPED <job>: the previous run still holds the lock`
  ke log job itu sendiri. Status non-nol lain mempertahankan kodenya.
- **Sukses terakhir.** Setelah eksekusi yang keluar dengan 0, `run-job.sh` menulis
  `$AWCMS_JOB_STATE/<job>.last-success` (`<epoch> <interval>`, direktori bawaan
  `state/` di samping skrip; crontab menyetel `/opt/awcms-jobs/state`).
  Eksekusi yang gagal atau melewati batas tidak menyentuhnya. Direktori ini ada
  di host, bukan di bawah mount `$AWCMS_JOBS_DATA_DIR`. `ops/synthetic-check.sh`
  membacanya (`AWCMS_JOB_STATE` yang sama) dan menggagalkan job yang sukses
  terakhirnya lebih tua dari tiga intervalnya sendiri; job yang dijalankan manual
  (interval `0`) hanya melaporkan umur dan tidak pernah memicu alarm. Job yang
  belum pernah sukses tidak punya stempel dan tidak terlihat oleh probe ini.

**Tindakan operator.** Pasang crontab hasil regenerasi serta `run-job.sh` dan
`synthetic-check.sh` yang baru bersamaan (runner menolak bila berbeda dari image
jobs). `timeout` dan `flock` berasal dari util-linux/coreutils dan sudah ada. Job
yang memang berjalan lebih lama dari batasnya memerlukan `AWCMS_JOB_MAX_SECONDS`
pada baris crontab-nya sendiri.

### Container job yang dikeraskan (Issue #1997)

Container job dulu berjalan dengan kapabilitas bawaan Docker, root filesystem
yang dapat ditulis, dan tanpa batas memori, CPU, atau proses, padahal memegang
kredensial database dan worker. `ops/run-job.sh` kini menjalankannya dengan:

```text
--read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m
--cap-drop ALL --security-opt no-new-privileges --pids-limit 256
--memory ${JOB_MEMORY:-512m} --cpus ${JOB_CPUS:-1} --user ${JOB_USER:-1000:1000}
-e HOME=/tmp -e TMPDIR=/tmp -e BUN_INSTALL_CACHE_DIR=/tmp/.bun-cache
-e BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
```

Probe checksum image dari Issue #1131 (`--network none --entrypoint sha256sum`)
membawa flag yang sama (`--pids-limit 64 --memory 64m`). `docker run` yang tidak
dikeraskan menggagalkan tes kecuali ia pengecualian tertulis
(`tests/jobs-runner-container-hardening.test.ts`; satu-satunya pengecualian
adalah tiga baris lama di `deploy/cron/awcms.crontab`, manifest yang diterapkan
operator dengan tangan dan tidak dipasang oleh `run-job.sh`; barisnya berjalan
sebagai root container pada bind mount milik user lain, sehingga `--cap-drop ALL`
akan merusak penulisannya kecuali operator juga memilih `--user`).

**Path yang dapat ditulis.** Dengan root read-only, job hanya dapat menulis ke
`/tmp` (tmpfs) dan ke volume data yang di-mount (`$AWCMS_JOBS_DATA_DIR` di
`/home/bun/app/var`). Inventaris penulisan filesystem yang dapat dijangkau dari
46 target job di `ops/awcms-jobs.crontab` (impor transitif setiap
`scripts/*.ts` yang dijalankan; dicari `Bun.write`, `writeFile`, `mkdir`,
`createWriteStream`, `rename`, `mkdtemp`, `tmpdir`):

| Penulis                                                          | Target                                                                    | Berada di                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------ |
| `data-lifecycle:archive-purge` (`local-archive-adapter.ts`)      | `DATA_LIFECYCLE_ARCHIVE_ROOT_PATH`, bawaan `./var/data-lifecycle-archive` | volume                   |
| `reporting:exports:dispatch` (`local-export-adapter.ts`)         | `REPORTING_EXPORT_ROOT_PATH`, bawaan `./var/reporting-exports`            | volume                   |
| job mana pun dengan `--json-output=<path>` (`writeJobTelemetry`) | path yang diberikan; tidak ada baris crontab yang memberikannya           | hanya `/tmp` atau volume |
| runtime Bun (cache transpiler, cache install, berkas sementara)  | dialihkan oleh flag `-e` di atas                                          | `/tmp`                   |

Tidak ada job lain yang menulis ke filesystem (job object-sync, news-media, dan
OMES hanya membaca). `*_ROOT_PATH` di luar `var/` sudah dicatat sebagai
peringatan oleh runner; dengan root read-only ia kini juga gagal pada penulisan
pertama, sehingga peringatan itu menjadi sinyal dini.
`data-lifecycle:archive-purge` ditolak (exit 1) bila
`DATA_LIFECYCLE_ARCHIVE_ROOT_PATH` menunjuk ke luar `var/` atau memuat `..`,
karena ia menghapus baris yang sudah diarsipkannya (Issue #1397). `/tmp` adalah
tmpfs 64 MB dan dihitung terhadap batas memori.

**Batas memori dan CPU.** Bawaan 512 MB dan 1 CPU untuk setiap job, diatur di
host (environment cron): `JOB_MEMORY` dan `JOB_CPUS` untuk semua job, serta
`JOB_MEMORY_<JOB>` / `JOB_CPUS_<JOB>` untuk satu job, dengan `<JOB>` adalah
target dalam huruf besar dan setiap karakter di luar `A-Z0-9` diganti `_`
(`JOB_MEMORY_REPORTING_EXPORTS_DISPATCH=2g` untuk
`reporting:exports:dispatch`). Memori berbentuk `<angka>[b|k|m|g]`, CPU berupa
bilangan positif. Nilai yang salah bentuk, batas nol (Docker membaca `0`, `00`, `0.0` sebagai tanpa batas), atau `JOB_USER` yang root dalam ejaan apa pun (`0`, `00`, `000:0`, `root`; user atau grup),
**menolak run (exit 1)** alih-alih jatuh ke nilai bawaan. Job yang dimatikan
karena melebihi memori keluar dengan `137` jauh sebelum batas waktunya; runner
lalu mencatat `KILLED: ... likely out of memory` dengan nama variabel yang perlu
dinaikkan, bukan `TIMEOUT` yang menyesatkan.

**User job dan direktori data.** Container berjalan sebagai `JOB_USER` (bawaan
`1000:1000`, user `bun` pada image). Direktori data yang dibuat rilis
sebelumnya dimiliki root, sehingga job artefak tidak bisa lagi menulis. Runner
memeriksa direktori itu sebelum mulai (hanya bentuk numerik `uid:gid`): dua job
yang menulis di sana **ditolak** beserta perintah `chown` yang tepat; job lain
hanya mencatat peringatan dan tetap berjalan.

**Tindakan operator, sekali per host, sebelum memasang `run-job.sh` baru:**

```bash
chown -R 1000:1000 "${AWCMS_JOBS_DATA_DIR:-/var/lib/awcms-jobs}"   # atau set JOB_USER ke pemilik direktori
```

Lalu pasang `run-job.sh` (runner menolak bila berbeda dari image jobs), amati
satu tick setiap job, dan naikkan `JOB_MEMORY_<JOB>` untuk job yang mencatat
`KILLED`. Rollback: pasang `run-job.sh` sebelumnya bersama image-nya.

**Stage jobs distroless: dievaluasi, belum dikerjakan.** Memindahkan stage
`jobs` ke `oven/bun:<pin>-distroless` (seperti image aplikasi pada Issue #1785)
akan menghilangkan userland Debian dari container yang memegang kredensial,
tetapi tiga hal di runner bergantung pada shell dan `coreutils` yang tidak ada
di image distroless, sehingga ia bukan pengganti langsung:

1. `bun run <target>` menjalankan script `package.json` lewat `/bin/sh` di POSIX;
   tanpa shell ia gagal. Runner harus memetakan tiap target ke berkasnya dan
   menjalankan `bun scripts/<berkas>.ts` (sumber kebenaran kedua di samping
   `package.json`, yang harus dijaga `modules:jobs:check`).
2. Pemeriksaan drift Issue #1131 memakai `--entrypoint sha256sum`; ia butuh
   one-liner `bun` sebagai gantinya.
3. Stage itu perlu `scripts/`, `src/`, dan `node_modules` yang disalin dari stage
   build tanpa `RUN`, seperti `runtime`, dan tidak punya `apt`/`curl`/`sh` untuk
   men-debug job yang gagal.

Manfaat dibanding perubahan ini: kapabilitas, filesystem, sumber daya, dan user
sudah dibatasi flag di atas, jadi sisa keuntungannya adalah paket OS yang lebih
sedikit (kelas temuan yang sama dengan yang diukur Issue #1785 pada image
aplikasi, tidak diukur ulang untuk `jobs`). Rekomendasi: kerjakan sebagai
perubahan tersendiri, setelah perubahan ini berjalan di produksi, dengan tiga
butir di atas sebagai kriteria penerimaan dan gladi seperti di §Image runtime
distroless. Tidak ada yang dibangun atau diukur untuk evaluasi ini.

### Image jobs membawa runner dan kedua berkas env; runner menolak bila berbeda (Issue #1131, L5)

`ops/run-job.sh`, `ops/awcms-jobs.env-global` dan `ops/awcms-jobs.env-scoped` disalin ke host secara manual, sedangkan image jobs (`ghcr.io/ahliweb/awcms-jobs`, `:latest` kecuali di-pin) datang menurut jadwalnya sendiri. Image yang lebih baru dapat membaca secret terbatas pada sebuah job yang tidak diberikan oleh `awcms-jobs.env-scoped` host yang lebih lama; job lalu berjalan tanpa secret itu dan resolver push serta Telegram menjawab provider "misconfigured" yang tidak dapat di-retry. Maka:

- `Dockerfile.production` (stage `jobs`) menyalin tepat ketiga berkas itu ke `/home/bun/app/ops/`. Berkas env hanya memuat **nama** variabel dan grant `<job> <VAR>`, tidak pernah nilai (`tests/jobs-image-ops-files.test.ts` memeriksanya baris demi baris), sehingga tidak ada secret yang ikut masuk ke image.
- Sebelum container job mana pun dimulai, dan setelah pemeriksaan container app, `run-job.sh` menjalankan satu `docker run --rm --network none --entrypoint sha256sum <image> ...` dan membandingkan SHA-256 salinan **host**-nya sendiri (skrip itu sendiri, berkas global, dan berkas scoped, ke mana pun `AWCMS_JOBS_ENV_GLOBAL` / `AWCMS_JOBS_ENV_SCOPED` menunjuk) dengan milik image. Perbedaan apa pun, berkas host yang tidak terbaca, atau image yang tidak memuat berkas itu (dibangun sebelum perubahan ini, atau build lokal lama dari `$AWCMS_JOBS_CONTEXT`) berakhir dengan exit 1 beserta kedua digest dan cara memperbaikinya. Tidak ada saklar untuk melewati perbandingan. Pemeriksaan pasangan `# awcms-jobs-env-fingerprint:` yang sudah ada tetap berjalan sesudahnya, pada berkas yang lolos.

**Tindakan operator, sekali untuk setiap rilis yang mengubah salah satu dari ketiga berkas** (dan sekali sekarang):

1. Tarik image jobs yang baru (`docker pull ghcr.io/ahliweb/awcms-jobs:<tag>`).
2. Pasang salinan dari image di samping `run-job.sh`. Tulis tiap berkas ke berkas sementara lalu `mv` ke tempatnya; jangan pernah mengalihkan output langsung ke skrip yang mungkin sedang dijalankan cron:

```bash
IMG=ghcr.io/ahliweb/awcms-jobs:latest
for f in awcms-jobs.env-global awcms-jobs.env-scoped run-job.sh; do
  docker run --rm --entrypoint cat "$IMG" "/home/bun/app/ops/$f" > "/path/to/ops/.$f.new" \
    && mv "/path/to/ops/.$f.new" "/path/to/ops/$f"
done
chmod 755 /path/to/ops/run-job.sh
```

Lakukan ini sebelum image yang membawa perubahan menjadi image yang ditarik cron (prune Coolify yang disusul penarikan `:latest` adalah cara ia tiba). Selama host belum cocok, **setiap** job menolak berjalan; itu perilaku fail-closed yang dimaksud: tick yang terlewat terlihat di `$AWCMS_JOB_LOG`, sedangkan job yang berjalan tanpa secret-nya tidak.

**Trade-off.** Biaya operasional: rilis yang mengubah `run-job.sh` atau berkas env kini membutuhkan salinan host sebelum image-nya dipakai, padahal sebelumnya salinan host yang basi berjalan tanpa suara. Rollback: mem-pin `AWCMS_JOBS_IMAGE` ke image lama hanya berhasil bila berkas host juga milik image itu; ulangi langkah 2 dengan tag image yang di-pin untuk memulihkan berkas yang cocok. Membaca berkas env dari image pada setiap tick ditolak: `run-job.sh` sendiri tetap harus dibandingkan (ialah yang melakukan pembacaan), dan berkas host adalah salinan yang ditinjau dan dapat di-diff operator. Bootstrap-nya adalah satu kali salin manual: runner host yang lebih tua dari perubahan ini tidak membandingkan apa pun.

## Image runtime distroless dan gladi deploy wajib (Issue #1785)

Keputusan pemilik 2026-12-07: image aplikasi (`Dockerfile.production`, stage `runtime`, yang dihasilkan `docker build` polos dan `release.yml`) dimulai dari `oven/bun:<pin>-distroless@sha256:<digest index>`, bukan `oven/bun:<pin>` Debian penuh. Usulannya melaporkan (OSV-Scanner v2.7.1, diukur di hilir pada stage ini, tidak diukur ulang di repo ini) 694 MB menjadi 476 MB, temuan OS critical/high 2/71 menjadi 1/6, dan temuan yang punya versi perbaikan 0/54 menjadi 0/3: 54 temuan yang hilang itu hanya punya perbaikan di rilis Debian yang lebih baru, sehingga `apt-get upgrade` tidak pernah bisa menutupnya. Image `jobs` tetap memakai base penuh.

Yang berbeda bagi operator:

| Sebelum                                                                | Sekarang                                                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker exec <app> sh`, `docker exec <app> printenv`                   | Keduanya tidak ada, begitu pula biner lain. Lihat §Debug container tanpa shell.                                                                                                       |
| `ops/run-job.sh` membaca env dengan `docker exec <app> printenv`       | Ia membaca `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}'`: nama dan nilai sama (`printenv` hanya menambah `HOME`, `HOSTNAME`).                                 |
| user `bun` (uid 1000)                                                  | `USER 1000:1000`, numerik: uid sama, sehingga volume yang dulu bisa ditulis tetap bisa ditulis. `/home/bun/app` sendiri dimiliki root: proses membaca di sana, tidak menulis di sana. |
| `CMD ["bun", ...]` di belakang `docker-entrypoint.sh` base             | `ENTRYPOINT []` ditambah `CMD` yang sama; entrypoint base adalah `/usr/local/bin/bun`, yang bila dibiarkan mengubah perintah menjadi `bun bun ./dist/...`.                            |
| `HEALTHCHECK CMD bun -e "..."` (bentuk shell)                          | Probe yang sama, bentuk exec (`CMD ["bun", "-e", "..."]`).                                                                                                                            |
| `apt-get upgrade` menutup CVE Debian yang punya perbaikan tiap rebuild | Tidak ada apt di image; cara mengambil perbaikan base adalah pin baru (di bawah).                                                                                                     |

Pin-nya adalah **digest index multi-arch**, dengan tag tetap ada di referensi. Untuk memindahkannya: `docker buildx imagetools inspect oven/bun:<pin>-distroless` mencetak `Digest:`; ubah tag dan digest bersamaan; jalankan gladi di bawah. `bun run deps:freshness` tetap membandingkan tag dengan yang terbaru dan kini melaporkan digest yang tidak lagi cocok dengan tag. `tests/runtime-image-distroless.test.ts` gagal pada tag tanpa digest, versi selain `packageManager`, `RUN` di stage itu, `CMD`/`HEALTHCHECK` bentuk shell, `ENTRYPOINT []` yang hilang, atau `USER` non-numerik/root.

### Gladi deploy (WAJIB sebelum deploy produksi PERTAMA image ini)

Tes di atas bersifat statis: tidak ada di CI yang menjalankan image ini. Syarat pemilik untuk adopsinya karena itu adalah gladi oleh **operator**, di host non-produksi (bukan aplikasi Coolify produksi), sebelum deploy produksi pertama; isu tetap terbuka sampai bukti di bawah dicatat. Gladi memakai environment variable berbentuk produksi dan database sekali pakai, tidak pernah yang produksi.

1. **Bentuk image.** Build (`docker build -f Dockerfile.production --target runtime -t awcms-rehearsal .`) atau tarik image rilis, lalu `docker image inspect --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{.Config.User}}' <image>` harus mencetak `[] ["bun","./dist/standalone-entry.mjs"] 1000:1000`.
2. **Start dan health.** Jalankan dengan environment gladi. Container harus masih berjalan setelah periode awal `HEALTHCHECK` (10 dtk), `docker inspect --format '{{.State.Health.Status}}' <container>` harus mencapai `healthy` (ini membuktikan `bun` ditemukan lewat `PATH` pada bentuk exec dan probe bekerja tanpa shell), dan `/api/v1/health` harus menjawab 200 lewat jalur proxy yang sama dengan yang akan dipakai Coolify.
3. **Kerja nyata, bukan hanya liveness.** `/api/v1/database/pool/health` melaporkan `databaseReachable`; satu halaman admin terautentikasi termuat; `/api/v1/modules/<moduleKey>/health` menunjukkan `migrations_applied`/`openapi_documented` lolos (keduanya membaca `sql/`, `openapi/`, `asyncapi/` dari working directory); bila OMES aktif, `/admin/omes/arsitektur` memuat kontrak vendored-nya. `docker logs <container>` tidak berisi `EACCES`, `ENOENT`, atau `Module not found`.
4. **Volume.** Bila ada volume yang di-mount di `/home/bun/app/var` (unduhan ekspor laporan), pastikan uid 1000 dapat membacanya dari dalam container (unduhan ekspor yang sudah ada berhasil).
5. **Job lewat `ops/run-job.sh`, terhadap container INI.** Pasang salinan image untuk `run-job.sh` dan kedua berkas env (§Image jobs membawa runner), lalu jalankan satu job yang aman diulang (`ops/run-job.sh logs:audit:purge --dry-run`) dan satu yang butuh rahasia ber-scope atau role khusus bila produksi memakainya (misalnya `social-publishing:token-exchange`). Log harus menampilkan `copied N environment variables from <app>`, container job harus start dan keluar 0, proses ini tidak boleh membutuhkan `docker exec` sama sekali, dan log job **tidak boleh memuat nilai rahasia**.
6. **Khusus Coolify.** Aplikasi tidak punya perintah health check kustom; terminal web Coolify untuk container ini tidak akan terbuka (tidak ada shell); redeploy Coolify mengganti container dan tick `run-job.sh` berikutnya menemukan yang baru lewat namanya.
7. **Gladi rollback.** Deploy ulang image rilis sebelumnya (berbasis Debian) di host gladi yang sama, pastikan ia start dan `healthy`, dan `ops/run-job.sh` masih menjalankan job terhadapnya (`docker inspect` berfungsi pada image lama juga, itulah yang membuat rollback aman).
8. **Catat bukti di Issue #1785:** referensi image beserta digest-nya (`docker image inspect --format '{{index .RepoDigests 0}}' <image>`), tanggal, operator, dan hasil tiap dari delapan langkah. Langkah yang gagal adalah temuan, bukan untuk diulang diam-diam: laporkan sebelum deploy produksi apa pun.

**Rollback di produksi** adalah rollback Coolify biasa (§Rollback): deploy ulang tag image sebelumnya. Tidak ada yang berubah pada database atau berkas host job bersama image ini, jadi tidak ada langkah data. `ops/run-job.sh` dari rilis ini bekerja terhadap image aplikasi lama maupun baru.

### Debug container tanpa shell

- Log dan status: `docker logs --tail 200 <container>`, `docker top <container>`, `docker stats --no-stream <container>`, `docker inspect --format '{{.State.Health.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' <container>`.
- **Jangan pernah menjalankan `docker inspect <container>` polos**: `.Config.Env`-nya adalah seluruh rahasia yang dipegang aplikasi. Selalu beri `--format` yang hanya memilih yang dibutuhkan. `ops/run-job.sh` melakukan hal yang sama dan menulis nilainya hanya ke berkas sementara mode 0600.
- Berkas: `docker cp <container>:/home/bun/app/dist - | tar -t | head` mendaftar build yang dikirim tanpa menjalankan apa pun di dalamnya.
- Shell di sampingnya, bila log tidak cukup: `docker run --rm -it --user 1000:1000 --pid container:<container> --network container:<container> --entrypoint sh oven/bun:<pin>` berbagi namespace proses dan jaringannya (`ps`, `bun -e "fetch('http://localhost:4321/api/v1/health')..."`, dan `ls /proc/1/root/home/bun/app` untuk filesystem-nya; image itu tidak punya `curl`). Syarat uid sama untuk `/proc/1/root` diharapkan dari aturan kernel tetapi **konfirmasikan saat gladi** alih-alih menemukannya saat insiden.
- Migrasi dan setiap CLI punya container one-shot sendiri (§Migration one-shot, §Dispatcher terjadwal); tidak pernah ada yang seharusnya dijalankan di dalam container app.

## Webhook Telegram: jangan mencatat body respons

Bila `TELEGRAM_ENABLED=true`, PIN verifikasi (Issue #1008) dikembalikan **di body respons HTTP** `POST /api/v1/telegram/webhook` (bentuk webhook-reply Bot API). Reverse proxy, WAF, API gateway, atau agen APM di depan aplikasi karena itu **tidak boleh mencatat atau menangkap body respons untuk `/api/v1/telegram/webhook`** (juga body request, yang membawa chat id). Aplikasi sendiri tidak pernah mencatatnya. PIN berumur pendek (10 menit), di-hash saat disimpan, dan dibatasi lima jawaban salah, tetapi log body akan menyerahkannya kepada siapa pun yang membaca log.

## Rollback

- **Image registry (Pola 2)**: rollback = deploy ulang tag image sebelumnya di Coolify. Karena `Dockerfile.production` immutable per build, rollback aplikasi murni adalah operasi cepat.
- **Migration caution**: rollback image **tidak** otomatis membatalkan migrasi skema yang sudah diterapkan. Bila deploy baru menyertakan migrasi yang breaking, rollback image ke versi lama bisa membuat app lama berjalan melawan skema baru yang tidak kompatibel. Uji migrasi bersifat backward-compatible (expand-first) sebelum deploy, dan pastikan restore dari backup benar-benar tersedia sebagai jalur rollback skema (§Backup — itulah kenapa drill verify-only-nya wajib, bukan seremonial) — untuk modul finansial/payroll, uji ekstra hati-hati karena rollback yang salah bisa memicu ketidaksesuaian data transaksi.
- **Build-dari-repo (Pola 1)**: rollback = redeploy commit/tag Git sebelumnya di Coolify.
- **Runtime distroless (Issue #1785)**: operasinya sama. Rilis sebelum perubahan distroless adalah image berbasis Debian; `ops/run-job.sh` bekerja terhadapnya maupun terhadap yang distroless. Gladi-kan rollback sekali (§Gladi deploy, langkah 7) sebelum deploy produksi pertama.

## Keamanan — single VPS dan multi aplikasi

Checklist ini berlaku untuk kedua topologi (single-app dan multi-app); poin bertanda **(multi)** khusus relevan saat beberapa aplikasi berbagi satu VPS/Coolify:

- SSH key-only, root login dibatasi sesuai kebijakan server/provider VPS.
- Firewall: hanya buka port yang perlu — `80`/`443` publik, SSH dibatasi IP/VPN bila memungkinkan, dashboard Coolify dibatasi bila VPS menghadap internet langsung.
- Buat akun admin Coolify segera setelah instalasi — jangan biarkan dashboard tanpa admin account terkonfigurasi.
- Database public port **disabled by default** — buka hanya bila diperlukan, dibatasi firewall/IP/VPN, dan pakai SSL bila lintas jaringan publik.
- App dan database dalam network internal yang sama memakai internal hostname, bukan public URL.
- Scheduled backup PostgreSQL ke S3-compatible storage/R2, plus restore drill berkala.
- Monitor CPU/RAM/disk/I/O — build, Coolify, app, database, backup, dan log semuanya berbagi resource host yang sama; siapkan resource limit/reservation bila salah satu aplikasi/database berisiko menghabiskan resource bersama.
- Log/audit retention aktif (`AUDIT_LOG_RETENTION_DAYS`, `bun run logs:audit:purge`).
- Update Docker/Coolify secara rutin.
- **(multi)** Secret per aplikasi tidak boleh reuse — lihat §Topologi multi aplikasi di atas.
- **(multi)** Isolasi database per aplikasi (database terpisah, atau minimal schema+role terpisah) — lihat §Opsi PostgreSQL.
- **(multi)** Backup/restore per aplikasi/database, bukan backup gabungan lintas aplikasi.

## Lihat juga

- [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md) — kenapa repo ini men-deploy ke satu environment, kenapa `staging` dihapus dari kosakata profil, dan apa yang dilepas bersamanya.
- [`deployment-profiles.md`](deployment-profiles.md) — ketiga profil deployment (`development`/`production`/`offline-lan`), model dua-peran basis data, dan perbandingan `docker-compose.yml` vs `Dockerfile.production`.
- [`database-migrations.md`](database-migrations.md) §Langkah 0 — prosedur backup + drill restore yang wajib mendahului setiap migrasi.
- `deploy/backup/backup-postgres.sh`, `deploy/backup/restore-postgres.sh` — skrip nyata; header komentar tiap berkas adalah dokumentasinya (env var, mode, batasan yang sengaja tidak diimplementasikan).
- [`database-capacity-runbook.md`](database-capacity-runbook.md) — model kapasitas koneksi lintas-instance, wajib dicek sebelum menaikkan jumlah replika aplikasi.
- `Dockerfile.production` — image production registry-based, nyata di root repo dan dipakai `build` job `release.yml`.
- [Dokumentasi resmi Coolify](https://coolify.io/docs) — instalasi, applications, databases, backups, dan resource monitoring di level platform (di luar scope dokumen ini, yang fokus ke konfigurasi AWCMS spesifik).
