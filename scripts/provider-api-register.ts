/**
 * Register of the third-party provider APIs this repository talks to
 * (Issue #1173) — what version or surface the code uses, where, and when a
 * maintainer last read that provider's changelog.
 *
 * `bun run deps:provider-changelog:check` enforces three things against it:
 *
 * 1. **The register matches the code.** Every `pins` literal must still appear
 *    in its file. Bump the version in code and forget the register, and the gate
 *    fails; the register cannot describe a version nobody uses.
 * 2. **The code matches the register.** Every non-test source file that names a
 *    provider host (`PROVIDER_HOSTS`) must be listed in an entry's `files`. A new
 *    connector that nobody registered fails the gate instead of silently having
 *    no changelog owner.
 * 3. **Review is not stale.** `lastReview` (or, before the first review,
 *    `recordedOn`) plus `maxAgeDays` is the deadline. Past it the gate is red;
 *    the weekly workflow warns `WARN_DAYS` ahead and opens an issue.
 *
 * ## What `lastReview` means
 *
 * The date a MAINTAINER read the provider's changelog and confirmed the pinned
 * version/surface is still supported and no breaking change applies. It is not
 * set by a script, and it is never copied forward to make a gate green: a
 * review that did not happen is `null`, and an entry with `null` runs on
 * `recordedOn` until a person actually reads the changelog.
 *
 * Changelog URLs are for the human; the gate does not fetch them (a gate that
 * needed provider uptime would make PR checks depend on third parties).
 *
 * A downstream workspace keeps its own register of the same shape and passes it
 * with `--register <file>` (and `--src <dir>` for its source root).
 */
export type ProviderEntry = {
  id: string;
  provider: string;
  surface: string;
  /** `active` = code talks to it; `planned` = recorded, no code yet (files must be empty). */
  status: "active" | "planned";
  /** Hostnames of `PROVIDER_HOSTS` this entry owns. A source file naming one must be in `files`. */
  hosts: readonly string[];
  /** What the code uses, in the provider's own words. */
  usedVersion: string;
  /** Where a maintainer reads what changed. */
  changelogUrl: string;
  /** Literal that must appear in `file` while this entry is true. */
  pins: readonly { file: string; literal: string }[];
  /** Every source file that names this provider's host (comments included). */
  files: readonly string[];
  /** ISO date this entry's pins were last read from the code. */
  recordedOn: string;
  /** ISO date a maintainer last read the changelog, or null if never. */
  lastReview: string | null;
  /** Re-review at least this often. */
  maxAgeDays: number;
  owner: string;
  note?: string;
};

/** Hostnames that identify a provider call site in source. */
export const PROVIDER_HOSTS: readonly string[] = [
  "graph.facebook.com",
  "lookaside.fbsbx.com",
  "graph.instagram.com",
  "api.instagram.com",
  "api.telegram.org",
  "api.mailketing.co.id",
  "fcm.googleapis.com",
  "www.googleapis.com",
  "oauth2.googleapis.com",
  "open.tiktokapis.com",
  "business-api.tiktok.com",
  "api.fonnte.com",
  "api.starsender.online",
  "api.cloudflare.com",
  "challenges.cloudflare.com",
  "api.github.com"
];

/** Warn this many days before a review is due. */
export const WARN_DAYS = 14;

export const PROVIDER_REGISTER: readonly ProviderEntry[] = [
  {
    id: "meta-graph-facebook-pages",
    hosts: ["graph.facebook.com"],
    provider: "Meta Graph API",
    surface:
      "Facebook Pages publishing (`/{page-id}/feed`, `/{page-id}/photos`)",
    status: "active",
    usedVersion: "Graph API v27.0",
    changelogUrl: "https://developers.facebook.com/docs/graph-api/changelog",
    pins: [
      {
        file: "src/modules/social-publishing/infrastructure/facebook-pages-adapter.ts",
        literal: 'FACEBOOK_GRAPH_API_VERSION = "v27.0"'
      }
    ],
    files: [
      "src/modules/social-publishing/infrastructure/facebook-pages-adapter.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "Graph versions are supported for a limited window and then silently upgraded by Meta; read the versions page, not only the changelog."
  },
  {
    id: "meta-instagram-login",
    hosts: ["graph.instagram.com", "api.instagram.com"],
    provider: "Meta Instagram API with Instagram Login",
    surface:
      "Instagram Professional publishing (`/me`, `/{ig-id}/media`, `/{ig-id}/media_publish`), code exchange, long-lived token exchange and refresh (Issue #1147; off by default, locked outside non-production until Meta app review, ADR-0174 Q10)",
    status: "active",
    usedVersion: "Graph API v27.0 on graph.instagram.com",
    changelogUrl: "https://developers.facebook.com/docs/graph-api/changelog",
    pins: [
      {
        file: "src/modules/social-publishing/infrastructure/instagram-graph.ts",
        literal: 'INSTAGRAM_GRAPH_API_VERSION = "v27.0"'
      }
    ],
    files: [
      "src/modules/social-publishing/infrastructure/instagram-graph.ts",
      "src/modules/social-publishing/infrastructure/instagram-publishing-adapter.ts",
      "src/modules/social-publishing/infrastructure/instagram-token-exchange.ts",
      "src/modules/social-publishing/infrastructure/instagram-token-refresh.ts",
      "src/modules/social-publishing/module.ts"
    ],
    recordedOn: "2026-12-09",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "Read from developers.facebook.com on 2026-12-09 (Instagram API with Instagram Login). The version v27.0 is the one the Instagram Login examples use; Meta versions the Graph API, so re-verify before the production gate is lifted. The refresh and long-lived exchange endpoints carry the token in the query, the only documented form."
  },
  {
    id: "meta-whatsapp-cloud",
    hosts: ["graph.facebook.com", "lookaside.fbsbx.com"],
    provider: "Meta WhatsApp Business Cloud API",
    surface:
      "Message send (`/{phone-number-id}/messages`), webhooks, and files people sent (`/{media-id}`, then its download address)",
    status: "active",
    usedVersion:
      "Graph API v27.0 (default; WHATSAPP_META_API_VERSION overrides)",
    changelogUrl:
      "https://developers.facebook.com/docs/whatsapp/cloud-api/changelog",
    pins: [
      {
        file: "src/modules/whatsapp-delivery/domain/whatsapp-config.ts",
        literal: 'WHATSAPP_META_DEFAULT_API_VERSION = "v27.0"'
      }
    ],
    files: [
      "src/modules/whatsapp-delivery/infrastructure/meta-cloud-provider.ts",
      "src/modules/whatsapp-delivery/infrastructure/meta-media-client.ts",
      "src/modules/whatsapp-delivery/module.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "The pin is the code default only: a deployment may override it with `WHATSAPP_META_API_VERSION`, which the gate cannot see, so at review also ask what the deployed value is. Raised from v21.0, which Meta ends on 2027-01-21, to v27.0 on 2026-12-27 (Issue #2380) after comparing the changelogs v22.0 to v27.0 with the endpoints used here; the README of the module lists the result. No real Meta account was called. Meta's page shows the download host `lookaside.fbsbx.com` only in examples (read on 2026-12-27): check it at each review."
  },
  {
    id: "telegram-bot-api",
    hosts: ["api.telegram.org"],
    provider: "Telegram Bot API",
    surface: "Bot API methods (delivery, engagement and channel publishing)",
    status: "active",
    usedVersion: "Bot API (unversioned: the host serves the current API)",
    changelogUrl: "https://core.telegram.org/bots/api-changelog",
    pins: [
      {
        file: "src/modules/telegram-delivery/domain/telegram-constants.ts",
        literal: 'TELEGRAM_API_HOST = "api.telegram.org"'
      },
      {
        // Issue #1157: the customer-side URL builder moved here, shared by
        // `telegram_engagement` and `social_publishing`.
        file: "src/modules/_shared/telegram-bot-api.ts",
        literal: 'TELEGRAM_API_HOST = "api.telegram.org"'
      }
    ],
    files: [
      "src/modules/telegram-delivery/domain/telegram-constants.ts",
      "src/modules/telegram-delivery/domain/telegram-redaction.ts",
      "src/modules/telegram-delivery/infrastructure/telegram-http-client.ts",
      "src/modules/telegram-delivery/module.ts",
      "src/modules/_shared/telegram-bot-api.ts",
      "src/modules/social-publishing/infrastructure/telegram-channel-adapter.ts",
      "src/modules/telegram-engagement/infrastructure/bot-api-client.ts",
      "src/modules/telegram-engagement/module.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "There is no version to pin: Telegram changes the API in place. The review is the only protection, so read each entry since the last review."
  },
  {
    id: "mailketing-rest",
    hosts: ["api.mailketing.co.id"],
    provider: "Mailketing",
    surface: "Transactional email REST API and webhooks",
    status: "active",
    usedVersion:
      "REST v1 (default); v2 behind an explicit switch, contract unverified",
    changelogUrl: "https://api.mailketing.co.id/docs/",
    pins: [
      {
        file: "src/modules/email/domain/mailketing-v2-contract.ts",
        literal: 'MAILKETING_API_VERSIONS = ["v1", "v2"]'
      },
      {
        file: "src/modules/email/infrastructure/mailketing-provider.ts",
        literal: 'DEFAULT_BASE_URL = "https://api.mailketing.co.id"'
      }
    ],
    files: [
      "src/modules/email/domain/mailketing-v2-contract.ts",
      "src/modules/email/domain/mailketing-webhook.ts",
      "src/modules/email/infrastructure/mailketing-provider.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 120,
    owner: "maintainer",
    note: "The provider publishes docs, not a dated changelog; compare the docs against the contract file at each review."
  },
  {
    id: "google-fcm-http-v1",
    hosts: [
      "fcm.googleapis.com",
      "www.googleapis.com",
      "oauth2.googleapis.com"
    ],
    provider: "Google Firebase Cloud Messaging",
    surface:
      "HTTP v1 send (`/v1/projects/{projectId}/messages:send`) with a service-account OAuth token",
    status: "active",
    usedVersion: "FCM HTTP v1, OAuth scope firebase.messaging",
    changelogUrl: "https://firebase.google.com/support/releases",
    pins: [
      {
        file: "src/modules/push-delivery/domain/fcm-credentials.ts",
        literal:
          "https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credential.projectId)}/messages:send"
      },
      {
        file: "src/modules/push-delivery/domain/fcm-credentials.ts",
        literal: "https://www.googleapis.com/auth/firebase.messaging"
      }
    ],
    files: [
      "src/modules/push-delivery/domain/fcm-credentials.ts",
      "src/modules/push-delivery/domain/push-endpoint.ts",
      "src/modules/push-delivery/domain/web-push-service-hosts.ts",
      "src/modules/push-delivery/domain/web-push-error-mapping.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 120,
    owner: "maintainer"
  },
  {
    id: "fonnte-whatsapp",
    hosts: ["api.fonnte.com"],
    provider: "Fonnte",
    surface: "WhatsApp send (`POST /send`), an unofficial gateway",
    status: "active",
    usedVersion: "Unversioned HTTP API (`/send`)",
    changelogUrl: "https://docs.fonnte.com/",
    pins: [
      {
        file: "src/modules/whatsapp-delivery/infrastructure/fonnte-provider.ts",
        literal: 'FONNTE_SEND_URL = "https://api.fonnte.com/send"'
      }
    ],
    files: ["src/modules/whatsapp-delivery/infrastructure/fonnte-provider.ts"],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "Unofficial gateway with no dated changelog; compare its docs with the adapter at each review."
  },
  {
    id: "starsender-whatsapp",
    hosts: ["api.starsender.online"],
    provider: "StarSender",
    surface: "WhatsApp send (`POST /api/send`), an unofficial gateway",
    status: "active",
    usedVersion: "Unversioned HTTP API (`/api/send`)",
    changelogUrl: "https://docs.starsender.online/",
    pins: [
      {
        file: "src/modules/whatsapp-delivery/domain/starsender-contract.ts",
        literal:
          'STARSENDER_SEND_URL = "https://api.starsender.online/api/send"'
      }
    ],
    files: ["src/modules/whatsapp-delivery/domain/starsender-contract.ts"],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "The contract file records that its evidence is one public docs page; re-read that page at each review."
  },
  {
    id: "cloudflare-api",
    hosts: ["api.cloudflare.com"],
    provider: "Cloudflare API",
    surface: "Tenant-domain DNS records and CDN cache purge",
    status: "active",
    usedVersion: "REST `/client/v4`",
    changelogUrl: "https://developers.cloudflare.com/changelog/",
    pins: [
      {
        file: "src/modules/tenant-domain/infrastructure/cloudflare-dns-adapter.ts",
        literal: 'DEFAULT_API_BASE_URL = "https://api.cloudflare.com/client/v4"'
      },
      {
        file: "src/lib/edge-cache/cdn-purge-config.ts",
        literal: 'DEFAULT_CDN_API_BASE = "https://api.cloudflare.com/client/v4"'
      }
    ],
    files: [
      "src/lib/edge-cache/cdn-purge-config.ts",
      "src/modules/tenant-domain/infrastructure/cloudflare-dns-adapter.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 150,
    owner: "maintainer"
  },
  {
    id: "cloudflare-turnstile",
    hosts: ["challenges.cloudflare.com"],
    provider: "Cloudflare Turnstile",
    surface:
      "Server-side token verification (`siteverify`) and the client widget script, a login/registration abuse control",
    status: "active",
    usedVersion: "Turnstile `v0` (siteverify and widget script)",
    changelogUrl: "https://developers.cloudflare.com/turnstile/changelog/",
    pins: [
      {
        file: "src/lib/security/turnstile.ts",
        literal:
          '  "https://challenges.cloudflare.com/turnstile/v0/siteverify";'
      }
    ],
    files: [
      "src/lib/security/security-headers.ts",
      "src/lib/security/turnstile.ts",
      "src/modules/identity-access/infrastructure/turnstile-challenge-provider.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 150,
    owner: "maintainer",
    note: "A security control: a silent change to the verification response would fail open or closed on every login."
  },
  {
    id: "github-rest",
    hosts: ["api.github.com"],
    provider: "GitHub REST API",
    surface: "Repository progress poller (read-only, opt-in per tenant)",
    status: "active",
    usedVersion: "REST, `X-GitHub-Api-Version: 2022-11-28`",
    changelogUrl:
      "https://docs.github.com/en/rest/about-the-rest-api/api-versions",
    pins: [
      {
        file: "src/modules/omes-control/application/repository-progress-poller.ts",
        literal: '"X-GitHub-Api-Version": "2022-11-28"'
      },
      {
        file: "src/modules/omes-control/application/repository-progress-poller.ts",
        literal: 'GITHUB_API_BASE = "https://api.github.com"'
      }
    ],
    files: [
      "src/modules/omes-control/application/repository-progress-poller.ts",
      "src/modules/omes-control/module.ts"
    ],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 150,
    owner: "maintainer",
    note: "GitHub supports an old API version for at least 24 months after a new one; the review is whether 2022-11-28 is still listed as supported."
  },
  {
    id: "google-youtube-data",
    hosts: ["www.googleapis.com"],
    provider: "Google YouTube Data API",
    surface:
      "The name of the OAuth scope that answering a comment needs (Issue #2358, ADR-0205). No connector exists and nothing calls the API.",
    status: "active",
    usedVersion: "YouTube Data API v3, OAuth scope youtube.force-ssl",
    changelogUrl: "https://developers.google.com/youtube/v3/revision_history",
    pins: [
      {
        file: "src/modules/channel-accounts/domain/connection-purpose.ts",
        literal: "https://www.googleapis.com/auth/youtube.force-ssl"
      }
    ],
    files: ["src/modules/channel-accounts/domain/connection-purpose.ts"],
    recordedOn: "2026-12-27",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "When the connector lands, add its files, hosts and pins and perform the first changelog review in the same pull request."
  },
  {
    id: "tiktok-content-posting",
    hosts: ["open.tiktokapis.com", "business-api.tiktok.com"],
    provider: "TikTok",
    surface: "Content Posting API (social publishing connector)",
    status: "planned",
    usedVersion: "none: no TikTok connector exists in `src/` yet",
    changelogUrl:
      "https://developers.tiktok.com/doc/content-posting-api-get-started",
    pins: [],
    files: [],
    recordedOn: "2026-11-14",
    lastReview: null,
    maxAgeDays: 90,
    owner: "maintainer",
    note: "Planned entry. When a connector lands, flip this to `active`, add its files and pins, and perform the first changelog review in the same PR; the gate fails if a TikTok host appears in source while the entry is `planned`."
  }
];
