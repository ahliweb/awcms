/**
 * The admitted realtime progress topics (Issue #1171, ADR-0154).
 *
 * This list IS the extension point. A topic is admitted by adding an entry here
 * in the same change that adds:
 *
 * 1. a `ProgressTopic` implementation in its owning module (a projection of
 *    rows that module already owns; never a new queue);
 * 2. its permission in that module's descriptor AND in a seeding migration
 *    (`tests/realtime-topics-registry.test.ts` checks both);
 * 3. a REST snapshot route and an SSE route built with
 *    `defineProgressSseRoute` (`_shared/progress-sse-route.ts`), both in OpenAPI.
 *
 * The client never names a topic string: each topic has its own path, and the
 * client names only the resource id in it (ADR-0154 R4). `topic` here is a
 * code-defined constant used in the envelope and as a metric label.
 *
 * ## Not admitted yet, on purpose
 *
 * - **Campaign progress** (`crm_campaigns.progress.read`): there is no campaign
 *   entity in this repository. A campaign module would add its own topic over
 *   its own rows; until then the per-sender lane below is the real, durable
 *   progress there is to show.
 * - **Per-message status** for email and Telegram: ADR-0178 decided one topic
 *   per channel, each its own change (Issue #1597). WhatsApp and push are
 *   admitted below.
 *
 * ## Admitted since
 *
 * - **Push delivery** (`push_delivery.progress.read`): admitted by ADR-0178, the
 *   first channel of Issue #1597, over `awcms_push_messages`.
 * - **Inbox hint** (`omnichannel_inbox.status.read`): admitted once the inbox
 *   (Issue #1164, ADR-0160) gave it a durable row to project.
 * - **Telegram delivery** (`telegram_delivery.progress.read`): admitted by
 *   ADR-0178 (one topic per channel), Issue #1597, over `awcms_telegram_messages`.
 * - **Email delivery** (`email.progress.read`): admitted by ADR-0178 (one topic
 *   per channel), Issue #1597, over `awcms_email_messages`.
 */
export type RealtimeTopicEntry = {
  /** Code-defined name carried in the envelope and as the `topic` metric label. */
  topic: string;
  /** Module that owns the projected rows and the permission. */
  moduleKey: string;
  permission: { activityCode: string; action: "read" };
  /** Route paths (Astro file-system form) of the SSE stream and its REST snapshot. */
  streamPath: string;
  snapshotPath: string;
};

export const WHATSAPP_SENDER_PROGRESS_TOPIC = "whatsapp.sender.progress";
export const INBOX_STATUS_PROGRESS_TOPIC = "inbox.status.progress";
export const PUSH_DELIVERY_PROGRESS_TOPIC = "push.delivery.progress";
export const TELEGRAM_DELIVERY_PROGRESS_TOPIC = "telegram.delivery.progress";
export const EMAIL_DELIVERY_PROGRESS_TOPIC = "email.delivery.progress";

export const REALTIME_TOPICS: readonly RealtimeTopicEntry[] = [
  {
    topic: WHATSAPP_SENDER_PROGRESS_TOPIC,
    moduleKey: "whatsapp_delivery",
    permission: { activityCode: "progress", action: "read" },
    streamPath: "/api/v1/whatsapp/senders/[id]/progress/stream",
    snapshotPath: "/api/v1/whatsapp/senders/[id]/progress"
  },
  {
    topic: INBOX_STATUS_PROGRESS_TOPIC,
    moduleKey: "omnichannel_inbox",
    permission: { activityCode: "status", action: "read" },
    streamPath: "/api/v1/omnichannel-inbox/progress/stream",
    snapshotPath: "/api/v1/omnichannel-inbox/progress"
  },
  {
    topic: PUSH_DELIVERY_PROGRESS_TOPIC,
    moduleKey: "push_delivery",
    permission: { activityCode: "progress", action: "read" },
    streamPath: "/api/v1/push/progress/stream",
    snapshotPath: "/api/v1/push/progress"
  },
  {
    topic: TELEGRAM_DELIVERY_PROGRESS_TOPIC,
    moduleKey: "telegram_delivery",
    permission: { activityCode: "progress", action: "read" },
    streamPath: "/api/v1/telegram/progress/stream",
    snapshotPath: "/api/v1/telegram/progress"
  },
  {
    topic: EMAIL_DELIVERY_PROGRESS_TOPIC,
    moduleKey: "email",
    permission: { activityCode: "progress", action: "read" },
    streamPath: "/api/v1/email/progress/stream",
    snapshotPath: "/api/v1/email/progress"
  }
];
