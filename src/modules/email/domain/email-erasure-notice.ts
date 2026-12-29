/**
 * The two notices about an automatic erasure (Issue #2405): one before it, one
 * after it. Fixed content owned by the code, like the test message, so a tenant
 * cannot edit, shadow or delete it.
 *
 * The mail is queued by the database (`sql/1190`), which also writes the subject and
 * the variables; `tests/integration/profile-erasure-notices.integration.test.ts`
 * compares both with this file. The body is rendered by the dispatcher.
 *
 * What the text says, and does not say:
 *   - who holds the data, which kind of data, why, when, and whom to contact;
 *   - "not before", because a legal hold or a restored record stops the erasure;
 *   - nothing about copies in backups or about other records of the same person;
 *   - no name, because it is text that somebody else typed, and the address and the
 *     reference are enough to find the record;
 *   - what happens to the address the mail itself was sent to: once the person is erased,
 *     the daily job overwrites it in the queue (`awcms_clear_erasure_notice_mail`). The
 *     keyed hash of it stays with the mail until the queue is purged.
 */
import type { EmailTemplateSource } from "./email-template-render";

export const ERASURE_NOTICE_BEFORE_CATEGORY = "system.erasure_notice_before";
export const ERASURE_NOTICE_AFTER_CATEGORY = "system.erasure_notice_after";

type FixedNotice = {
  template: EmailTemplateSource;
  allowedVariables: readonly string[];
};

const NOTICES: ReadonlyMap<string, FixedNotice> = new Map([
  [
    ERASURE_NOTICE_BEFORE_CATEGORY,
    {
      allowedVariables: ["organizationName", "contact", "reference", "date"],
      template: {
        subjectTemplate: {
          en: "{{organizationName}}: we will erase your data",
          id: "{{organizationName}}: data Anda akan kami hapus"
        },
        textBodyTemplate: {
          en: `Hello,

{{organizationName}} deleted a record about you. The personal data in that record is kept for 90 days after the deletion and is then erased. This message tells you before that happens.

What we will erase: your name, and the contact details and identification numbers in this record.
Why: the record was deleted and the 90 days end.
When: not before {{date}} (UTC).

You do not have to do anything. If you think this is a mistake, contact us before that date.

Contact: {{contact}}
Reference: {{reference}}

This message is about this one record. We may hold other data about you that is not part of it.`,
          id: `Halo,

{{organizationName}} telah menghapus sebuah catatan tentang Anda. Data pribadi di catatan itu disimpan selama 90 hari setelah penghapusan, lalu dihapus permanen. Pesan ini memberi tahu Anda sebelum hal itu terjadi.

Yang akan kami hapus: nama Anda, serta data kontak dan nomor identitas di catatan ini.
Alasannya: catatan ini sudah dihapus dan masa 90 hari itu berakhir.
Waktunya: tidak sebelum {{date}} (UTC).

Anda tidak perlu melakukan apa pun. Jika menurut Anda ini keliru, hubungi kami sebelum tanggal itu.

Kontak: {{contact}}
Nomor rujukan: {{reference}}

Pesan ini hanya tentang satu catatan ini. Kami mungkin menyimpan data lain tentang Anda di luar catatan ini.`
        },
        htmlBodyTemplate: null
      }
    }
  ],
  [
    ERASURE_NOTICE_AFTER_CATEGORY,
    {
      allowedVariables: ["organizationName", "contact", "reference", "date"],
      template: {
        subjectTemplate: {
          en: "{{organizationName}}: we erased your data",
          id: "{{organizationName}}: data Anda sudah kami hapus"
        },
        textBodyTemplate: {
          en: `Hello,

On {{date}} (UTC), {{organizationName}} erased the personal data in a record about you.

What we erased: the name, and the contact details and identification numbers in this record.
Why: the record had been deleted and the 90 days for which we keep the data ended.

Our mail system removes this e-mail address within 7 days after it sent this message, unless the law requires us to keep it. We keep a record, without your name and address, that we told you.

Contact: {{contact}}
Reference: {{reference}}

This message is about this one record. We may hold other data about you that is not part of it.`,
          id: `Halo,

Pada {{date}} (UTC), {{organizationName}} menghapus data pribadi di sebuah catatan tentang Anda.

Yang kami hapus: nama, serta data kontak dan nomor identitas di catatan ini.
Alasannya: catatan ini sudah dihapus dan masa simpan 90 hari datanya berakhir.

Sistem email kami menghapus alamat email ini paling lambat 7 hari setelah mengirim pesan ini, kecuali hukum mewajibkan kami menyimpannya. Kami menyimpan catatan, tanpa nama dan alamat Anda, bahwa Anda sudah diberi tahu.

Kontak: {{contact}}
Nomor rujukan: {{reference}}

Pesan ini hanya tentang satu catatan ini. Kami mungkin menyimpan data lain tentang Anda di luar catatan ini.`
        },
        htmlBodyTemplate: null
      }
    }
  ]
]);

/** The worker's list holds these two for the function that queues the notices (`sql/1190`). */
export const ERASURE_NOTICE_CATEGORIES: readonly string[] = [...NOTICES.keys()];

/** The fixed text for a category, or `undefined` for a category a tenant's template serves. */
export function erasureNoticeTemplate(
  category: string
): EmailTemplateSource | undefined {
  return NOTICES.get(category)?.template;
}

/** The variables the text of a category may use, or `undefined` for any other category. */
export function erasureNoticeVariables(
  category: string
): readonly string[] | undefined {
  return NOTICES.get(category)?.allowedVariables;
}
