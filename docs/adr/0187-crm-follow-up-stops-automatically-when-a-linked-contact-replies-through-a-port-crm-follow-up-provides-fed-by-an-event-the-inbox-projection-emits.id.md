🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](0187-crm-follow-up-stops-automatically-when-a-linked-contact-replies-through-a-port-crm-follow-up-provides-fed-by-an-event-the-inbox-projection-emits.md)

<!-- i18n-source-hash: sha256:5639049c12ce6c09334eed538ee0f8b2891894d6220d3b1f3613248d8c193309 -->

# ADR-0187 — Follow-up CRM berhenti otomatis ketika kontak yang tertaut membalas, lewat port yang disediakan `crm_follow_up`, diumpan oleh event yang dipancarkan proyeksi inbox

- **Status:** Diterima
- **Tinjauan:** diterima pemilik pada 2026-12-08 dengan rekomendasi pada tiap pertanyaan terbuka; jawabannya ada di bagian Keputusan pemilik. Perubahan ini tanpa kode dan tanpa migrasi. **Bertumpuk di atas PR #1852** (ADR-0186) hanya agar indeks ADR tidak konflik; kedua ADR tidak berkaitan. Implementasi menyusul setelah rantai scope crm (#1813/#1814) merge.
- **Tanggal:** 2026-12-08
- **Pengambil keputusan:** ahliweb (pemilik). Diputuskan 2026-12-08 00:16 WIB, tercatat di Issue #1485: bangun O2 (`CrmFollowUpStopPort`: berhenti otomatis saat lead membalas atau mencabut consent; produsen pertama adalah proyeksi omnichannel-inbox) lewat ADR; **O1 (pengiriman ke lead) tetap ditunda** sampai ada satu ADR per kanal. Implementasi menyusul setelah rantai scope crm (#1813/#1814, ADR-0181 dan ADR-0183) merge.
- **Terkait:** Issue [#1485](https://github.com/ahliweb/awcms/issues/1485), [ADR-0159](0159-crm-follow-up-is-a-rule-versioned-staff-task-cadence-that-stops-on-lead-signals-and-notifies-only-through-the-existing-email-port.id.md) (modulnya; pertanyaan terbuka O1 sampai O3 dan catatan keputusan K19.6 sampai K19.8), [ADR-0183](0183-crm-follow-up-tasks-rules-and-stop-signals-inherit-the-business-scope-of-their-lead.id.md) (task dan stop signal mewarisi scope lead), [ADR-0181](0181-crm-lead-access-is-confined-by-the-business-scope-of-its-pipeline-evaluated-at-the-chokepoint-with-uniform-refusal.id.md), [ADR-0160](0160-omnichannel-inbox-is-a-rebuildable-body-free-staff-work-projection-over-verified-envelopes.id.md) (proyeksi inbox), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.id.md) bagian 6 dan invarian I7 (`contact_link_evidence`: hanya tautan deterministik), [ADR-0134](0134-descriptor-declared-domain-event-consumers.id.md) (consumer yang dideklarasikan descriptor dan ledger efek), [ADR-0013](0013-extension-layers-and-boundary-model.id.md) (lapisan ekstensi dan model batas: modul System tidak mengonsumsi kapabilitas domain).

## Konteks

ADR-0159 bagian 5 mendefinisikan tujuh jenis stop. Tiga (`converted`, `lost`, `merged`) datang dari event `crm_leads`. Empat lainnya (`reply_received`, `consent_withdrawn`, `sender_blocked`, `manual`) hari ini dicatat **oleh staf lewat API**, dan ADR-0159 O2 serta keputusan K19.7 (24 November 2026) menyatakan semuanya akan datang "lewat port setelah batas inbound ada", diadmisi "bersama produsen pertamanya": pertama event balasan omnichannel, lalu pencabutan consent kanal. Inbox kini sudah ada (#1164, ADR-0160). Yang dilakukan kode hari ini, diverifikasi pada `origin/main`:

- **Penulisnya ada dan benar.** `recordStopSignal` (`crm-follow-up/application/task-engine.ts`) mengambil advisory lock per-(tenant, lead), menyisipkan fakta stop append-only, membatalkan setiap task open atau escalated dan setiap notice pending dengan alasan `stop_<kind>`, dan sebuah trigger menolak insert task untuk lead yang sudah berhenti (`sql/369`). Stop dari event lead unik pada `(tenant, source event, kind)`.
- **Tabelnya tidak dapat memuat stop balasan otomatis.** `awcms_crm_follow_up_stop_signals` punya CHECK yang membolehkan `source = 'lead_event'` hanya untuk `converted`/`lost`/`merged` dan `source = 'staff'` hanya dengan `recorded_by` tanpa source event. Baris `reply_received` dari event tidak memenuhi kedua cabang.
- **Inbox adalah modul System dan tidak mengenal lead.** `omnichannel_inbox` bertipe `system`, bergantung pada `channel_accounts`, dan memproyeksikan envelope inbound terverifikasi menjadi satu percakapan per (jenis sumber, referensi opak): id kontak Telegram yang berlingkup akun atau id submission website. Ia punya interpretasi yang layak tetap di satu tempat: apa itu inbound setelah jawaban terakhir, perubahan customer-state hanya berlaku bila sequence event-nya lebih baru, penarikan bersifat terminal. Ia **tidak** menerbitkan domain event apa pun hari ini.
- **Kontak ke lead adalah tautan deterministik yang dapat dicabut.** `contact_link_evidence` (`crm_leads`, `sql/464`) mengikat lead, akun kanal, dan referensi kontak opak dengan metode dari daftar **tertutup** (`first_party_form`, `reply_to_addressed_message`), dapat dicabut di tempat dan diputus oleh erasure. ADR-0148 bagian 6 dan I7 melarang pencocokan fuzzy, berbasis username, atau berbasis enrichment.
- **Aturan arah.** Modul System tidak mengonsumsi kapabilitas domain (ADR-0013; header `media-library/module.ts` mencatat aturan yang sama untuk port-nya sendiri). Karena itu inbox tidak dapat memanggil `crm_follow_up` atau `crm_leads`, apa pun nama port-nya. `crm_follow_up` adalah modul domain yang sudah mengonsumsi `crm_lead` dan sudah berlangganan event modul lain.
- **Bahaya waktu yang tercatat.** Urutan "penarikan menang" yang memakai `now()` itu salah; ia harus memakai nilai monoton urutan-commit yang diambil di bawah kunci. Identity sebuah sequence terlihat saat COMMIT, bukan saat INSERT, sehingga consumer tidak boleh mengira ia melihat setiap sequence yang lebih rendah (ADR-0077).

## Keputusan

### 1. Port disediakan oleh `crm_follow_up`; inbox mengumpankannya lewat event, bukan panggilan

`CrmFollowUpStopPort` dideklarasikan di lahan netral, `src/modules/_shared/ports/crm-follow-up-stop-port.ts`, tanpa mengimpor modul mana pun. `crm_follow_up` **menyediakannya** (kapabilitas `crm_follow_up_stop`); adapternya pembungkus tipis `recordStopSignal`, satu-satunya jalur tulis. Ia berkunci **kontak**, karena produsen mengenal akun kanal dan referensi kontak opak dan tidak pernah lead:

`recordContactStop(tx, { tenantId, channelAccountId, contactRef, kind, sourceEventId, sourceSequence, occurredAt }) -> { leads: number, stopped: number, replayed: number }`

dengan `kind` dibatasi `reply_received`, `consent_withdrawn` dan `sender_blocked`. Hasilnya membawa hitungan, tidak pernah id lead, sehingga produsen tak dapat mengetahui lead mana yang ada.

**Siapa memanggil siapa.** Produsen pertama, proyeksi inbox, **memancarkan** domain event tanpa isi pesan, dan `crm_follow_up` mengonsumsinya lewat consumer baru yang dideklarasikan descriptor `crm_follow_up.contact_signals` yang memanggil port. Jadi ketergantungan mengarah dari modul domain ke event modul System, tidak pernah sebaliknya, pola consumer yang ada dipakai ulang (ledger efek ADR-0134 membuat consumer idempoten per event), dan produsen in-process di masa depan yang boleh bergantung pada `crm_follow_up` (modul domain) boleh memanggil port langsung.

### 2. Produsen pertama: satu event turunan dari proyeksi inbox

Ketika proyeksi menerapkan inbound terverifikasi pada sebuah percakapan, ia menambahkan `awcms.omnichannel_inbox.conversation.contact_replied` (versi 1.0) lewat `appendDomainEvent`. Payload, tanpa isi pesan dan hanya id: `sourceKind`, `channelAccountId`, `contactRef` (referensi opak yang sudah dibawa event sumber), `sourceEventId`, `inboundAt`. Tidak pernah isi pesan, nama, id Telegram, atau nilai kontak. Agregatnya adalah percakapan, sehingga order key yang ada menjaga event satu percakapan tetap berurutan.

- **Sekali per event sumber.** Ia dipancarkan ketika inbound diterapkan untuk pertama kali dan **tidak pernah pada rebuild atau replay** (rebuild memutar ulang event menurut nilai dan tidak boleh memancarkan ulang). Consumer tetap idempoten lewat kunci alami bagian 5.
- **Hanya inbound.** Respons staf, gema outbound, dan notice tidak pernah menghasilkannya. Hanya envelope inbound terverifikasi (interaksi Telegram, submission website) yang menghasilkannya, sebagaimana sudah didefinisikan proyeksi.
- **Inbox tetap tidak menyentuh lead.** Ia tidak membaca tabel `crm_*` dan tidak mengenal lead. Bila deployment tak punya `crm_follow_up`, event tak punya consumer dan hanya memakan satu baris outbox.
- **Verifikasi sebelum membangun.** Hak append role dispatcher diperiksa di slice S2. Bila tak punya, grant ditambah di bawah aturan role ADR-0160; bila ditolak, cadangannya adalah opsi C di bagian Opsi yang ditolak, bukan jalan pintas.

### 3. Kontak ke lead: hanya lewat bukti tautan aktif

Di dalam consumer, `crm_follow_up` bertanya ke `crm_leads` lewat `CrmLeadPort` yang ada (kapabilitas `crm_lead`, aktor sistem, hanya id) untuk metode **baca-saja** baru `listLeadIdsLinkedToContact(tx, tenantId, channelAccountId, contactRef)`. Ia mengembalikan id lead dengan tautan **aktif**: tidak dicabut, tidak dihapus erasure, lead terbuka (tidak merged, tidak teranonimkan), tenant sama (kunci tenant komposit). Kontak tanpa tautan tidak menghentikan apa pun dan **bukan galat**: kebanyakan inbound bukan dari lead. Tak ada kecocokan yang ditebak. Tautan dengan metode di luar daftar tertutup tidak dapat ada (CHECK), dan username atau nama tampilan tidak pernah menjadi bukti.

### 4. Apa yang dihitung sebagai balasan: berurutan setelah cadence dimulai, oleh nilai monoton

Balasan dihitung untuk sebuah lead hanya bila ia berurutan **setelah event yang memulai cadence**, dan urutannya adalah `event_sequence` domain event (nilai monoton urutan-commit), tidak pernah `now()` dan tidak pernah timestamp provider. Dua konsekuensi yang harus dipegang tes pada kedua urutan pemrosesan:

1. Balasan yang berurutan **sebelum** event pemicu lead (misalnya pesan yang justru membuat lead lewat `reply_to_addressed_message`) tidak pernah menghentikan cadence lead itu. Tanpa aturan ini task pertama lead dibatalkan oleh pesan yang membuatnya.
2. Balasan yang berurutan **sesudah** selalu menghentikannya, **event mana pun yang diproses consumer lebih dulu**. Baris stop membawa `source_event_sequence` dan penjaga pembuatan task membandingkannya dengan sequence event pemicu, sehingga balasan yang mendahului event lead dalam pemrosesan tetap menang. Sequence terlihat saat commit, sehingga consumer tidak pernah mengira telah melihat setiap sequence yang lebih rendah; ia membandingkan dua nilai yang dipegangnya.

### 5. Baris stop: pelebaran CHECK, satu kunci alami, satu lock

Sebuah migrasi (nomor diambil saat implementasi dari rentang yang dicadangkan orchestrator; tak ada di sini) melebarkan CHECK source: `source = 'inbound_event'` diizinkan hanya dengan source event id, tanpa `recorded_by`, `source_event_sequence` non-null, dan kind di antara (`reply_received`, kelak `consent_withdrawn`). Indeks unik `(tenant, source event, kind)` sudah membuat replay menjadi no-op; event yang menyebut beberapa lead menulis satu baris **per lead**, sehingga kuncinya menjadi `(tenant, source event, kind, lead)`. Penulisan berjalan di bawah advisory lock per-(tenant, lead) yang sama seperti setiap stop lain, sehingga balasan, stop dari event lead, dan re-check dispatch terserialisasi. Stop bersifat permanen (O3, tak berubah): pesan berikutnya atau opt-in ulang tidak pernah memulai ulang cadence.

### 6. Scope, audit, pekerjaan berjalan, dan isolasi kegagalan

- **Scope (ADR-0183).** Consumer adalah aktor sistem dan tidak melihat scope seseorang; efeknya dibatasi oleh lead: setiap stop diberi cap pipeline id lead seperti setiap stop signal (set-once, ADR-0183 bagian 1), sehingga orang yang terkungkung melihat stop balasan hanya untuk lead brand yang ia liput, dan `GET /leads/{id}/stop-signals` mempertahankan `404` seragamnya. Produsen tak mengetahui apa pun (hanya hitungan). Kontak yang tertaut ke lead dua brand menghentikan keduanya; stop adalah fakta tentang balasan kontak itu sendiri, bukan keputusan scope.
- **Audit.** Satu baris audit per stop yang **diterapkan**: action `crm_follow_up.stop_signal.recorded`, severity `warning` (setara stop staf), jenis aktor sistem, source `omnichannel_inbox`, id lead, kind, id event sumber, dan jumlah task serta notice yang dibatalkan. Tidak pernah referensi kontak, isi pesan, atau nama. Event yang di-replay tidak menulis baris kedua.
- **Task berjalan.** Task open dan escalated serta notice pending dibatalkan dengan alasan `stop_reply_received`. Notice yang sudah diserahkan ke outbox e-mail dilaporkan terkirim, tidak ditarik (ADR-0159 bagian 6). Task yang diselesaikan seseorang pada saat yang sama mengikuti aturan versi yang ada (`409`); task tertutup tetap tertutup. Run dispatch yang sedang berjalan memeriksa ulang stop di bawah lock yang sama sebelum memberi notifikasi.
- **Isolasi kegagalan.** Dispatcher menjalankan setiap consumer per tenant per event di dalam transaksi tenant itu. Di consumer, setiap lead dihentikan dalam savepoint-nya sendiri, sehingga kegagalan satu lead hanya me-rollback lead itu; event yang terus gagal di-retry dan dikarantina menurut aturan runtime dan **tidak pernah** menghentikan tenant lain atau event berikutnya. S1 memverifikasi klaim itu terhadap runtime dengan tes poison-event sebelum bergantung padanya; bila runtime menghentikan consumer pada poison event, itu diperbaiki lebih dulu.
- **Status modul.** Seperti stop lead (audit LOW-2 dari #1266): stop dicatat selama saklar deployment menyala, bahkan ketika modul atau saklar tenant mati, sehingga stop tetap menang ketika modul dinyalakan lagi. Dengan inbox mati tak ada event dan stop staf tetap satu-satunya jalur; dengan `crm_follow_up` mati event tak punya consumer.
- **Lag terbatas dan terlihat.** Balasan sampai ke cadence setelah proyeksi dan dispatcher berjalan; sampai saat itu notice jatuh tempo masih bisa keluar, dan re-check dispatch tidak dapat melihat balasan karena ia membaca stop, bukan inbox. Antrean staf sudah menampilkan inbound itu di inbox. Ini diterima dan dinyatakan, tidak disembunyikan.

### 7. Batas dengan O1 dan dengan consent

- **O1 tetap ditunda.** Tak ada yang mengirim ke lead di sini. Port mencatat stop dan membatalkan pekerjaan staf; tak ada langkah yang ditambahkan ke cadence mana pun. Pemeriksaan ulang consent saat penjadwalan dan saat dispatch milik ADR outbound per kanal.
- **Pencabutan consent adalah produsen berikutnya, bukan slice ini.** `consent_withdrawn` dan `sender_blocked` memakai ulang port dan baris stop dan datang dalam slice sendiri. Keduanya **tidak** diumpan oleh aturan customer-state inbox, yang hanya menghitung purpose `support` untuk menentukan apakah percakapan dapat dijawab. Apakah penarikan consent `transactional` atau `marketing` juga menghentikan cadence staf adalah pertanyaan lain, yaitu Keputusan pemilik 2.

### 8. Slice, tes, dan audit keamanan

**S0** ADR ini. **S1** port netral, metode baca `CrmLeadPort`, consumer, CHECK dan `source_event_sequence`, penjaga urutan, audit, tes poison-event. **S2** pemancaran inbox, entri registry event dan kanal AsyncAPI, dan pemeriksaan hak append. **S3** produsen pencabutan consent. Ketiganya dimulai setelah rantai scope (#1813/#1814) merge. Masing-masing PR sendiri; `awcms-security-auditor` meninjau S1 (penulis otomatis baru atas stop high-risk, pembacaan lintas modul baru).

Tes mutasi, masing-masing harus memerah bila kontrolnya dirusak:

- terima tautan yang dicabut, dihapus erasure, atau lead-nya merged: stop mendarat di lead yang salah;
- cocokkan kontak tanpa bukti: stop mendarat tanpa tautan;
- hapus urutan sequence: pesan yang membuat lead membatalkan task pertamanya; lalu rusak ke arah sebaliknya, sehingga balasan yang mendahului event lead gagal menghentikan (**kedua urutan pemrosesan**);
- pancarkan event saat rebuild: muncul baris stop kedua atau baris audit kedua;
- masukkan referensi kontak, isi pesan, atau id lead ke payload event, baris audit, hasil port, atau galat;
- hapus savepoint per lead: satu lead yang gagal memblokir lead lain dari event yang sama;
- hapus lock per lead: dispatch bersamaan memberi notifikasi pada lead yang sudah berhenti;
- biarkan respons staf atau gema outbound menghasilkan event;
- lebarkan CHECK source untuk kind lain atau tanpa sequence: penulisan SQL langsung berhasil;
- lewati cap pipeline: orang yang terkungkung melihat stop balasan brand lain.

Tes terikat role login sebagai role worker sungguhan, bukan superuser.

## Opsi yang ditolak

- **A: inbox memanggil port langsung dalam transaksinya.** Melanggar ADR-0013 (modul System memanggil modul domain), menjalankan penulisan follow-up di bawah grant consumer inbox, dan mengikat keberhasilan proyeksi pada penulisan CRM: satu lead yang gagal akan me-rollback proyeksi untuk semua.
- **B: port berkunci id lead, dipanggil oleh siapa pun yang mengenal lead.** Tak ada produsen System yang mengenal lead, dan resolusi kontak-ke-lead akan digandakan di setiap produsen, masing-masing bebas me-resolve secara berbeda.
- **C: `crm_follow_up` mengonsumsi event envelope mentah sendiri.** Menggandakan pembacaan envelope oleh inbox (pengikatan agregat, urutan) di tempat kedua, yang akan melenceng. Ia hanya **cadangan** bila role dispatcher tak dapat append (bagian 2).
- **D: `crm_follow_up` melakukan polling tabel inbox.** Pembacaan tabel lintas modul, dan watermark kedua yang harus dirawat.
- **E: berhenti pada inbound apa pun dari kontak dengan nama tampilan atau username yang sama.** Dilarang ADR-0148 I7.
- **F: perbandingan waktu dengan `now()` atau timestamp provider.** Pelajaran urutan yang tercatat menyatakan jam tak dapat mengurutkan dua commit.
- **G: biarkan opt-in atau pesan berikutnya mencabut stop.** Bertentangan dengan jawaban pemilik atas O3 (stop permanen di v1).

## Konsekuensi

- Positif: cadence berhenti tanpa seseorang harus menyadari balasan; satu jalur tulis untuk setiap stop; inbox tetap bebas dari pengetahuan CRM; tak ada nilai kontak, isi pesan, atau id lead yang melintasi batas modul; replay dan rebuild aman secara konstruksi; semantik scope sama dengan setiap stop signal lain.
- Biaya: satu tipe event turunan dan kanal AsyncAPI; satu consumer baru; satu metode baca pada `CrmLeadPort`; CHECK yang dilebarkan dan satu kolom pada tabel high-risk; tes urutan dua arah.
- Negatif: penanganan balasan tertunda oleh latensi proyeksi dan dispatcher; kontak yang tak pernah tertaut ke lead tidak menghentikan apa pun (disengaja); stop bersifat permanen, sehingga balasan palsu (orang lain pada akun yang sama) mengakhiri cadence yang harus dimulai ulang staf secara manual.

## Risiko

- **Hak append.** Role dispatcher mungkin tak punya hak menambah event; S2 memverifikasinya dan, bila ditolak, desain kembali ke opsi C alih-alih melemahkan grant.
- **Poison event.** Klaim isolasi bertumpu pada perilaku runtime; S1 membuktikannya sebelum dipakai.
- **Tautan salah.** `contact_link_evidence` yang salah menghentikan cadence yang salah. Pencabutan adalah obatnya dan daftar metode tautan sengaja tertutup.
- **Volume event.** Satu event per pesan inbound menambah baris outbox bahkan di tempat tak ada lead; aturan retensi log event berlaku dan pemancaran dilewati bila tak ada consumer `crm_follow_up` yang aktif untuk deployment.
- **Urutan ketergantungan.** Menunggu rantai scope crm; mengirim lebih dulu berarti menstempel stop tanpa kolom pipeline yang ditambahkan ADR-0183.

## Implementasi, irisan S1 (dicatat 2026-12-08, setelah audit independen PR #1873)

Bagian ini mencatat apa yang dibangun S1 dan tafsir pemilik atas bagian 4 sampai 6 pada 8 Desember 2026. Bila berbeda dari teks di atas, **bagian ini yang berlaku**.

- **Penghentian bersifat permanen sejak AWAL cadence lead (tafsir bagian 5 dan O3).** Awal adalah `source_event_sequence` terkecil di antara task lead, diturunkan (tidak disimpan): sequence task dicap saat INSERT, trigger menolak perubahan sesudahnya, hanya role dispatcher yang menambah task, dan purge retensi hanya menghapus task tertutup setelah satu jendela penuh sejak ditutup, sementara penghentian memblokir setiap task berikutnya, sehingga yang tersisa tidak pernah lebih akhir dari penghentian. Belum ada task, atau ada task tanpa sequence, berarti TAK DIKETAHUI, dan tak diketahui berarti "penghentian berlaku" (fail closed). Penghentian yang berlaku mengenai SEMUA task lead dan setiap event pemicu berikutnya, selaras dengan penghentian staf. Ini menggantikan perbandingan per-task pada draf pertama bagian 4, yang membiarkan task dari event pemicu berikutnya setelah balasan tidak terblokir.
- **Balasan yang berurutan sebelum awal tidak menulis apa pun.** Pesan yang membuat lead berurutan sebelum task pertama lead, sehingga bila awal sudah diketahui ia tidak menulis baris penghentian maupun audit (`ignored` pada hasil port). Bila diproses sebelum awal diketahui, barisnya ada tetapi tidak berlaku: predikat mengabaikan penghentian yang berurutan sebelum awal.
- **Satu predikat.** `awcms_crm_follow_up_stop_applies` (sql/970) satu-satunya pernyataan aturan; guard insert task, pengecekan saat membuat, pengecekan ulang dispatch, dan simulasi semuanya memanggilnya.
- **Urutan adalah urutan PENYISIPAN, bukan urutan commit.** `event_sequence` adalah identity: ditetapkan saat INSERT, terlihat saat COMMIT. Dua transaksi yang tumpang-tindih dapat commit terbalik dari sequence-nya (ADR-0077). Jendelanya selama transaksi penambah event berjalan (milidetik); ia hanya berpengaruh untuk balasan dan event lead pembuka cadence yang jatuh di dalamnya, dan tak dapat ditutup tanpa menserialkan penulis. Dinyatakan, tidak disembunyikan.
- **Kegagalan tidak ditelan (bagian 6, dikoreksi).** Draf pertama mengisolasi tiap lead dalam savepoint dan mempertahankan penghentian lead lain sambil membuang yang gagal, sehingga delivery `delivered` dengan penghentian hilang selamanya. S1 melempar ulang: delivery di-rollback, diulang dengan backoff dan di-dead-letter menurut aturan runtime, dan pengulangan aman karena setiap tulis idempoten pada `(tenant, source event, kind, lead)`. Savepoint juga tidak diperlukan: kontak aktif tertaut ke paling banyak satu lead per akun kanal (`awcms_contact_link_evidence_live_contact_key`). Mutasi "buang savepoint per-lead" di bagian 8 diganti "telan kegagalan", yang harus memerah.
- **Payload diikat ke event sumbernya.** `sourceKind` harus cocok dengan jenis event sumber, event sumber harus diproduksi modul pemilik amplop itu, dan akun kanal serta referensi kontak harus yang dibawa event sumber (submission website tidak punya akun sendiri, jadi tidak ada yang diklaim). Event yang ditolak dicatat pada warning (tenant, id event, alasan) dan tidak diulang.
- **Huruf besar-kecil referensi kontak.** Referensi berbentuk uuid dibandingkan tanpa peka huruf pada pencarian, karena tautan adalah bukti yang tak dapat diubah dan tak bisa ditulis ulang; tautan tidak dikanonisasi saat ditulis, agar jalur tulis `crm_leads` tidak tersentuh.
- **Stempel pipeline ADR-0183**: dibuat oleh DATABASE (trigger `awcms_crm_follow_up_pipeline_stamp`, sql/750, setelah #1813 merged); consumer tidak menulis `pipeline_id`. Diuji, termasuk mutasi "lewati stempel" (trigger dimatikan).

## Implementasi, irisan S2 (dicatat 2026-12-09)

Bagian ini mencatat apa yang dibangun S2. Bila berbeda dari bagian 2 di atas, **bagian ini yang berlaku**.

- **Satu titik panggil.** Consumer proyektor (`omnichannel_inbox.conversation_projector`, `module.ts`) memanggil `emitContactReplied` tepat setelah `projectEvent`; `rebuildProjection`, sapuan SLA, dan rute rebuild memanggil `projectEvent` dan tidak pernah sampai ke emitter. "Tidak pernah saat rebuild atau replay" karena itu berlaku secara konstruksi, bukan lewat flag, dan `tests/omnichannel-inbox-contact-replied-contract.test.ts` mengunci satu titik panggil itu dari sumber. Amplop yang dikirim ulang atau delivery yang di-replay operator menemukan penanda ledger efek (`runtime_effect_once`) dan handler, beserta pemancarannya, tidak berjalan lagi.
- **Hanya inbound Telegram.** Emitter membaca amplop dengan pembaca milik proyeksi sendiri (`readEnvelope`), sehingga hanya inbound terverifikasi yang dapat memancarkan. Ia juga mewajibkan akun kanal: kontrak payload menjadikan `channelAccountId` wajib (tautan mengikat lead, akun, dan kontak), dan submission website tidak menyebut akun. "(interaksi Telegram, submission website)" di bagian 2 dikoreksi: submission website diproyeksikan seperti semula dan **tidak memancarkan apa pun**. Ia satu pesan, dan lead yang dibuatnya dibuat olehnya, sehingga ia tidak pernah bisa menjadi balasan yang berurutan setelah cadence dimulai; kanal website kemudian yang punya akun dapat mengangkat batas ini lewat ADR-nya sendiri.
- **Hak append diverifikasi, sebagai role sungguhan.** `awcms_worker` memegang `SELECT, INSERT` pada tabel event dan delivery sejak `sql/022`; tidak ada hibah yang ditambahkan. `tests/integration/omnichannel-inbox-contact-replied.integration.test.ts` menjalankan seluruh rantai lewat `dispatchDomainEventsForTenant` sebagai `awcms_worker`: inbound, proyeksi, pemancaran, delivery follow-up, penghentian. Opsi C tidak diperlukan.
- **Append yang gagal membatalkan proyeksi.** Append berjalan di transaksi consumer sendiri: dengan append ditolak (trigger pada tabel event dalam tes) tidak ada percakapan, tidak ada event, dan delivery dicoba ulang. Tidak ada percakapan tanpa event-nya.
- **Pemancaran dilewati bila tak ada yang diproyeksikan.** Dengan inbox dimatikan, atau modulnya mati untuk tenant, consumer kembali sebelum memproyeksikan; dan emitter mencari percakapannya lalu tidak memancarkan apa pun bila tidak ada. Event tidak ditekan ketika tak ada consumer yang berlangganan: biayanya satu baris outbox, seperti tertulis di Keputusan; catatan "lewati bila tak ada consumer aktif" di Risiko tidak diimplementasikan (descriptor modul, bukan deployment, yang menentukan consumer apa yang ada, dan retensi log event membatasi barisnya).
- **Field.** `aggregateType` event adalah `omnichannel_inbox.conversation`, id aggregate-nya percakapan, `causationId`-nya id event inbound, `correlationId`-nya milik inbound, `occurredAt`-nya instan inbound; payload persis `contractVersion`, `privacyClass`, `sourceKind`, `channelAccountId`, `contactRef`, `sourceEventId`, `inboundAt` (AsyncAPI `OmnichannelInboxContactReplied`). Himpunan kuncinya dikunci di tes unit dan tes integrasi.

## Keputusan pemilik (2026-12-08)

Pemilik menerima ADR ini pada 2026-12-08 dengan rekomendasi pada masing-masing dari empat pertanyaan (tercatat di Issue #1485):

1. **Keputusan pemilik 1.** Event, bukan panggilan langsung; panggilan langsung tetap terbuka hanya untuk produsen kelak yang sendiri adalah modul domain (bagian 1).
2. **Keputusan pemilik 2.** `opt_out` untuk purpose apa pun menghentikan cadence staf, diputuskan dan diuji di S3 (bagian 7).
3. **Keputusan pemilik 3.** Hanya inbound pada akun kanal yang disebut tautan lead yang dihitung (bagian 3).
4. **Keputusan pemilik 4.** Severity audit `warning`, setara stop staf (bagian 6).
