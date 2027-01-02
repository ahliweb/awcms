🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](restore-drill.md)

<!-- i18n-source-hash: sha256:5e78e9d77de1d0ced1ef4f7ef6c64470607388221a0a17726d0e68b2a44aba4b -->

# Gladi backup, restore dan kelangsungan bisnis (separuh generik)

> **Status:** separuh otomatis dan sintetis sudah dibangun (Issue #968, keputusan
> pemilik K13 22 Nov 2026). **Separuh payroll belum**: tabel
> pertama `hr_payroll` sudah dibangun (#957), tetapi belum ada yang menulis run, slip gaji belum
> ada, dan pemeriksaan rekening pembayaran (#959) belum ditulis, sehingga pemeriksaannya dicatat `deferred` di setiap
> laporan (bagian 6). Gladi yang mencakup
> payroll adalah syarat untuk mengaktifkan modulnya, bukan untuk membangunnya. Gladi
> **terhadap deployment produksi dijalankan operator** (bagian 5), tidak
> diotomasi di sini.

Pendamping [`deploy/backup/README.md`](../../deploy/backup/README.md) (skrip
backup dan restore serta rancangan enkripsi/manifes, ADR-0123),
[`resilience-dr-verification.md`](resilience-dr-verification.md) dan
[`production-preflight-runbook.md`](production-preflight-runbook.md).

**Pernyataan hukumnya adalah pembacaan proyek atas hukum, bukan nasihat hukum:** [`legal-basis-and-retention.id.md`](legal-basis-and-retention.id.md).

## 1. Apa yang dibuktikan gladi ini

`bun run ops:restore-drill` mengambil dump sebuah database berisi data
sintetis, memulihkannya ke **klaster kedua yang baru**, lalu menunjukkan bahwa:

| Klaim                                        | ID pemeriksaan                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| semua tabel dan baris kembali, tak berubah   | `table_set`, `row_counts`, `row_checksums` (`md5` tak bergantung urutan atas setiap baris, per tabel)                                            |
| tidak ada sequence yang mundur               | `sequences_not_behind` (insert berikutnya tak dapat memakai ulang kunci)                                                                         |
| reservasi dan alokasi berasal dari satu saat | `booking_point_in_time`, `booking_reconciliation_clean` (booking.md bagian 7.1, dijalankan sesudah restore)                                      |
| row-level security bertahan                  | `rls_force_catalog`, `policies`, `rls_force_no_new_offenders`, dan sebagai `awcms_app`: `rls_isolation_as_app`, `rls_cross_tenant_write_refused` |
| grant role bertahan                          | `roles`, `grants_relations`, `grants_columns`, `functions_and_grants`, `triggers`, `append_only_grant_as_app`, `runtime_role_not_privileged`     |
| skema di sekitar data utuh                   | `constraints`, `indexes`, `extensions`                                                                                                           |

Domain yang diisi: booking (hold, konfirmasi, pembatalan, penjadwalan ulang,
reservasi slot dan menginap, semuanya ditulis lewat layanan asli sebagai
`awcms_app`, sehingga alokasi, riwayat, baris audit dan event adalah yang
ditulis produksi) dan kehadiran hr_workforce (employment dan event jam). Sisanya
adalah apa yang dihasilkan migrasi dan penulis-penulis itu; setiap tabel di
`public` dibandingkan.

**Titik waktu.** Gladi mengekspor snapshot, membaca digest saksi di dalamnya,
meng-commit reservasi dan satu event kehadiran tambahan **sesudahnya**, baru
menjalankan `pg_dump --snapshot`. Hasil restore harus sama dengan saksi dan tidak
boleh memuat satu pun tulisan susulan; salinan yang bukan satu saat akan tampak
sebagai drift rekonsiliasi. Gladi yang tidak menulis apa pun setelah snapshot
gagal (`booking_point_in_time` menolak lulus secara hampa).

**Sebagai `awcms_app`, bukan superuser.** Superuser melewati RLS, sehingga setiap
pemeriksaan isolasi akan lulus apa pun yang terjadi pada restore. Probe perilaku
login sebagai role runtime sungguhan pada database hasil restore: bukan superuser
atau `BYPASSRLS`, melihat nol baris tanpa konteks tenant dan untuk tenant asing,
melihat tepat jumlah saksi per tenant, ditolak `INSERT` lintas tenant (`42501`),
dan ditolak `UPDATE` pada log kehadiran append-only. Probe yang keliru diterima
di-rollback, tidak pernah ditinggalkan.

**Role bersifat tingkat klaster.** `pg_dump` tidak membawa role, dan restore ke
klaster tanpa role gagal pada `GRANT` pertama. Gladi membuat ulang role
`awcms_*` dari atribut sumber, setelan per-role (default `app.current_tenant_id`
yang fail-closed) dan keanggotaan, lalu memasang password sekali pakai
(operator memberi rahasia sungguhan seperti pada deployment mana pun; header
sql/019). Langkah itu diukur terpisah agar RTO tidak menyembunyikannya.

## 2. Menjalankannya

Dua klaster loopback sekali pakai (host:port berbeda; skrip menolak klaster yang
sama karena role sudah ada dan tidak membuktikan apa pun) dan `pg_dump`/
`pg_restore` dengan versi mayor minimal sama dengan server:

```bash
docker run -d --name drill-src --network host -e POSTGRES_USER=awcms -e POSTGRES_PASSWORD=awcms_password -e PGPORT=55968 postgres:18-alpine
docker run -d --name drill-dst --network host -e POSTGRES_USER=awcms -e POSTGRES_PASSWORD=awcms_password -e PGPORT=55969 postgres:18-alpine

export TMPDIR=/path/yang/lapang   # dump ditulis di sini
DRILL_SOURCE_URL=postgres://awcms:awcms_password@127.0.0.1:55968/postgres \
DRILL_TARGET_URL=postgres://awcms:awcms_password@127.0.0.1:55969/postgres \
  bun run ops:restore-drill --reservations 40 --employees 6 --days 5 --report drill.json

docker rm -f -v drill-src drill-dst
```

Skrip hanya membuat dan menghapus database bernama `awcms_drill_*`, menolak host
non-loopback, mencetak laporan JSON dan keluar non-nol kecuali setiap
pemeriksaan **wajib** ada dan lulus: menghapus satu pemeriksaan dari alurnya
menggagalkan gladi (`REQUIRED_CHECK_IDS`). Salah satunya, `erasure_replay`, menjalankan
penghapusan subjek data yang dicatat sesudah dump terhadap hasil restore, sebagai `awcms_app`
dan sebagai uji coba. Password diteruskan ke `pg_dump` dan
`pg_restore` lewat environment, tidak pernah argv.

Tes: `tests/restore-drill-compare.test.ts` (setiap pembanding gagal pada input
yang sengaja dirusak, dan gladi yang kehilangan pemeriksaan wajib mana pun gagal)
dan `tests/integration/restore-drill.integration.test.ts` (restore sungguhan,
lalu dua belas gangguan pada database hasil restore, yang masing-masing harus
memerahkan pemeriksaan yang sesuai dan, setelah dipulihkan, kembali hijau: FORCE
hilang, grant diperlebar atau dicabut, `BYPASSRLS`, policy diperlebar, sequence
dimundurkan, satu sel berubah, event hilang, alokasi hilang, fungsi menjadi
`SECURITY INVOKER`, trigger dimatikan, grant kolom; ditambah saksi yang mengklaim
tulisan pasca-snapshot bocor atau tidak ada).

## 3. RTO dan RPO

**RTO (terukur, LOKAL).** Gladi melaporkan `measuredRtoMs` = dump + penyediaan
role + restore + verifikasi, tiap fase terpisah; persiapan (migrasi, pengisian)
tidak termasuk.

**RPO adalah sifat kebijakan backup, bukan sesuatu yang diukur gladi.** Ia adalah
selang antara dua dump yang dapat dipakai (ditambah WAL terarsip, yang tidak
dijalankan deployment ini): `deploy/backup/backup-postgres.sh` yang dijalankan
setiap _T_ memberi RPO paling lama _T_ ditambah waktu menyalinnya ke luar situs.
Gladi memulihkan dump yang diberikan; ia tidak memilihnya. RPO produksi adalah
jadwal yang dijalankan operator dan dicatat di log gladi; tidak ada angka yang
diklaim di sini. (`deploy/backup/restore-drill.sh` melaporkan umur backup yang
dipulihkan sebagai `restoreRpoSeconds`: pengamatan satu backup, bukan kebijakan.)

### Pemetaan ke bukti restore gerbang 15

Gerbang 15 ([`alur-pengembangan.md`](alur-pengembangan.id.md) §15, kelompok bukti C,
[ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.id.md)) meminta hasil restore terakhir. Yang disediakan gladi ini, dan yang tidak:

| Butir gerbang 15                           | Asalnya                                                                                                                                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tanggal, pelaku, sumber backup, lingkungan | laporan run `bun run ops:restore-drill` (lokal), atau log gladi bagian 5 (backup nyata)                                                                                                                                    |
| **RTO, terukur**                           | `measuredRtoMs` pada laporan, per fase                                                                                                                                                                                     |
| Pemeriksaan integritas                     | pemeriksaan wajib pada laporan                                                                                                                                                                                             |
| **RPO, terealisasi**                       | **masukan operator, bukan keluaran gladi** (bagian 3 ini): umur backup yang dipulihkan terhadap selang kebijakan, ditulis di log gladi                                                                                     |
| Target RPO dan RTO; usia maksimum hasil    | RPO 24 jam (batas keras 48), **RTO (sementara) 4 jam** sampai drill produksi mengukurnya, hasil paling lama 14 hari ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)) |

Gladi lokal bukan bukti produksi (bagian 4). Hasil gerbang 15 untuk sebuah rilis
adalah gladi produksi bagian 5, atau berita acara gerbang menyatakan ia tidak
dijalankan. Posting hasil sebagai komentar pada issue gerbang 15 dan tautkan dari
berita acara gerbang ([`templates/gate-record.md`](templates/gate-record.id.md)).

## 4. Log gladi

> **LOKAL.** Klaster Docker loopback pada mesin pengembang bersama (PostgreSQL
> 18.x, `pg_dump` 18.6), `fsync` bawaan, data sintetis, tanpa lapisan enkripsi.
> Ini **bukan** angka produksi dan bukan pernyataan kapasitas; angka ini
> membatasi biaya prosedur pada database kecil yang didominasi skema.

Run 23 Nov 2026, empat run, semua `ok`:

| Run     | Reservasi/tenant | Karyawan/tenant | Hari | Tabel | Baris (semua tabel) | Byte dump | dump ms | role ms | restore ms | verifikasi ms | **RTO ms** |
| ------- | ---------------- | --------------- | ---- | ----- | ------------------- | --------- | ------- | ------- | ---------- | ------------- | ---------- |
| kecil 1 | 40               | 6               | 5    | 278   | 3168                | 2.894.580 | 540     | 44      | 6884       | 736           | **8204**   |
| kecil 2 | 40               | 6               | 5    | 278   | 3168                | 2.894.789 | 535     | 41      | 6229       | 690           | **7495**   |
| kecil 3 | 40               | 6               | 5    | 278   | 3168                | 2.894.404 | 535     | 177     | 5747       | 755           | **7214**   |
| sedang  | 300              | 30              | 6    | 278   | 12252               | 3.536.971 | 574     | 42      | 5669       | 748           | **7033**   |

(Tiap run: 2 tenant; run sedang mengisi 810 baris reservasi dan 720 event
kehadiran; run kecil 108 dan 120.)

Membacanya: **restore didominasi skema, bukan baris.** 278 tabel, 1.270 indeks,
298 policy dan 162 trigger memakan sekitar 5,7 sampai 6,9 detik baik database
berisi 3 ribu maupun 12 ribu baris, sehingga empat kali lipat baris tidak menggeser RTO
melampaui derau antar-run (7,0 sampai 8,2 detik). Jangan mengekstrapolasi volume baris dari sini; gladi
berukuran produksi (bagian 5) yang mengukurnya.

Ke-21 pemeriksaan wajib lulus di setiap run, 15 constraint `CHECK` sama setelah
tanda kurung pengelompokan diabaikan (lihat keterbatasan), dan rekonsiliasi
booking pasca-restore melaporkan drift 0 untuk kedua tenant. Role runtime hasil
restore login sebagai `awcms_app` (bukan superuser, bukan `BYPASSRLS`).

**Satu temuan, bukan kegagalan gladi.** `awcms_setup_state` memiliki kolom
`tenant_id` dan tidak punya row-level security, sebelum dan sesudah restore; ia
satu-satunya "tabel tenant tanpa FORCE" di skema. Pemeriksaannya
(`rls_force_no_new_offenders`) hanya gagal pada tabel yang **kehilangan** FORCE
karena restore, jadi gladi hijau; apakah tabel itu perlu dilindungi adalah
pertanyaan terpisah bagi pemiliknya, dicatat di sini, tidak diterima diam-diam.

**Keterbatasan gladi, dinyatakan.**

- Definisi `CHECK` dibandingkan tanpa tanda kurung dan spasi, karena `pg_dump`
  menulis ulang dan restore mem-parse ulang, meratakan grup `AND`/`OR` bersarang
  (15 check hanya beda pengelompokan). Kondisi yang berubah, hilang atau
  bertambah tetap gagal; pengelompokan ulang murni tidak terlihat.
- Sequence dibandingkan "tidak mundur": sequence tidak transaksional, sehingga
  dump boleh membaca nilai yang lebih maju dari snapshot.
- Gladi memakai `pg_dump`/`pg_restore` polos. Ia tidak menguji enkripsi `age`,
  manifes terautentikasi, atau salinan luar situs ADR-0123;
  `deploy/backup/restore-drill.sh` melakukannya, pada backup sungguhan, dan itulah
  yang dijalankan terjadwal.
- Ia tidak menguji pengarsipan WAL atau pemulihan titik waktu (tidak
  dikonfigurasi), replika, atau versi mayor PostgreSQL yang berbeda.
- `security:readiness` tidak dijalankan terhadap database hasil restore oleh
  gladi ini.

## 5. Gladi produksi: runbook operator

Dijalankan operator terhadap backup deployment sungguhan, pada jadwal milik
operator (minimal sebelum setiap rilis mayor dan setelah perubahan apa pun pada
backup, enkripsi atau penyiapan role). Gladi tidak pernah menargetkan produksi.

1. **Pilih backup sungguhan** hasil `deploy/backup/backup-postgres.sh`
   (terenkripsi, dengan manifesnya) yang sudah disalin ke luar situs; catat nama
   artefak dan `sha256`-nya. Memulihkan salinan lokal hanya membuktikan salinan
   lokal.
2. **Klaster scratch, versi mayor PostgreSQL sama dengan produksi**, terisolasi
   dari produksi (tanpa jaringan bersama, tanpa rahasia produksi). Buat role
   lebih dulu: role `awcms_*` bersifat tingkat klaster dan tidak ada di dump.
   Daftar dari produksi (`SELECT rolname FROM pg_roles WHERE rolname LIKE
'awcms\_%'`) dan buat dengan atribut serta default `ALTER ROLE ... SET` yang
   sama (`docs/awcms/environments.md`); pasang password runtime sungguhan seperti
   deployment baru (`ALTER ROLE awcms_app LOGIN PASSWORD '<rahasia>'`).
3. **Restore:** `deploy/backup/restore-postgres.sh <artefak>` (mode gladi, bawaan;
   memverifikasi manifes dan mendekripsi dulu) ke database scratch. Mulai
   pewaktu pada langkah 2 dan hentikan saat langkah 6 lulus: itulah RTO aktual
   deployment ini. **User handle passkey:** `awcms_principals.webauthn_user_handle`
   (`sql/551`) setiap principal adalah `user.id` WebAuthn yang sudah tersimpan di
   dalam authenticator tiap orang, dan sebuah trigger membangkitkannya ulang pada
   INSERT apa pun yang menyalakan trigger. `pg_restore` penuh (skema dan data)
   tidak menyalakannya. `pg_restore --data-only` ke skema yang sudah ada tanpa
   `--disable-triggers`, atau impor principal lewat `INSERT ... SELECT` ke
   instance lain, merotasi semua handle dan diam-diam mematikan semua passkey
   terdaftar (kredensialnya tetap ada, tetapi tak ada assertion yang terpetakan
   kembali ke principal-nya). Setelahnya periksa bahwa handle sama dengan sumber.
   Restore data-only dari dump yang lebih tua dari `sql/1170` ditolak untuk
   `awcms_idempotency_keys` bila memuat jawaban ekspor data subjek berisi baris,
   dengan sengaja (#2417): tinggalkan baris itu.
4. **Migrasi maju:** `bun run db:migrate` pada database hasil restore untuk
   membuktikan rilis saat ini berlaku di atas data hasil restore
   ([`production-preflight-runbook.md`](production-preflight-runbook.md)). Bila
   `sql/1372` berhenti pada akun yang memakai alamat yang sama, `bun run
identity:principals:preflight` menyebutkannya; putuskan seperti di produksi.
5. **Bandingkan** dengan isi produksi pada saat backup bila bisa: jumlah baris
   tabel domain (`awcms_booking_reservations`,
   `awcms_booking_resource_allocations`, `awcms_hr_attendance_events`, tabel
   payroll setelah ada), dan `SELECT relname, relforcerowsecurity FROM pg_class
WHERE relrowsecurity` untuk FORCE.
6. **Verifikasi sebagai role runtime, bukan pemilik:** login sebagai `awcms_app`;
   tanpa konteks tenant tabel tenant harus mengembalikan 0 baris; dengan id tenant
   nyata harus mengembalikan jumlah tenant itu; dengan UUID asing, 0. Lalu jalankan
   rekonsiliasi booking (`GET /api/v1/booking/reservations/reconciliation`,
   booking.md bagian 7.1) untuk setiap tenant aktif: reservasi dan alokasi harus
   kembali dari titik waktu yang sama, `drift` 0. Setelah restore apa pun jalankan
   juga `bun run security:readiness` dengan environment produksi (bukan `.env`
   lokal).
7. **Putar ulang penghapusan, pencabutan, dan penghentian.** Backup masih memuat orang
   yang dihapus setelah backup itu dibuat, akses yang sudah dicabut, dan tidak tahu siapa
   yang meminta berhenti. Sebelum basis data hasil pemulihan melayani siapa pun, hapus,
   cabut, dan hentikan lagi (ADR-0202, ADR-0208, ADR-0209, ADR-0210):
   - hentikan `export-erasures.sh` terjadwal sampai langkah ini berakhir dengan kode keluar
     `0`, atau dengan kode `2` dan salinan yang dijelaskan di bawah: buku catatan hasil
     pemulihan hanya memuat isi cadangan;
   - pesan keluar tetap ditahan sampai langkah ini selesai dan perubahan langkah 8
     diterapkan. Pemulihan dengan `--target` memasang penahanannya (bagian 8). Tanpa itu,
     jangan jalankan job terjadwal yang namanya memuat `dispatch`
     (`ops/awcms-jobs.crontab`);
   - masukkan lebih dulu legal hold yang dipasang setelah backup: pemulihan menghapusnya;
   - ambil daftar `*.erasures.jsonl.age` yang disebut keluaran pemulihan, atau yang terbaru
     yang ditulis SEBELUM pemulihan (setelah bencana, di host lain), beserta berkas `.sha256`
     dan manifest-nya;
   - jalankan perintah sebagai uji coba (dry run), baca jumlahnya, lalu jalankan lagi dengan
     `--apply`:

   - taruh setelan di berkas environment yang hanya bisa dibaca operator (mode `600`),
     supaya kata sandi pemilik tidak ada di baris perintah: `DATABASE_URL` (basis data hasil
     pemulihan sebagai `awcms_app`), `ERASURE_REPLAY_OWNER_DATABASE_URL` (pemiliknya),
     `BACKUP_HMAC_KEY_FILE`, dan `RESTORE_AGE_IDENTITY_FILE`. Hapus berkas itu sesudahnya.

     ```bash
     set -a; . <berkas environment>; set +a
     bun run erasures:replay --list=<daftar> --backup=<dump yang dipulihkan> \
       --actor=<tenant_code>:<tenant_user_id> --apply
     ```

     Sebut satu `--actor` per tenant, yaitu pengguna aktif tenant itu yang bukan salah satu
     orang yang dihapus, dan yang aksesnya tidak diakhiri sesudah backup (pemulihan
     mengembalikan akses itu). Kode keluar `0` berarti tidak ada yang terbuka, `2` ada entri
     yang ditahan, tanpa pelaku yang sah, menyebut tenant yang tidak ada di hasil pemulihan,
     atau harus diperiksa atau diulang manual, `1` ditolak atau gagal. Dry run juga
     mencetak jumlah legal hold aktif. Menjalankan kedua kali tidak mengubah apa pun;

   - sesudah kode keluar `2`, simpan yang dibutuhkan untuk menjalankan lagi **di luar
     `BACKUP_DIR`**, karena di sana retensi akan memangkasnya: daftar dan dump yang
     dipulihkan, masing-masing dengan berkas `.sha256` dan manifest-nya. Saat sebuah hold
     berakhir, jalankan lagi terhadap basis data hasil pemulihan dengan dua berkas yang
     sama. Ekspor per jam boleh dimulai setelah salinan ada. Ekspor itu tidak menyebut entri
     yang masih ditahan, jadi daftar yang disimpan adalah satu-satunya catatannya, dan
     perintah menolaknya sesudah pemulihan cadangan yang lebih baru: bandingkan secara
     manual. Hapus salinan bila tidak ada lagi yang terbuka;

   - usulan retensi yang masih terbuka di backup dihapus datanya tetapi tetap terbuka, karena
     hanya persetujuan beserta pemberitahuannya yang menyelesaikannya (#2405). Usulan itu
     tidak dapat disetujui selama penahanan aktif (`409 OUTBOUND_HOLD_ACTIVE`): urutannya
     replay ini, lalu `outbound:release` (bagian 8), lalu persetujuan. Bila tidak ada
     pemberitahuan yang tercatat (tidak ada di backup, atau dihapus oleh pelepasan),
     jalankan `data-lifecycle:account-erasure-notices:queue` setelah pelepasan dan sebelum
     persetujuan; job itu tidak menemukan alamat lagi dan tidak mengirim apa pun ke orang
     itu;

   - hibah peran, penugasan cakupan bisnis, kredensial mesin, dan hak akses titipan yang
     dicabut setelah backup ada di daftar yang sama dan dicabut lagi (jenis yang berakhiran
     `_revoked`, ADR-0208). Penugasan cakupan yang dihitung `would_widen` adalah batas
     cakupan terakhir orang itu di basis data hasil pemulihan dan dibiarkan. Periksa batas
     yang ia miliki sekarang: berikan dulu lalu cabut yang lama, atau nonaktifkan orangnya.
     Dry run
     membatalkan tiap entri sendiri-sendiri, jadi bila kedua batas cakupan seseorang
     dicabut ia menyebut `would_revoke=2`, sedangkan `--apply` menghasilkan
     `revoked=1 would_widen=1`.
     Bila replay menyatakan sebuah tenant tidak punya pengguna aktif dengan peran owner,
     karena penggantinya diberi peran sesudah backup, berikan lagi sebagai pemilik basis
     data dan catat di log gladi:

     ```sql
     BEGIN;
     SELECT set_config('app.current_tenant_id', '<tenant id>', true);
     WITH granted AS (
       INSERT INTO awcms_access_policies
         (tenant_id, tenant_user_id, role_id, scope_id, reason)
       SELECT tenant_id, '<tenant user id>', id, tenant_id, 'owner granted after a restore'
       FROM awcms_roles
       WHERE tenant_id = '<tenant id>' AND role_code = 'owner'
         AND is_system AND deleted_at IS NULL
       RETURNING id, tenant_id
     )
     INSERT INTO awcms_access_policy_events (tenant_id, policy_id, event_type, reason)
     SELECT tenant_id, id, 'granted', 'owner granted after a restore' FROM granted;
     COMMIT;
     ```

   - kata sandi atau faktor kedua yang berubah sesudah backup juga ada di daftar
     (`password_changed`, `mfa_changed`, ADR-0209). Replay mengambil kata sandi lama di
     semua tenant, dan setelah perubahan MFA juga faktornya dan kode pemulihannya. Orangnya
     memakai "lupa kata sandi". Setelah perubahan MFA, login berikutnya juga meminta faktor
     baru sebelum menerbitkan sesi, apa pun kebijakan MFA tenantnya (lihat "Masuk kembali"
     di bawah). Pesannya baru terkirim bila
     `email:dispatch` berjalan, jadi selesaikan dulu langkah ini: ia memasang lagi supresi
     (untuk daftar dari sebelum `sql/1700`, terapkan supresi di langkah 8). Untuk akun
     tanpa kotak surat yang berfungsi, cetak tautan sekali pakai di server dan serahkan
     langsung atau lewat saluran lain yang Anda percaya. Jangan simpan keluarannya:

     ```bash
     bun run identity:reset-link --tenant=<tenant_code> --user=<tenant_user_id>
     ```

     Jalankan dengan environment aplikasi. Log audit mencatatnya
     (`password_reset_link_issued`). Tidak bisa untuk akun yang tidak aktif atau yang oleh
     tenant hanya boleh masuk lewat single sign-on;

     **Masuk kembali setelah perubahan MFA.** Aplikasi harus berjalan dengan
     `AUTH_MFA_ENABLED=true` dengan kunci MFA-nya terpasang; bila MFA dimatikan,
     login ditolak (403 `MFA_DISABLED`; halaman login menampilkan penolakan umumnya).
     - **Login dengan kata sandi:** masuk di `/login` dengan kata sandi baru. Halaman itu
       menampilkan kode QR, lalu kode pemulihan. Entri autentikator lama dan kode pemulihan
       lama tidak berlaku.
     - **Single sign-on:** callback menjawab 401 `MFA_ENROLLMENT_REQUIRED` dengan
       `mfaEnrollmentToken`. Klien API menyelesaikannya dengan
       `POST /api/v1/auth/mfa/totp/enroll/start` dan `.../enroll/verify`, header
       `X-AWCMS-MFA-Enrollment-Token`. Hari ini belum ada halaman browser untuk langkah
       ini: browser menampilkan JSON-nya.
     - **Single sign-on, dan juga ada di tenant lain:** penyedia identitas satu tenant
       tidak cukup. Tanpa `currentPassword`, `enroll/start` menjawab `PASSWORD_REQUIRED`,
       jadi orang itu lebih dulu mengatur ulang kata sandinya ("lupa kata sandi" atau
       `identity:reset-link`) lalu mengirim yang baru. Bila tenant ini mematikan login
       kata sandi (403 `REAUTHENTICATION_REQUIRED`), ia masuk dengan kata sandi di tenant
       yang mengizinkannya dan mendaftar di sana, atau administrator memasukkan
       identitasnya ke daftar break-glass.
     - **Hanya single sign-on, lewat browser:** minta administrator tenant menambahkan
       identitas itu ke daftar break-glass (`PATCH /api/v1/auth/sso-policy`,
       `breakGlassIdentityIds`; kirim daftar lengkapnya), lalu "lupa kata sandi" dan login
       kata sandi di atas, lalu keluarkan lagi identitas itu dari daftar. Bila administrator
       itu juga terkunci, tenant tanpa login kata sandi punya paling sedikit satu pemilik
       break-glass: pemilik itu lebih dulu masuk dengan kata sandi.
     - Kewajiban ini berasal dari replay. Tanpa langkah 7 tidak ada yang meminta faktor baru
       dan faktor hasil pemulihan masih berlaku, jadi selesaikan langkah 7 sebelum basis data
       melayani siapa pun;

   - berhenti berlangganan, supresi, dan penyingkiran pelanggan newsletter, persetujuan pemasaran WhatsApp yang
     ditarik, serta pembatasan pemrosesan yang diminta atau diterapkan sesudah backup juga
     ada di daftar (ADR-0210) dan dihitung `stopped`, penyingkiran sebagai `erased`. Untuk
     menyingkirkan lagi alamat yang disupresi, tambahkan `EMAIL_RECIPIENT_HASH_KEYS`
     aplikasi ke berkas lingkungan. Penyingkiran di bawah penahanan hukum dibiarkan terbuka
     sebagai `held`, atau `held_withdrawn` bila alamat `pending` atau `active` dihentikan
     langganannya; jalankan lagi setelah penahanan berakhir. Pembatasan yang diulang mencakup semua pemrosesan; bila
     yang diinginkan lebih sempit, cabut lalu catat yang baru. Tidak ada yang dilanggankan lagi atau dicabut pembatasannya: bila orang
     mencabut penghentian sesudah backup, lakukan lagi dengan tangan. Pembatasan yang
     dihitung `manual` adalah pembatasan lama yang lebih sempit di basis data hasil
     pemulihan, atau profil yang sudah digabung: bandingkan dengan permintaan orangnya lalu
     putuskan;

   - entri daftar supresi surel dan WhatsApp yang ditambahkan sesudah backup juga ada di
     daftar (ADR-0210) dan dihitung `stopped`, kecuali entri surel dengan hash tanpa kunci
     (dari sebelum Issue #1663), yang ditinjau di langkah 8. Replay menambah atau memperluas entri di bawah
     hash yang tersimpan dan tidak menghapus apa pun. Tambahkan `EMAIL_RECIPIENT_HASH_KEYS`
     dan `WHATSAPP_RECIPIENT_HASH_KEYS` aplikasi ke berkas lingkungan: tanpa kunci suatu
     entri, ia dihitung `manual`. Entri yang dipulihkan menampilkan
     `repeated after a restore`, bukan alamat atau nomor tersamar;

   - opt-out Telegram dari kontak pelanggan (satu jenis per tujuan) dan tautan chat staf
     yang diakhiri juga ada di daftar (ADR-0210) dan dihitung `stopped`. Tautan yang
     diakhiri replay menampilkan sebab `admin`. Penarikan persetujuan yang diulang dicatat
     dengan metode `operator_withdrawal` dan operatornya, bukan cara orangnya berhenti;
     penarikan `support` yang diulang juga membuat kontak `stopped`. Tidak ada yang di-opt-in atau ditautkan
     lagi;

   - langganan push yang dihapus, penghentian tindak lanjut CRM, dan endpoint bot Telegram
     yang dicabut juga ada di daftar (ADR-0210). Langganan yang diulang kehilangan alamat
     atau token tersimpannya, dan peramban yang masih diinginkan mendaftar lagi.
     Penghentian tindak lanjut yang diulang dicatat atas nama operator dan bersifat
     permanen. Endpoint yang diulang dicabut tanpa panggilan apa pun ke Telegram:
     daftarkan bot itu lagi. Untuk bot yang tidak Anda daftarkan lagi, hapus webhook-nya
     di Telegram secara manual (`deleteWebhook`);

   - ulangi manual yang dihitung `manual`: penghapusan WhatsApp tanpa hash, atau entri
     `password_changed` atau `mfa_changed` yang orangnya tidak ada di basis data hasil
     pemulihan dengan id itu. Orang itu ditambahkan sesudah backup, atau backup-nya lebih
     tua daripada `sql/1372`. Pada kasus kedua akunnya mungkin masih memakai kata sandi
     lama. Daftar akun yang ditautkan sesudah
     backup, dengan peran yang tidak disaring
     row-level security (peran yang dipakai backup):

     ```sql
     SELECT i.tenant_id, u.id AS tenant_user_id
     FROM awcms_principals p
     JOIN awcms_identities i ON i.principal_id = p.id
     JOIN awcms_tenant_users u
       ON u.tenant_id = i.tenant_id AND u.identity_id = i.id
     WHERE p.created_at > '<waktu backup>' AND p.password_hash IS NULL;
     ```

     Tidak ada baris: tidak ada yang perlu dilakukan. Untuk setiap baris, pakai cara manual
     di langkah 8. Untuk WhatsApp, pertahankan
     kunci lama di `WHATSAPP_RECIPIENT_HASH_KEYS` (ADR-0202 menjelaskan kunci yang dirotasi);

   - periksa setiap baris `unknown_tenant` dan `unconfirmed`. Menurut sifatnya keduanya
     tetap terbuka pada setiap run, jadi yang menutupnya adalah pemeriksaan, bukan kode
     keluar; tulis hasilnya di drill log (nomor baris dan temuan, tanpa nomor telepon atau id
     orang). Nomor baris itu baris daftar yang sudah didekripsi:
     - `unknown_tenant`: tenant yang dibuat sesudah backup tidak ada di hasil pemulihan,
       jadi tidak ada miliknya yang perlu dihapus. Pastikan dari catatan operator. Untuk
       jenis `password_changed` dan `mfa_changed`, orangnya bisa juga ada di tenant yang
       dimuat hasil pemulihan, dengan kata sandi lama: cari `id` entri itu di
       `awcms_principals`, dan bila ada pakai cara manual di langkah 8. Tenant tak dikenal
       yang lain berarti daftar atau backup-nya bukan yang Anda maksud;
     - `unconfirmed`: penghapusan WhatsApp bertanggal sebelum backup yang tidak dimuat buku
       catatan hasil pemulihan. Hitung baris `awcms_whatsapp_messages` tenant itu yang
       `recipient_hash`-nya salah satu `recipient_hashes` entri dan dibuat sebelum
       `executed_at`-nya. Tidak ada: tidak perlu apa-apa. Ada: belum ada perintah atau rute
       yang menghapus menurut nomor hari ini, jadi bawa ke petugas pelindungan data sebelum
       basis data melayani siapa pun;
   - catat `generated_at` daftar itu: penghapusan sesudahnya tidak tercantum, jadi periksa
     permintaan yang diterima sejak saat itu.

8. **Tinjau opt-out dan akses secara manual (#2437).** Lebih dulu, yang tidak perlu
   ditinjau: pemulihan dengan `--target` mengakhiri sesi, tautan reset kata sandi, undangan, kode serah
   terima, tantangan MFA, kode tautan Telegram, dan tantangan enrollment OMES yang oleh basis
   data hasil pemulihan masih dianggap bisa dipakai (ADR-0207). Semua orang masuk lagi dan
   undangan yang masih terbuka diterbitkan lagi. Sesudah pemulihan fisik atau `pg_restore`
   manual, lakukan sendiri sebelum basis data melayani siapa pun, sebagai pemiliknya:

   ```bash
   psql --host=<host> --username=<owner role> --dbname=<database> \
     --set=ON_ERROR_STOP=1 --file=deploy/backup/end-restored-access.sql
   ```

   Langkah 7 mengulang penghentian dan penyingkiran newsletter, persetujuan pemasaran WhatsApp yang ditarik,
   pembatasan pemrosesan, supresi surel dan WhatsApp yang ber-hash kunci, serta opt-out dan
   tautan yang diakhiri di Telegram, langganan push yang dihapus, penghentian tindak lanjut
   CRM, serta endpoint bot Telegram yang dicabut. Pemulihan masih
   mengembalikan supresi surel tanpa kunci,
   penonaktifan, keanggotaan grup dan permission peran yang dihapus, akses lain yang
   dicabut, serta kode pemulihan MFA yang sudah dipakai. Daftar
   di langkah 7 tidak memuatnya. Bila basis data yang akan ditimpa masih bisa
   dibaca, jalankan kueri baca-saja ini padanya SEBELUM pemulihan, dengan role yang dipakai
   cadangan, lalu terapkan perubahan yang sama sesudahnya:

   ```sql
   -- access-review: run with psql -v since="'<backup time>'"
   SELECT tenant_id, module_key, action, resource_type, resource_id, created_at
     FROM awcms_audit_events
    WHERE created_at > :since
      AND module_key IN ('identity_access', 'newsletter', 'whatsapp_delivery',
                         'email', 'telegram_engagement', 'telegram_delivery',
                         'tenant_admin')
    ORDER BY created_at;
   -- Dua berikut ini, dan pembatasan: untuk backup atau daftar dari sebelum sql/1580.
   SELECT tenant_id, id FROM awcms_whatsapp_consents WHERE withdrawn_at > :since;
   SELECT tenant_id, id FROM awcms_newsletter_subscribers
    WHERE unsubscribed_at > :since OR suppressed_at > :since;
   SELECT tenant_id, id, profile_id, status FROM awcms_processing_restrictions
    WHERE created_at > :since OR decided_at > :since;
   -- Dua berikut ini: untuk backup atau daftar dari sebelum sql/1700 (replay mencatatnya).
   SELECT tenant_id, id FROM awcms_email_suppression_list
    WHERE created_at > :since;
   SELECT tenant_id, id FROM awcms_whatsapp_suppressions WHERE created_at > :since;
   -- Untuk setiap daftar: supresi surel tanpa kunci tidak pernah didaftar.
   SELECT tenant_id, id, reason FROM awcms_email_suppression_list
    WHERE created_at > :since AND strpos(recipient_hash, ':') = 0;
   SELECT tenant_id, id, status FROM awcms_tenant_users WHERE updated_at > :since;
   SELECT tenant_id, id, status FROM awcms_identities WHERE updated_at > :since;
   SELECT principal_id, id FROM awcms_principal_passkeys
    WHERE updated_at > :since;
   -- Ini dan tautan (bindings): untuk backup atau daftar dari sebelum sql/1900.
   SELECT tenant_id, contact_id, purpose FROM awcms_telegram_engagement_consents
    WHERE action = 'opt_out' AND recorded_at > :since;
   -- Tiga berikut ini: untuk backup atau daftar dari sebelum sql/2200.
   SELECT tenant_id, id FROM awcms_telegram_engagement_endpoints
    WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_push_subscriptions
    WHERE status = 'disabled' AND updated_at > :since;
   SELECT tenant_id, lead_id, kind FROM awcms_crm_follow_up_stop_signals
    WHERE recorded_at > :since;
   SELECT tenant_id, id FROM awcms_telegram_bindings WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_bff_clients WHERE updated_at > :since;
   SELECT tenant_id, id FROM awcms_engagement_sources WHERE updated_at > :since;
   -- Hanya untuk daftar yang ditulis sebelum sql/1330 (replay memberi peringatan bila
   -- daftar tidak memuat pencabutan). Daftar yang lebih baru mengulangnya di langkah 7.
   SELECT tenant_id, id FROM awcms_machine_credentials WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_delegated_access_grants
    WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_access_policies WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_business_scope_assignments
    WHERE revoked_at > :since;
   -- Untuk backup atau daftar dari sebelum sql/1370 (replay memperingatkannya).
   SELECT id FROM awcms_principals WHERE updated_at > :since;
   SELECT tenant_id, identity_id FROM awcms_identity_mfa_factors
    WHERE disabled_at > :since;
   SELECT principal_id, id FROM awcms_principal_mfa_factors
    WHERE updated_at > :since;
   -- Untuk setiap daftar.
   SELECT tenant_id, id FROM awcms_channel_provider_connections
    WHERE updated_at > :since;
   SELECT tenant_id, id FROM awcms_channel_accounts WHERE updated_at > :since;
   SELECT tenant_id, identity_id FROM awcms_identity_mfa_recovery_codes
    WHERE used_at > :since;
   SELECT principal_id, id FROM awcms_principal_mfa_recovery_codes
    WHERE used_at > :since;
   SELECT tenant_id, from_status, to_status FROM awcms_tenant_status_transitions
    WHERE created_at > :since ORDER BY created_at;
   ```

   Kueri itu tidak mencakup pemutusan akun channel, atau apa pun yang dihapus alih-alih ditandai.

   Langkah 7 mengambil kata sandi dan faktor kedua yang berubah. Cara manual, untuk daftar
   atau backup dari sebelum `sql/1370` (replay memperingatkan dan menghitungnya terbuka)
   atau akun yang tidak terjangkau replay:

   - **Kata sandi.** Ubah pengguna tenant
     menjadi `inactive` (`PATCH /api/v1/users/{id}`) dan akhiri sesinya
     (`POST /api/v1/users/{id}/sessions/revoke-all`). Saat orangnya siap, ubah menjadi
     `active` dan minta ia langsung memakai "lupa kata sandi": sampai kata sandi baru
     dipasang, yang lama berlaku lagi. Itu butuh `email:dispatch`, yang selama ditahan hanya
     mengirim reset kata sandi, dan baru setelah langkah 7 selesai. Langkah 7 memasang lagi
     supresi.
     Bila kata sandi itu diganti karena mungkin sudah diketahui orang lain, biarkan akun
     `inactive` sampai orangnya hadir untuk memasang yang baru. Sesudah diaktifkan, baca audit masuk akun itu (`awcms_audit_events`, action
     `login_succeeded` dan `login_failed`).
   - **MFA.** `POST /api/v1/auth/mfa/admin/reset` menghapus faktornya (permission
     `identity_access.mfa_admin.reset`, tidak untuk akun sendiri). Reset saja tidak membuat
     siapa pun mendaftar lagi bila kebijakan MFA tenant tidak memintanya. Untuk
     mewajibkannya, sebagai pemilik basis data, sesudah reset:

     ```sql
     UPDATE awcms_principals
        SET mfa_reenrollment_required_at = now(),
            credential_epoch = credential_epoch + 1,
            selection_token_hash = NULL,
            selection_token_expires_at = NULL
      WHERE id = '<principal id>';
     ```

     `credential_epoch` yang baru mengakhiri sesi orang itu di semua tenant.

   - **Kode pemulihan MFA.** Kode yang dipakai sesudah backup berlaku lagi. Kueri di atas
     menyebut akunnya bila basis data yang akan ditimpa masih bisa dibaca. Reset MFA tiap
     akun itu (di atas), supaya orangnya mendaftar lagi dan mendapat kode baru.
   - **Passkey.** Tidak ada fungsi di repo ini yang menyimpan passkey hari ini.

   Lepaskan penahanan (bagian 8), atau tanpa penahanan jalankan job `dispatch`, hanya
   setelah perubahan ini diterapkan.

   Keluarannya hanya id. Bila basis data itu hilang, tinjauan ini tidak bisa dilakukan dari
   basis data: ambil yang bisa dari penyedia (WhatsApp, email), dan beri tahu tenant periode
   yang terdampak.

9. **Catat** di log gladi: tanggal, artefak dan `sha256`, umur backup (RPO yang
   teramati pada backup itu) dan RPO kebijakan, RTO terukur per fase, volume data,
   siapa yang menjalankan, dan setiap selisih. Hancurkan klaster scratch.

Tambahan payroll (berlaku setelah #957 mendarat; pemeriksaannya `deferred` pada
laporan sampai saat itu, bagian 6):

- simpan setiap key id yang masih dibutuhkan backup yang dapat dipulihkan di
  **kedua** key ring enkripsi dan hash (ADR-0137 bagian 2 dan 6): sebelum
  menjatuhkan sebuah key id, kueri prefiks `keyId` pada `account_ciphertext` di
  database **dan di setiap backup yang disimpan**;
- gladi restore **tanpa** key ring (reveal dan re-enkripsi harus gagal tertutup;
  baca bertopeng berfungsi) dan **dengan** key ring (reveal berfungsi, ciphertext
  yang terikat AAD terautentikasi);
- jalankan rekonsiliasi payroll (hr-payroll.md bagian 14) setelah kehadiran,
  komisi dan payroll dipulihkan dari titik waktu yang sama;
- tunjukkan bahwa orang yang sudah dihapus tetap terhapus setelah putar ulang langkah 7.
  Pertanyaan L-P8 sudah dijawab: backup terenkripsi kedaluwarsa sendiri, dan penghapusan
  diulang setelah pemulihan (`bun run erasures:replay`).

## 6. Payroll: ditunda, dengan titik kaitnya

Kontrol payroll di atas adalah bagian #968 yang memerlukan akun pembayaran dan
key ring, yakni #957. Ia hadir di setiap laporan sebagai `deferred`, tidak pernah
absen dan tidak pernah dihitung lulus (`PAYROLL_DEFERRED_CHECKS` di
`scripts/lib/restore-drill.ts`):

| Pemeriksaan tertunda                   | Kontrak                                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| `payroll_key_ring_retention`           | setiap key id yang dibutuhkan backup yang dapat dipulihkan ada di key ring enkripsi dan hash |
| `payroll_restore_without_key_ring`     | reveal dan re-enkripsi gagal tertutup, baca bertopeng berfungsi                              |
| `payroll_restore_with_key_ring`        | reveal berfungsi, ciphertext terikat AAD terautentikasi                                      |
| `payroll_reconciliation_after_restore` | rekonsiliasi payroll setelah kehadiran, komisi dan payroll dipulihkan ke satu saat           |

**Titik kait untuk #957:** tambahkan seed payroll ke
`scripts/lib/restore-drill-seed.ts` (akun pembayaran sintetis di bawah key ring
**sekali pakai**, bukan kunci sungguhan), tambahkan ID pemeriksaan ke
`REQUIRED_CHECK_IDS` dan implementasikan di `scripts/lib/restore-drill-verify.ts`,
lalu pindahkan entri dari `PAYROLL_DEFERRED_CHECKS`. Daftar gangguan pada tes
integrasi adalah tempat gangguan "key ring hilang" dan "key id salah". Sampai
saat itu pemeriksaannya tetap `deferred`.

## 7. Hal terbuka

- Gladi produksi (bagian 5) belum dijalankan: ia memerlukan deployment dan backup
  operator.
- Target RPO 24 jam (ADR-0197) diberikan jadwal harian; RTO (sementara) 4 jam belum terukur sampai drill produksi pertama.
- Pemilik `awcms_setup_state` memutuskan apakah ia memerlukan row-level security.

## 8. Penahanan pesan keluar (Issue #2437)

`restore-postgres.sh --target` memasang `awcms.outbound_hold` sebelum memulihkan
(ADR-0204, `deploy/backup/README.md`). Selama aktif, job pengirim tidak mengirim
apa pun, `booking:reminders:dispatch` tidak mengantrekan apa pun, dua job
penghapusan profil otomatis (`data-lifecycle:erasure-notices:queue` dan
`data-lifecycle:retained-profile-anonymization:run`) tidak memberi tahu dan tidak
menghapus siapa pun, `data-lifecycle:account-erasure-notices:queue` tidak memberi
tahu siapa pun, tidak satu pun usulan retensi akun dapat disetujui, dan poll
worker OMES menjawab `idle`. Lalu:

1. **Sampai dilepas, hentikan `crm-follow-up:dispatch`,
   `omnichannel-inbox:sla`, dan `channel-accounts:authorization-notice`**: yang mereka antrekan selama penahanan akan dikirim
   setelah dilepas. Pemberitahuannya untuk staf; satu pemberitahuan berulang atau
   terlambat sesudah pelepasan adalah keterbatasan yang diketahui.
2. Jalankan `erasures:replay --apply` (bagian 5, langkah 7), lalu terapkan
   perubahan langkah 8. Replay menulis hasilnya pada penahanan: pelepasan
   menunggunya, dan meminta `--accept-open` bila ada entri yang tersisa terbuka
   (kode keluar `2`). Sesudah run yang gagal (kode keluar `1`) pelepasan menunggu
   lagi. Sebelum menghapus apa pun, replay menolak penahanan yang waktu mulainya
   tidak terbaca atau yang tidak boleh ditulis peran pemiliknya.
3. **Sebelum dilepas, jalankan `blog:publish:scheduled` sekali, dan
   `booking:reminders:dispatch` sekali.** Yang pertama menerbitkan artikel yang
   jatuh tempo sebelum pemulihan tanpa posting sosial otomatis (dihitung sebagai
   `socialSkippedByHold`; posting manual bila diinginkan). Bila baru dijalankan
   sesudah pelepasan, ia mempostingnya untuk kedua kali. Yang kedua mencatat
   intent pengingat, agar pelepasan bisa membatalkan yang sudah jatuh tempo.
4. **OMES, sebelum dilepas.** Penahanan maupun pelepasan tidak mengubah antrean
   OMES. Di `/admin/omes/operations` dan `/admin/omes/jobs`, cocokkan setiap
   permintaan `approved` tanpa job, serta setiap job `queued`, `leased`, atau
   `running`, dengan apa yang menurut server terkelola sudah dikerjakan sesudah
   backup. Batalkan job `queued` yang sudah dijalankan. Permintaan `approved`
   tanpa job tidak bisa ditarik lewat aplikasi dan diambil pada poll pertama:
   kecuali menjalankannya lagi diterima oleh orang yang berwenang menyetujuinya,
   biarkan worker server itu berhenti, atau cabut pendaftarannya. Periksa dengan
   cara yang sama sebelum mengulang job `failed`.
5. `bun run outbound:release --actor=<tenant_code>:<tenant_user_id>` sebagai
   pemilik basis data. Ia membatalkan antrean yang dibuat sebelum pemulihan
   dimulai, pengingat booking yang sudah jatuh tempo, dan delivery tertunda milik
   consumer yang akan mengirim lagi. Koreksi kehadiran yang sudah disetujui tetap
   diterapkan karena memengaruhi gaji: pemohonnya bisa menerima email hasilnya dua
   kali. Pemberitahuan sebelum penghapusan otomatis yang masih antre di backup
   dibatalkan seperti email lain, dan catatannya dihapus: run berikutnya dari job
   pemberitahuan memberi tahu orangnya lagi, dan penghapusan menunggu 72 jam sejak
   itu. Pemberitahuan sesudah yang masih antre di backup dibatalkan dan tidak
   diulang. Setujui usulan retensi yang ditinggalkan terbuka oleh replay hanya
   setelah langkah ini. Bila replay sama sekali tidak bisa
   dijalankan, `--without-replay --reason=<teks>` tetap melepas dan diaudit:
   orang yang sudah dihapus bisa kembali. Jangan menaruh data pribadi di alasan.
6. **Verdict OMES yang dilewati.** Pelepasan membiarkan permintaan dari delivery
   yang dilewati tetap `requested`. Sebagai pemilik basis data, per tenant, dalam
   satu transaksi:

   ```sql
   SELECT set_config('app.current_tenant_id', '<tenant id>', true);
   SELECT id, consumer_name, event_id, created_at
   FROM awcms_domain_event_deliveries WHERE last_error_code = 'restore_hold';

   -- Hanya untuk delivery yang verdict-nya memang harus diterapkan:
   UPDATE awcms_domain_event_deliveries
   SET status = 'pending', next_attempt_at = now(), last_error_code = NULL,
       last_error_message = NULL, updated_at = now()
   WHERE id = '<delivery id>' AND status = 'skipped'
     AND last_error_code = 'restore_hold';
   ```

7. **Social publishing.** Job `needs_reconciliation` tidak dibatalkan: hasilnya
   sudah tidak diketahui sejak di backup. Buka publikasinya di
   `/admin/social-publishing`, cari posting itu di akun penyedia, dan batalkan
   publikasinya bila sudah ada; ulangi job-nya (dengan konfirmasi bahwa ia
   mungkin sudah terbit) hanya bila tidak ada. Job yang dibatalkan oleh pelepasan
   juga bisa jadi sudah terbit sesudah backup: cocokkan akun penyedia dengan job
   yang dibatalkan sebelum ada yang menerbitkannya lagi.
8. **Juga dari keadaan yang dipulihkan, tidak ditahan.** Bot Telegram engagement
   dengan perubahan webhook tertunda (`set` atau `delete`, tampak pada botnya)
   menerapkannya setelah dilepas: periksa dulu. `tenant-domain:dns:sync` menulis
   record untuk subdomain yang dipulihkan dan tidak menghapus apa pun: hapus lagi
   yang sudah dihapus sesudah backup. `news-media:reconcile` bisa menghapus objek
   yang diunggah sesudah backup: hentikan sampai itu diperiksa.
   `social-publishing:token-exchange` dan `social-publishing:token-refresh` juga
   tidak ditahan: keduanya memanggil penyedia dengan token dari backup. Penyedia
   yang merotasi refresh token bisa menolak token basi dari backup lama, lalu
   grant itu berakhir selama penahanan; otorisasi ulang akun tersebut.
   Satu-satunya refresher yang terdaftar saat ini, Instagram, tidak merotasi
   refresh token.

Isi satu baris di log gladi untuk setiap pemulihan:

> Penahanan keluar: dipasang pada ______ / **tidak dipasang**
> (`--without-outbound-hold`, alasan ______; semua job pengirim dihentikan oleh
> ______ sampai ______). Dilepas pada ______ oleh (peran) ______.
