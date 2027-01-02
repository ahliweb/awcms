/**
 * Default system template copy (Issue #498) — English + Indonesian, one
 * entry per base category (`email-template-categories.ts`). Satisfies the
 * issue's "default system templates are seeded or documented" acceptance
 * criterion as data; `application/email-template-directory.ts`'s
 * `seedDefaultEmailTemplates` is what actually inserts these for a given
 * tenant (not run automatically — no migration can INSERT per-tenant rows
 * for tenants that don't exist yet; an operator or the setup flow calls it
 * explicitly, e.g. via `bun run email:templates:seed-defaults`).
 *
 * `derived.transactional` has no default here — it's an extension pattern
 * for a domain module to define its own copy, not a base default.
 */
import type { LocalizedTemplateTextInput } from "./email-template-validation";

export type DefaultEmailTemplate = {
  templateKey: string;
  name: string;
  subjectTemplate: LocalizedTemplateTextInput;
  textBodyTemplate: LocalizedTemplateTextInput;
};

export const DEFAULT_EMAIL_TEMPLATES: readonly DefaultEmailTemplate[] = [
  {
    templateKey: "auth.password_reset",
    name: "Password reset",
    subjectTemplate: {
      en: "Reset your password",
      id: "Atur ulang kata sandi Anda"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nWe received a request to reset your password. Click the link below to choose a new one. This link expires in {{expiresInMinutes}} minutes.\n\n{{resetUrl}}\n\nIf you did not request this, you can safely ignore this email.",
      id: "Halo {{userName}},\n\nKami menerima permintaan untuk mengatur ulang kata sandi Anda. Klik tautan di bawah untuk memilih kata sandi baru. Tautan ini kedaluwarsa dalam {{expiresInMinutes}} menit.\n\n{{resetUrl}}\n\nJika Anda tidak meminta ini, abaikan saja email ini."
    }
  },
  {
    templateKey: "auth.invitation",
    name: "Invitation to join",
    subjectTemplate: {
      en: "{{inviterName}} invited you to {{tenantName}}",
      id: "{{inviterName}} mengundang Anda ke {{tenantName}}"
    },
    textBodyTemplate: {
      en: "Hi {{inviteeName}},\n\n{{inviterName}} invited you to join {{tenantName}}. Click the link below to accept and choose a password. This link expires in {{expiresInHours}} hours.\n\n{{invitationUrl}}\n\nIf you were not expecting this, you can safely ignore this email — no account is created until the link is used.",
      id: "Halo {{inviteeName}},\n\n{{inviterName}} mengundang Anda bergabung ke {{tenantName}}. Klik tautan di bawah untuk menerima dan memilih kata sandi. Tautan ini kedaluwarsa dalam {{expiresInHours}} jam.\n\n{{invitationUrl}}\n\nJika Anda tidak mengharapkan ini, abaikan saja email ini — tidak ada akun yang dibuat sampai tautannya dipakai."
    }
  },
  {
    templateKey: "system.announcement",
    name: "System announcement",
    subjectTemplate: {
      en: "{{title}}",
      id: "{{title}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\n{{body}}\n\n{{actionUrl}}",
      id: "Halo {{userName}},\n\n{{body}}\n\n{{actionUrl}}"
    }
  },
  {
    templateKey: "system.security_notice",
    name: "Security notice",
    subjectTemplate: {
      en: "Security notice for your account",
      id: "Pemberitahuan keamanan akun Anda"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nWe noticed the following on your account: {{eventDescription}}\n\nTime: {{occurredAt}}\nIP address: {{ipAddress}}\n\nIf this wasn't you, please contact your administrator immediately.",
      id: "Halo {{userName}},\n\nKami mendeteksi hal berikut pada akun Anda: {{eventDescription}}\n\nWaktu: {{occurredAt}}\nAlamat IP: {{ipAddress}}\n\nJika ini bukan Anda, segera hubungi administrator Anda."
    }
  },
  {
    templateKey: "system.maintenance",
    name: "Scheduled maintenance",
    subjectTemplate: {
      en: "Scheduled maintenance: {{maintenanceWindow}}",
      id: "Pemeliharaan terjadwal: {{maintenanceWindow}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nWe will be performing scheduled maintenance during {{maintenanceWindow}} (expected duration: {{expectedDuration}}).\n\n{{impactDescription}}\n\nWe apologize for any inconvenience.",
      id: "Halo {{userName}},\n\nKami akan melakukan pemeliharaan terjadwal pada {{maintenanceWindow}} (perkiraan durasi: {{expectedDuration}}).\n\n{{impactDescription}}\n\nMohon maaf atas ketidaknyamanannya."
    }
  },
  {
    templateKey: "workflow.task_assigned",
    name: "Task assigned",
    subjectTemplate: {
      en: "New task assigned: {{taskTitle}}",
      id: "Tugas baru diberikan: {{taskTitle}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\n{{assignedBy}} assigned you a task: {{taskTitle}}\nDue: {{dueAt}}\n\n{{taskUrl}}",
      id: "Halo {{userName}},\n\n{{assignedBy}} memberikan Anda tugas: {{taskTitle}}\nTenggat: {{dueAt}}\n\n{{taskUrl}}"
    }
  },
  {
    templateKey: "workflow.decision_required",
    name: "Decision required",
    subjectTemplate: {
      en: "Your decision is needed: {{workflowName}}",
      id: "Keputusan Anda diperlukan: {{workflowName}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\n{{requestedBy}} requested your decision on: {{workflowName}}\n\n{{decisionUrl}}",
      id: "Halo {{userName}},\n\n{{requestedBy}} meminta keputusan Anda pada: {{workflowName}}\n\n{{decisionUrl}}"
    }
  },
  {
    templateKey: "hr.attendance_correction_applied",
    name: "Attendance correction applied",
    subjectTemplate: {
      en: "Your attendance correction for {{employeeName}} was approved",
      id: "Koreksi absensi {{employeeName}} Anda disetujui"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nThe attendance correction you requested for {{employeeName}} on {{correctionDate}} (UTC) was approved and has been applied.",
      id: "Halo {{userName}},\n\nKoreksi absensi yang Anda ajukan untuk {{employeeName}} pada {{correctionDate}} (UTC) telah disetujui dan diterapkan."
    }
  },
  {
    templateKey: "hr.attendance_correction_rejected",
    name: "Attendance correction rejected",
    subjectTemplate: {
      en: "Your attendance correction for {{employeeName}} was rejected",
      id: "Koreksi absensi {{employeeName}} Anda ditolak"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nThe attendance correction you requested for {{employeeName}} on {{correctionDate}} (UTC) was rejected. The attendance record was not changed.",
      id: "Halo {{userName}},\n\nKoreksi absensi yang Anda ajukan untuk {{employeeName}} pada {{correctionDate}} (UTC) ditolak. Catatan absensi tidak diubah."
    }
  },
  {
    templateKey: "hr.attendance_correction_cancelled",
    name: "Attendance correction cancelled",
    subjectTemplate: {
      en: "Your attendance correction for {{employeeName}} was cancelled",
      id: "Koreksi absensi {{employeeName}} Anda dibatalkan"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nThe approval of the attendance correction you requested for {{employeeName}} on {{correctionDate}} (UTC) was cancelled before a decision. The attendance record was not changed.",
      id: "Halo {{userName}},\n\nPersetujuan koreksi absensi yang Anda ajukan untuk {{employeeName}} pada {{correctionDate}} (UTC) dibatalkan sebelum ada keputusan. Catatan absensi tidak diubah."
    }
  },
  {
    templateKey: "crm.follow_up_assigned",
    name: "Follow-up task assigned",
    subjectTemplate: {
      en: "New follow-up task: {{taskTitle}}",
      id: "Tugas tindak lanjut baru: {{taskTitle}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nA follow-up task was assigned to you: {{taskTitle}} (reference {{taskReference}}). It is due at {{dueAt}} (UTC).",
      id: "Halo {{userName}},\n\nSebuah tugas tindak lanjut ditugaskan kepada Anda: {{taskTitle}} (referensi {{taskReference}}). Jatuh tempo pada {{dueAt}} (UTC)."
    }
  },
  {
    templateKey: "crm.follow_up_due",
    name: "Follow-up task due",
    subjectTemplate: {
      en: "Follow-up task due: {{taskTitle}}",
      id: "Tugas tindak lanjut jatuh tempo: {{taskTitle}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nThe follow-up task {{taskTitle}} (reference {{taskReference}}) assigned to you is due at {{dueAt}} (UTC).",
      id: "Halo {{userName}},\n\nTugas tindak lanjut {{taskTitle}} (referensi {{taskReference}}) yang ditugaskan kepada Anda jatuh tempo pada {{dueAt}} (UTC)."
    }
  },
  {
    templateKey: "crm.follow_up_escalated",
    name: "Follow-up task escalated",
    subjectTemplate: {
      en: "Follow-up task escalated: {{taskTitle}}",
      id: "Tugas tindak lanjut dieskalasi: {{taskTitle}}"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\nThe follow-up task {{taskTitle}} (reference {{taskReference}}) was not completed by {{dueAt}} (UTC) and has been escalated to you.",
      id: "Halo {{userName}},\n\nTugas tindak lanjut {{taskTitle}} (referensi {{taskReference}}) belum diselesaikan sampai {{dueAt}} (UTC) dan dieskalasi kepada Anda."
    }
  },
  {
    templateKey: "channel.authorization_ended",
    name: "Channel authorization ended",
    subjectTemplate: {
      en: "{{accountName}}: {{providerName}} needs a new authorization",
      id: "{{accountName}}: {{providerName}} memerlukan otorisasi baru"
    },
    textBodyTemplate: {
      en: "Hi {{userName}},\n\n{{providerName}} no longer accepts the authorization of the account {{accountName}}. Messages and comments on this account cannot be answered from here until someone authorizes it again.\n\n{{providerName}} has to be authorized again for this account. Its page under Channel accounts in the admin area shows what to do. If the account should stay disconnected, disconnect it there and also remove the app in the settings of {{providerName}}.",
      id: "Halo {{userName}},\n\n{{providerName}} tidak lagi menerima otorisasi akun {{accountName}}. Pesan dan komentar di akun ini tidak dapat dijawab dari sini sampai seseorang memberi otorisasi lagi.\n\n{{providerName}} harus diberi otorisasi lagi untuk akun ini. Halaman akun ini di bawah Akun kanal pada area admin menunjukkan apa yang perlu dilakukan. Jika akun ini memang tidak akan dihubungkan lagi, putuskan di sana dan hapus juga aplikasinya di pengaturan {{providerName}}."
    }
  },
  {
    templateKey: "comments.reply_confirmation",
    name: "Confirm reply notifications",
    subjectTemplate: {
      en: "Confirm reply notifications for {{siteName}}",
      id: "Konfirmasi pemberitahuan balasan di {{siteName}}"
    },
    textBodyTemplate: {
      en: "Someone, probably you, asked for an e-mail about replies to a comment on {{siteName}} with this address.\n\nTo confirm, open this link within 24 hours and press the button:\n{{confirmUrl}}\n\nIf you did not ask, do nothing: without a confirmation nothing else is sent. To end the request now:\n{{unsubscribeUrl}}",
      id: "Seseorang, kemungkinan Anda, meminta surel tentang balasan atas komentar di {{siteName}} dengan alamat ini.\n\nUntuk mengonfirmasi, buka tautan ini dalam 24 jam lalu tekan tombolnya:\n{{confirmUrl}}\n\nJika Anda tidak memintanya, abaikan saja: tanpa konfirmasi tidak ada surel lain yang dikirim. Untuk mengakhiri permintaan ini sekarang:\n{{unsubscribeUrl}}"
    }
  }
];
