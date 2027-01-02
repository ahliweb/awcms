/**
 * In `_shared` because two modules read it: `data_lifecycle` returns it with a
 * restriction, and the switch that turns payroll on refuses while commission
 * does not ask (Issue #2462).
 *
 * What stops by itself for a restricted person, and what does not (Issue #2403,
 * ADR-0203 section 2). A restriction that nobody asks about would look like
 * protection, so the API returns this list with every restriction, and whoever
 * applies one stops the rest by hand.
 *
 * `tests/processing-coverage.test.ts` fails when a line says `asks: true` and the
 * module does not ask, and when a module asks and its line does not say so.
 */
export type ProcessingCoverageEntry = {
  processing: string;
  /** The modules that do this processing. */
  modules: readonly string[];
  /**
   * `true`: the module asks before it does this, so it stops by itself.
   * `false`: it goes on until somebody stops it by hand.
   */
  asks: boolean;
  /**
   * Whether a decision may name it as processing that goes on. Not the
   * deletion by age, which has to wait as long as the restriction lasts, and
   * not security, which never stops.
   */
  mayContinue: boolean;
};

export const PROCESSING_COVERAGE = [
  {
    processing: "location_verdict",
    modules: ["hr_workforce"],
    asks: true,
    mayContinue: true
  },
  {
    processing: "location_verdict_purge",
    modules: ["hr_workforce"],
    asks: true,
    mayContinue: false
  },
  {
    processing: "payroll_run",
    modules: ["hr_payroll"],
    asks: true,
    mayContinue: true
  },
  {
    processing: "pay_proposals",
    modules: ["hr_payroll"],
    asks: false,
    mayContinue: true
  },
  // #2462: post, approve, release and pay ask; a step waits for a decision.
  {
    processing: "commission",
    modules: ["hr_commission"],
    asks: true,
    mayContinue: true
  },
  {
    processing: "attendance_and_employment",
    modules: ["hr_workforce"],
    asks: false,
    mayContinue: true
  },
  {
    processing: "work_figures_and_planning",
    modules: ["hr_workforce", "booking"],
    asks: false,
    mayContinue: true
  },
  {
    processing: "messages",
    modules: [
      "email",
      "push_delivery",
      "telegram_delivery",
      "whatsapp_delivery"
    ],
    asks: false,
    mayContinue: true
  },
  {
    processing: "tasks_and_visits",
    modules: ["workflow", "visitor_analytics"],
    asks: false,
    mayContinue: true
  },
  {
    processing: "reports_comments_media",
    modules: ["reporting", "comments", "media_library"],
    asks: false,
    mayContinue: true
  },
  // #2463, step 1. Deletion by age too, but it removes who the person is, so it
  // has a line of its own. It asks in the database (`sql/1250`): no notice, no
  // proposal, no approval and no sweep while a request is open.
  {
    processing: "automatic_erasure",
    modules: ["data_lifecycle"],
    asks: true,
    mayContinue: false
  },
  // #2463, step 2: Telegram, push and WhatsApp rows that name an account or a
  // profile, and email messages and attempts whose address is a login or email
  // identifier of the person. Those they do not cover are under
  // `other_purges`.
  {
    processing: "message_purge",
    modules: [
      "email",
      "push_delivery",
      "telegram_delivery",
      "whatsapp_delivery"
    ],
    asks: true,
    mayContinue: false
  },
  // #2463, step 3: visit events and sessions that name an account, and comments
  // of a registered author. The public visit beacon records no account today, so
  // its rows are tied to nobody. Those not covered are under `other_purges`.
  {
    processing: "visit_and_comment_purge",
    modules: ["visitor_analytics", "comments"],
    asks: true,
    mayContinue: false
  },
  // #2463, step 4: form drafts, by the account that created them; accepted
  // invitations, by the account that accepted them; approved registration
  // requests, by the account created from them. An invitation nobody accepted
  // and a request without an account are matched by their address.
  {
    processing: "draft_and_sign_up_purge",
    modules: ["form_drafts", "identity_access"],
    asks: true,
    mayContinue: false
  },
  // #2463, step 5: newsletter subscribers, by their address; the erasure
  // notices, by the profile or account they name; data-subject request records,
  // by the account they are about; settled commission requests, by the
  // employment; and leads and their follow-up tasks, when the lead is linked to
  // a profile.
  {
    processing: "lead_and_record_purge",
    modules: [
      "crm_follow_up",
      "crm_leads",
      "data_lifecycle",
      "hr_commission",
      "newsletter"
    ],
    asks: true,
    mayContinue: false
  },
  // #1397, owner decision of 2 January 2027: the three archived histories, by
  // every account a row names, who acted included (`restrictionHolds`). Neither
  // the copy nor the delete happens while that person is restricted. The purge of
  // the external identity links of a removed SSO provider asks too (sql/1620).
  {
    processing: "history_purge",
    modules: ["domain_event_runtime", "identity_access", "tenant_admin"],
    asks: true,
    mayContinue: false
  },
  // #2463. Deletions by age that do not ask, and are out of scope (owner
  // decision of 30 December 2026): a row is not tied to a person without a new
  // identity rule. Rows that hold only a phone number, or a hash or encrypted
  // copy of a number or an address (WhatsApp messages without a profile, service
  // windows, webhook receipts, media requests, reply subscriptions, abuse
  // reports and telemetry, website form submissions), email provider events and
  // test recipients, anonymous visits and comments and the daily visit totals,
  // contacts and conversations of a chat channel, leads and tasks without a
  // link, mail and addresses a person no longer has, and technical logs and
  // queues. Out of scope for another reason: delegated access grants, workflow
  // instances and their history name accounts, but are records of authority and
  // of who acted, not data about that person. Who needs any of these rows kept
  // places a legal hold, which covers a whole table; a table without a
  // lifecycle descriptor needs a tenant-wide hold.
  {
    processing: "other_purges",
    modules: [],
    asks: false,
    mayContinue: false
  },
  {
    processing: "security",
    modules: ["identity_access", "logging"],
    asks: false,
    mayContinue: false
  }
] as const satisfies readonly ProcessingCoverageEntry[];

/** The processing that a decision may name as going on. */
export const CONTINUABLE_PROCESSING: readonly string[] =
  PROCESSING_COVERAGE.filter((entry) => entry.mayContinue).map(
    (entry) => entry.processing
  );
