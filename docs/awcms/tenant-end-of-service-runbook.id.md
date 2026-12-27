🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](tenant-end-of-service-runbook.md)

<!-- i18n-source-hash: sha256:40342a7303f030959e36f6ed68d0e893b369b9cc8e235f9d1b099c68d86ef20b -->

# Mengakhiri layanan sebuah tenant (runbook)

Untuk operator platform. Aksinya `POST /api/v1/tenants/{id}/end-service` (izin
platform `tenant_admin.tenant_lifecycle.retire`, header `Idempotency-Key`, isi
`{ "reason": "..." }`). Tidak ada layarnya, sama seperti suspend dan restore.
Sumber: ADR-0201 bagian 3 dan Issue #1698; masa simpannya adalah bacaan proyek
sendiri atas hukum, bukan nasihat hukum.

## Siapa yang memegang izinnya

Migrasi hanya memberikan `retire` ke peran `owner` tenant setup. Bila tenant
platform Anda tenant lain, berikan di sana ke peran buatan sendiri lewat
administrasi peran (`POST /api/v1/roles/{id}/permissions`; peran sistem `owner`
tidak bisa diubah), lalu tetapkan peran itu ke operator. Job backfill izin tidak
memberikan izin platform.

- Masukkan juga `restore` ke peran itu, dan `disable` bila operatornya menangguhkan
  tenant. Memulihkan tenant yang layanannya sudah berakhir butuh `restore` dan
  `retire`, dan dua izin pertama juga hanya diberikan ke `owner` tenant setup.
- Tidak ada yang bisa menetapkan peran untuk dirinya sendiri, jadi perlu orang
  kedua. Owner yang juga ingin memegang peran itu mendapatkannya dari orang kedua.
- Dengan `IDENTITY_ACCESS_GRANTER_BOUND_MODE=enforce`, izin pertama ke peran itu
  dan penetapan pertamanya harus dilakukan owner yang peran `owner`-nya berlaku
  untuk seluruh tenant.

## Yang dilakukan aksi ini

- Tenant menjadi `inactive`: semua sesi dan kredensial mesinnya ditolak sejak
  permintaan berikutnya, dan situs publiknya berhenti. Satu pengecualian: sesi
  yang masih terbuka tetap boleh membaca pengaturan tenant sendiri
  (`tenant_admin.tenant_settings.read`), sama seperti saat disuspend.
- `service_ended_at` diisi dari jam basis data. Masa simpan baris tenant itu
  sendiri dihitung darinya. Hanya aksi ini yang mengisinya: suspend tidak, dan
  tanggalnya tidak bisa dikirim atau digeser siapa pun.
- Aksi ini **tidak** menghapus atau menganonimkan apa pun. Penganoniman nama
  belum dibangun.
- Job retensi tetap berjalan untuk tenant yang sudah berakhir, jadi data yang
  masanya habis tetap dipurge kecuali ditahan legal hold.

## Sebelum mengakhiri

Lakukan selagi tenant masih dilayani. Tenant yang disuspend juga terkunci, jadi
lakukan **sebelum** suspend. Sesudah berakhir, tidak ada orang di dalam tenant
yang bisa masuk, dan operator platform tidak punya route yang mengerjakan ini
untuknya.

1. **Beri tahu tenant** tanggalnya dan minta ia mengambil yang dibutuhkan:
   laporan, ekspor, dan catatan yang wajib ia simpan sendiri (pajak, penggajian,
   faktur). Kewajiban menyimpannya tetap pada tenant.
2. **Permintaan subjek data yang terbuka:** jawab atau serahkan setiap permintaan
   akses dan penghapusan. Ekspor adalah kewajiban tenant dan butuh penggunanya
   sendiri.
3. **Legal hold:** minta tenant menahan semua yang dibutuhkan sengketa, audit,
   atau klaim. Hold yang sudah ada tetap berlaku sesudah layanan berakhir.
4. **Gaji dan uang:** selesaikan atau batalkan putaran gaji yang terbuka, komisi
   belum dibayar, persetujuan terbuka, dan pembayaran tertunda.
5. **Cadangan:** pastikan ada cadangan yang baru, seperti sebelum perubahan besar
   lainnya.

## Bila pengakhiran itu keliru

`POST /api/v1/tenants/{id}/restore` melayani tenant lagi dan menghapus tanggalnya.
Untuk tenant yang sudah berakhir, pemanggil butuh
`tenant_admin.tenant_lifecycle.retire` selain `restore`; bila tidak, jawabannya
`403 SERVICE_END_AUTHORITY_REQUIRED`.
Pengakhiran berikutnya mencatat tanggal baru. Suspend atas tenant yang sudah
berakhir ditolak (`409 TENANT_SERVICE_ENDED`); pulihkan dulu.
