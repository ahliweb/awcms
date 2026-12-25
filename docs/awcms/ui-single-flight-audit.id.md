🇮🇩 Bahasa Indonesia · 🇬🇧 [English (source)](ui-single-flight-audit.md)

<!-- i18n-source-hash: sha256:bc6d17afb1c1c91f9a1edfe1a78b83ca042cbd60bc0ceb2b0d58efe9702251e6 -->

# Single flight secara bawaan: audit setiap form dan titik masuk mutasi

> Audit untuk [Issue #1224](https://github.com/ahliweb/awcms/issues/1224).
> Menjelaskan keadaan SESUDAH perubahan. Tabel di bawah **dihasilkan** dari
> source (`bun run ui:single-flight:audit --write`) dan diverifikasi oleh
> `tests/single-flight-source-contract.test.ts`, sehingga form yang ditambah,
> dipindah, atau dipasang ulang tanpa memperbarui dokumen ini membuat
> `bun run check` gagal.

## 1. Apa yang berubah

Sebelum #1224 satu-satunya perlindungan terhadap double submit adalah script
halaman yang ingat memanggil `lockElement` pada tombolnya sendiri. `onSubmit`,
`onSubmitAll`, dan `onAction` tidak menyimpan state apa pun: mereka hanya
menjalankan `event.preventDefault(); void handler(ctx)`. Halaman yang lupa, atau
halaman di masa depan, mengirim form yang membuat dua record pada ketukan ganda
yang cepat.

Ketiga pengikat di `src/lib/ui/admin-form-client.ts` kini memegang **flag
in-flight per form** (per tombol untuk `onAction`):

1. Selama promise handler masih tertunda, `submit` atau `click` berikutnya
   **diabaikan, tidak diantrikan**. POST native tetap dibatalkan, sehingga Enter
   dan implicit submission tidak bisa lolos. Flag dilepas di `finally`: throw,
   `{ ok: false }`, dan kegagalan jaringan semuanya meninggalkan form dapat
   dipakai (inilah yang menjaga tantangan Turnstile yang ditolak atau kode MFA
   yang salah tetap bisa dicoba ulang).
2. Keadaan yang terlihat: `aria-busy="true"` pada form dan tombol submit
   dinonaktifkan, **tanpa mengubah labelnya**. Halaman yang juga memanggil
   `lockElement(submit, "Saving…")` mempertahankan label sibuknya sendiri;
   `lockElement` idempoten dan setiap penonaktifan melewati satu registri,
   sehingga kunci kedua tidak pernah mencatat label sibuk sebagai "aslinya".
   Pelepasan mengembalikan persis apa yang ada sebelumnya.
3. Sukses yang berpindah halaman mempertahankan kunci: `mutateAndReload` dan
   `holdForNavigation()` yang baru menjaga form tetap terkunci sampai halaman
   ditinggalkan, dan `lockElement` yang dibiarkan tertahan oleh halaman
   (seperti yang selalu dilakukan setiap halaman saat sukses) dihitung sama.
   tetapi hanya bila handler KEMBALI dengan normal: sebuah throw selalu
   melepaskannya. `pageshow` dengan `persisted` (tombol kembali bfcache)
   melepaskannya, begitu juga timer 10 dtk bila navigasi tidak pernah
   menggantikan halaman (unduhan, unload yang dibatalkan).
4. Sisi server tetap otoritatif. Ini menghilangkan request ganda; ia tidak
   menggantikan `Idempotency-Key` atau unique constraint (§4).

Mesin state-nya adalah `createSingleFlight` (murni, tiga port yang disuntikkan)
dan adaptor DOM-nya lapisan tipis di atasnya, diuji unit di
`tests/admin-single-flight.test.ts`. Tanpa dependensi baru.

## 2. Cara membaca tabel

- **Dipasang sebagai (kini)**: `onSubmit` / `onSubmitAll` / `onAction` adalah
  helper bersama; `direct …` adalah listener yang dipasang halaman sendiri
  (hanya allow-list di §3 yang boleh begitu).
- **Sebelum #1224**: bagaimana entri itu dilindungi oleh halamannya sendiri.
  `lock` berarti handler (atau helper yang dipanggilnya) memanggil
  `lockElement`/`mutateAndReload` pada kontrol yang nyata; `flag sendiri` adalah
  flag `disabled`/`busy` buatan sendiri; **tidak ada** berarti tanpa
  perlindungan. Bila sebuah entri dipasang ulang oleh #1224, pengikat lamanya
  disebut.
- **Sesudah #1224**: setiap entri single-flight lewat helper kecuali
  pengecualian yang terdaftar.
- **Idempotency-Key dikirim**: klien mengirimnya (UUID baru atau kunci yang
  diturunkan dari body). `—` berarti endpoint tidak menerimanya, yang merupakan
  keputusan terdokumentasinya sendiri (§4).

Tabel ini pemindaian leksikal, bukan bukti: ia membuang komentar, menemukan
pemanggilan pengikat, dan mencocokkan tanda kurungnya. Apa pun yang tidak bisa
diklasifikasikan dilaporkan sebagai `none`, tidak pernah dibuang, dan fakta
"sebelum" untuk segelintir entri yang disentuh perubahan ini dicatat manual di
`scripts/lib/single-flight-audit.ts` beserta alasannya.

## 3. Tabel audit

<!-- BEGIN GENERATED: single-flight-audit -->

299 titik masuk di 97 berkas; 283 mengirim request yang mengubah data dan 16 tidak. Sebelum #1224 ke-283 itu dijaga `lockElement`/`mutateAndReload` pada 264, flag buatan sendiri pada 11, dan tidak ada sama sekali pada 8. Sesudahnya: 295 dari 299 dipasang lewat helper bersama (single flight secara bawaan); 4 sisanya adalah pengecualian terdaftar yang mempertahankan penjaganya sendiri yang sudah ditinjau.

| Berkas | Target | Dipasang sebagai (kini) | Sebelum #1224 | Sesudah #1224 | Idempotency-Key dikirim |
| --- | --- | --- | --- | --- | --- |
| `src/lib/ui/admin-account-client.ts` | `account-profile-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `account-preferences-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `#account-time-zone-detect` | onAction | tanpa request | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `account-password-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `#account-mfa-enrol` | onAction | tanpa request | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `account-mfa-start-form` | onSubmit | flag sendiri (`submit.disabled` around the request) | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `account-mfa-verify-form` | onSubmit | flag sendiri (`submit.disabled` around the request) | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `#account-mfa-disable` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `#account-mfa-codes` | onAction | flag sendiri (`button.disabled` around the request) | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `.account-session-revoke` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `#account-sessions-revoke-all` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `.account-sso-link` | onAction | **tidak ada** (no lock at all; navigates away on success. Each click minted a link request) | single-flight (helper) | — |
| `src/lib/ui/admin-account-client.ts` | `.account-sso-unlink` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/lib/ui/blog-preview-overlay.ts` | `keydown` | direct keydown | **tidak ada** (Enter re-fired `saveEditing` while the PATCH was pending) | pengecualian (allow-list) | — |
| `src/lib/ui/channel-accounts-write-client.ts` | `channel-register-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/channel-accounts-write-client.ts` | `channel-account-assign-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/channel-accounts-write-client.ts` | `.js-assignment-save` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/channel-accounts-write-client.ts` | `.js-assignment-remove` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/channel-accounts-write-client.ts` | `channel-account-access-mode-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/channel-accounts-write-client.ts` | `.js-capability-pick` | onAction | tanpa request | single-flight (helper) | — |
| `src/lib/ui/channel-accounts-write-client.ts` | `channel-account-capability-form` | onSubmit | tanpa request | single-flight (helper) | — |
| `src/lib/ui/channel-accounts-write-client.ts` | `#channel-account-cap-back` | onAction | tanpa request | single-flight (helper) | — |
| `src/lib/ui/channel-accounts-write-client.ts` | `#channel-account-cap-confirm` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/crm-leads-pipeline-editor-client.ts` | `crm-pipeline-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/lib/ui/language-switcher-client.ts` | `.locale-switcher` | onSubmitAll | direct submit: flag sendiri (`select.disabled`; the form had no other guard (Enter in the select)) | single-flight (helper) | — |
| `src/lib/ui/mission-control/actions.ts` | `click` | direct click | flag sendiri (`busy` flag + disabled) | pengecualian (allow-list) | ya |
| `src/lib/ui/mission-control/actions.ts` | `click` | direct click | flag sendiri (`busy` flag + disabled) | pengecualian (allow-list) | ya |
| `src/lib/ui/reason-panel-client.ts` | `click` | direct click | `lockElement`/`mutateAndReload` | pengecualian (allow-list) | ya |
| `src/pages/accept-invitation.astro` | `invitation-form` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`lockElement` + `submitButton.disabled` check) | single-flight (helper) | — |
| `src/pages/admin/abac-policies.astro` | `policy-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/abac-policies.astro` | `button.policy-edit` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/abac-policies.astro` | `button.policy-toggle` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/access-policies.astro` | `policy-simulate-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/approvals.astro` | `.task-decide-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/approvals.astro` | `.task-reassign-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/approvals.astro` | `.task-force-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/approvals.astro` | `.instance-cancel-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/approvals.astro` | `.delegation-revoke-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/approvals.astro` | `delegation-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog-ads.astro` | `.ad-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-ads.astro` | `ad-placement-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-homepage.astro` | `.section-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-homepage.astro` | `homepage-section-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-institutions.astro` | `.institution-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-institutions.astro` | `.institution-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-institutions.astro` | `.institution-purge-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog-institutions.astro` | `institution-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-institutions.astro` | `institution-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-pages.astro` | `` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog-pages.astro` | `page-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog-pages.astro` | `page-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog-presentation.astro` | `.presentation-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-presentation.astro` | `` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-presentation.astro` | `theme-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-settings.astro` | `blog-settings-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-taxonomy.astro` | `.term-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-taxonomy.astro` | `term-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog-taxonomy.astro` | `term-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/blog.astro` | `` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog.astro` | `.revision-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog.astro` | `post-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/blog.astro` | `post-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/blocks.astro` | `block-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/blocks.astro` | `.block-release-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/offerings.astro` | `offering-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/offerings.astro` | `.offering-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/offerings.astro` | `.offering-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/policy.astro` | `policy-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/reservations.astro` | `.reservation-action-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `resource-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `.resource-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `.resource-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `pool-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `.pool-save-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `.pool-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/resources.astro` | `.pool-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/schedules.astro` | `schedule-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/schedules.astro` | `exception-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/schedules.astro` | `.schedule-end-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/schedules.astro` | `.schedule-deactivate-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/booking/schedules.astro` | `.exception-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/business-scope.astro` | `assign-scope-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/business-scope.astro` | `request-exception-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/business-scope.astro` | `.js-${action}-exception` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/channel-account-claims.astro` | `channel-claims-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/channel-accounts/[id].astro` | `channel-account-credential-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/channel-accounts/[id].astro` | `channel-account-disconnect-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/channel-accounts/[id].astro` | `channel-account-revoke-connection-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/channel-accounts/[id].astro` | `.js-channel-default-sender` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/comments.astro` | `[data-comments-queue] button[data-action]` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/comments.astro` | `[data-bulk-bar] button[data-bulk-action]` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/[id].astro` | `crm-follow-up-complete-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/[id].astro` | `.js-follow-up-cancel` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/[id].astro` | `crm-follow-up-stop-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/rules.astro` | `.js-follow-up-switch` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/rules.astro` | `crm-rule-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/rules.astro` | `.js-rule-archive` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-follow-up/rules.astro` | `.js-rule-simulate` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/crm-leads/[id].astro` | `crm-lead-move-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id].astro` | `crm-lead-note-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-note-erase` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-assign-me` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-unassign` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-load-owners` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-more-owners` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/crm-leads/[id].astro` | `.js-lead-assign-selected` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/anonymize.astro` | `.js-lead-anonymize` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/conversion.astro` | `crm-lead-record-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/conversion.astro` | `.js-conversion-reverse-form` | onSubmitAll | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/edit.astro` | `crm-lead-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/edit.astro` | `.js-lead-delete` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/merge.astro` | `.js-lead-merge-form` | onSubmitAll | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/[id]/merge.astro` | `.js-merge-undo` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/deleted.astro` | `.js-lead-restore` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/new.astro` | `crm-lead-new-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/crm-leads/settings.astro` | `crm-settings-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/data-lifecycle.astro` | `data-lifecycle-plan-form` | onSubmit | tanpa request | single-flight (helper) | — |
| `src/pages/admin/data-lifecycle.astro` | `data-lifecycle-hold-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/data-lifecycle.astro` | `form[data-release-form]` | onSubmitAll | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/domain-events.astro` | `.consumer-resume-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/email-queue.astro` | `.js-email-message-cancel` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/email-senders.astro` | `.js-email-use-deployment-sender` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-senders.astro` | `.js-email-default-sender` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-senders.astro` | `email-test-send-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-senders.astro` | `email-recipient-add-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-senders.astro` | `.js-email-recipient-remove` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-suppression.astro` | `add-suppression-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/email-suppression.astro` | `.js-remove-suppression` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/email-templates.astro` | `email-template-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/email-webhooks.astro` | `email-callback-issue-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-webhooks.astro` | `.js-email-callback-revoke` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/email-webhooks.astro` | `.js-email-event-review` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/form-drafts.astro` | `.draft-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/hr/my-work.astro` | `correction-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/idn-regions.astro` | `[data-activate-dataset]` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/idn-regions.astro` | `#idn-regions-rollback` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `location-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/inventory.astro` | `.js-location-status` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/inventory.astro` | `.js-save-location-details` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/inventory.astro` | `.js-save-location-policy` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `tenant-policy-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `threshold-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `rebuild-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `adjust-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `transfer-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/inventory.astro` | `.js-reversal-form` | onSubmitAll | **tidak ada** (`mutateAndReload(null, …)`: the reason panel's hidden form has no button to lock; the `Idempotency-Key` was the only guard) | single-flight (helper) | ya |
| `src/pages/admin/invitations.astro` | `create-invitation-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/invitations.astro` | `.js-resend-invitation, .js-revoke-invitation` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/machine-credentials.astro` | `issue-credential-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/machine-credentials.astro` | `.js-revoke-credential` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/media.astro` | `media-upload-form` | onSubmit | direct submit: flag sendiri (`submit.disabled` + `fileInput.disabled`) | single-flight (helper) | ya |
| `src/pages/admin/media.astro` | `.media-download-btn` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/media.astro` | `.media-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/media.astro` | `.media-purge-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/media.astro` | `media-rights-fields` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`mutateAndReload`) | single-flight (helper) | ya |
| `src/pages/admin/modules.astro` | `button.module-toggle` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/modules/[moduleKey].astro` | `module-settings-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/offices.astro` | `office-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/offices.astro` | `.office-save-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/offices.astro` | `.office-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/offices.astro` | `.office-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/omes/ai-privacy.astro` | `.js-egress-decide` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/backups.astro` | `.backup-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/enrollments.astro` | `.js-issue-tok` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/enrollments.astro` | `.js-revoke-tok` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/jobs.astro` | `.job-approve-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/jobs.astro` | `.job-cancel-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/operations.astro` | `operation-submit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/progres-hermes.astro` | `repo-progress-config-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/progres-hermes.astro` | `#repo-progress-config-clear` | onAction | direct click: `lockElement`/`mutateAndReload` (`mutateAndReload`) | single-flight (helper) | ya |
| `src/pages/admin/omes/servers.astro` | `server-register-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omes/servers.astro` | `.server-decommission-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `omnichannel-status-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `omnichannel-tags-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `omnichannel-note-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-respond` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-assign-me` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-unassign` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-load-assignees` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-more-assignees` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/omnichannel-inbox/[id].astro` | `.js-inbox-assign-selected` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/settings.astro` | `omnichannel-policy-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/settings.astro` | `.js-inbox-policy-retire` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/settings.astro` | `omnichannel-tag-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/settings.astro` | `.js-inbox-tag-delete` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/omnichannel-inbox/settings.astro` | `.js-inbox-rebuild` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/partner-registry.astro` | `register-partner-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/partner-registry.astro` | `.js-${action}-partner` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/partners.astro` | `engage-partner-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/partners.astro` | `approve-grant-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/partners.astro` | `.js-sever-engagement` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/partners.astro` | `.js-revoke-grant` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `supplier-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `supplier-edit-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `.js-supplier-delete` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `.js-supplier-restore` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `identifier-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `.js-remove-identifier` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `.js-reveal-identifier` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/procurement.astro` | `document-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/procurement.astro` | `.js-document-action` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/procurement.astro` | `.js-document-reason-form` | onSubmitAll | **tidak ada** (`mutateAndReload(null, …)`: as above) | single-flight (helper) | ya |
| `src/pages/admin/procurement.astro` | `policy-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/profiles.astro` | `profile-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/push-notifications.astro` | `#push-enable-button` | onAction | direct click: flag sendiri (`button.disabled` in try/finally) | single-flight (helper) | — |
| `src/pages/admin/push-notifications.astro` | `#push-disable-button` | onAction | direct click: flag sendiri (`button.disabled` in try/finally) | single-flight (helper) | — |
| `src/pages/admin/push-notifications.astro` | `#push-test-button` | onAction | direct click: flag sendiri (`button.disabled` in try/finally) | single-flight (helper) | — |
| `src/pages/admin/push-notifications.astro` | `button.push-cancel` | onAction | flag sendiri (`button.disabled`, left set on success) | single-flight (helper) | — |
| `src/pages/admin/registrations.astro` | `.js-approve-registration` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/registrations.astro` | `.js-reject-registration` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/reporting.astro` | `.projection-rebuild-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/reporting.astro` | `.projection-rebuild-cancel-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/reporting.astro` | `.projection-reconcile-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/reporting.astro` | `.export-disable-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/reporting.astro` | `export-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/reporting.astro` | `export-trigger-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/roles.astro` | `role-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/roles.astro` | `form[data-role-grant-form]` | onSubmitAll | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/roles.astro` | `button[data-role-action]` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/security.astro` | `security-policy-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/security.astro` | `security-mfa-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/seo.astro` | `seo-config-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `redirect-settings-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `#redirect-validate-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/seo.astro` | `redirect-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `.redirect-save-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/seo.astro` | `.redirect-lifecycle-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `.redirect-delete-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/seo.astro` | `#redirect-restore-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `#redirect-purge-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/seo.astro` | `.observation-resolve-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/seo.astro` | `.observation-dismiss-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/sidebar-menu.astro` | `sidebar-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/sidebar-menu.astro` | `#sidebar-reset` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/site-profile.astro` | `site-profile-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/site-search.astro` | `#site-search-reconcile` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/site-search.astro` | `#site-search-rebuild` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/site-search.astro` | `site-search-settings-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/[id].astro` | `.js-social-approve` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/[id].astro` | `social-publication-schedule-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/[id].astro` | `.js-social-clear-schedule` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/[id].astro` | `social-publication-cancel-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/[id].astro` | `.js-social-retry` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/new.astro` | `social-publishing-new-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/rules.astro` | `.js-social-setting` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/rules.astro` | `.js-social-rule-toggle` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/social-publishing/rules.astro` | `social-rules-add-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/subject-requests.astro` | `subject-export-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/subject-requests.astro` | `subject-erase-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/subject-requests.astro` | `.js-decide-request` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/sync.astro` | `.node-status-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/sync.astro` | `.conflict-resolve-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/sync.astro` | `.queue-retry-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/tax.astro` | `rule-version-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/tax.astro` | `.js-publish-version` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/telegram.astro` | `.js-telegram-link` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/telegram.astro` | `.js-telegram-confirm` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/telegram.astro` | `.js-telegram-reject` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/telegram.astro` | `.js-telegram-unlink` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/telegram.astro` | `.js-telegram-revoke` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/telegram.astro` | `.js-telegram-toggle` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/tenant/domains.astro` | `domain-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/tenant/domains.astro` | `.domain-verify-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/tenant/domains.astro` | `.domain-primary-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/tenants.astro` | `tenants-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/theming.astro` | `#theming-validate` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/theming.astro` | `theming-draft-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/theming.astro` | `#theming-preview` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/theming.astro` | `#theming-publish` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/theming.astro` | `#theming-retire` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/theming.astro` | `.theming-rollback-btn` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/user-groups.astro` | `user-group-create-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/user-groups.astro` | `#user-groups-table button[data-action]` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/users.astro` | `.js-user-sessions` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/users.astro` | `.js-user-sessions-revoke` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/users.astro` | `.js-user-status` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/users.astro` | `.js-assign-role` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/users.astro` | `.js-unassign-role` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/website-engagement/[id].astro` | `#website-engagement-reveal-button` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/website-engagement/[id].astro` | `website-engagement-withdraw-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | ya |
| `src/pages/admin/website-engagement/sources.astro` | `.source-edit-btn` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/website-engagement/sources.astro` | `#website-engagement-source-cancel` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/website-engagement/sources.astro` | `website-engagement-source-form` | onSubmit | **tidak ada** | single-flight (helper) | ya |
| `src/pages/admin/website-engagement/sources.astro` | `.source-pause-btn` | onAction | **tidak ada** | single-flight (helper) | — |
| `src/pages/admin/website-engagement/sources.astro` | `.source-rotate-btn` | onAction | **tidak ada** | single-flight (helper) | ya |
| `src/pages/admin/website-engagement/sources.astro` | `#website-engagement-token-copy` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/website-engagement/sources.astro` | `#website-engagement-token-close` | onAction | tanpa request | single-flight (helper) | — |
| `src/pages/admin/website-engagement/sources.astro` | `.source-revoke-btn` | onAction | **tidak ada** | single-flight (helper) | — |
| `src/pages/admin/whatsapp.astro` | `.js-whatsapp-cancel` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/whatsapp.astro` | `.js-whatsapp-withdraw` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/whatsapp.astro` | `.js-whatsapp-unsuppress` | onAction | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/whatsapp.astro` | `whatsapp-consent-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/admin/whatsapp.astro` | `whatsapp-suppression-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/forgot-password.astro` | `forgot-form` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`lockElement` + `submitButton.disabled` check) | single-flight (helper) | — |
| `src/pages/login.astro` | `login-form` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`lockElement` + `submitButton.disabled` check) | single-flight (helper) | — |
| `src/pages/login.astro` | `enrol-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/login.astro` | `mfa-form` | onSubmit | `lockElement`/`mutateAndReload` | single-flight (helper) | — |
| `src/pages/register.astro` | `register-form` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`lockElement` + `submitButton.disabled` check) | single-flight (helper) | — |
| `src/pages/reset-password.astro` | `reset-form` | onSubmit | direct submit: `lockElement`/`mutateAndReload` (`lockElement` + `submitButton.disabled` check) | single-flight (helper) | — |

**Pengecualian yang diizinkan**

- `src/lib/ui/mission-control/actions.ts` (2) — Buttons CREATED by script inside the mission-control HUD (no form, no stable selector). Own `busy` flag + disabled while the POST is in flight, and a fresh `Idempotency-Key` per send.
- `src/lib/ui/reason-panel-client.ts` (1) — The `<dialog>` confirm button of `ReasonPanel`, not a form. `lockElement` runs synchronously before the first await and the dialog closes on the same click, so a second click has no target.
- `src/lib/ui/blog-preview-overlay.ts` (1) — Enter inside a `contenteditable` block of the preview overlay: a standalone bundle with no `<form>`. A `saving` flag now ignores a second Enter while the PATCH is in flight (found by this audit); the PATCH also converges on retry.

<!-- END GENERATED: single-flight-audit -->

## 4. Sisi server dan tindak lanjut

- Mutasi berisiko tinggi sudah membawa `Idempotency-Key` (kolom "dikirim").
  Tidak ada yang ditambahkan ke operasi yang secara alami idempoten.
- Endpoint create tanpa key yang didokumentasikan halamannya dilindungi unique
  constraint (blog post/page/term/institution, template email, lokasi
  inventori, partner) dibiarkan. Pemeriksaan sampel `offices`, `roles`, kebijakan
  ABAC, domain tenant, dan grup pengguna menemukan unique index
  `(tenant_id, code)` di `sql/`.
- **Kandidat tindak lanjut, tidak dilebarkan ke perubahan ini:**
  `POST /api/v1/profiles` tidak memakai idempotency key dan `awcms_profiles`
  tidak punya kunci unik alami, sehingga request ganda yang sampai ke server
  membuat profil kedua. Jalur double submit lewat UI kini tertutup; retry
  setelah respons hilang belum. Audit ini tidak memverifikasi setiap endpoint
  create tanpa key terhadap constraint secara menyeluruh; baris dengan `—` di
  kolom terakhir adalah daftar yang perlu ditelusuri.

## 5. Cara menambah form

Pasang lewat `onSubmit` / `onSubmitAll` / `onAction`. Hanya itu pekerjaannya:
single flight, `aria-busy`, submit yang dinonaktifkan, dan pemulihan bfcache ikut
serta. Bila handler berpindah halaman saat sukses tanpa `mutateAndReload`,
panggil `holdForNavigation()` lebih dulu. Lalu jalankan
`bun run ui:single-flight:audit --write` dan commit kedua tabel bahasa yang
dihasilkan ulang.

Pengikatan yang tidak bisa diungkapkan helper (tombol yang dibuat oleh script,
kontrol `<dialog>`) membutuhkan entri di `ALLOWED_DIRECT_BINDINGS`
(`scripts/lib/single-flight-audit.ts`) beserta alasannya; kontrak tes gagal bila
tidak ada, dan juga gagal bila entri di sana berhenti cocok dengan source.
