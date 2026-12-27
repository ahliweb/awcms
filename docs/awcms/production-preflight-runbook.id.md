🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](production-preflight-runbook.md)

<!-- i18n-source-hash: sha256:2065e62b50274cbc3a9539d0933b60767f5d3d95a312bd9247299366a91ee594 -->

# Preflight Produksi — Runbook Gladi, Apply, dan Rollback

> **Status dokumen (AWCMS, tahap foundation-rebuild).** Orkestrator yang
> menjadi pusat runbook ini **tidak ada di sini**: tidak ada
> `scripts/production-preflight.ts`, tidak ada `authorizeApply`, dan tidak
> ada key `production:preflight` di `package.json`. Baca setiap klaim
> "tersedia"/"sudah berjalan" di bawah sebagai **spesifikasi**, bukan
> status saat ini.
>
> Yang NYATA, sebagai perintah berdiri sendiri: `config:validate`,
> `security:readiness`, `db:pool:health` (lihat
> [`production-readiness.md`](production-readiness.md)) dan `db:migrate`.
> Urutan go/no-go yang merangkainya, plus tahap `database:capacity`,
> `db:connectivity` dan `migration:plan`, belum dibangun.
>
> `deploy/` tidak lagi sekosong yang dulu diklaim banner ini. Kini berisi
> `deploy/backup/backup-postgres.sh`, `deploy/backup/restore-postgres.sh`,
> `deploy/backup/manifest.sh`, `deploy/backup/offsite-copy.sh`,
> `deploy/backup/restore-drill.sh` dan `deploy/backup/README.md` (semuanya
> nyata, dipakai §Stage 2 — enkripsi-at-rest dan manifest terautentikasi
> **sudah diimplementasikan**, lihat
> [ADR-0123](../adr/0123-backup-encryption-manifest-authentication.id.md)),
> plus `deploy/pgbouncer/pgbouncer.ini.example`, `deploy/redis/docker-compose.yml`,
> dan `deploy/cron/awcms.crontab`.

Pendamping `docs/awcms/07_sprint_testing_production_readiness.md` —
dokumen ini membahas prosedur operasional di sekitar `bun run
production:preflight`, bukan checklist-nya sendiri. Lihat juga
[`resilience-dr-verification.md`](resilience-dr-verification.md) untuk
`bun run resilience:dr-drill` — injeksi kegagalan terkendali dan
verifikasi DR (interupsi worker, outage provider, backup/restore/
rollback), perkakas yang saling melengkapi tapi berbeda: preflight
memeriksa kesiapan untuk migrasi/deploy; gladi DR membuktikan perilaku
pemulihan benar-benar bekerja di bawah kegagalan terkendali.

**Pernyataan hukumnya adalah pembacaan proyek atas hukum, bukan nasihat hukum:** [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md).

## Kenapa ini ada

Sebelum isu yang mendasarinya diperbaiki di base, `bun run
production:preflight` menjalankan `bun run db:migrate` sebagai tahap awal
tanpa syarat — tahap yang lebih belakangan gagal (spec check, test, build)
tetap meninggalkan database target dalam keadaan termigrasi, sekalipun
vonis akhir skrip itu sendiri adalah "GO-LIVE DIBLOKIR". Preflight yang
memutasi targetnya bahkan ketika ia memblokir go-live tidak aman
dijalankan berulang, dan itu meniadakan gunanya sebuah preflight.

`bun run production:preflight` bersifat **read-only secara default**. Ia
menjalankan sembilan tahap (`config:validate`, `security:readiness`,
`database:capacity` — pemeriksaan anggaran kapasitas koneksi yang
sadar-deployment, lihat
[`database-capacity-runbook.md`](database-capacity-runbook.md) —
`db:connectivity`, `api:spec:check`, `test`, `build`, `db:pool:health`,
`migration:plan`) dan melaporkan vonis go/no-go — tak satu pun dari mereka
menulis ke database. Menerapkan migrasi yang tertunda adalah aksi
terpisah, eksplisit, dan digerbangi.

## Tahap 1 — Gladi (hanya bila ada environment kedua)

> **Repo ini tidak punya satu pun, dan profil untuk itu pun tidak ada.**
> Menurut
> [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
> (sebagaimana diamandemen) template ini men-deploy ke tepat satu
> environment hidup — produksi — dan `staging` sudah dihapus dari
> kosakata deployment-profile itu sendiri: profil yang tersisa adalah
> `development`, `production`, dan `offline-lan`. Karena itu tahap ini
> menggambarkan environment gladi yang seseorang pilih untuk didirikan,
> bukan tingkatan bernama yang dikirim template. Kontrak isolasinya ada di
> [`environments.md`](environments.md) §Kontrak isolasi environment kedua.
> Di sini tahap ini tidak punya target, dan yang berdiri menggantikannya
> sengaja dibuat lebih sempit: suite integrasi CI terhadap layanan
> PostgreSQL nyata, ditambah backup yang teruji-restore dari Tahap 2 —
> yang berhenti menjadi formalitas begitu tidak ada yang menggladi
> migrasinya lebih dulu. Itu mitigasi, bukan pengganti yang setara;
> ADR-0083 §Konsekuensi mencatat apa yang dikorbankan alih-alih
> berpura-pura itu gratis.

Bila environment gladi memang ada, jangan pernah menjalankan
`--apply-migrations` terhadap produksi tanpa lebih dulu menggladi migrasi
yang persis sama di sana, terhadap salinan produksi yang mutakhir.

1. Restore backup produksi yang mutakhir ke dalamnya (lihat §Bukti backup
   di bawah — jalur restore yang sama sekaligus membuktikan "backup-nya
   bekerja" dan memberimu database gladi yang realistis dalam satu
   langkah). Environment itu berutang kontrak isolasi penuh kepada
   produksi: database sendiri, role dan password sendiri, secret sendiri,
   integrasi keluar dimatikan.
2. Jalankan preflight read-only terhadapnya:
   ```bash
   APP_ENV=production DATABASE_URL=<rehearsal-url> bun run production:preflight
   ```
   Pastikan `GO-LIVE DIIZINKAN` dan baca keluaran tahap `migration:plan`
   — ia mendaftar persis migrasi mana yang tertunda, per nama.
3. Terapkan terhadapnya:
   ```bash
   APP_ENV=production DATABASE_URL=<rehearsal-url> bun run production:preflight \
     --apply-migrations --backup-verified --acknowledge-target=production
   ```
   `--acknowledge-target` wajib sama dengan `APP_ENV`, jadi ia tidak bisa
   membedakan database gladi dari yang asli. Yang membedakan keduanya
   adalah `DATABASE_URL` — baca ulang nilainya sebelum kamu menekan enter.
4. Smoke-test environment itu (wizard setup sudah dijalankan / login
   admin / satu alur CRUD atau posting yang representatif untuk tiap modul
   yang tersentuh migrasi tertunda — mis. sebuah posting buku besar atau
   pergerakan stok begitu modul-modul itu ada).
5. Jalankan gladi DR penuh (lihat
   [`resilience-dr-verification.md`](resilience-dr-verification.md))
   terhadap **restore sekali-buang dari backup yang sama**, bukan terhadap
   environment gladi yang barusan kamu jalankan dengan aturan produksi:
   ```bash
   APP_ENV=test DATABASE_URL=<throwaway-url> \
   bun run resilience:dr-drill -- --confirm-non-production=test --full
   ```
   Pemisahan itu dipaksakan, bukan gaya-gayaan: interlock keselamatan
   gladi itu sama sekali tidak memberi flag override untuk
   `APP_ENV=production`, sehingga environment yang dikonfigurasi
   menjalankan aturan produksi tidak akan pernah bisa menjadi targetnya.
   Menghapus `staging` menghapus satu-satunya nilai `APP_ENV` yang dulu
   sekaligus mirip-produksi dan bisa digladi; `test` adalah yang tersisa,
   dan ia tidak menyalakan aturan produksi. Pastikan `overall = pass` —
   inilah bukti gladi backup/restore/rollback H-7/H-3 yang diminta rencana
   go-live doc 07, dihasilkan sebagai laporan JSON yang reproducible
   alih-alih restore manual ad hoc.
6. Baru lanjut ke produksi begitu gladi itu bersih. Tanpa environment
   kedua — kasus repo ini — tidak ada satu pun di sini yang bisa dilewati
   dalam arti "sudah dikerjakan di tempat lain": Tahap 2 menjadi seluruh
   jaring pengamannya, jadi uji restore itu wajib, bukan sekadar
   disarankan.

## Tahap 2 — Bukti backup (wajib sebelum `--apply-migrations` apa pun)

Bukti backup adalah atestasi operator, bukan pemeriksaan otomatis — kamu
menyatakan adanya jejak bukti yang spesifik, bukan sekadar ingat bahwa ada
backup di suatu tempat.

> **Pembaruan (24 September 2026,
> [ADR-0123](../adr/0123-backup-encryption-manifest-authentication.id.md)).**
> Enkripsi-at-rest (`age`), manifest terautentikasi (HMAC-SHA256), adapter
> salinan luar-lokasi, dan restore drill tanpa-pengawasan kini semuanya
> terimplementasi — lihat `deploy/backup/README.md` untuk panduan operator
> lengkap. Mode polos tanpa-enkripsi yang dulu digambarkan bagian ini (dan
> masih dipakai profil offline/LAN, yang tidak punya cerita
> secret-management) tidak berubah dan tetap berjalan persis seperti
> sebelumnya.

Backup **tanpa** enkripsi (default profil offline/LAN) — perhatikan bahwa ini
**ditolak di host produksi** (Issue #1999), dan baris
`BACKUP_ALLOW_PLAINTEXT=1` di bawah adalah pengakuan atas hal itu:

```bash
APP_ENV=production \
BACKUP_ALLOW_PLAINTEXT=1 \
DATABASE_URL=<production-url> \
BACKUP_DIR=/var/backups/awcms \
./deploy/backup/backup-postgres.sh
```

Tanpa variabel itu skrip keluar non-zero dan tidak menulis apa pun: dump
produksi adalah seluruh baris S2/S3 basis data dalam satu berkas yang bisa
dibaca, dan `offsite-copy.sh` menolak membawa `*.dump` keluar host dengan
alasan yang sama. `APP_ENV=production` adalah satu pemicu; pemicu lainnya
adalah `OFFSITE_SSH_TARGET` yang terisi, yaitu cara sebuah host menyatakan ia
mengirim artefaknya ke tempat lain. Hanya nilai persis `1` yang diterima —
`true` dan `yes` tetap ditolak — sehingga keputusannya harus ditulis sengaja,
di unit file atau baris cron tempat seorang peninjau melihatnya.

Backup **dengan** enkripsi-at-rest dan manifest terautentikasi
(direkomendasikan untuk host mana pun dengan cerita secret-management):

```bash
DATABASE_URL=<production-url> \
BACKUP_DIR=/var/backups/awcms \
BACKUP_AGE_RECIPIENTS_FILE=/etc/awcms-backup/age-recipients.txt \
BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
./deploy/backup/backup-postgres.sh
```

`BACKUP_AGE_RECIPIENTS_FILE` dan `BACKUP_HMAC_KEY_FILE` wajib bersama —
men-set hanya salah satunya gagal tertutup alih-alih diam-diam jatuh ke
plaintext, dan di host produksi tidak men-set keduanya pun ditolak. Hasilnya `<name>.dump.age` plus pasangan
`<name>.dump.age.manifest.json`/`.manifest.json.hmac`; dump plaintext
dihapus setelah artefak terenkripsi diverifikasi ada di disk.

Lalu **buktikan artefaknya bisa direstore** — dump yang tidak pernah
diuji-restore bukanlah bukti terverifikasi. `restore-postgres.sh`
memverifikasi manifest (atau sidecar `.sha256`, untuk dump polos) sebelum
menyentuh database target mana pun:

```bash
DATABASE_URL=<production-url> \
RESTORE_AGE_IDENTITY_FILE=/etc/awcms-backup/age-identity.key \
BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
./deploy/backup/restore-postgres.sh /var/backups/awcms/awcms_<db>_<timestamp>.dump.age
```

(Secara default merestore ke database sekali-buang `awcms_restore_test` —
tidak pernah ke yang hidup; `RESTORE_SCRATCH_DB` mengganti nama itu.) Catat
nama berkas artefak, digest `sha256`-nya, dan stempel waktu uji-restore di
tempat yang awet (tiket deploy/log runbook) — atau andalkan
`deploy/backup/restore-drill.sh`, yang menambahkan persis ini sebagai satu
baris JSON ke `restore-drill-evidence.jsonl` secara otomatis dan kini
dijalankan drill mingguan terjadwal di `deploy/cron/awcms.crontab`.

Salinan luar-lokasi kini punya skrip di baliknya:

```bash
OFFSITE_SSH_TARGET=backup-user@second-host:/var/backups/awcms \
OFFSITE_SSH_KEY_FILE=/etc/awcms-backup/offsite-ssh-key \
./deploy/backup/offsite-copy.sh /var/backups/awcms/awcms_<db>_<timestamp>.dump.age \
  /var/backups/awcms/awcms_<db>_<timestamp>.dump.age.sha256 \
  /var/backups/awcms/awcms_<db>_<timestamp>.dump.age.manifest.json \
  /var/backups/awcms/awcms_<db>_<timestamp>.dump.age.manifest.json.hmac
```

Ia mencoba ulang dengan backoff, timeout per percobaan, dan tidak pernah
menghapus salinan lokal apa pun hasil transfernya — itu tetap keputusan
manusia terpisah dan eksplisit. Ia juga menolak, sebelum transfer pertama,
argumen apa pun yang berakhiran `.dump`: itu salinan tak-terenkripsi seluruh
basis data, dan dalam mode terenkripsi `backup-postgres.sh` sudah
menghapusnya, jadi `.dump` yang sampai ke skrip ini berarti profil plaintext
sedang dipakai.

## Tahap 3 — Preflight produksi (read-only)

```bash
APP_ENV=production DATABASE_URL=<production-url> bun run production:preflight
```

Baca laporan lengkapnya. Khususnya:

- `db:pool:health` — bila ini menunjukkan `SKIP`, vonisnya **sudah**
  `GO-LIVE DIBLOKIR` saat `APP_ENV=production` (aturan skip-wajib) —
  nyalakan servernya (`bun run preview` setelah `bun run build`) supaya
  tahap ini benar-benar bisa berjalan sebelum melanjutkan.
- `migration:plan` — daftar persis migrasi yang akan diterapkan. Diff
  daftar ini terhadap apa yang kamu gladi di Tahap 1; keduanya wajib cocok
  persis. Ketidakcocokan (satu migrasi tertunda tambahan yang tidak kamu
  gladi) berarti berhenti dan gladi dulu, bukan menerapkannya secara buta.

Opsional, tangkap salinan laporan yang terbaca-mesin untuk catatan deploy:

```bash
APP_ENV=production DATABASE_URL=<production-url> bun run production:preflight \
  --json-output=/var/log/awcms/preflight-$(date +%Y%m%d_%H%M%S).json
```

### Pra-cek ekstensi — `btree_gist` (modul `booking`, `sql/180`)

`sql/180` menjalankan `CREATE EXTENSION IF NOT EXISTS btree_gist;` (kesetaraan
uuid di dalam exclusion constraint anti double-booking,
[`booking.md`](booking.id.md) §8.2). Ia adalah **ekstensi tepercaya**
(PostgreSQL 13+), sehingga peran migrasi yang memiliki database dan memegang
`CREATE` padanya bisa membuatnya tanpa superuser, dan `postgres:18.7` sudah
menyertakannya. Database **terkelola** yang peran migrasinya tidak bisa membuat
ekstensi tepercaya akan menggagalkan migrasi sebelum tabel booking mana pun ada,
jadi periksa di target SEBELUM Tahap 4:

```sql
SELECT name, default_version, installed_version
FROM pg_available_extensions WHERE name = 'btree_gist';
-- installed_version NULL tidak apa-apa (migrasi yang membuatnya); barisnya harus ada.
-- Atau buat lebih dulu, sebagai peran migrasi: CREATE EXTENSION IF NOT EXISTS btree_gist;
```

Bila ekstensi tidak bisa dibuat, berhenti dan catat pengecualiannya (booking.md
§8.2) — jangan terapkan, dan jangan edit `sql/180`.

### Butir hukum sebelum go-live pertama

Seseorang memastikan butir ini; tidak ada perintah yang memeriksanya.

- [ ] Operator, dan tiap organisasi yang menjalankan sistem atas namanya sendiri, terdaftar
      sebagai penyelenggara sistem elektronik (PSE) **sebelum** orang memakainya (PP 71/2019
      Pasal 6).
- [ ] Perjanjian pemrosesan antara tiap tenant dan operator sudah ditandatangani.
- [ ] Petugas pelindungan data sudah ditunjuk bila hukum mewajibkannya (UU PDP Pasal 53).
- [ ] Saluran ke otoritas untuk pemberitahuan kegagalan data sudah ditanyakan.
- [ ] Badan publik menyimpan data dan cadangannya di Indonesia (PP 71/2019 Pasal 20).
- [ ] DPIA tiap modul berisiko tinggi yang akan dinyalakan sudah diadopsi pengendali.

## Tahap 4 — Apply (produksi)

Hanya setelah Tahap 3 melaporkan `GO-LIVE DIIZINKAN`:

```bash
APP_ENV=production DATABASE_URL=<production-url> bun run production:preflight \
  --apply-migrations --backup-verified --acknowledge-target=production
```

Ketiga flag itu wajib ada bersamaan (`authorizeApply` di
`scripts/production-preflight.ts` menolak bila tidak, dan menolak tanpa
syarat bila salah satu dari delapan tahap read-only gagal atau terblokir —
tidak ada kombinasi flag yang mengalahkan gerbang kualitas yang gagal).
`--acknowledge-target` wajib cocok dengan `APP_ENV` **secara persis** —
ini penangkap salah-ketik yang disengaja: menjalankan perintah ini di
shell yang salah (`.env` yang salah ter-source, `APP_ENV` yang salah)
dengan nilai `--acknowledge-target` yang salah menghasilkan penolakan
keras, bukan mutasi senyap terhadap database yang salah.

## Rollback

Migrasi di repo ini hanya maju (`sql/NNN_*.sql`, tanpa migrasi `down`
berpasangan). Bila sebuah migrasi terapan perlu dibalik:

1. **Dianjurkan**: restore backup pra-apply yang ditangkap di Tahap 2 ke
   database baru, verifikasi, lalu alihkan trafiknya
   (`deploy/backup/restore-postgres.sh ... --target=<production-db>
--yes`, setelah memastikan nama targetnya memang cocok dengan yang
   dimaksud — ini `pg_restore --clean --if-exists` yang benar-benar
   destruktif, jalankan hanya terhadap database yang memang mau kamu
   timpa).
2. **Bila migrasinya aditif dan terbukti aman dibiarkan di tempatnya**
   (mis. kolom nullable baru, tabel baru yang belum dirujuk apa pun):
   biarkan perubahan skema itu terpasang dan sebagai gantinya balikkan
   kode aplikasi yang bergantung padanya, lewat rollback deploy biasa
   (artefak/image rilis sebelumnya). Pilih jalur ini hanya bila kamu sudah
   memverifikasi migrasinya tidak membuat perubahan destruktif (tidak ada
   kolom yang di-drop, tidak ada penulisan ulang data) — bila ragu,
   restore saja. Untuk data ERP secara khusus (entri buku besar yang sudah
   diposting, payroll run, pergerakan stok), utamakan restore ketimbang
   "biarkan terpasang" kapan pun ada keraguan, mengingat biaya kesalahan
   data finansial yang lebih tinggi.
3. Catat apa yang terjadi (jalur mana yang diambil, kenapa, buktinya) di
   tempat yang sama dengan tempat bukti backup Tahap 2 dicatat.

### Catatan latihan rollback (bukti gerbang 15)

Gerbang 15 ([`alur-pengembangan.md`](alur-pengembangan.id.md) §15, kelompok bukti B)
memerlukan bukti bahwa rollback berfungsi, bukan hanya rencana. Buktinya adalah
**catatan latihan rollback** dengan isian: tanggal ISO, pelaku (akun manusia, atau
agent dan modelnya), durasi, hasil (berhasil atau gagal, beserta alasan), dan
**artefak yang dilatih, yang harus sama (versi atau SHA) dengan rilis**. Latihan
pada artefak lain bukan bukti untuk rilis ini. Pada gerbang 15 catatan paling lama berusia 30 hari ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)). Posting catatan sebagai komentar pada issue gerbang 15
dan tautkan dari berita acara gerbang
([`templates/gate-record.md`](templates/gate-record.id.md)). Catatan tidak memuat
rahasia, alamat IP, atau data pribadi.

## Retensi bukti

Simpan, per apply produksi: dump backup + checksum (sesuai
`BACKUP_RETENTION_DAYS` di `deploy/backup/backup-postgres.sh`), konfirmasi
uji-restore, laporan preflight `--json-output`, dan catatan satu baris
tentang keputusan rollback bila apply itu pernah dibalik. Untuk modul
finansial/payroll ERP, retensi bukti juga wajib memperhitungkan minimum menurut hukum 10 tahun untuk catatan keuangan dan penggajian (lihat [`data-lifecycle.md`](data-lifecycle.id.md)), bukan hanya kenyamanan
operasional.

**Berita acara gerbang dan catatan latihan** (alur v2.1.0,
[ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)):
berita acara gerbang 15, catatan latihan rollback di atas, dan hasil latihan restore
([`restore-drill.md`](restore-drill.md)) berada di issue gerbang 15 rilis itu dan
disimpan bersama bukti per-apply lainnya. Retensinya paling sedikit 24 bulan sejak rilis ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md); bukan klaim hukum).
</content>
